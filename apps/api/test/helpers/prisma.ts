// The single seam between the int tests and PrismaService construction.
//
// CONTRACT (QA, Sprint 1): `new PrismaService({ connectionString, max })` builds the PG adapter
// (`new PrismaPg({ connectionString, max })`). DatabaseModule provides it with a factory from ConfigService
// (`connectionString: DATABASE_URL`, `max: 10`). The tests need to pick the pool size (1, 2, 4) and a
// connection string, which a ConfigService-only constructor can't express. If the implementation chooses
// another constructor shape, change ONLY this file (with QA sign-off), not the tests.
import { PrismaService } from '../../src/database/prisma.service.js';
import { TEST_DATABASE_URL } from './env.js';

export type TestPrisma = PrismaService;

type PrismaServiceCtor = new (opts: { connectionString: string; max?: number }) => PrismaService;

export function createPrisma(opts: { max: number; connectionString?: string }): TestPrisma {
  const Ctor = PrismaService as unknown as PrismaServiceCtor;
  return new Ctor({ connectionString: opts.connectionString ?? TEST_DATABASE_URL, max: opts.max });
}

/** `SELECT current_setting('app.current_tenant_id', true), pg_backend_pid()` through any Prisma client/tx. */
export async function sessionInfo(client: {
  $queryRaw: <T = unknown>(q: TemplateStringsArray, ...v: unknown[]) => Promise<T>;
}): Promise<{ tenant: string; pid: number }> {
  const rows = await client.$queryRaw<Array<{ tenant: string | null; pid: number }>>`
    SELECT current_setting('app.current_tenant_id', true) AS tenant, pg_backend_pid() AS pid`;
  const row = rows[0]!;
  return { tenant: row.tenant ?? '', pid: Number(row.pid) };
}
