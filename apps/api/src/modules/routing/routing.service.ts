import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  FlowNodeType,
  RingStrategy,
  UserRole,
  type CallFlowDocument,
  type CallFlowRecord,
  type CallRecordingRecord,
  type DidNumberRecord,
  type RingGroupNodeData,
  type RingGroupRecord,
  type VoicemailNodeData,
  type VoicemailRecord,
} from '@azidtalk/shared-types';
import { z } from 'zod';
import { ROLE_RANK } from '../../common/rbac/roles.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { TenantId } from '../../database/tenant-id.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { VerifiedAccessToken } from '../auth/access-token.verifier.js';
import { AuditService } from '../audit/audit.service.js';
import { S3StorageService } from '../storage/s3-storage.service.js';
import { callFlowDocumentSchema } from './flow-validation.js';
import { validateFlowGraph, type FlowIssue } from '@azidtalk/shared-types';

type Tx = Prisma.TransactionClient;

/** Who made a routing change, for the audit trail (spec 39). Taken from the verified token, never from the body. */
export type RoutingActor = Pick<VerifiedAccessToken, 'tenantId' | 'sub'>;

const PAGE = 200;
const name = z.string().trim().min(1).max(120);
const notEmpty = (v: object) => Object.keys(v).length > 0;

const createFlowSchema = z.strictObject({
  name,
  description: z.string().trim().max(500).optional(),
  recordCalls: z.boolean().optional(),
  flowJson: callFlowDocumentSchema,
});
const updateFlowSchema = z
  .strictObject({
    name: name.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    recordCalls: z.boolean().optional(),
    flowJson: callFlowDocumentSchema.optional(),
  })
  .refine(notEmpty);
const updateDidSchema = z
  .strictObject({
    label: z.string().trim().max(120).nullable().optional(),
    callFlowId: z.uuid().nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine(notEmpty);
const groupShape = {
  name,
  strategy: z.enum([RingStrategy.RING_ALL, RingStrategy.ROUND_ROBIN, RingStrategy.LONGEST_IDLE]),
  ringTimeoutSec: z.number().int().min(5).max(300),
  acwSeconds: z.number().int().min(0).max(600),
  slaSeconds: z.number().int().min(5).max(300),
  // 20: each member is one leg of a single dial string.
  memberUserIds: z
    .array(z.uuid())
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length),
};
const createGroupSchema = z.strictObject({
  ...groupShape,
  ringTimeoutSec: groupShape.ringTimeoutSec.default(25),
  acwSeconds: groupShape.acwSeconds.default(15),
  slaSeconds: groupShape.slaSeconds.default(20),
});
const updateGroupSchema = z.strictObject(groupShape).partial().refine(notEmpty);
const markSchema = z.strictObject({ listened: z.boolean() });

/** Save-time rules shared with the designer (`packages/shared-types`): unreachable nodes and loops are refused. */
function assertValidGraph(doc: CallFlowDocument): void {
  const issues: FlowIssue[] = validateFlowGraph(doc);
  if (issues.length > 0) throw new BadRequestException({ error: 'invalid_flow', issues });
}

const notFound = () => new NotFoundException({ error: 'not_found' });
const badRequest = () => new BadRequestException({ error: 'bad_request' });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) throw badRequest();
  return res.data;
}

/** A malformed id and another tenant's id answer the same 404. */
function checkId(id: string): void {
  if (!z.uuid().safeParse(id).success) throw notFound();
}

const groupInclude = {
  members: {
    orderBy: { priority: 'asc' },
    include: {
      user: { select: { firstName: true, lastName: true, extension: { select: { extensionNumber: true, sipUser: true } } } },
    },
  },
} satisfies Prisma.RingGroupInclude;
const didInclude = { callFlow: { select: { name: true } } } satisfies Prisma.DidNumberInclude;

type FlowRow = Prisma.CallFlowGetPayload<object>;
type GroupRow = Prisma.RingGroupGetPayload<{ include: typeof groupInclude }>;
type DidRow = Prisma.DidNumberGetPayload<{ include: typeof didInclude }>;
type VoicemailRow = Prisma.VoicemailGetPayload<object>;

const toFlow = (r: FlowRow): CallFlowRecord => ({
  id: r.id,
  name: r.name,
  description: r.description,
  publishedVersion: r.publishedVersion,
  recordCalls: r.recordCalls,
  flowJson: r.flowJson as unknown as CallFlowDocument,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toDid = (r: DidRow): DidNumberRecord => ({
  id: r.id,
  number: r.number,
  label: r.label,
  callFlowId: r.callFlowId,
  callFlowName: r.callFlow?.name ?? null,
  enabled: r.enabled,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toGroup = (r: GroupRow): RingGroupRecord => ({
  id: r.id,
  name: r.name,
  strategy: r.strategy,
  ringTimeoutSec: r.ringTimeoutSec,
  acwSeconds: r.acwSeconds,
  slaSeconds: r.slaSeconds,
  members: r.members.map((m) => ({
    userId: m.userId,
    firstName: m.user.firstName,
    lastName: m.user.lastName,
    extension: m.user.extension?.extensionNumber ?? null,
    sipUser: m.user.extension?.sipUser ?? null,
    priority: m.priority,
  })),
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toVoicemail = (r: VoicemailRow): VoicemailRecord => ({
  id: r.id,
  callUuid: r.callUuid,
  didNumber: r.didNumber,
  callerNumber: r.callerNumber,
  recipientUserId: r.recipientUserId,
  durationSec: r.durationSec,
  listened: r.listened,
  createdAt: r.createdAt.toISOString(),
});

/** Supervisors see every voicemail of the tenant, Agents only their own. */
const voicemailScope = (user: VerifiedAccessToken) =>
  ROLE_RANK[user.role] >= ROLE_RANK[UserRole.SUPERVISOR] ? {} : { recipientUserId: user.sub };

/** Routing administration. Every query runs in the caller's tenant (`forCurrentTenant`, RLS). */
@Injectable()
export class RoutingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(S3StorageService) private readonly s3: S3StorageService,
  ) {}

  async listFlows(): Promise<CallFlowRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) => tx.callFlow.findMany({ orderBy: { createdAt: 'asc' }, take: PAGE }));
    return rows.map(toFlow);
  }

  async createFlow(tenantId: TenantId, body: unknown): Promise<CallFlowRecord> {
    const { flowJson, ...rest } = parse(createFlowSchema, body);
    assertValidGraph(flowJson);
    return this.prisma.forCurrentTenant(async (tx) => {
      await this.assertReferences(tx, flowJson);
      const flow = toFlow(await tx.callFlow.create({ data: { ...rest, tenantId, flowJson: flowJson } }));
      await tx.callFlowVersion.create({ data: { tenantId, callFlowId: flow.id, version: flow.publishedVersion, name: flow.name, flowJson: flowJson } });
      return flow;
    });
  }

  /** Version history, newest first (task 6.7). */
  async listVersions(id: string): Promise<Array<{ version: number; name: string; createdAt: string; flowJson: CallFlowDocument }>> {
    checkId(id);
    return this.prisma.forCurrentTenant(async (tx) => {
      if (!(await tx.callFlow.findUnique({ where: { id }, select: { id: true } }))) throw notFound();
      const rows = await tx.callFlowVersion.findMany({ where: { callFlowId: id }, orderBy: { version: 'desc' }, take: PAGE });
      return rows.map((r) => ({ version: r.version, name: r.name, createdAt: r.createdAt.toISOString(), flowJson: r.flowJson as unknown as CallFlowDocument }));
    });
  }

  /** Rollback: copies an old version forward as a NEW version, so history is never rewritten. */
  async restoreVersion(actor: RoutingActor, id: string, version: number): Promise<CallFlowRecord> {
    checkId(id);
    if (!Number.isInteger(version) || version < 1) throw badRequest();
    return this.prisma.forCurrentTenant(async (tx) => {
      const old = await tx.callFlowVersion.findUnique({ where: { callFlowId_version: { callFlowId: id, version } } });
      if (!old) throw notFound();
      const flowJson = old.flowJson as unknown as CallFlowDocument;
      assertValidGraph(flowJson);
      await this.assertReferences(tx, flowJson);
      const flow = toFlow(await tx.callFlow.update({ where: { id }, data: { flowJson: old.flowJson as Prisma.InputJsonObject, publishedVersion: { increment: 1 } } }));
      await tx.callFlowVersion.create({ data: { tenantId: old.tenantId, callFlowId: id, version: flow.publishedVersion, name: flow.name, flowJson: old.flowJson as Prisma.InputJsonObject } });
      await AuditService.record(tx, { tenantId: actor.tenantId, actorUserId: actor.sub, action: 'FLOW_RESTORED', targetType: 'call_flow', targetId: id });
      return flow;
    });
  }

  async updateFlow(actor: RoutingActor, id: string, body: unknown): Promise<CallFlowRecord> {
    checkId(id);
    const { flowJson, ...rest } = parse(updateFlowSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      const current = await tx.callFlow.findUnique({ where: { id }, select: { tenantId: true } });
      if (!current) throw notFound();
      if (flowJson) {
        assertValidGraph(flowJson);
        await this.assertReferences(tx, flowJson);
      }
      const flow = flowJson ? { flowJson: flowJson as Prisma.InputJsonObject, publishedVersion: { increment: 1 } } : {};
      const saved = toFlow(await tx.callFlow.update({ where: { id }, data: { ...rest, ...flow } }));
      if (flowJson) {
        await tx.callFlowVersion.create({ data: { tenantId: current.tenantId, callFlowId: id, version: saved.publishedVersion, name: saved.name, flowJson: flowJson } });
      }
      await AuditService.record(tx, { tenantId: actor.tenantId, actorUserId: actor.sub, action: 'FLOW_SAVED', targetType: 'call_flow', targetId: id });
      return saved;
    });
  }

  async deleteFlow(id: string): Promise<void> {
    checkId(id);
    await this.prisma.forCurrentTenant(async (tx) => {
      // A number must never silently lose its routing.
      if ((await tx.didNumber.count({ where: { callFlowId: id } })) > 0) throw new ConflictException({ error: 'flow_in_use' });
      if ((await tx.callFlow.deleteMany({ where: { id } })).count === 0) throw notFound();
    });
  }

  async listDids(): Promise<DidNumberRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) =>
      tx.didNumber.findMany({ orderBy: { number: 'asc' }, take: PAGE, include: didInclude }),
    );
    return rows.map(toDid);
  }

  async updateDid(actor: RoutingActor, id: string, body: unknown): Promise<DidNumberRecord> {
    checkId(id);
    const patch = parse(updateDidSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      if (!(await tx.didNumber.findUnique({ where: { id }, select: { id: true } }))) throw notFound();
      // RLS hides other tenants' flows, so a foreign id fails here as well as at the composite FK.
      if (patch.callFlowId && !(await tx.callFlow.findUnique({ where: { id: patch.callFlowId }, select: { id: true } }))) {
        throw badRequest();
      }
      const updated = toDid(await tx.didNumber.update({ where: { id }, data: patch, include: didInclude }));
      await AuditService.record(tx, { tenantId: actor.tenantId, actorUserId: actor.sub, action: 'DID_UPDATED', targetType: 'did_number', targetId: id });
      return updated;
    });
  }

  async listGroups(): Promise<RingGroupRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) =>
      tx.ringGroup.findMany({ orderBy: { createdAt: 'asc' }, take: PAGE, include: groupInclude }),
    );
    return rows.map(toGroup);
  }

  async createGroup(tenantId: TenantId, body: unknown): Promise<RingGroupRecord> {
    const { memberUserIds, ...data } = parse(createGroupSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      const { id } = await tx.ringGroup.create({ data: { ...data, tenantId }, select: { id: true } });
      await this.setMembers(tx, tenantId, id, memberUserIds);
      return toGroup(await tx.ringGroup.findUniqueOrThrow({ where: { id }, include: groupInclude }));
    });
  }

  async updateGroup(tenantId: TenantId, id: string, body: unknown): Promise<RingGroupRecord> {
    checkId(id);
    const { memberUserIds, ...data } = parse(updateGroupSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      if ((await tx.ringGroup.updateMany({ where: { id }, data })).count === 0) throw notFound();
      if (memberUserIds) await this.setMembers(tx, tenantId, id, memberUserIds);
      return toGroup(await tx.ringGroup.findUniqueOrThrow({ where: { id }, include: groupInclude }));
    });
  }

  async deleteGroup(id: string): Promise<void> {
    checkId(id);
    await this.prisma.forCurrentTenant(async (tx) => {
      const flows = await tx.callFlow.findMany({ select: { flowJson: true } });
      const used = flows.some((f) =>
        (f.flowJson as unknown as CallFlowDocument).nodes.some(
          (n) => n.type === FlowNodeType.RING_GROUP && (n.data as RingGroupNodeData).ringGroupId === id,
        ),
      );
      if (used) throw new ConflictException({ error: 'group_in_use' });
      if ((await tx.ringGroup.deleteMany({ where: { id } })).count === 0) throw notFound();
    });
  }

  async listVoicemails(user: VerifiedAccessToken): Promise<VoicemailRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) =>
      tx.voicemail.findMany({ where: voicemailScope(user), orderBy: { createdAt: 'desc' }, take: PAGE }),
    );
    return rows.map(toVoicemail);
  }

  async markVoicemail(user: VerifiedAccessToken, id: string, body: unknown): Promise<VoicemailRecord> {
    checkId(id);
    const { listened } = parse(markSchema, body);
    return this.prisma.forCurrentTenant(async (tx) => {
      const res = await tx.voicemail.updateMany({ where: { id, ...voicemailScope(user) }, data: { listened } });
      if (res.count === 0) throw notFound();
      return toVoicemail(await tx.voicemail.findUniqueOrThrow({ where: { id } }));
    });
  }

  async voicemailAudio(user: VerifiedAccessToken, id: string): Promise<Buffer> {
    checkId(id);
    const row = await this.prisma.forCurrentTenant((tx) =>
      tx.voicemail.findFirst({ where: { id, ...voicemailScope(user) }, select: { s3Bucket: true, s3Key: true } }),
    );
    return this.fetchAudio(row);
  }

  async listRecordings(): Promise<CallRecordingRecord[]> {
    const rows = await this.prisma.forCurrentTenant((tx) =>
      tx.callRecording.findMany({ orderBy: { createdAt: 'desc' }, take: PAGE }),
    );
    return rows.map((r) => ({
      id: r.id,
      callUuid: r.callUuid,
      callerNumber: r.callerNumber,
      destinationNumber: r.destinationNumber,
      sizeBytes: r.sizeBytes,
      durationSec: r.durationSec,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async recordingAudio(id: string): Promise<Buffer> {
    checkId(id);
    const row = await this.prisma.forCurrentTenant((tx) =>
      tx.callRecording.findUnique({ where: { id }, select: { s3Bucket: true, s3Key: true } }),
    );
    return this.fetchAudio(row);
  }

  private async fetchAudio(row: { s3Bucket: string; s3Key: string } | null): Promise<Buffer> {
    const obj = row ? await this.s3.getObject({ bucket: row.s3Bucket, key: row.s3Key }) : null;
    if (!obj) throw notFound();
    return obj.body;
  }

  private async setMembers(tx: Tx, tenantId: TenantId, ringGroupId: string, ids: readonly string[]): Promise<void> {
    const found = await tx.user.count({ where: { id: { in: [...ids] } } });
    if (found !== ids.length) throw badRequest();
    await tx.ringGroupMember.deleteMany({ where: { ringGroupId } });
    await tx.ringGroupMember.createMany({ data: ids.map((userId, priority) => ({ tenantId, ringGroupId, userId, priority })) });
  }

  /** Flow JSON has no foreign keys, so every id in it is checked through RLS against the caller's tenant. */
  private async assertReferences(tx: Tx, doc: CallFlowDocument): Promise<void> {
    const groups = new Set<string>();
    const users = new Set<string>();
    for (const n of doc.nodes) {
      if (n.type === FlowNodeType.RING_GROUP) groups.add((n.data as RingGroupNodeData).ringGroupId);
      if (n.type === FlowNodeType.VOICEMAIL) {
        const id = (n.data as VoicemailNodeData).recipientUserId;
        if (id) users.add(id);
      }
    }
    const okGroups = (await tx.ringGroup.count({ where: { id: { in: [...groups] } } })) === groups.size;
    const okUsers = (await tx.user.count({ where: { id: { in: [...users] } } })) === users.size;
    if (!okGroups || !okUsers) throw badRequest();
  }
}
