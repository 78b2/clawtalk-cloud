// Boot-time guard (spec 19 §5.4, ADR-0003): the API must never run as a role that can bypass RLS.
// FORCE RLS stops a table owner from reading across tenants, but an owner can still ALTER/DISABLE it,
// and a superuser or BYPASSRLS role skips policies entirely. So refuse to start as any of these.
// Role memberships are refused too: NOINHERIT only stops automatic privilege inheritance, it does not stop
// `SET ROLE` to a granted role (e.g. azid_owner, or a superuser/BYPASSRLS role). The runtime role must be a member of nothing.

interface RawQueryClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

interface RoleRow {
  rolname: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  owned_tables: number;
  member_of: string[] | null;
}

/** The connected role is unsafe for runtime use. The message names the role and the reasons, never credentials. */
export class UnsafeDatabaseRoleError extends Error {
  constructor(
    readonly role: string,
    readonly reasons: readonly string[],
  ) {
    super(`Refusing to start: database role "${role}" is not a safe runtime role (${reasons.join('; ')})`);
    this.name = 'UnsafeDatabaseRoleError';
  }
}

/**
 * Throws `UnsafeDatabaseRoleError` if `current_user` is a superuser, has BYPASSRLS, owns a relation in `public`,
 * or is a member of any role (any row in `pg_auth_members` with `member = current_user`).
 */
export async function assertSafeDatabaseRole(client: RawQueryClient): Promise<void> {
  const rows = await client.$queryRaw<RoleRow[]>`
    SELECT r.rolname::text AS rolname, r.rolsuper, r.rolbypassrls,
           (SELECT count(*)::int
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relowner = r.oid
               AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')) AS owned_tables,
           (SELECT coalesce(array_agg(DISTINCT g.rolname::text ORDER BY g.rolname::text), '{}'::text[])
              FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
             WHERE m.member = r.oid) AS member_of
      FROM pg_roles r
     WHERE r.rolname = current_user`;
  const row = rows[0];
  if (!row) throw new UnsafeDatabaseRoleError('(unknown)', ['current_user not found in pg_roles']);

  const reasons: string[] = [];
  if (row.rolsuper) reasons.push('is a superuser');
  if (row.rolbypassrls) reasons.push('has BYPASSRLS');
  if (Number(row.owned_tables) > 0) reasons.push(`owns ${Number(row.owned_tables)} relation(s) in schema public`);
  const memberOf = row.member_of ?? [];
  if (memberOf.length > 0) {
    reasons.push(`is a member of role(s) ${memberOf.join(', ')} (SET ROLE could escalate; runtime role must have no memberships)`);
  }
  if (reasons.length > 0) throw new UnsafeDatabaseRoleError(row.rolname, reasons);
}
