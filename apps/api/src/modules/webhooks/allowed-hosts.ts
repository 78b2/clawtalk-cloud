import type { Prisma } from '../../generated/prisma/client.js';

/**
 * The tenant's webhook host allow-list (task 6.8 D5). Called inside `withTenant()`, so RLS returns only this tenant's
 * rows. An empty result means every webhook is refused.
 */
export async function readAllowedHosts(tx: Prisma.TransactionClient): Promise<string[]> {
  const rows = await tx.webhookAllowedHost.findMany({ select: { host: true }, orderBy: { host: 'asc' } });
  return rows.map((r) => r.host);
}
