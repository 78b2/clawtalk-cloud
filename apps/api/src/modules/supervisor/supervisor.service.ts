import { ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { UserRole, type AuditAction, type SupervisorInterventionMode, type SupervisorInterventionResponse } from '@azidtalk/shared-types';
import type { Subscription } from 'rxjs';
import { CallEventSource, DependencyUnavailableError } from '../../common/contracts/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import { AuditService } from '../audit/audit.service.js';
import { EslCommands, type SupervisorInterventionOptions } from '../telephony/esl/esl-commands.js';
import { ActiveAgentLegs } from './active-agent-legs.js';

/** One structured line per attempt (spec 25). Ids only: never a SIP User, a number, a name or an e-mail. */
const AUDIT_EVENT = 'supervisor.intervention';

/** The audit row for an intervention that FreeSWITCH accepted (spec 39). Refusals stay in the structured log only. */
const SUPERVISOR_ACTION: Record<SupervisorInterventionMode, AuditAction> = {
  listen: 'SUPERVISOR_LISTEN',
  whisper: 'SUPERVISOR_WHISPER',
  barge: 'SUPERVISOR_BARGE',
};

interface AuditFields {
  readonly mode: SupervisorInterventionMode;
  readonly tenantId: TenantId;
  readonly supervisorUserId: string;
  readonly targetUserId: string;
  readonly outcome: 'started' | 'refused' | 'failed';
  readonly reason?: string;
  readonly legId?: string;
  readonly node?: string;
}

/**
 * Sprint 7 supervisor controls (spec 25, tasks 7.5-7.7). Listen, Whisper and Barge on an agent who is on an answered
 * call in the caller's own tenant. Every refusal is decided before ESL is touched:
 * 1. the target is a user of this tenant with the AGENT role, an active account and an enabled softphone (else 404);
 * 2. the caller has a softphone to be dialled on (else 409 `no_supervisor_extension`);
 * 3. the agent has an answered channel on the bridge in this tenant (else 409 `agent_not_on_call`).
 * The ESL command is built only from the channel UUID and the two SIP Users, and `EslCommands` validates them again.
 */
@Injectable()
export class SupervisorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SupervisorService.name);
  private readonly legs = new ActiveAgentLegs();
  private subscriptions: Subscription[] = [];

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(EslCommands) private readonly commands: EslCommands,
    @Inject(CallEventSource) private readonly callEvents: CallEventSource,
  ) {}

  onModuleInit(): void {
    this.subscriptions.push(
      this.callEvents.events$.subscribe((ev) => this.legs.apply(ev)),
      this.callEvents.liveLegs$.subscribe((live) => this.legs.reconcile(live)),
    );
  }

  onModuleDestroy(): void {
    for (const s of this.subscriptions.splice(0)) s.unsubscribe();
  }

  async intervene(
    tenantId: TenantId,
    supervisorUserId: string,
    targetUserId: string,
    mode: SupervisorInterventionMode,
  ): Promise<SupervisorInterventionResponse> {
    const audit = { mode, tenantId, supervisorUserId, targetUserId } as const;

    const { supervisor, target } = await this.prisma.forCurrentTenant(async (tx) => ({
      supervisor: await tx.user.findUnique({
        where: { id: supervisorUserId },
        select: { extension: { select: { sipUser: true, tenantSlug: true, enabled: true } } },
      }),
      target: await tx.user.findUnique({
        where: { id: targetUserId },
        select: { role: true, status: true, extension: { select: { sipUser: true, enabled: true } } },
      }),
    }));

    // Another tenant's user is invisible under RLS, so it lands here too: the answer does not reveal which it was.
    const targetSipUser =
      target && target.role === UserRole.AGENT && target.status === 'ACTIVE' && target.extension?.enabled ? target.extension.sipUser : null;
    if (targetSipUser === null) {
      this.audit({ ...audit, outcome: 'refused', reason: 'not_found' });
      throw new NotFoundException({ error: 'not_found' });
    }

    const dial = supervisor?.extension?.enabled ? supervisor.extension : null;
    if (dial === null) {
      this.audit({ ...audit, outcome: 'refused', reason: 'no_supervisor_extension' });
      throw new ConflictException({ error: 'no_supervisor_extension' });
    }

    const leg = this.legs.findAnswered(tenantId, targetSipUser);
    if (leg === null) {
      this.audit({ ...audit, outcome: 'refused', reason: 'agent_not_on_call' });
      throw new ConflictException({ error: 'agent_not_on_call' });
    }

    const opts: SupervisorInterventionOptions = {
      tenantSlug: dial.tenantSlug,
      sipUser: dial.sipUser,
      targetUuid: leg.legId,
    };
    try {
      await this.send(mode, leg.node, opts);
    } catch (err) {
      this.audit({ ...audit, outcome: 'failed', reason: 'esl', legId: leg.legId, node: leg.node });
      throw new DependencyUnavailableError('esl', { cause: err });
    }
    this.audit({ ...audit, outcome: 'started', legId: leg.legId, node: leg.node });
    await this.prisma.forCurrentTenant((tx) =>
      AuditService.record(tx, { tenantId, actorUserId: supervisorUserId, action: SUPERVISOR_ACTION[mode], targetType: 'user', targetId: targetUserId }),
    );
    return { action: mode, targetUserId };
  }

  private send(mode: SupervisorInterventionMode, node: string, opts: SupervisorInterventionOptions): Promise<string> {
    switch (mode) {
      case 'listen':
        return this.commands.listen(node, opts);
      case 'whisper':
        return this.commands.whisper(node, opts);
      case 'barge':
        return this.commands.barge(node, opts);
    }
  }

  private audit(fields: AuditFields): void {
    this.logger.log(JSON.stringify({ event: AUDIT_EVENT, ...fields }));
  }
}
