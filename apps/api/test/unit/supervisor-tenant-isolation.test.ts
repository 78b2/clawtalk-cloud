// Spec 25 (Sprint 7 tasks 7.5-7.7): a supervisor leg is only ever bridged to an answered leg of the supervisor's OWN
// tenant. The database is emulated with row-level security (a row of another tenant is invisible), and the bridge
// is a Subject, so the test checks the decision the service makes before any ESL command is sent.
import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type { CallEvent, LiveLegs } from '../../src/common/contracts/call-events.js';
import type { PrismaService } from '../../src/database/prisma.service.js';
import type { TenantId } from '../../src/database/tenant-id.js';
import type { EslCommands } from '../../src/modules/telephony/esl/esl-commands.js';
import { SupervisorService } from '../../src/modules/supervisor/supervisor.service.js';

const TENANT_A = randomUUID() as TenantId;
const TENANT_B = randomUUID() as TenantId;
const NODE_A = '127.0.0.1:8021';
const NODE_B = '127.0.0.1:8022';

interface FakeUser {
  readonly id: string;
  readonly tenantId: string;
  readonly role: 'AGENT' | 'SUPERVISOR' | 'ADMIN';
  readonly status: 'ACTIVE';
  readonly extension: { readonly sipUser: string; readonly tenantSlug: string; readonly enabled: boolean } | null;
}

const supA: FakeUser = {
  id: randomUUID(),
  tenantId: TENANT_A,
  role: 'SUPERVISOR',
  status: 'ACTIVE',
  extension: { sipUser: 'devtest-1100', tenantSlug: 'devtest', enabled: true },
};
const agentA: FakeUser = {
  id: randomUUID(),
  tenantId: TENANT_A,
  role: 'AGENT',
  status: 'ACTIVE',
  extension: { sipUser: 'devtest-1001', tenantSlug: 'devtest', enabled: true },
};
const agentB: FakeUser = {
  id: randomUUID(),
  tenantId: TENANT_B,
  role: 'AGENT',
  status: 'ACTIVE',
  extension: { sipUser: 'devother-1001', tenantSlug: 'devother', enabled: true },
};
const USERS = [supA, agentA, agentB];

/** The database as one tenant's request sees it: row-level security hides every other tenant's rows. */
function visibleTo(tenant: TenantId) {
  return {
    forCurrentTenant: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn({
        auditEvent: { create: async () => ({}) },
        user: {
          findUnique: async ({ where }: { where: { id: string } }) => {
            const row = USERS.find((u) => u.id === where.id && u.tenantId === tenant);
            return row ?? null;
          },
        },
      }),
  };
}

function ev(legId: string, over: Partial<CallEvent> & { tenantId: TenantId; sipUser: string | null; node: string }): CallEvent {
  return {
    callId: legId,
    legId,
    leg: 'A',
    caller: null,
    destination: null,
    at: new Date(),
    type: 'call.answered',
    ...over,
  } as CallEvent;
}

function harness(tenant: TenantId) {
  const events$ = new Subject<CallEvent>();
  const liveLegs$ = new Subject<LiveLegs>();
  const ack = () => vi.fn<(node: string, opts: unknown) => Promise<string>>(async () => '+OK');
  const commands = { listen: ack(), whisper: ack(), barge: ack() };
  const svc = new SupervisorService(
    visibleTo(tenant) as unknown as PrismaService,
    commands as unknown as EslCommands,
    { events$, liveLegs$ },
  );
  svc.onModuleInit();
  return { svc, events$, commands };
}

const MODES = ['listen', 'whisper', 'barge'] as const;

describe('supervisor legs never reach another tenant (spec 25, D4 and D5)', () => {
  it("a tenant A supervisor cannot reach a tenant B agent who is on an answered call: 404 and no ESL command, in every mode", async () => {
    const { svc, events$, commands } = harness(TENANT_A);
    events$.next(ev(randomUUID(), { tenantId: TENANT_B, sipUser: agentB.extension!.sipUser, node: NODE_B }));
    for (const mode of MODES) {
      await expect(svc.intervene(TENANT_A, supA.id, agentB.id, mode)).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(commands.listen).not.toHaveBeenCalled();
    expect(commands.whisper).not.toHaveBeenCalled();
    expect(commands.barge).not.toHaveBeenCalled();
  });

  it("a tenant B supervisor cannot reach a tenant A agent either, and the answer is the same as for a missing user", async () => {
    const { svc, events$, commands } = harness(TENANT_B);
    events$.next(ev(randomUUID(), { tenantId: TENANT_A, sipUser: agentA.extension!.sipUser, node: NODE_A }));
    const otherTenant = await svc.intervene(TENANT_B, supA.id, agentA.id, 'barge').catch((e: unknown) => e);
    const missing = await svc.intervene(TENANT_B, supA.id, randomUUID(), 'barge').catch((e: unknown) => e);
    expect(otherTenant).toBeInstanceOf(NotFoundException);
    expect(missing).toBeInstanceOf(NotFoundException);
    expect((otherTenant as NotFoundException).getResponse()).toEqual((missing as NotFoundException).getResponse());
    expect(commands.barge).not.toHaveBeenCalled();
  });

  it('when a tenant B leg carries the same SIP User string as a tenant A agent, the command targets the tenant A leg only', async () => {
    const { svc, events$, commands } = harness(TENANT_A);
    const ownLeg = randomUUID();
    const foreignLeg = randomUUID();
    events$.next(ev(ownLeg, { tenantId: TENANT_A, sipUser: agentA.extension!.sipUser, node: NODE_A }));
    // Later and on another node: "most recent answer wins" would pick this one if the registry were not tenant-bound.
    events$.next(ev(foreignLeg, { tenantId: TENANT_B, sipUser: agentA.extension!.sipUser, node: NODE_B }));

    await svc.intervene(TENANT_A, supA.id, agentA.id, 'listen');

    expect(commands.listen).toHaveBeenCalledTimes(1);
    expect(commands.listen).toHaveBeenCalledWith(NODE_A, { tenantSlug: 'devtest', sipUser: 'devtest-1100', targetUuid: ownLeg });
    expect(JSON.stringify(commands.listen.mock.calls)).not.toContain(foreignLeg);
  });

  it('a tenant A agent whose only answered leg belongs to tenant B is refused as not on call (409), never bridged', async () => {
    const { svc, events$, commands } = harness(TENANT_A);
    events$.next(ev(randomUUID(), { tenantId: TENANT_B, sipUser: agentA.extension!.sipUser, node: NODE_B }));
    const err = await svc.intervene(TENANT_A, supA.id, agentA.id, 'whisper').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toEqual({ error: 'agent_not_on_call' });
    expect(commands.whisper).not.toHaveBeenCalled();
  });

  it('the positive control: a tenant A supervisor reaches a tenant A agent on the same tenant leg, with the caller\'s own softphone', async () => {
    const { svc, events$, commands } = harness(TENANT_A);
    const leg = randomUUID();
    events$.next(ev(leg, { tenantId: TENANT_A, sipUser: agentA.extension!.sipUser, node: NODE_A }));
    await expect(svc.intervene(TENANT_A, supA.id, agentA.id, 'barge')).resolves.toEqual({ action: 'barge', targetUserId: agentA.id });
    expect(commands.barge).toHaveBeenCalledWith(NODE_A, { tenantSlug: 'devtest', sipUser: 'devtest-1100', targetUuid: leg });
  });
});
