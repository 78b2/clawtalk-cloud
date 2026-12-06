'use client';

// `/team` (Sprint 4 task 4.8 presence + task 4.10 User & Extension Admin CRUD + Roles & Permissions matrix).
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Image from 'next/image';
import { UserRole, type TenantUserRecord, type UserStatus } from '@azidtalk/shared-types';
import { Mail, PhoneCall, Search, Shield, ShieldCheck, UserCheck, UserPlus } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const inputClass =
  'h-9 w-full rounded-lg border border-input bg-muted/25 px-3 text-sm transition focus:border-primary focus:bg-card focus:outline-none focus:ring-2 focus:ring-ring/30';

const ADMIN_ROLES = new Set<UserRole>([UserRole.ADMIN, UserRole.SUPER_ADMIN]);

const ROLE_BADGE: Readonly<Record<UserRole, string>> = {
  SUPER_ADMIN: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  ADMIN: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  SUPERVISOR: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  AGENT: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
};

const STATUS_BADGE: Readonly<Record<UserStatus, string>> = {
  ACTIVE: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  INVITED: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  SUSPENDED: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
};

interface PermissionRow {
  readonly capability: string;
  readonly agent: boolean;
  readonly supervisor: boolean;
  readonly admin: boolean;
  readonly superAdmin: boolean;
}

const ROLE_MATRIX: readonly PermissionRow[] = [
  { capability: 'Softphone (WebRTC calls, Hold, DTMF, Transfer)', agent: true, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Agent status & availability sync', agent: true, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Call History (own legs; team-wide for Supervisor+)', agent: true, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Voicemail inbox', agent: true, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Call Recordings archive & playback', agent: false, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Live Wallboard & Queue metrics', agent: false, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Call Flows & Routing (read / edit)', agent: false, supervisor: true, admin: true, superAdmin: true },
  { capability: 'Users, Roles & Extensions CRUD', agent: false, supervisor: false, admin: true, superAdmin: true },
  { capability: 'Assign SUPER_ADMIN role', agent: false, supervisor: false, admin: false, superAdmin: true },
];

export default function TeamPage() {
  const { user } = useAuth();
  const { apiClient, teamPresence } = useSoftphone();
  const isAdmin = ADMIN_ROLES.has(user.role);

  const [users, setUsers] = useState<readonly TenantUserRecord[]>([]);
  // Starts true: the table says "Loading users…" until the first list answers, never "No matching users." too early.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filter controls
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<'ALL' | UserRole>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | UserStatus>('ALL');

  // Invite form state
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [role, setRole] = useState<UserRole>(UserRole.AGENT);
  const [extensionNumber, setExtensionNumber] = useState('');
  const [password, setPassword] = useState('');
  const [inviting, setInviting] = useState(false);

  // Inline edit state + CloudTalk-style right inspector selection
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [editing, setEditing] = useState<TenantUserRecord | null>(null);
  const [editFirst, setEditFirst] = useState('');
  const [editLast, setEditLast] = useState('');
  const [editExt, setEditExt] = useState('');
  const [editExtEnabled, setEditExtEnabled] = useState(true);
  const [editRole, setEditRole] = useState<UserRole>(UserRole.AGENT);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError(null);
    try {
      setUsers(await apiClient.listUsers());
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setLoading(false);
    }
  }, [apiClient, isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    void apiClient
      .listUsers()
      .then((list) => {
        if (!cancelled) setUsers(list);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeApiError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, isAdmin]);

  const roleCounts = useMemo(() => {
    const source = isAdmin ? users : teamPresence;
    const count = (r: UserRole) => source.filter((m) => m.role === r).length;
    return {
      total: source.length,
      agents: count(UserRole.AGENT),
      supervisors: count(UserRole.SUPERVISOR),
      admins: count(UserRole.ADMIN) + count(UserRole.SUPER_ADMIN),
      withExtension: isAdmin
        ? users.filter((u) => u.extension?.enabled).length
        : teamPresence.filter((p) => p.extension !== null).length,
    };
  }, [isAdmin, teamPresence, users]);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((row) => {
      if (roleFilter !== 'ALL' && row.role !== roleFilter) return false;
      if (statusFilter !== 'ALL' && row.status !== statusFilter) return false;
      if (!q) return true;
      const full = `${row.firstName} ${row.lastName}`.toLowerCase();
      return (
        full.includes(q) ||
        row.email.toLowerCase().includes(q) ||
        (row.extension?.extensionNumber ?? '').toLowerCase().includes(q)
      );
    });
  }, [roleFilter, search, statusFilter, users]);

  const selectedUser = useMemo(
    () => filteredUsers.find((u) => u.id === selectedUserId) ?? filteredUsers[0] ?? null,
    [filteredUsers, selectedUserId],
  );

  function startEdit(row: TenantUserRecord) {
    setEditing(row);
    setEditFirst(row.firstName);
    setEditLast(row.lastName);
    setEditExt(row.extension?.extensionNumber ?? '');
    setEditExtEnabled(row.extension?.enabled ?? true);
    setEditRole(row.role);
  }

  async function onInvite(e: FormEvent) {
    e.preventDefault();
    setInviting(true);
    setError(null);
    setNotice(null);
    try {
      await apiClient.inviteUser({
        email: email.trim(),
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        role,
        ...(extensionNumber.trim() ? { extensionNumber: extensionNumber.trim() } : {}),
        ...(password ? { password } : {}),
      });
      // L9 constant neutral confirmation regardless of whether email already exists anywhere.
      setNotice('Invitation accepted.');
      setEmail('');
      setFirstName('');
      setLastName('');
      setExtensionNumber('');
      setPassword('');
      await loadUsers();
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setInviting(false);
    }
  }

  async function toggleStatus(target: TenantUserRecord) {
    setError(null);
    try {
      const next = target.status === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED';
      await apiClient.updateUser(target.id, { status: next });
      await loadUsers();
    } catch (err) {
      setError(describeApiError(err));
    }
  }

  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setError(null);
    try {
      const trimmedExt = editExt.trim();
      await apiClient.updateUser(editing.id, {
        firstName: editFirst.trim(),
        lastName: editLast.trim(),
        role: editRole,
        extensionNumber: trimmedExt ? trimmedExt : null,
        ...(trimmedExt ? { extensionEnabled: editExtEnabled } : {}),
      });
      setEditing(null);
      await loadUsers();
    } catch (err) {
      setError(describeApiError(err));
    }
  }

  return (
    <section className="space-y-6">
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="flex items-center gap-3">
          {isAdmin ? (
            <Image
              src="/brand/azidtalk-admin-logo.jpg"
              alt="AzidTalk Admin"
              width={44}
              height={44}
              unoptimized
              className="size-11 shrink-0 rounded-full object-cover ring-2 ring-amber-400/60 shadow-sm"
            />
          ) : (
            <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <ShieldCheck className="size-5" aria-hidden="true" />
            </span>
          )}
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Team, Users & Roles</h1>
            <p className="text-xs text-muted-foreground">
              Live agent availability, role-based access permissions, and tenant user / extension management.
            </p>
          </div>
        </div>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${ROLE_BADGE[user.role]}`}>
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          Your role: {user.role}
        </span>
      </header>

      {/* Role & Extension Summary Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="team-summary-cards">
        <div className="surface-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Members</p>
          <p className="mt-1.5 text-2xl font-bold tabular-nums">{roleCounts.total}</p>
        </div>
        <div className="surface-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Agents</p>
          <p className="mt-1.5 text-2xl font-bold tabular-nums">{roleCounts.agents}</p>
        </div>
        <div className="surface-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Supervisors</p>
          <p className="mt-1.5 text-2xl font-bold tabular-nums">{roleCounts.supervisors}</p>
        </div>
        <div className="surface-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Admins</p>
          <p className="mt-1.5 text-2xl font-bold tabular-nums">{roleCounts.admins}</p>
        </div>
        <div className="surface-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Active Extensions</p>
          <p className="mt-1.5 text-2xl font-bold tabular-nums">{roleCounts.withExtension}</p>
        </div>
      </div>

      {/* Live Presence Roster */}
      <div className="surface-card p-5">
        <h2 className="mb-3 text-sm font-semibold">Live Agent Directory</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {teamPresence.map((m) => (
            <div key={m.userId} className="flex items-center justify-between rounded-xl border border-border bg-muted/25 p-3.5 text-sm">
              <div className="flex items-center gap-2.5">
                {m.role === UserRole.ADMIN || m.role === UserRole.SUPER_ADMIN ? (
                  <Image
                    src="/brand/azidtalk-admin-logo.jpg"
                    alt="Admin"
                    width={32}
                    height={32}
                    unoptimized
                    className="size-8 shrink-0 rounded-full object-cover ring-1 ring-amber-400/60"
                  />
                ) : (
                  <span className="flex size-8 items-center justify-center rounded-full bg-secondary text-xs font-bold">
                    {`${m.firstName[0] ?? ''}${m.lastName[0] ?? ''}`.toUpperCase()}
                  </span>
                )}
                <div>
                  <p className="font-semibold">
                    {m.firstName} {m.lastName}
                  </p>
                  <p className="font-mono text-xs text-muted-foreground">
                    {m.extension ? `Ext ${m.extension} · ${m.role}` : m.role}
                  </p>
                </div>
              </div>
              <span className="rounded-full bg-background px-2.5 py-0.5 text-xs font-semibold shadow-2xs">
                {m.onCall ? 'IN CALL' : m.status}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Roles & Permissions Matrix */}
      <div className="surface-card overflow-x-auto" data-testid="roles-matrix">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold">Roles & Permissions Matrix</h2>
            <p className="text-xs text-muted-foreground">Capabilities granted by workspace role</p>
          </div>
          <span className="rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-semibold text-accent-foreground">RBAC Enforced</span>
        </div>
        <table className="w-full text-left text-xs">
          <thead className="border-b border-border bg-muted/40 uppercase text-muted-foreground">
            <tr>
              <th className="px-4 py-2.5">Capability</th>
              <th className="px-3 py-2.5 text-center">AGENT</th>
              <th className="px-3 py-2.5 text-center">SUPERVISOR</th>
              <th className="px-3 py-2.5 text-center">ADMIN</th>
              <th className="px-3 py-2.5 text-center">SUPER_ADMIN</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {ROLE_MATRIX.map((r) => (
              <tr key={r.capability}>
                <td className="px-4 py-2 font-medium">{r.capability}</td>
                <td className="px-3 py-2 text-center">{r.agent ? '✓' : '—'}</td>
                <td className="px-3 py-2 text-center">{r.supervisor ? '✓' : '—'}</td>
                <td className="px-3 py-2 text-center">{r.admin ? '✓' : '—'}</td>
                <td className="px-3 py-2 text-center">{r.superAdmin ? '✓' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {!isAdmin ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
          <Shield className="size-4" aria-hidden="true" />
          <span>User and extension management requires the ADMIN role.</span>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Invite / Create User Form (4.10) */}
          <form onSubmit={(e) => void onInvite(e)} className="surface-card space-y-4 p-5">
            <div className="flex items-center justify-between border-b border-border pb-3">
              <div className="flex items-center gap-2">
                <span className="flex size-8 items-center justify-center rounded-lg bg-accent text-accent-foreground">
                  <UserPlus className="size-4" aria-hidden="true" />
                </span>
                <div>
                  <h2 className="text-sm font-semibold">Invite Team Member</h2>
                  <p className="text-xs text-muted-foreground">Create user account, role assignment, and optional WebRTC extension</p>
                </div>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label htmlFor="invite-email" className="mb-1 block text-xs font-medium">
                  Email
                </label>
                <input
                  id="invite-email"
                  data-testid="invite-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="invite-first" className="mb-1 block text-xs font-medium">
                  First name
                </label>
                <input
                  id="invite-first"
                  data-testid="invite-first"
                  required
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="invite-last" className="mb-1 block text-xs font-medium">
                  Last name
                </label>
                <input
                  id="invite-last"
                  data-testid="invite-last"
                  required
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="invite-role" className="mb-1 block text-xs font-medium">
                  Role
                </label>
                <select
                  id="invite-role"
                  data-testid="invite-role"
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className={inputClass}
                >
                  <option value={UserRole.AGENT}>AGENT</option>
                  <option value={UserRole.SUPERVISOR}>SUPERVISOR</option>
                  <option value={UserRole.ADMIN}>ADMIN</option>
                  {user.role === UserRole.SUPER_ADMIN && <option value={UserRole.SUPER_ADMIN}>SUPER_ADMIN</option>}
                </select>
              </div>
              <div>
                <label htmlFor="invite-ext" className="mb-1 block text-xs font-medium">
                  Extension (optional)
                </label>
                <input
                  id="invite-ext"
                  data-testid="invite-ext"
                  placeholder="e.g. 1003"
                  value={extensionNumber}
                  onChange={(e) => setExtensionNumber(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="invite-password" className="mb-1 block text-xs font-medium">
                  Initial password (optional)
                </label>
                <input
                  id="invite-password"
                  data-testid="invite-password"
                  type="password"
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" data-testid="invite-submit" disabled={inviting}>
                {inviting ? 'Sending…' : 'Send Invite'}
              </Button>
              {notice && (
                <p data-testid="invite-notice" className="text-sm text-emerald-600 dark:text-emerald-400">
                  {notice}
                </p>
              )}
              {error && (
                <p data-testid="admin-error" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
          </form>

          {/* Users Search & Role Filter */}
          <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-card p-3.5 shadow-xs">
            <div className="relative min-w-52 flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden="true" />
              <input
                aria-label="Filter users"
                data-testid="users-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by name, email, or extension…"
                className={`${inputClass} pl-9`}
              />
            </div>
            <select
              aria-label="Filter by role"
              data-testid="users-role-filter"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value as 'ALL' | UserRole)}
              className={`${inputClass} w-40`}
            >
              <option value="ALL">All roles</option>
              <option value={UserRole.AGENT}>AGENT</option>
              <option value={UserRole.SUPERVISOR}>SUPERVISOR</option>
              <option value={UserRole.ADMIN}>ADMIN</option>
              <option value={UserRole.SUPER_ADMIN}>SUPER_ADMIN</option>
            </select>
            <select
              aria-label="Filter by status"
              data-testid="users-status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'ALL' | UserStatus)}
              className={`${inputClass} w-40`}
            >
              <option value="ALL">All statuses</option>
              <option value="ACTIVE">ACTIVE</option>
              <option value="INVITED">INVITED</option>
              <option value="SUSPENDED">SUSPENDED</option>
            </select>
          </div>

          {/* CloudTalk Two-Column Users Table + Right User & Role Profile Inspector */}
          <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
            <div className="surface-card overflow-x-auto">
              <table data-testid="users-table" className="w-full text-left text-sm">
                <thead className="border-b border-border bg-muted/30 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">User</th>
                    <th className="px-4 py-3">Email</th>
                    <th className="px-4 py-3">Role</th>
                    <th className="px-4 py-3">Extension</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {loading && users.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                        Loading users…
                      </td>
                    </tr>
                  ) : filteredUsers.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                        No matching users.
                      </td>
                    </tr>
                  ) : (
                    filteredUsers.map((row) => {
                      const isRowAdmin = row.role === UserRole.ADMIN || row.role === UserRole.SUPER_ADMIN;
                      const isSelected = selectedUser?.id === row.id;
                      return (
                        <tr
                          key={row.id}
                          data-testid={`user-row-${row.email}`}
                          onClick={() => setSelectedUserId(row.id)}
                          className={`cursor-pointer transition-colors hover:bg-muted/35 ${isSelected ? 'bg-accent/55' : ''}`}
                        >
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2.5">
                              {isRowAdmin ? (
                                <Image
                                  src="/brand/azidtalk-admin-logo.jpg"
                                  alt={row.role}
                                  width={30}
                                  height={30}
                                  unoptimized
                                  className="size-7.5 shrink-0 rounded-full object-cover ring-1 ring-amber-400/70"
                                />
                              ) : (
                                <span className="flex size-7.5 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-accent-foreground">
                                  {`${row.firstName[0] ?? ''}${row.lastName[0] ?? ''}`.toUpperCase()}
                                </span>
                              )}
                              <span className="font-semibold">
                                {row.firstName} {row.lastName}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono text-xs text-primary">{row.email}</td>
                          <td className="px-4 py-3 text-xs">
                            <span className={`rounded-full px-2.5 py-0.5 font-semibold ${ROLE_BADGE[row.role]}`}>{row.role}</span>
                          </td>
                          <td className="px-4 py-3 font-mono text-xs">
                            {row.extension ? `${row.extension.extensionNumber}${row.extension.enabled ? '' : ' (disabled)'}` : '—'}
                          </td>
                          <td className="px-4 py-3 text-xs">
                            <span className={`rounded-full px-2.5 py-0.5 font-semibold ${STATUS_BADGE[row.status]}`}>{row.status}</span>
                          </td>
                          <td className="flex gap-2 px-4 py-3" onClick={(e) => e.stopPropagation()}>
                            <Button type="button" size="sm" variant="outline" className="rounded-lg" onClick={() => startEdit(row)}>
                              Edit
                            </Button>
                            {row.id !== user.id && (
                              <Button
                                type="button"
                                size="sm"
                                variant={row.status === 'SUSPENDED' ? 'secondary' : 'destructive'}
                                className="rounded-lg"
                                onClick={() => void toggleStatus(row)}
                              >
                                {row.status === 'SUSPENDED' ? 'Activate' : 'Suspend'}
                              </Button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Right-hand CloudTalk Image 1 User & Role Inspector Card */}
            <aside className="surface-card p-5" data-testid="user-inspector">
              {selectedUser ? (
                <div className="space-y-5">
                  <div className="flex flex-col items-center text-center">
                    {selectedUser.role === UserRole.ADMIN || selectedUser.role === UserRole.SUPER_ADMIN ? (
                      <Image
                        src="/brand/azidtalk-admin-logo.jpg"
                        alt="AzidTalk Admin"
                        width={64}
                        height={64}
                        unoptimized
                        className="size-16 rounded-full object-cover ring-2 ring-amber-400/70 shadow-sm"
                      />
                    ) : (
                      <div className="flex size-16 items-center justify-center rounded-full bg-accent text-lg font-bold text-accent-foreground">
                        {`${selectedUser.firstName[0] ?? ''}${selectedUser.lastName[0] ?? ''}`.toUpperCase()}
                      </div>
                    )}
                    <h3 className="mt-3 text-base font-bold">
                      {selectedUser.firstName} {selectedUser.lastName}
                    </h3>
                    <p className="text-xs text-muted-foreground">{selectedUser.role}</p>
                    <div className="mt-4 grid w-full grid-cols-2 gap-2.5">
                      {selectedUser.id !== user.id ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="rounded-xl"
                          onClick={() => void toggleStatus(selectedUser)}
                        >
                          {selectedUser.status === 'SUSPENDED' ? 'Activate User' : 'Suspend User'}
                        </Button>
                      ) : (
                        <Button type="button" size="sm" variant="secondary" disabled className="rounded-xl">
                          Current User
                        </Button>
                      )}
                      <Button type="button" size="sm" className="rounded-xl" onClick={() => startEdit(selectedUser)}>
                        Edit Profile
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-3 border-t border-border pt-4 text-xs">
                    <div>
                      <p className="font-semibold text-foreground">Extension</p>
                      <p className="mt-1 flex items-center gap-1.5 font-mono text-primary">
                        <PhoneCall className="size-3.5" aria-hidden="true" />
                        {selectedUser.extension
                          ? `Ext ${selectedUser.extension.extensionNumber} (${selectedUser.extension.enabled ? 'Enabled' : 'Disabled'})`
                          : 'No SIP extension assigned'}
                      </p>
                    </div>
                    <div>
                      <p className="font-semibold text-foreground">Email</p>
                      <p className="mt-1 flex items-center gap-1.5 break-all font-mono text-primary">
                        <Mail className="size-3.5 shrink-0" aria-hidden="true" />
                        {selectedUser.email}
                      </p>
                    </div>
                    <div>
                      <p className="font-semibold text-foreground">Access Scopes</p>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        <span className="rounded-full border border-border bg-muted/35 px-2.5 py-0.5 text-[11px] font-medium">Softphone</span>
                        <span className="rounded-full border border-border bg-muted/35 px-2.5 py-0.5 text-[11px] font-medium">CDR History</span>
                        {selectedUser.role !== UserRole.AGENT && (
                          <span className="rounded-full border border-border bg-muted/35 px-2.5 py-0.5 text-[11px] font-medium">Wallboard & Routing</span>
                        )}
                        {(selectedUser.role === UserRole.ADMIN || selectedUser.role === UserRole.SUPER_ADMIN) && (
                          <span className="rounded-full border border-border bg-accent px-2.5 py-0.5 text-[11px] font-semibold text-accent-foreground">
                            Admin Control
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between border-t border-border pt-3">
                      <span className="text-muted-foreground">Account status</span>
                      <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold ${STATUS_BADGE[selectedUser.status]}`}>
                        <UserCheck className="size-3" aria-hidden="true" />
                        {selectedUser.status}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="py-12 text-center text-xs text-muted-foreground">Select a user from the table to inspect role permissions and extension details.</div>
              )}
            </aside>
          </div>

          {editing && (
            <form onSubmit={(e) => void saveEdit(e)} className="grid gap-3 rounded-2xl border border-primary/25 bg-card p-5 shadow-xs sm:grid-cols-2 lg:grid-cols-5">
              <div>
                <label htmlFor="edit-first" className="mb-1 block text-xs font-medium">
                  First name
                </label>
                <input id="edit-first" required value={editFirst} onChange={(e) => setEditFirst(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label htmlFor="edit-last" className="mb-1 block text-xs font-medium">
                  Last name
                </label>
                <input id="edit-last" required value={editLast} onChange={(e) => setEditLast(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label htmlFor="edit-role" className="mb-1 block text-xs font-medium">
                  Role ({editing.email})
                </label>
                <select id="edit-role" value={editRole} onChange={(e) => setEditRole(e.target.value as UserRole)} className={inputClass}>
                  <option value={UserRole.AGENT}>AGENT</option>
                  <option value={UserRole.SUPERVISOR}>SUPERVISOR</option>
                  <option value={UserRole.ADMIN}>ADMIN</option>
                  {user.role === UserRole.SUPER_ADMIN && <option value={UserRole.SUPER_ADMIN}>SUPER_ADMIN</option>}
                </select>
              </div>
              <div>
                <label htmlFor="edit-ext" className="mb-1 block text-xs font-medium">
                  Extension
                </label>
                <input id="edit-ext" value={editExt} onChange={(e) => setEditExt(e.target.value)} placeholder="Empty to clear" className={inputClass} />
                {editExt.trim() && (
                  <label className="mt-1.5 flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={editExtEnabled} onChange={(e) => setEditExtEnabled(e.target.checked)} />
                    Extension enabled
                  </label>
                )}
              </div>
              <div className="flex items-end gap-2">
                <Button type="submit" size="sm" className="rounded-lg">
                  Save
                </Button>
                <Button type="button" size="sm" variant="outline" className="rounded-lg" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
