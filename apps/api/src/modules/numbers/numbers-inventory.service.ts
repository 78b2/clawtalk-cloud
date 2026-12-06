import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SubscriptionService } from '../billing/subscription.service.js';
import type { DidNumberRecord, InventoryNumber, NumberPreviewResponse, OwnedCarrierNumber } from '@azidtalk/shared-types';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ConfirmationInvalidError, ConfirmationRequiredError, ConfirmationTokens } from './confirmation-tokens.js';
import {
  NUMBER_E164_RE,
  NumberNotOwnedError,
  NumberProviderUnavailableError,
  NumberProviderUnconfiguredError,
  NumberUnavailableError,
  type NumberProvider,
} from './number-provider.port.js';
import { NUMBER_PROVIDER } from './numbers.constants.js';

type Tx = Prisma.TransactionClient;
type AuditAction = 'ASSIGN' | 'RELEASE';

const e164 = z.string().regex(NUMBER_E164_RE);
const previewSchema = z.strictObject({ numberE164: e164 });
const orderSchema = z.object({ numberE164: e164, confirmationToken: z.unknown().optional() });
const importSchema = z.strictObject({
  numberE164: e164,
  label: z.string().trim().max(120).optional(),
});
const searchSchema = z
  .strictObject({
    countryCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/)
      .transform((s) => s.toUpperCase()),
    areaCode: z
      .string()
      .trim()
      .regex(/^[0-9]{1,6}$/)
      .optional(),
    prefix: z
      .string()
      .trim()
      .regex(/^[0-9]{1,15}$/)
      .optional(),
    region: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/)
      .transform((s) => s.toUpperCase())
      .optional(),
    numberType: z.enum(['LOCAL', 'TOLL_FREE']).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .refine((q) => !(q.areaCode !== undefined && q.prefix !== undefined), { message: 'areaCode and prefix are exclusive' });

const didInclude = { callFlow: { select: { name: true } } } satisfies Prisma.DidNumberInclude;
type DidRow = Prisma.DidNumberGetPayload<{ include: typeof didInclude }>;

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

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  return e.code === 'P2002' || e.code === '23505' || e.meta?.driverAdapterError?.cause?.originalCode === '23505';
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) throw new BadRequestException({ error: 'bad_request' });
  return res.data;
}

/** A malformed id and another tenant's id answer the same 404 (RLS hides the other tenant's row). */
function checkId(id: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new NotFoundException({ error: 'not_found' });
  }
}

/**
 * Number shop (Sprint 9): search the carrier inventory, preview a price with a single-use confirmation token, order a
 * number for the caller's tenant, and release a number that no call flow or campaign uses.
 *
 * - The purchase is reachable only through `order`, which consumes a fresh token bound to the tenant and the number
 *   before anything else runs.
 * - `order` writes the assignment row (the global unique index on `did_numbers.number` is the duplicate guard) and the
 *   audit row in one transaction, and buys the number inside that transaction. If the purchase or a later step fails,
 *   the assignment rolls back. If a step fails after the purchase, the number is released at the carrier.
 * - Every carrier call goes through the port. Nothing here talks to a carrier directly.
 */
@Injectable()
export class NumbersInventoryService {
  private readonly logger = new Logger(NumbersInventoryService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NUMBER_PROVIDER) private readonly provider: NumberProvider,
    @Inject(ConfirmationTokens) private readonly tokens: ConfirmationTokens,
    @Inject(SubscriptionService) private readonly subscriptions: SubscriptionService,
  ) {}

  async search(query: unknown): Promise<InventoryNumber[]> {
    const q = parse(searchSchema, query);
    return this.carrier(() =>
      this.provider.search({
        countryCode: q.countryCode,
        areaCode: q.areaCode,
        prefix: q.prefix,
        ...(q.region !== undefined ? { region: q.region } : {}),
        ...(q.numberType !== undefined ? { numberType: q.numberType } : {}),
        limit: q.limit,
      }),
    );
  }

  async listOwned(): Promise<OwnedCarrierNumber[]> {
    const owned = await this.carrier(() => this.provider.listOwned());
    const mine = await this.prisma.forCurrentTenant((tx) => tx.didNumber.findMany({ select: { id: true, number: true } }));
    const byNum = new Map(mine.map((r) => [r.number, r.id]));
    return owned.map((o) => {
      const didId = byNum.get(o.numberE164) ?? null;
      return {
        numberE164: o.numberE164,
        countryCode: o.countryCode,
        status: didId ? 'ASSIGNED_HERE' : 'AVAILABLE_TO_IMPORT',
        didId,
      };
    });
  }

  async importOwned(tenantId: string, actorUserId: string, body: unknown): Promise<DidNumberRecord> {
    const parsed = parse(importSchema, body);
    const owned = await this.carrier(() => this.provider.listOwned());
    if (!owned.some((o) => o.numberE164 === parsed.numberE164)) {
      throw new NotFoundException({ error: 'number_not_owned' });
    }
    try {
      const row = await this.prisma.forCurrentTenant(async (tx) => {
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } });
        await this.subscriptions.assertNumberAvailable(tx);
        const created = await tx.didNumber.create({
          data: {
            tenantId,
            tenantSlug: tenant.slug,
            number: parsed.numberE164,
            ...(parsed.label ? { label: parsed.label } : {}),
            enabled: true,
          },
          include: didInclude,
        });
        await this.audit(tx, tenantId, 'ASSIGN', parsed.numberE164, actorUserId);
        await AuditService.record(tx, { tenantId, actorUserId, action: 'DID_IMPORTED', targetType: 'did_number', targetId: created.id });
        return created;
      });
      await this.provider.bindToTrunk?.(parsed.numberE164).catch(() => undefined);
      return toDid(row);
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException({ error: 'number_taken' });
      throw err;
    }
  }

  async preview(tenantId: string, body: unknown): Promise<NumberPreviewResponse> {
    const { numberE164 } = parse(previewSchema, body);
    const quote = await this.carrier(() => this.provider.quote(numberE164));
    if (!quote) throw new NotFoundException({ error: 'number_not_available' });
    const issued = await this.tokens.issue(tenantId, numberE164);
    return {
      numberE164,
      monthlyPrice: quote.monthlyPrice,
      setupPrice: quote.setupPrice,
      confirmationToken: issued.token,
      expiresAt: issued.expiresAt,
    };
  }

  async order(tenantId: string, actorUserId: string, body: unknown): Promise<DidNumberRecord> {
    const parsed = parse(orderSchema, body);
    const number = parsed.numberE164;

    // The gate comes first. Without a fresh, unused token for this tenant and this number, nothing else runs.
    try {
      await this.tokens.consume(parsed.confirmationToken, tenantId, number);
    } catch (err) {
      if (err instanceof ConfirmationRequiredError) throw new ForbiddenException({ error: 'confirmation_required' });
      if (err instanceof ConfirmationInvalidError) throw new ForbiddenException({ error: 'confirmation_invalid' });
      throw err;
    }

    const state = { purchased: false };
    try {
      return await this.prisma.forCurrentTenant(async (tx) => {
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } });
        await this.subscriptions.assertNumberAvailable(tx);
        // Insert first: a number another tenant already has fails on the unique index, before any carrier call.
        const row = await tx.didNumber.create({
          data: { tenantId, tenantSlug: tenant.slug, number, enabled: true },
          include: didInclude,
        });
        try {
          await this.provider.order(number);
        } catch (err) {
          if (err instanceof NumberUnavailableError) throw new ConflictException({ error: 'number_unavailable' });
          throw this.carrierError(err);
        }
        state.purchased = true;
        await this.audit(tx, tenantId, 'ASSIGN', number, actorUserId);
        await AuditService.record(tx, { tenantId, actorUserId, action: 'DID_ORDERED', targetType: 'did_number', targetId: row.id });
        return toDid(row);
      });
    } catch (err) {
      if (state.purchased) await this.releaseAfterFailedOrder(number);
      if (isUniqueViolation(err)) throw new ConflictException({ error: 'number_taken' });
      throw err;
    }
  }

  async release(tenantId: string, actorUserId: string, id: string): Promise<void> {
    checkId(id);
    await this.prisma.forCurrentTenant(async (tx) => {
      const row = await tx.didNumber.findUnique({ where: { id }, select: { id: true, number: true, callFlowId: true } });
      if (!row) throw new NotFoundException({ error: 'not_found' });
      // A number must never lose its routing or its caller ID silently.
      if (row.callFlowId !== null) throw new ConflictException({ error: 'number_in_use' });
      const campaigns = await tx.$queryRaw<
        Array<{ n: number }>
      >`SELECT count(*)::int AS n FROM campaigns WHERE caller_did_id = ${id}::uuid`;
      if ((campaigns[0]?.n ?? 0) > 0) throw new ConflictException({ error: 'number_in_use' });

      const { count } = await tx.didNumber.deleteMany({ where: { id } });
      if (count === 0) throw new NotFoundException({ error: 'not_found' });
      try {
        await this.provider.release(row.number);
      } catch (err) {
        // The carrier does not own it, so the assignment is all that is left to clear. Treated as released.
        if (!(err instanceof NumberNotOwnedError)) throw this.carrierError(err);
      }
      await this.audit(tx, tenantId, 'RELEASE', row.number, actorUserId);
      await AuditService.record(tx, { tenantId, actorUserId, action: 'DID_RELEASED', targetType: 'did_number', targetId: row.id });
    });
  }

  private async audit(tx: Tx, tenantId: string, action: AuditAction, number: string, actorUserId: string): Promise<void> {
    await tx.$executeRaw`INSERT INTO number_assignment_audit (tenant_id, action, number, actor_user_id) VALUES (${tenantId}::uuid, ${action}, ${number}, ${actorUserId}::uuid)`;
  }

  private async releaseAfterFailedOrder(number: string): Promise<void> {
    try {
      await this.provider.release(number);
    } catch {
      // Logged by number only. The owned-but-unassigned number needs a manual reconciliation at the carrier.
      this.logger.error(`carrier release after a failed order did not complete for ${number}: reconcile at the carrier`);
    }
  }

  /** Maps a port error to the HTTP answer. Provider details never reach the client. */
  private carrierError(err: unknown): HttpException {
    if (err instanceof NumberProviderUnconfiguredError) {
      return new ServiceUnavailableException({ error: 'numbers_provider_unconfigured' });
    }
    if (err instanceof NumberUnavailableError) return new ConflictException({ error: 'number_unavailable' });
    if (err instanceof NumberProviderUnavailableError) return new ServiceUnavailableException({ error: 'provider_unavailable' });
    return new ServiceUnavailableException({ error: 'provider_unavailable' });
  }

  private async carrier<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw this.carrierError(err);
    }
  }
}
