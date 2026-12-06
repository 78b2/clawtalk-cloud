import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  DIALER_PAUSE_MAX_SECONDS,
  DIALER_PAUSE_MIN_SECONDS,
  RingStrategy,
  type DialerContactCard,
  type DialerSessionPhase,
  type DialerStatusRecord,
  type VoicemailDropResponse,
} from '@azidtalk/shared-types';
import type { Subscription } from 'rxjs';
import { CallEventSource, type CallEvent } from '../../common/contracts/index.js';
import type { TenantId } from '../../database/tenant-id.js';
import { PresenceService } from '../presence/presence.service.js';
import { isSafeAudioTarget } from '../routing/flow-validation.js';
import { EslCommands, PSTN_GATEWAYS, asVerifiedDid, isE164, type PstnGateway } from '../telephony/esl/esl-commands.js';
import { DialerQueue, type DialerQueuePort } from './dialer-queue.js';
import {
  DIALER_ESL_NODES,
  DialerCampaignDirectory,
  DialerError,
  DialerRoster,
  DncChecker,
  OutboundPolicy,
  OwnedDidDirectory,
  VoicemailDropPlayer,
  type DialerAgent,
  type DialerCampaign,
  type DialerContact,
} from './dialer-ports.js';

/**
 * A lease covers the longest dial the engine will wait for. A live call renews it every `LEASE_RENEW_MS`, so a
 * long call is never reclaimed while its agent is still on it.
 */
export const DIALER_LEASE_MS = 30 * 60 * 1000;
const LEASE_RENEW_MS = 10 * 60 * 1000;
/** Watchdog: an agent leg with no hangup after this long stops blocking the chain (its lease then expires). */
const MAX_CALL_MS = 2 * 60 * 60 * 1000;
const RETRY_BACKOFF_MS = 60 * 1000;
const IDLE_RECHECK_MS = 5 * 1000;
const REAP_INTERVAL_MS = 60 * 1000;
/** DNC-suppressed or vanished contacts skipped in one tick: a bound, so a long suppressed run cannot spin. */
const MAX_SKIPS_PER_TICK = 50;

/** One agent's dial chain: countdown -> pop due contact -> originate -> hangup -> countdown. */
interface Slot {
  readonly key: string;
  readonly tenantId: TenantId;
  readonly campaignId: string;
  readonly agentUserId: string;
  /** Bumped on every halt, so a tick that was already running cannot dial after it. */
  generation: number;
  halted: boolean;
  timer: NodeJS.Timeout | undefined;
  callId: string | null;
  contactId: string | null;
  callTimer: NodeJS.Timeout | undefined;
  renewTimer: NodeJS.Timeout | undefined;
}

const slotKeyOf = (t: TenantId, c: string, agent: string): string => `${t}:${c}:${agent}`;

/** Campaign pause, clamped to the 3-30 s range the product allows (task 8.4). */
export function clampPauseMs(pauseSeconds: number): number {
  const s = Number.isFinite(pauseSeconds) ? pauseSeconds : DIALER_PAUSE_MIN_SECONDS;
  const clamped = Math.min(DIALER_PAUSE_MAX_SECONDS, Math.max(DIALER_PAUSE_MIN_SECONDS, s));
  return Math.round(clamped * 1000);
}

/** The PSTN gateway an E.164 lead goes out through when `PSTN_GATEWAY` is unset: Telnyx (vault 43). */
export const DEFAULT_PSTN_GATEWAY: PstnGateway = 'telnyx';

/**
 * Resolves `PSTN_GATEWAY` against the closed list `PSTN_GATEWAYS`. Unset or empty means the default. Any other value is
 * refused, so a typo or an unlisted name fails at boot and no call is placed through it. The message names the allowed
 * values only, never the rejected input.
 */
export function selectPstnGateway(configured: string | undefined): PstnGateway {
  if (configured === undefined || configured === '') return DEFAULT_PSTN_GATEWAY;
  if (!(PSTN_GATEWAYS as readonly string[]).includes(configured)) {
    throw new Error(`PSTN_GATEWAY must be one of: ${PSTN_GATEWAYS.join(', ')}`);
  }
  return configured as PstnGateway;
}

/**
 * The power dialer engine (Sprint 8 tasks 8.3 to 8.5). Deterministic: the order comes from the Redis queue, the
 * timing from the campaign pause, and the eligibility from DNC, the ring group and presence. No prediction.
 *
 * - One dial chain per agent. The chain's timers live in the instance that dialed, and the hangup of its A-leg (from
 *   `CallEventSource`, which every instance receives) drives the next countdown.
 * - A campaign-wide state gate in Redis (`DIALER_POP_DUE_LUA`) means a paused or stopped campaign dials nothing, even
 *   if a timer fires late. Halting also drops every local timer.
 * - Originate goes through `EslCommands.originateToSipUser` (internal extensions) or `EslCommands.originateToNumber` (E.164
 *   leads, through the PSTN gateway: telnyx by default, or another name from `PSTN_GATEWAYS` set by `PSTN_GATEWAY`). A PSTN
 *   originate needs a caller ID that is a DID of the tenant and an outbound
 *   policy that allows it (the spend cap), checked before the originate.
 * - Voicemail drop goes through `EslCommands.hangup` on the agent leg, only after the player has resolved on PLAYBACK_STOP.
 */
@Injectable()
export class DialerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DialerService.name);
  private readonly slots = new Map<string, Slot>();
  /** callId -> its chain. Kept after a stop, so the lease of a live call is still released when it hangs up. */
  private readonly callIndex = new Map<string, Slot>();
  private subscription: Subscription | undefined;
  private reaper: NodeJS.Timeout | undefined;
  /** Read once from `PSTN_GATEWAY`. A name outside the closed list throws here, so the module fails to boot. */
  private readonly pstnGateway: PstnGateway = selectPstnGateway(process.env.PSTN_GATEWAY);

  constructor(
    @Inject(DialerQueue) private readonly queue: DialerQueuePort,
    @Inject(DialerCampaignDirectory) private readonly directory: DialerCampaignDirectory,
    @Inject(DncChecker) private readonly dnc: DncChecker,
    @Inject(VoicemailDropPlayer) private readonly player: VoicemailDropPlayer,
    @Inject(DialerRoster) private readonly roster: DialerRoster,
    @Inject(PresenceService) private readonly presence: PresenceService,
    @Inject(EslCommands) private readonly commands: EslCommands,
    @Inject(CallEventSource) private readonly events: CallEventSource,
    @Inject(DIALER_ESL_NODES) private readonly nodes: readonly string[],
    @Optional() @Inject(OutboundPolicy) private readonly outbound?: OutboundPolicy,
    @Optional() @Inject(OwnedDidDirectory) private readonly dids?: OwnedDidDirectory,
  ) {}

  onModuleInit(): void {
    this.subscription = this.events.events$.subscribe((ev) => void this.onCallEvent(ev));
    this.reaper = setInterval(() => void this.reapAll(), REAP_INTERVAL_MS);
    this.reaper.unref();
  }

  onModuleDestroy(): void {
    this.subscription?.unsubscribe();
    clearInterval(this.reaper);
    for (const slot of this.slots.values()) this.clearSlotTimers(slot);
    for (const slot of this.callIndex.values()) clearTimeout(slot.callTimer);
    this.slots.clear();
    this.callIndex.clear();
  }

  /** Opens this agent's dial chain (after one countdown) and marks the campaign RUNNING. */
  async start(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<DialerStatusRecord> {
    const campaign = await this.requireCampaign(tenantId, campaignId);
    if (campaign.status === 'DRAFT' || campaign.status === 'DONE') {
      throw new DialerError('campaign_not_ready', 'campaign is not active');
    }
    if (!campaign.ringGroupId) throw new DialerError('campaign_not_ready', 'campaign has no agent group');
    if (this.nodes.length === 0) throw new DialerError('campaign_not_ready', 'telephony is not connected');
    const agent = await this.roster.resolveAgent(tenantId, campaign.ringGroupId, agentUserId);
    if (!agent) throw new DialerError('forbidden', 'not a member of this campaign agent group');

    await this.queue.registerCampaign(tenantId, campaignId);
    await this.queue.setState(tenantId, campaignId, 'RUNNING');
    const slot = this.slotFor(tenantId, campaignId, agentUserId);
    slot.halted = false;
    if (slot.callId === null) await this.waitFor(slot, clampPauseMs(campaign.pauseSeconds), 'COUNTDOWN');
    return this.status(tenantId, campaignId, agentUserId);
  }

  /** Campaign-wide: no new call starts until `start`. A call already up finishes; nothing follows it. */
  async pause(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<DialerStatusRecord> {
    await this.requireCampaign(tenantId, campaignId);
    await this.queue.setState(tenantId, campaignId, 'PAUSED');
    this.halt(tenantId, campaignId);
    return this.status(tenantId, campaignId, agentUserId);
  }

  /** Campaign-wide: the queue keeps its contacts, and nothing more is dialed. */
  async stop(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<DialerStatusRecord> {
    await this.requireCampaign(tenantId, campaignId);
    await this.queue.setState(tenantId, campaignId, 'STOPPED');
    this.halt(tenantId, campaignId);
    return this.status(tenantId, campaignId, agentUserId);
  }

  async status(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<DialerStatusRecord> {
    const [state, counts, session] = await Promise.all([
      this.queue.getState(tenantId, campaignId),
      this.queue.counts(tenantId, campaignId),
      this.queue.getSession(tenantId, campaignId, agentUserId),
    ]);
    let contact: DialerContactCard | null = null;
    if (session?.phase === 'IN_CALL' && session.contactId) {
      contact = toCard(await this.directory.findContact(tenantId, session.contactId));
    }
    return {
      campaignId,
      state,
      queued: counts.queued,
      inFlight: counts.inFlight,
      session: session
        ? {
            phase: session.phase,
            nextDialAt: session.nextDialAtMs === null ? null : new Date(session.nextDialAtMs).toISOString(),
            contact,
          }
        : null,
    };
  }

  /**
   * 8.5: plays the campaign's closed-alphabet prompt to the lead leg, then hangs up only the agent leg. If playback
   * is refused, nothing is hung up and the agent stays on the call.
   */
  async voicemailDrop(tenantId: TenantId, campaignId: string, agentUserId: string): Promise<VoicemailDropResponse> {
    const slot = this.slots.get(slotKeyOf(tenantId, campaignId, agentUserId));
    const callId = slot?.callId ?? null;
    if (!slot || callId === null) throw new DialerError('no_active_call', 'no call in progress');
    const campaign = await this.requireCampaign(tenantId, campaignId);
    const audio = campaign.voicemailAudio;
    if (!audio || !isSafeAudioTarget(audio)) {
      throw new DialerError('voicemail_audio_invalid', 'voicemail audio is outside the closed alphabet');
    }
    const node = this.nodes[0];
    if (!node) throw new DialerError('campaign_not_ready', 'telephony is not connected');
    await this.player.play({ node, agentCallId: callId, audio });
    await this.commands.hangup(node, callId, 'NORMAL_CLEARING');
    return { status: 'dropped' };
  }

  private async requireCampaign(tenantId: TenantId, campaignId: string): Promise<DialerCampaign> {
    const campaign = await this.directory.findCampaign(tenantId, campaignId);
    if (!campaign) throw new DialerError('not_found', 'campaign not found');
    return campaign;
  }

  private slotFor(tenantId: TenantId, campaignId: string, agentUserId: string): Slot {
    const key = slotKeyOf(tenantId, campaignId, agentUserId);
    const existing = this.slots.get(key);
    if (existing) return existing;
    const slot: Slot = {
      key,
      tenantId,
      campaignId,
      agentUserId,
      generation: 0,
      halted: false,
      timer: undefined,
      callId: null,
      contactId: null,
      callTimer: undefined,
      renewTimer: undefined,
    };
    this.slots.set(key, slot);
    return slot;
  }

  private isCurrent(slot: Slot, gen: number): boolean {
    return slot.generation === gen && !slot.halted && this.slots.get(slot.key) === slot;
  }

  /** Stops every chain of this campaign. Idle chains are dropped; a chain on a call ends when that call does. */
  private halt(tenantId: TenantId, campaignId: string): void {
    for (const slot of [...this.slots.values()]) {
      if (slot.tenantId !== tenantId || slot.campaignId !== campaignId) continue;
      slot.halted = true;
      slot.generation++;
      clearTimeout(slot.timer);
      slot.timer = undefined;
      if (slot.callId === null) this.dropSlot(slot);
    }
  }

  private clearSlotTimers(slot: Slot): void {
    clearTimeout(slot.timer);
    slot.timer = undefined;
    clearTimeout(slot.callTimer);
    clearInterval(slot.renewTimer);
  }

  private dropSlot(slot: Slot): void {
    clearTimeout(slot.timer);
    slot.timer = undefined;
    if (this.slots.get(slot.key) === slot) this.slots.delete(slot.key);
    void this.queue.clearSession(slot.tenantId, slot.campaignId, slot.agentUserId).catch(() => undefined);
  }

  /** Arms the next dial: `delayMs` from now, the only path to a dial. The countdown is enforced here. */
  private async waitFor(slot: Slot, delayMs: number, phase: 'COUNTDOWN' | 'WAITING'): Promise<void> {
    clearTimeout(slot.timer);
    const gen = slot.generation;
    const dueAt = Date.now() + delayMs;
    slot.timer = setTimeout(() => void this.dialNext(slot, gen), delayMs);
    slot.timer.unref();
    await this.saveSession(slot, phase, dueAt);
  }

  private async saveSession(slot: Slot, phase: DialerSessionPhase, nextDialAtMs: number | null): Promise<void> {
    await this.queue
      .setSession(slot.tenantId, slot.campaignId, slot.agentUserId, {
        phase,
        nextDialAtMs,
        contactId: slot.contactId,
        callId: slot.callId,
      })
      .catch((err: unknown) => this.logger.warn(`dialer session not saved: ${errName(err)}`));
  }

  /** One tick of a chain. Every await is followed by a generation check, so a halt wins the race. */
  private async dialNext(slot: Slot, gen: number): Promise<void> {
    slot.timer = undefined;
    if (!this.isCurrent(slot, gen)) return;
    const { tenantId: t, campaignId: c } = slot;
    try {
      if ((await this.queue.getState(t, c)) !== 'RUNNING' || !this.isCurrent(slot, gen)) return this.dropSlot(slot);
      const campaign = await this.directory.findCampaign(t, c);
      if (!this.isCurrent(slot, gen)) return;
      if (!campaign || !campaign.ringGroupId) return this.dropSlot(slot);
      const agent = await this.roster.resolveAgent(t, campaign.ringGroupId, slot.agentUserId);
      if (!this.isCurrent(slot, gen)) return;
      if (!agent) return this.dropSlot(slot);

      // The ring group rule, reused: the agent must be ONLINE and not already on another call.
      const [available] = await this.presence.orderRingGroupCandidates(t, campaign.ringGroupId, RingStrategy.RING_ALL, [
        { userId: agent.userId, sipUser: agent.sipUser, extension: agent.extension, priority: 0 },
      ]);
      if (!this.isCurrent(slot, gen)) return;
      if (!available) return this.waitFor(slot, clampPauseMs(campaign.pauseSeconds), 'WAITING');

      for (let skipped = 0; skipped < MAX_SKIPS_PER_TICK; skipped++) {
        const now = Date.now();
        const contactId = await this.queue.popDue(t, c, now, DIALER_LEASE_MS);
        if (!this.isCurrent(slot, gen)) {
          // Halted while popping: hand the contact back at its old due time, so a stopped campaign keeps its queue.
          if (contactId !== null) await this.queue.schedule(t, c, contactId, now);
          return;
        }
        if (contactId === null) return this.waitFor(slot, IDLE_RECHECK_MS, 'WAITING');

        const contact = await this.directory.findContact(t, contactId);
        if (!contact) {
          await this.queue.complete(t, c, contactId);
          continue;
        }
        let suppressed: boolean;
        try {
          suppressed = await this.dnc.isSuppressed(t, c, contact.phoneNumber);
        } catch {
          // The check could not be made: never dial, never drop. The contact waits out a backoff.
          await this.queue.schedule(t, c, contactId, Date.now() + RETRY_BACKOFF_MS);
          return this.waitFor(slot, RETRY_BACKOFF_MS, 'WAITING');
        }
        if (suppressed) {
          // DNC_SUPPRESSED: dropped for good, not requeued and not dialed.
          await this.queue.complete(t, c, contactId);
          continue;
        }
        if (!this.isCurrent(slot, gen)) {
          await this.queue.schedule(t, c, contactId, Date.now());
          return;
        }
        return this.originate(slot, agent, contact, campaign);
      }
      return this.waitFor(slot, IDLE_RECHECK_MS, 'WAITING');
    } catch (err) {
      this.logger.warn(`dialer tick failed: ${errName(err)}`);
      if (this.isCurrent(slot, gen)) await this.waitFor(slot, IDLE_RECHECK_MS, 'WAITING');
    }
  }

  /**
   * The agent leg goes out with `origination_uuid = callId`, so the A-leg Unique-ID is the call id. An E.164 lead is
   * bridged through the PSTN gateway; anything else is an internal extension (the 3 to 6 digit route).
   */
  private async originate(slot: Slot, agent: DialerAgent, contact: DialerContact, campaign: DialerCampaign): Promise<void> {
    const { tenantId: t, campaignId: c } = slot;
    const callId = randomUUID();
    slot.callId = callId;
    slot.contactId = contact.id;
    this.callIndex.set(callId, slot);
    try {
      const node = this.nodes[0];
      if (!node) throw new DialerError('campaign_not_ready', 'telephony is not connected');
      if (isE164(contact.phoneNumber)) {
        await this.originatePstn(node, slot, agent, contact, campaign, callId);
      } else {
        await this.commands.originateToSipUser(node, {
          tenantSlug: agent.tenantSlug,
          sipUser: agent.sipUser,
          destination: contact.phoneNumber,
          callId,
        });
      }
    } catch (err) {
      // The originate was refused before it went out: the contact waits out a backoff and nobody is stuck.
      this.callIndex.delete(callId);
      slot.callId = null;
      slot.contactId = null;
      this.logger.warn(`originate refused: ${errName(err)}`);
      await this.queue.schedule(t, c, contact.id, Date.now() + RETRY_BACKOFF_MS);
      return this.waitFor(slot, RETRY_BACKOFF_MS, 'WAITING');
    }
    slot.callTimer = setTimeout(() => void this.onCallTimeout(slot, callId), MAX_CALL_MS);
    slot.callTimer.unref();
    slot.renewTimer = setInterval(() => void this.renewLease(slot, callId), LEASE_RENEW_MS);
    slot.renewTimer.unref();
    await this.saveSession(slot, 'IN_CALL', null);
  }

  /**
   * A PSTN originate. Before anything is sent: the campaign's caller ID must be a DID this tenant owns (read under its RLS
   * context), and the outbound policy (the spend cap) must allow it. Any refusal throws, and the caller requeues the lead.
   */
  private async originatePstn(
    node: string,
    slot: Slot,
    agent: DialerAgent,
    contact: DialerContact,
    campaign: DialerCampaign,
    callId: string,
  ): Promise<void> {
    if (!campaign.callerDidId) throw new DialerError('campaign_not_ready', 'campaign has no caller ID');
    if (!this.dids) throw new DialerError('campaign_not_ready', 'DID ownership is not bound');
    const did = await this.dids.resolveOwnedDid(slot.tenantId, campaign.callerDidId);
    if (did === null) throw new DialerError('campaign_not_ready', 'caller ID is not a DID of this tenant');
    // Fail closed: without a bound policy, no PSTN call is placed.
    if (!this.outbound) throw new DialerError('campaign_not_ready', 'outbound policy is not bound');
    await this.outbound.assertCanPlaceOutbound(slot.tenantId);
    await this.commands.originateToNumber(node, {
      tenantSlug: agent.tenantSlug,
      sipUser: agent.sipUser,
      gateway: this.pstnGateway,
      destination: contact.phoneNumber,
      callerId: asVerifiedDid(did),
      callId,
    });
  }

  private async onCallEvent(ev: CallEvent): Promise<void> {
    // Only the agent leg ends the chain: the lead leg hanging up is not the agent being free.
    if (ev.type !== 'call.hungup' || ev.leg !== 'A') return;
    const slot = this.callIndex.get(ev.callId);
    if (!slot || slot.callId !== ev.callId) return;
    await this.endCall(slot, true);
    await this.resumeAfterCall(slot);
  }

  private async onCallTimeout(slot: Slot, callId: string): Promise<void> {
    if (slot.callId !== callId) return;
    this.logger.warn('dialer watchdog: no hangup within the call limit; the lease is left to expire');
    await this.endCall(slot, false);
    await this.resumeAfterCall(slot);
  }

  private async endCall(slot: Slot, releaseContact: boolean): Promise<void> {
    const callId = slot.callId;
    const contactId = slot.contactId;
    if (callId !== null) this.callIndex.delete(callId);
    slot.callId = null;
    slot.contactId = null;
    clearTimeout(slot.callTimer);
    slot.callTimer = undefined;
    clearInterval(slot.renewTimer);
    slot.renewTimer = undefined;
    if (releaseContact && contactId !== null) {
      await this.queue.complete(slot.tenantId, slot.campaignId, contactId);
    }
  }

  private async resumeAfterCall(slot: Slot): Promise<void> {
    const { tenantId: t, campaignId: c } = slot;
    if (slot.halted || (await this.queue.getState(t, c)) !== 'RUNNING') return this.dropSlot(slot);
    const campaign = await this.directory.findCampaign(t, c);
    if (!campaign || slot.halted || this.slots.get(slot.key) !== slot) return this.dropSlot(slot);
    return this.waitFor(slot, clampPauseMs(campaign.pauseSeconds), 'COUNTDOWN');
  }

  private async renewLease(slot: Slot, callId: string): Promise<void> {
    if (slot.callId !== callId || slot.contactId === null) return;
    await this.queue
      .renewLease(slot.tenantId, slot.campaignId, slot.contactId, Date.now(), DIALER_LEASE_MS)
      .catch((err: unknown) => this.logger.warn(`lease not renewed: ${errName(err)}`));
  }

  /** Reclaims the leases of crashed workers (their contacts go back to the queue, due now). */
  private async reapAll(): Promise<void> {
    try {
      for (const { tenantId, campaignId } of await this.queue.listCampaigns()) {
        const reclaimed = await this.queue.reapExpired(tenantId, campaignId, Date.now());
        if (reclaimed > 0) this.logger.log(`reclaimed ${reclaimed} expired dialer lease(s)`);
      }
    } catch (err) {
      this.logger.warn(`dialer reaper failed: ${errName(err)}`);
    }
  }
}

function toCard(contact: DialerContact | null): DialerContactCard | null {
  return contact
    ? { contactId: contact.id, fullName: contact.fullName, phoneNumber: contact.phoneNumber, customFields: contact.customFields }
    : null;
}

/** Logs the error class only: a message can carry a number or a key. */
function errName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}
