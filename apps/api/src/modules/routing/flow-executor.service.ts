import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  FlowNodeType,
  RingStrategy,
  type CallFlowDocument,
  type CallFlowNode,
  type EntryNodeData,
  type HangupNodeData,
  type IvrMenuNodeData,
  type PlaybackNodeData,
  type RingGroupNodeData,
  type VoicemailNodeData,
  type TimeRouterNodeData,
  type VoicemailRecord,
  type WebhookNodeData,
} from '@azidtalk/shared-types';
import { CallEventSource, RATE_LIMIT_RULES, RateLimiter, RoutingEventsBus } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { parseTenantId, type TenantId } from '../../database/tenant-id.js';
import { PresenceService, type RingGroupCandidate } from '../presence/presence.service.js';
import { WallboardService } from '../wallboard/wallboard.service.js';
import { FsRecordingBridgeService } from '../storage/fs-recording-bridge.service.js';
import { S3StorageService } from '../storage/s3-storage.service.js';
import { readAllowedHosts } from '../webhooks/allowed-hosts.js';
import { postWebhookSafely } from '../webhooks/webhook-egress.js';
import { webhookHttpAllowed } from '../webhooks/webhook-url.js';
import {
  evaluateTimeRouter,
  isIvrDigits,
  isSafeAudioTarget,
  parseCallFlowDocument,
} from './flow-validation.js';
import type { EslChannelSession } from './outbound-esl-session.js';
import { decideOutboundDestination, parseExtraPrefixes } from './outbound-destination-policy.js';
import { BillingService } from '../billing/billing.service.js';

const SIP_DOMAIN = 'azidtalk.local';
const KAMAILIO_PATH = 'sip:10.0.10.10:5060';
const MAX_HOPS = 32;
/** The dialplan ends every call after 4 h (sched_hangup); one minute of grace. */
const MAX_CALL_MS = (4 * 3600 + 60) * 1000;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

const E164_RE = /^\+[1-9][0-9]{6,14}$/;

/** Normalizes user-dialed US/FL (10-digit, 11-digit) or international `+E.164` numbers; ignores 90xx dev DIDs. */
function normalizeOutboundPstn(raw: string): string | null {
  const cleaned = raw.trim().replace(/[\s().-]/g, '');
  if (!cleaned || /^90[0-9]{2}$/.test(cleaned)) return null;
  if (E164_RE.test(cleaned)) return cleaned;
  if (/^1[2-9][0-9]{2}[2-9][0-9]{6}$/.test(cleaned)) return `+${cleaned}`;
  if (/^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(cleaned)) return `+1${cleaned}`;
  return null;
}

interface DidLookupRow {
  did_id: string;
  tenant_id: string;
  tenant_slug: string;
  call_flow_id: string | null;
  enabled: boolean;
  tenant_status: string;
}

@Injectable()
export class FlowExecutorService {
  private readonly logger = new Logger(FlowExecutorService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PresenceService) private readonly presence: PresenceService,
    @Inject(S3StorageService) private readonly s3: S3StorageService,
    @Inject(FsRecordingBridgeService) private readonly fsBridge: FsRecordingBridgeService,
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
    @Inject(WallboardService) private readonly wallboard: WallboardService,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Optional() @Inject(RoutingEventsBus) private readonly routingEvents?: RoutingEventsBus,
  ) {}

  async handleInboundSession(session: EslChannelSession): Promise<void> {
    const dialed = session.info.dialedNumber.trim();
    if (!dialed) {
      await session.hangup('UNALLOCATED_NUMBER');
      return;
    }

    let looked = await this.lookupDid(dialed);
    if (!looked && session.info.isExternalTrunkInbound === true && /^[1-9][0-9]{6,14}$/.test(dialed)) {
      looked = await this.lookupDid(`+${dialed}`);
    }

    if (!looked) {
      if (session.info.isExternalTrunkInbound !== true && session.info.initialTenantSlug !== null) {
        const destE164 = normalizeOutboundPstn(dialed);
        if (destE164 && (await this.tryOutboundPstn(session, session.info.initialTenantSlug, destE164))) return;
      }
      await session.hangup('UNALLOCATED_NUMBER');
      return;
    }

    if (!looked.enabled || looked.tenant_status !== 'ACTIVE' || !looked.call_flow_id) {
      await session.hangup('UNALLOCATED_NUMBER');
      return;
    }

    // Tenant comes either from Kamailio's verified X-AZ-Tenant (internal calls) or from the verified Telnyx
    // external trunk matched strictly against a DB-owned DID row.
    const sameTenant = session.info.initialTenantSlug === looked.tenant_slug;
    const carrierInbound = session.info.isExternalTrunkInbound === true && session.info.initialTenantSlug === null;
    if (!sameTenant && !carrierInbound) {
      await session.hangup('UNALLOCATED_NUMBER');
      return;
    }
    if (!UUID_RE.test(session.info.callUuid)) {
      await session.hangup('NORMAL_TEMPORARY_FAILURE');
      return;
    }
    if (carrierInbound) {
      await (session.exportVar
        ? session.exportVar('azid_tenant_slug', looked.tenant_slug)
        : session.setVar('azid_tenant_slug', looked.tenant_slug));
    }

    const tenantId = parseTenantId(looked.tenant_id);
    const tenantSlug = looked.tenant_slug;
    const callFlowId = looked.call_flow_id;

    const loaded = await this.prisma.withTenant(tenantId, (tx) =>
      tx.callFlow.findUnique({
        where: { id: callFlowId },
        select: { id: true, name: true, recordCalls: true, flowJson: true },
      }),
    );
    if (!loaded) {
      await session.hangup('UNALLOCATED_NUMBER');
      return;
    }

    const doc = parseCallFlowDocument(loaded.flowJson);
    if (!doc) {
      this.logger.warn(`Invalid CallFlow JSON flow=${callFlowId}`);
      await session.hangup('NORMAL_TEMPORARY_FAILURE');
      return;
    }

    const startedAt = Date.now();
    const { hungup, stop } = this.watchHangup(session.info.callUuid);
    let sessionRecordingRel: string | null = null;
    if (loaded.recordCalls) {
      sessionRecordingRel = `${tenantSlug}/call-${randomUUID()}.wav`;
      await session.startSessionRecording(this.fsBridge.containerPath(sessionRecordingRel));
    }

    const handedOver = await this.executeFlowDocument({
      session,
      tenantId,
      tenantSlug,
      dialedNumber: dialed,
      doc,
      onRecordingRequested: async () => {
        if (!sessionRecordingRel) {
          sessionRecordingRel = `${tenantSlug}/call-${randomUUID()}.wav`;
          await session.startSessionRecording(this.fsBridge.containerPath(sessionRecordingRel));
        }
      },
    });

    // After an answered bridge FreeSWITCH ends the call itself (hangup_after_bridge). It may instead have been
    // transferred and still be alive, so it must never be hung up, or its recording closed, from here.
    if (!handedOver && !session.hungUp) await session.hangup('NORMAL_CLEARING');
    if (!sessionRecordingRel) {
      stop();
      return;
    }
    const onSocket = await session.waitForHangupComplete(5000);
    const hangupInfo = onSocket ?? (await hungup);
    stop();
    if (sessionRecordingRel) {
      const durationSec = hangupInfo && hangupInfo.billsec > 0 ? hangupInfo.billsec : Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      await this.finalizeCallRecording({
        tenantId,
        callUuid: session.info.callUuid,
        callerNumber: session.info.callerNumber,
        destinationNumber: dialed,
        relPath: sessionRecordingRel,
        durationSec,
      }).catch((err: unknown) => {
        this.logger.warn(`Call recording finalize failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  async executeFlowDocument(ctx: {
    session: EslChannelSession;
    tenantId: TenantId;
    tenantSlug: string;
    dialedNumber: string;
    doc: CallFlowDocument;
    onRecordingRequested?: () => Promise<void>;
  }): Promise<boolean> {
    const nodeById = new Map<string, CallFlowNode>(ctx.doc.nodes.map((n) => [n.id, n]));
    let currentId: string | null = ctx.doc.entryNodeId;
    let hops = 0;

    while (currentId && hops < MAX_HOPS && !ctx.session.hungUp) {
      hops++;
      const node = nodeById.get(currentId);
      if (!node) break;
      const nextCondition = await this.executeNode(node, ctx);
      if (nextCondition === null) return true;
      currentId = this.findNextNodeId(ctx.doc, node.id, nextCondition);
    }
    return false;
  }

  /** The call's real end, seen on the inbound ESL connection: it outlives this socket when the call is transferred. */
  private watchHangup(callUuid: string): { hungup: Promise<{ billsec: number } | null>; stop: () => void } {
    let stop: () => void = () => undefined;
    const hungup = new Promise<{ billsec: number } | null>((resolve) => {
      const sub = this.callEvents.events$.subscribe((ev) => {
        if (ev.type === 'call.hungup' && ev.legId === callUuid) resolve({ billsec: ev.billsec });
      });
      const timer = setTimeout(() => stop(), MAX_CALL_MS);
      timer.unref();
      stop = () => {
        clearTimeout(timer);
        sub.unsubscribe();
        resolve(null);
      };
    });
    return { hungup, stop };
  }

  private findNextNodeId(doc: CallFlowDocument, sourceId: string, condition: string): string | null {
    const exact = doc.edges.find((e) => e.source === sourceId && e.condition === condition);
    if (exact) return exact.target;
    // A holiday without its own branch behaves as closed.
    if (condition === 'holiday') return this.findNextNodeId(doc, sourceId, 'closed');
    const fallback = doc.edges.find((e) => e.source === sourceId && (e.condition === 'default' || e.condition === 'next'));
    return fallback?.target ?? null;
  }

  private async executeNode(
    node: CallFlowNode,
    ctx: {
      session: EslChannelSession;
      tenantId: TenantId;
      tenantSlug: string;
      dialedNumber: string;
      onRecordingRequested?: () => Promise<void>;
    },
  ): Promise<string | null> {
    switch (node.type) {
      case FlowNodeType.ENTRY: {
        const data = node.data as EntryNodeData;
        if (data.recordCalls && ctx.onRecordingRequested) {
          await ctx.onRecordingRequested();
        }
        return 'default';
      }

      case FlowNodeType.PLAYBACK: {
        const data = node.data as PlaybackNodeData;
        if (isSafeAudioTarget(data.audioSource)) {
          const repeats = data.repeat ?? 1;
          for (let i = 0; i < repeats && !ctx.session.hungUp; i++) {
            await ctx.session.playback(data.audioSource);
          }
        }
        return 'default';
      }

      case FlowNodeType.TIME_ROUTER: {
        const data = node.data as TimeRouterNodeData;
        return evaluateTimeRouter(data);
      }

      case FlowNodeType.IVR_MENU: {
        const data = node.data as IvrMenuNodeData;
        const digit = await ctx.session.playAndGetDigits({
          min: data.minDigits ?? 1,
          max: data.maxDigits ?? 1,
          tries: data.tries ?? 2,
          timeoutMs: data.timeoutMs ?? 5000,
          terminators: data.terminators ?? '#',
          file: isSafeAudioTarget(data.promptAudio) ? data.promptAudio : 'tone_stream://%(400,100,660)',
          invalidFile:
            data.invalidAudio && isSafeAudioTarget(data.invalidAudio)
              ? data.invalidAudio
              : 'tone_stream://%(200,100,330)',
          varName: 'azid_ivr_digit',
          regex: '^[0-9*#]+$',
        });
        return digit !== null && isIvrDigits(digit) ? digit : 'timeout';
      }

      case FlowNodeType.RING_GROUP: {
        return this.executeRingGroupNode(node.data as RingGroupNodeData, ctx);
      }

      case FlowNodeType.VOICEMAIL: {
        // A storage failure must not skip the rest of the call (hangup, recording). The audio stays on FreeSWITCH.
        await this.executeVoicemailNode(node.data, ctx).catch((err: unknown) => {
          this.logger.error(`Voicemail not stored: ${err instanceof Error ? err.message : String(err)}`);
        });
        return 'default';
      }

      // Task 6.8: the one node that calls out. Its outcome picks the branch (success, error or timeout).
      case FlowNodeType.WEBHOOK:
        return this.executeWebhookNode(node.data as WebhookNodeData, ctx);

      case FlowNodeType.HANGUP: {
        const data = node.data as HangupNodeData;
        await ctx.session.hangup(data.cause ?? 'NORMAL_CLEARING');
        return null;
      }
    }
  }

  /**
   * One pinned, allow-listed request (task 6.8). The body carries the call UUID and the tenant slug only. Any failure,
   * including a database error while reading the allow-list, is a branch: the caller is never dropped by a webhook.
   */
  private async executeWebhookNode(
    data: WebhookNodeData,
    ctx: { session: EslChannelSession; tenantId: TenantId; tenantSlug: string },
  ): Promise<'success' | 'error' | 'timeout'> {
    try {
      const allowedHosts = await this.prisma.withTenant(ctx.tenantId, (tx) => readAllowedHosts(tx));
      const result = await postWebhookSafely({
        url: data.url,
        body: JSON.stringify({ callUuid: ctx.session.info.callUuid, tenantSlug: ctx.tenantSlug }),
        timeoutMs: data.timeoutMs ?? 1500,
        allowedHosts,
        allowHttp: webhookHttpAllowed(),
      });
      this.logger.log(`Webhook node ${result.outcome} (${result.reason})`);
      return result.outcome;
    } catch (err) {
      this.logger.warn(`Webhook node error: ${err instanceof Error ? err.message : String(err)}`);
      return 'error';
    }
  }

  private async executeRingGroupNode(
    data: RingGroupNodeData,
    ctx: { session: EslChannelSession; tenantId: TenantId; tenantSlug: string },
  ): Promise<string | null> {
    const group = await this.prisma.withTenant(ctx.tenantId, (tx) =>
      tx.ringGroup.findUnique({
        where: { id: data.ringGroupId },
        include: {
          members: {
            orderBy: { priority: 'asc' },
            include: {
              user: {
                select: {
                  id: true,
                  status: true,
                  extension: { select: { extensionNumber: true, sipUser: true, enabled: true } },
                },
              },
            },
          },
        },
      }),
    );

    if (!group) return 'timeout';

    const members: RingGroupCandidate[] = [];
    for (const m of group.members) {
      if (m.user.status === 'ACTIVE' && m.user.extension?.enabled && m.user.extension.sipUser.startsWith(`${ctx.tenantSlug}-`)) {
        members.push({
          userId: m.user.id,
          sipUser: m.user.extension.sipUser,
          extension: m.user.extension.extensionNumber,
          priority: m.priority,
        });
      }
    }

    const candidates = await this.presence.orderRingGroupCandidates(ctx.tenantId, group.id, group.strategy, members);
    if (candidates.length === 0) {
      // Nobody is free: the call is still offered to the queue, and it is unanswered.
      await this.wallboard.leave(ctx.tenantId, ctx.session.info.callUuid, { waitMs: null, slaSeconds: group.slaSeconds, callerGone: ctx.session.hungUp });
      return 'timeout';
    }

    const timeoutSec = data.timeoutSec ?? group.ringTimeoutSec;
    const perLegTimeout = group.strategy === RingStrategy.RING_ALL ? timeoutSec : Math.max(5, Math.floor(timeoutSec / candidates.length));
    const sep = group.strategy === RingStrategy.RING_ALL ? ',' : '|';

    const dialString = candidates
      .map(
        (c) =>
          `[azid_tenant_slug=${ctx.tenantSlug},azid_call_id=${ctx.session.info.callUuid},azid_sip_user=${c.sipUser},leg_timeout=${perLegTimeout},call_timeout=${perLegTimeout}]sofia/internal/${c.sipUser}@${SIP_DOMAIN};fs_path=${KAMAILIO_PATH}`,
      )
      .join(sep);

    const callId = ctx.session.info.callUuid;
    const queuedAt = Date.now();
    const slaSeconds = group.slaSeconds;
    await this.wallboard.enter(ctx.tenantId, callId, queuedAt);
    // The call leaves the queue the moment it is answered, not when it ends: the wait is what matters to the queue.
    let counted = false;
    const countAnswer = (answeredAtMs: number) => {
      if (counted) return;
      counted = true;
      void this.wallboard.leave(ctx.tenantId, callId, { waitMs: Math.max(0, answeredAtMs - queuedAt), slaSeconds, callerGone: false });
    };
    const res = await ctx.session.bridge(dialString, { onAnswered: countAnswer });
    if (!counted) {
      if (res.answeredAtMs !== null) countAnswer(res.answeredAtMs);
      else
        await this.wallboard.leave(ctx.tenantId, callId, { waitMs: null, slaSeconds, callerGone: ctx.session.hungUp });
    }
    if (res.answered) {
      if (res.answeredSipUser) {
        const winner = candidates.find((c) => c.sipUser === res.answeredSipUser);
        if (winner && group.acwSeconds > 0) {
          await this.presence.enterAcw(ctx.tenantId, winner.userId, group.acwSeconds, {
            extension: winner.extension,
            sipUser: winner.sipUser,
          });
        }
      }
      // Answered and finished talking: return null so we don't accidentally drop caller into no-answer voicemail.
      return null;
    }

    return 'timeout';
  }

  private async executeVoicemailNode(
    data: VoicemailNodeData,
    ctx: { session: EslChannelSession; tenantId: TenantId; tenantSlug: string; dialedNumber: string },
  ): Promise<void> {
    if (data.greetingAudio && isSafeAudioTarget(data.greetingAudio)) {
      await ctx.session.playback(data.greetingAudio);
    }
    // Audible beep prompt before recording starts.
    await ctx.session.playback('tone_stream://%(400,100,880)');

    const vmId = randomUUID();
    const relPath = `${ctx.tenantSlug}/vm-${vmId}.wav`;
    const maxSec = data.maxSeconds ?? 60;
    const startedAt = Date.now();
    await ctx.session.recordFile(this.fsBridge.containerPath(relPath), maxSec);
    const durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));

    const bytes = await this.fsBridge.readRecording(relPath);
    if (!bytes || bytes.length === 0) return;

    const key = `${ctx.tenantId}/voicemails/${vmId}.wav`;
    const { bucket } = await this.s3.putObject({ key, body: bytes, contentType: 'audio/wav' });

    const created = await this.prisma.withTenant(ctx.tenantId, (tx) =>
      tx.voicemail.create({
        data: {
          id: vmId,
          tenantId: ctx.tenantId,
          callUuid: ctx.session.info.callUuid || null,
          didNumber: ctx.dialedNumber.slice(0, 32),
          callerNumber: ctx.session.info.callerNumber.slice(0, 64),
          recipientUserId: data.recipientUserId ?? null,
          s3Bucket: bucket,
          s3Key: key,
          durationSec,
        },
      }),
    );

    const record: VoicemailRecord = {
      id: created.id,
      callUuid: created.callUuid,
      didNumber: created.didNumber,
      callerNumber: created.callerNumber,
      recipientUserId: created.recipientUserId,
      durationSec: created.durationSec,
      listened: created.listened,
      createdAt: created.createdAt.toISOString(),
    };
    this.routingEvents?.publishVoicemail({ tenantId: ctx.tenantId, voicemail: record });
    // Deleted only after the object AND its row exist: a failed upload must never lose the audio.
    await this.fsBridge.deleteRecording(relPath).catch(() => undefined);
  }

  private async finalizeCallRecording(opts: {
    tenantId: TenantId;
    callUuid: string;
    callerNumber: string;
    destinationNumber: string;
    relPath: string;
    durationSec: number;
  }): Promise<void> {
    const bytes = await this.fsBridge.readRecording(opts.relPath);
    if (!bytes || bytes.length === 0) return;

    const recId = randomUUID();
    const key = `${opts.tenantId}/recordings/${recId}.wav`;
    const { bucket } = await this.s3.putObject({ key, body: bytes, contentType: 'audio/wav' });
    await this.prisma.withTenant(opts.tenantId, (tx) =>
      tx.callRecording.create({
        data: {
          id: recId,
          tenantId: opts.tenantId,
          callUuid: opts.callUuid,
          callerNumber: opts.callerNumber.slice(0, 64),
          destinationNumber: opts.destinationNumber.slice(0, 64),
          s3Bucket: bucket,
          s3Key: key,
          sizeBytes: bytes.length,
          durationSec: opts.durationSec,
        },
      }),
    );
    // Deleted only after the object AND its row exist: a failed upload must never lose the audio.
    await this.fsBridge.deleteRecording(opts.relPath).catch(() => undefined);
  }

  private async tryOutboundPstn(session: EslChannelSession, tenantSlug: string, destE164: string): Promise<boolean> {
    // Telnyx uses credential authentication (no registration): the trunk is ready when its host and username are set.
    const trunkReady = (process.env.TELNYX_SIP_HOST ?? '').trim() !== '' && (process.env.TELNYX_SIP_USERNAME ?? '').trim() !== '';
    if (!trunkReady) return false;
    const destination = decideOutboundDestination(destE164, parseExtraPrefixes(process.env.PSTN_EXTRA_ALLOWED_PREFIXES));
    if (!destination.allowed) {
      // The reason class only: the number itself is never logged.
      this.logger.warn(`Outbound PSTN refused for tenant=${tenantSlug}: ${destination.reason}`);
      await session.hangup('CALL_REJECTED');
      return true;
    }
    if (!UUID_RE.test(session.info.callUuid)) {
      await session.hangup('NORMAL_TEMPORARY_FAILURE');
      return true;
    }

    const idRows = await this.prisma.$queryRaw<Array<{ id: string | null }>>`SELECT tenant_id_by_slug(${tenantSlug}) AS id`;
    const rawTenantId = idRows[0]?.id ?? null;
    if (!rawTenantId) {
      await session.hangup('CALL_REJECTED');
      return true;
    }
    const tenantId = parseTenantId(rawTenantId);
    const tenantMeta = await this.prisma.withTenant(tenantId, async (tx) => {
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true } });
      const dids = await tx.didNumber.findMany({
        where: { enabled: true },
        orderBy: { createdAt: 'desc' },
        select: { number: true },
      });
      return { status: tenant?.status ?? 'SUSPENDED', dids };
    });
    if (tenantMeta.status !== 'ACTIVE') {
      await session.hangup('CALL_REJECTED');
      return true;
    }

    const envDefault = (process.env.TELNYX_DEFAULT_CALLER_ID ?? '').trim();
    const callerDid =
      tenantMeta.dids.find((d) => E164_RE.test(d.number))?.number ?? (E164_RE.test(envDefault) ? envDefault : null);
    if (!callerDid) {
      this.logger.warn(`Outbound PSTN blocked for tenant=${tenantSlug}: no active E.164 DID configured`);
      await session.hangup('CALL_REJECTED');
      return true;
    }

    try {
      const rate = await this.limiter.consume(RATE_LIMIT_RULES.pstnOriginatePerTenant, tenantId);
      if (!rate.allowed) {
        this.logger.warn(`Outbound PSTN refused for tenant=${tenantSlug}: rate limit`);
        await session.hangup('CALL_REJECTED');
        return true;
      }
      await this.billing.assertCanPlaceOutbound(tenantId);
    } catch {
      // Fail closed: a spend cap hit and a billing read that fails both refuse the call.
      this.logger.warn(`Outbound PSTN refused for tenant=${tenantSlug}: spend cap or billing check failed`);
      await session.hangup('CALL_REJECTED');
      return true;
    }
    await session.setVar('azid_dialed_number', destE164);
    await (session.exportVar
      ? session.exportVar('effective_caller_id_number', callerDid)
      : session.setVar('effective_caller_id_number', callerDid));

    const dialString = `{sip_cid_type=rpid,origination_caller_id_number=${callerDid},effective_caller_id_number=${callerDid},sip_from_user=${callerDid}}sofia/gateway/telnyx/${destE164}`;
    const result = await session.bridge(dialString);
    if (!session.hungUp) {
      const cause = result.cause && /^[A-Z_]+$/.test(result.cause) ? result.cause : 'NORMAL_CLEARING';
      await session.hangup(cause);
    }
    return true;
  }

  private async lookupDid(number: string): Promise<DidLookupRow | null> {
    const rows = await this.prisma.$queryRaw<DidLookupRow[]>`
      SELECT did_id::text AS did_id, tenant_id::text AS tenant_id, tenant_slug,
             call_flow_id::text AS call_flow_id, enabled, tenant_status
        FROM public.did_lookup_by_number(${number})
    `;
    return rows[0] ?? null;
  }
}
