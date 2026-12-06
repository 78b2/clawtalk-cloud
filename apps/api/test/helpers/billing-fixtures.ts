// Sprint 9 billing seeds: a rate plan, rate rows and CDRs for a tenant, written as the owner inside the tenant context
// (FORCE RLS applies). Test infrastructure only, never imported by src/.
import { randomUUID } from 'node:crypto';
import { asOwner, type PgPool } from './db.js';

export interface PlanOptions {
  currency?: string;
  incrementSec?: number;
  spendCapMinor?: bigint | null;
}

export async function insertPlan(owner: PgPool, tenantId: string, opts: PlanOptions = {}): Promise<void> {
  await asOwner(owner, tenantId, (c) =>
    c.query(
      `INSERT INTO rate_plans (id, tenant_id, name, currency, increment_sec, spend_cap_minor) VALUES ($1, $2, 'Standard', $3, $4, $5)`,
      [
        randomUUID(),
        tenantId,
        opts.currency ?? 'USD',
        opts.incrementSec ?? 1,
        opts.spendCapMinor === undefined || opts.spendCapMinor === null ? null : opts.spendCapMinor.toString(),
      ],
    ),
  );
}

export interface RateSeed {
  direction: 'INBOUND' | 'OUTBOUND';
  prefix: string;
  rateMillicentsPerMin: number;
  effectiveFrom: string;
}

export async function insertRates(owner: PgPool, tenantId: string, rates: RateSeed[]): Promise<void> {
  await asOwner(owner, tenantId, async (c) => {
    const { rows } = await c.query<{ id: string }>(`SELECT id FROM rate_plans WHERE tenant_id = $1`, [tenantId]);
    const planId = rows[0]!.id;
    for (const r of rates) {
      await c.query(
        `INSERT INTO rate_rows (id, tenant_id, plan_id, direction, prefix, rate_millicents_per_min, effective_from)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), tenantId, planId, r.direction, r.prefix, r.rateMillicentsPerMin, r.effectiveFrom],
      );
    }
  });
}

export interface CdrSeed {
  leg: 'A' | 'B';
  /** Set for a SIP User call (outbound A-leg, or the browser leg of an inbound call). */
  sipUser: string | null;
  callerNumber: string | null;
  destinationNumber: string | null;
  startedAt: Date;
  billsec: number;
}

/** Inserts one CDR row (one per leg, as the CDR writer does) and returns its id. */
export async function insertCdr(owner: PgPool, tenantId: string, cdr: CdrSeed): Promise<string> {
  const id = randomUUID();
  const endedAt = new Date(cdr.startedAt.getTime() + cdr.billsec * 1000);
  const answered = cdr.billsec > 0;
  await asOwner(owner, tenantId, (c) =>
    c.query(
      `INSERT INTO cdrs (id, tenant_id, call_id, leg_uuid, leg, fs_node, sip_user, caller_number, destination_number,
                         started_at, answered_at, ended_at, billsec, hangup_cause, disposition)
       VALUES ($1, $2, $3, $4, $5::"CdrLeg", 'fs1', $6, $7, $8, $9, $10, $11, $12, 'NORMAL_CLEARING', $13::"CdrDisposition")`,
      [
        id,
        tenantId,
        randomUUID(),
        randomUUID(),
        cdr.leg,
        cdr.sipUser,
        cdr.callerNumber,
        cdr.destinationNumber,
        cdr.startedAt,
        answered ? cdr.startedAt : null,
        endedAt,
        cdr.billsec,
        answered ? 'ANSWERED' : 'NO_ANSWER',
      ],
    ),
  );
  return id;
}
