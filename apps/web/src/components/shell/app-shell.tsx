'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { AgentStatus, UserRole, type AuthUser } from '@azidtalk/shared-types';
import {
  Activity,
  BarChart3,
  GitBranch,
  Hash,
  History,
  LogOut,
  Megaphone,
  MessageSquare,
  Mic,
  MicOff,
  Moon,
  Pause,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneOff,
  Play,
  Plus,
  Receipt,
  ShieldCheck,
  Split,
  Sun,
  Users,
  Voicemail,
  Zap,
  ListChecks,
} from 'lucide-react';
import { Button } from '../ui/button';
import { useOptionalSoftphone } from '../softphone/softphone-context';

type NavIconKind =
  | 'phone'
  | 'calls'
  | 'reports'
  | 'team'
  | 'routing'
  | 'numbers'
  | 'flows'
  | 'automations'
  | 'voicemail'
  | 'wallboard'
  | 'campaigns'
  | 'billing'
  | 'onboarding'
  | 'inbox'
  | 'audit';

type NavItem = {
  href: string;
  label: string;
  group: 'WORKSPACE' | 'COMPANY' | 'OPERATIONS';
  icon: NavIconKind;
  roleBadge?: string;
  /** Shown only to ADMIN and SUPER_ADMIN. The API enforces the same rule; this only hides the link. */
  adminOnly?: boolean;
};

const NAV_ITEMS: readonly NavItem[] = [
  { href: '/phone', label: 'Dialer & Phone', group: 'WORKSPACE', icon: 'phone' },
  { href: '/wallboard', label: 'Dashboard', group: 'WORKSPACE', icon: 'wallboard', roleBadge: 'Sup+' },
  { href: '/calls', label: 'Call History', group: 'WORKSPACE', icon: 'calls' },
  { href: '/reports', label: 'Reports', group: 'WORKSPACE', icon: 'reports', roleBadge: 'Sup+' },
  { href: '/inbox', label: 'Inbox', group: 'WORKSPACE', icon: 'inbox' },
  { href: '/team', label: 'Users & Roles', group: 'COMPANY', icon: 'team' },
  { href: '/routing', label: 'Numbers & Groups', group: 'COMPANY', icon: 'routing', roleBadge: 'Sup+' },
  { href: '/numbers', label: 'Number Shop', group: 'COMPANY', icon: 'numbers', roleBadge: 'Admin', adminOnly: true },
  { href: '/onboarding', label: 'Setup Checklist', group: 'COMPANY', icon: 'onboarding' },
  { href: '/billing', label: 'Billing', group: 'COMPANY', icon: 'billing', roleBadge: 'Admin', adminOnly: true },
  { href: '/audit', label: 'Audit Log', group: 'COMPANY', icon: 'audit', roleBadge: 'Admin', adminOnly: true },
  { href: '/voicemail', label: 'Sounds & Voicemail', group: 'OPERATIONS', icon: 'voicemail' },
  { href: '/flows', label: 'Call Flows', group: 'OPERATIONS', icon: 'flows', roleBadge: 'Sup+' },
  { href: '/automations', label: 'Automations', group: 'OPERATIONS', icon: 'automations', roleBadge: 'Sup+' },
  { href: '/campaigns', label: 'Campaigns', group: 'OPERATIONS', icon: 'campaigns', roleBadge: 'Sup+' },
];

const NAV_GROUPS: readonly NavItem['group'][] = ['WORKSPACE', 'COMPANY', 'OPERATIONS'];

const ROLE_BADGE_CLASS: Readonly<Record<string, string>> = {
  SUPER_ADMIN: 'bg-amber-500/15 text-amber-700 ring-1 ring-amber-500/30 dark:text-amber-300',
  ADMIN: 'bg-blue-600/10 text-blue-700 ring-1 ring-blue-600/25 dark:text-blue-300',
  SUPERVISOR: 'bg-sky-500/15 text-sky-700 ring-1 ring-sky-500/30 dark:text-sky-300',
  AGENT: 'bg-emerald-500/15 text-emerald-700 ring-1 ring-emerald-500/30 dark:text-emerald-300',
};

const STATUS_DOT: Readonly<Record<AgentStatus, string>> = {
  ONLINE: 'bg-emerald-500',
  BUSY: 'bg-rose-500',
  BREAK: 'bg-amber-500',
  WRAP_UP: 'bg-sky-500',
  OFFLINE: 'bg-zinc-400',
};

const STATUS_LABEL: Readonly<Record<AgentStatus, string>> = {
  ONLINE: 'Online',
  BUSY: 'Busy',
  BREAK: 'Break',
  WRAP_UP: 'Wrap-up',
  OFFLINE: 'Offline',
};

export type AppShellProps = {
  children: ReactNode;
  softphone?: ReactNode;
  currentPath?: string;
  user?: AuthUser | null;
  onLogout?: () => void;
};

function NavIcon({ icon }: { icon: NavIconKind }) {
  if (icon === 'inbox') return <MessageSquare className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'calls') return <History className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'reports') return <BarChart3 className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'wallboard') return <Activity className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'voicemail') return <Voicemail className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'billing') return <Receipt className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'onboarding') return <ListChecks className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'flows') return <GitBranch className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'automations') return <Zap className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'campaigns') return <Megaphone className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'routing') return <Split className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'numbers') return <Hash className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'audit') return <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />;
  if (icon === 'team') return <Users className="size-4 shrink-0" aria-hidden="true" />;
  return <Phone className="size-4 shrink-0" aria-hidden="true" />;
}

/** Counts down the wrap-up after a ring-group call (task 5.9). */
function WrapUpTimer({ until, onDone }: { until: string; onDone: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.ceil((Date.parse(until) - now) / 1000));
  return (
    <div
      data-testid="acw-timer"
      className="flex items-center gap-2 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300"
    >
      <span className="tabular-nums">ACW {left}s</span>
      <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

function PersistentSoftphoneDock({ currentPath }: { currentPath: string }) {
  const sp = useOptionalSoftphone();
  const [open, setOpen] = useState(false);
  const [quickDial, setQuickDial] = useState('');
  if (!sp) {
    return (
      <Button variant="outline" size="sm" disabled className="rounded-full">
        <PhoneOff aria-hidden="true" className="size-4" />
        <span>Softphone offline</span>
      </Button>
    );
  }
  const { snap, phoneUnavailable, myStatus, setMyStatus, acwUntil, completeAcw, answer, reject, hangup, setMuted, setHeld, call } = sp;
  const inCall = snap.call === 'calling' || snap.call === 'established';
  const isPhonePage = currentPath === '/phone';

  return (
    <div className="relative flex items-center gap-2">
      {/* Agent Status Selector (4.8) */}
      <label className="sr-only" htmlFor="agent-status-select">
        Agent status
      </label>
      <div className="flex items-center gap-1.5 rounded-full border border-border bg-muted/50 px-3 py-1.5 text-xs">
        <span aria-hidden="true" className={`inline-block size-2 rounded-full ${STATUS_DOT[myStatus]}`} />
        <select
          id="agent-status-select"
          data-testid="agent-status-select"
          aria-label="Agent status"
          value={myStatus}
          onChange={(e) => void setMyStatus(e.target.value as AgentStatus)}
          className="cursor-pointer bg-transparent font-medium outline-none"
        >
          {Object.values(AgentStatus).map((st) => (
            <option key={st} value={st} disabled={st === AgentStatus.WRAP_UP} className="bg-background text-foreground">
              {STATUS_LABEL[st]}
            </option>
          ))}
        </select>
      </div>

      {myStatus === AgentStatus.WRAP_UP && acwUntil && <WrapUpTimer until={acwUntil} onDone={() => void completeAcw()} />}

      {/* Persistent CloudTalk-style Softphone Pill Trigger (4.9) */}
      {phoneUnavailable ? (
        <Button variant="outline" size="sm" disabled data-testid="softphone-dock" className="rounded-full">
          <PhoneOff aria-hidden="true" className="size-4" />
          <span className="hidden sm:inline">No extension</span>
        </Button>
      ) : (
        <Button
          type="button"
          variant={inCall ? 'default' : 'outline'}
          size="sm"
          data-testid="softphone-dock"
          onClick={() => setOpen((v) => !v)}
          className={`gap-1.5 rounded-full ${inCall ? 'bg-emerald-500 text-white hover:bg-emerald-600' : 'border-border bg-card shadow-2xs'}`}
        >
          {inCall ? (
            <PhoneCall aria-hidden="true" className="size-4 animate-pulse" />
          ) : (
            <span className="flex size-5 items-center justify-center rounded-full bg-slate-900 text-white dark:bg-primary">
              <Phone aria-hidden="true" className="size-3" />
            </span>
          )}
          <span className="hidden text-xs font-semibold sm:inline">
            {snap.call === 'established'
              ? `${snap.held ? 'On Hold' : 'Live'}${snap.remoteUri ? ` · ${snap.remoteUri}` : ''}`
              : snap.call === 'calling'
                ? snap.incoming
                  ? `Incoming${snap.remoteUri ? ` · ${snap.remoteUri}` : ''}`
                  : `Calling${snap.remoteUri ? ` · ${snap.remoteUri}` : ''}`
                : snap.registration === 'registered'
                  ? 'Phone'
                  : 'Connecting…'}
          </span>
        </Button>
      )}

      {/* Floating Incoming Call Notification Card (CloudTalk Image 2 style) */}
      {!isPhonePage && snap.incoming && snap.call === 'calling' && (
        <div
          data-testid="dock-incoming-banner"
          className="fixed right-5 bottom-5 z-50 w-80 space-y-3 rounded-2xl border border-border bg-card p-4 shadow-2xl"
        >
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-2 text-xs font-bold text-primary">
              <PhoneIncoming className="size-4 animate-bounce" aria-hidden="true" />
              Incoming call
            </span>
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
              LIVE
            </span>
          </div>
          <div className="rounded-xl bg-muted/40 p-3">
            <p className="text-xs text-muted-foreground">From</p>
            <p className="truncate font-mono text-sm font-semibold">{snap.remoteDisplayName ?? snap.remoteUri ?? 'Unknown caller'}</p>
          </div>
          <div className="flex items-center justify-center gap-4 pt-1">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="dock-reject"
              onClick={() => void reject()}
              className="h-10 flex-1 rounded-full bg-rose-500 hover:bg-rose-600"
            >
              Decline
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="dock-answer"
              onClick={answer}
              className="h-10 flex-1 rounded-full bg-emerald-500 text-white hover:bg-emerald-600"
            >
              Answer
            </Button>
          </div>
        </div>
      )}

      {/* Floating Quick Dialer Popover (CloudTalk Image 3 style) */}
      {open && !phoneUnavailable && (
        <div
          data-testid="softphone-dock-panel"
          className="absolute top-12 right-0 z-50 w-76 space-y-3 rounded-2xl border border-border bg-card p-4 shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-border pb-2.5 text-xs">
            <span className="font-mono font-semibold">{snap.sipUsername ?? 'Not registered'}</span>
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-700 dark:text-emerald-300">
              {snap.held ? 'held' : snap.status}
            </span>
          </div>
          {inCall ? (
            <div className="flex flex-wrap gap-2">
              {snap.incoming && snap.call === 'calling' && (
                <>
                  <Button type="button" size="sm" onClick={answer} className="flex-1 rounded-full bg-emerald-500 text-white hover:bg-emerald-600">
                    Answer
                  </Button>
                  <Button type="button" size="sm" variant="destructive" onClick={() => void reject()} className="flex-1 rounded-full">
                    Reject
                  </Button>
                </>
              )}
              {snap.call === 'established' && (
                <>
                  <Button type="button" size="sm" variant="outline" onClick={() => setMuted(!snap.muted)} className="rounded-full">
                    {snap.muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
                    <span>{snap.muted ? 'Unmute' : 'Mute'}</span>
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => void setHeld(!snap.held)} className="rounded-full">
                    {snap.held ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                    <span>{snap.held ? 'Resume' : 'Hold'}</span>
                  </Button>
                </>
              )}
              <Button type="button" size="sm" variant="destructive" data-testid="dock-hangup" onClick={() => void hangup()} className="rounded-full">
                Hang up
              </Button>
            </div>
          ) : (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (quickDial.trim()) {
                  call(quickDial.trim());
                  setOpen(false);
                }
              }}
            >
              <input
                aria-label="Quick dial number"
                value={quickDial}
                onChange={(e) => setQuickDial(e.target.value)}
                placeholder="Ext, DID, or 9196"
                className="h-9 flex-1 rounded-full border border-input bg-muted/40 px-3.5 font-mono text-xs focus:border-primary focus:outline-none"
              />
              <Button type="submit" size="sm" disabled={snap.registration !== 'registered'} className="rounded-full bg-emerald-500 text-white hover:bg-emerald-600">
                <Phone className="size-3.5" aria-hidden="true" />
              </Button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

/** Crisp light CloudTalk-style SaaS shell with clean white sidebar, cobalt blue active states, and top bar. */
export function AppShell({ children, softphone, currentPath = '/phone', user, onLogout }: AppShellProps) {
  const [dark, setDark] = useState(false);

  const toggleTheme = () => {
    const next = !dark;
    setDark(next);
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark', next);
    }
  };

  const activeNav = NAV_ITEMS.find((i) => currentPath === i.href || currentPath.startsWith(`${i.href}/`));
  const initials = user ? `${user.firstName[0] ?? ''}${user.lastName[0] ?? ''}`.toUpperCase() : 'AT';
  const isAdminUser = user?.role === UserRole.ADMIN || user?.role === UserRole.SUPER_ADMIN;

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground md:flex-row">
      <Button asChild size="sm" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50">
        <a href="#main-content">Skip to content</a>
      </Button>

      {/* Crisp Light SaaS Sidebar */}
      <aside className="flex flex-col border-b border-border bg-card md:w-60 md:shrink-0 md:border-r md:border-b-0">
        <div className="hidden h-16 items-center gap-2.5 border-b border-border px-4 md:flex">
          {isAdminUser ? (
            <Image
              src="/brand/clawtalk-logo.svg"
              alt="ClawTalk Cloud Admin"
              width={40}
              height={40}
              unoptimized
              className="size-10 shrink-0 rounded-full object-cover ring-2 ring-amber-400/70 shadow-xs"
            />
          ) : (
            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-slate-950 p-1 shadow-xs">
              <Image src="/brand/clawtalk-logo.svg" alt="ClawTalk Cloud" width={30} height={30} unoptimized className="size-7 object-contain" />
            </span>
          )}
          <div className="min-w-0 leading-tight">
            <span className="block truncate text-sm font-extrabold tracking-tight text-foreground">ClawTalk Cloud</span>
            <span className="block truncate text-[11px] font-medium text-muted-foreground">
              {isAdminUser ? 'Admin Platform' : 'Cloud Telephony'}
            </span>
          </div>
        </div>

        <nav aria-label="Primary" className="flex-1 overflow-x-auto px-3 py-2 md:overflow-y-auto md:px-3 md:py-4">
          <div className="flex gap-1 md:flex-col md:gap-5">
            {NAV_GROUPS.map((group) => {
              const items = NAV_ITEMS.filter((i) => i.group === group && (!i.adminOnly || isAdminUser));
              return (
                <div key={group} className="flex gap-1 md:flex-col md:gap-0.5">
                  <p className="hidden px-3 pb-1.5 text-[10px] font-bold tracking-wider text-muted-foreground/80 md:block">{group}</p>
                  <ul className="flex gap-1 md:flex-col md:gap-0.5">
                    {items.map((item) => {
                      const active = item.href === currentPath || currentPath.startsWith(`${item.href}/`);
                      return (
                        <li key={item.href}>
                          <Link
                            href={item.href}
                            aria-current={active ? 'page' : undefined}
                            className="group relative flex items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] font-medium whitespace-nowrap text-muted-foreground transition-all duration-150 hover:bg-muted/80 hover:text-foreground aria-[current=page]:bg-primary/10 aria-[current=page]:font-semibold aria-[current=page]:text-primary aria-[current=page]:ring-1 aria-[current=page]:ring-primary/20"
                          >
                            <NavIcon icon={item.icon} />
                            <span className="flex-1">{item.label}</span>
                            {item.roleBadge && (
                              <span className="hidden rounded-full bg-muted/80 px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground group-aria-[current=page]:bg-primary/15 group-aria-[current=page]:text-primary md:inline">
                                {item.roleBadge}
                              </span>
                            )}
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        </nav>

        <div className="hidden border-t border-border p-3 md:block">
          <div className="flex items-center gap-2.5 rounded-xl bg-muted/50 px-3 py-2 text-xs">
            <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-slate-950 p-1">
              <Image src="/brand/clawtalk-logo.svg" alt="ClawTalk Cloud" width={24} height={24} unoptimized className="size-6 object-contain" />
            </span>
            <div className="min-w-0">
              <p className="truncate font-semibold text-foreground">{isAdminUser ? 'AzidTalk Admin' : 'AzidTalk Cloud'}</p>
              <p className="text-[11px] text-muted-foreground">WebRTC · Force RLS</p>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 border-b border-border bg-card/90 backdrop-blur-md">
          <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3">
              <Link href="/phone" className="flex items-center gap-2 font-bold tracking-tight md:hidden">
                <span className="inline-flex size-8 items-center justify-center rounded-lg bg-slate-950 p-1">
                  <Image
                    src={isAdminUser ? '/brand/clawtalk-logo.svg' : '/brand/clawtalk-logo.svg'}
                    alt="ClawTalk Cloud"
                    width={24}
                    height={24}
                    unoptimized
                    className={isAdminUser ? 'size-6 rounded-full object-cover' : 'size-6 object-contain'}
                  />
                </span>
                <span>ClawTalk Cloud</span>
              </Link>
              <div className="hidden items-center gap-2 md:flex">
                <span className="rounded-md bg-muted/70 px-2 py-0.5 text-[10px] font-bold tracking-wider text-muted-foreground">
                  {activeNav?.group ?? 'WORKSPACE'}
                </span>
                <span className="text-sm font-semibold tracking-tight text-foreground">{activeNav?.label ?? 'Workspace'}</span>
                <span className="text-xs text-muted-foreground">/ ClawTalk Cloud</span>
              </div>
            </div>

            <div className="flex items-center gap-2 sm:gap-2.5">
              <div data-slot="softphone" className="flex items-center">
                {softphone ?? <PersistentSoftphoneDock currentPath={currentPath} />}
              </div>

              {user && (
                <Link
                  href="/team"
                  title="Manage users"
                  className="hidden size-8 items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition hover:bg-muted hover:text-foreground sm:inline-flex"
                >
                  <Plus className="size-4" aria-hidden="true" />
                </Link>
              )}

              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Toggle color theme"
                onClick={toggleTheme}
                className="size-8 rounded-full p-0"
              >
                {dark ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
              </Button>

              {user && (
                <div className="flex items-center gap-2 border-l border-border pl-2.5 text-sm">
                  {isAdminUser ? (
                    <Image
                      src="/brand/clawtalk-logo.svg"
                      alt="Admin"
                      width={32}
                      height={32}
                      unoptimized
                      className="hidden size-8 shrink-0 rounded-full object-cover ring-2 ring-amber-400/60 sm:inline-block"
                    />
                  ) : (
                    <span className="hidden size-8 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary sm:inline-flex">
                      {initials}
                    </span>
                  )}
                  <div className="hidden flex-col leading-tight lg:flex">
                    <span data-testid="user-name" className="text-xs font-semibold text-foreground">
                      {`${user.firstName} ${user.lastName}`}
                    </span>
                    <span
                      data-testid="user-role"
                      className={`mt-0.5 inline-block w-fit rounded px-1.5 text-[10px] font-bold ${ROLE_BADGE_CLASS[user.role] ?? 'bg-secondary text-secondary-foreground'}`}
                    >
                      {user.role}
                    </span>
                  </div>
                  <Button type="button" variant="outline" size="sm" data-testid="logout" onClick={onLogout} className="h-8 gap-1.5 rounded-full">
                    <LogOut className="size-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Sign out</span>
                  </Button>
                </div>
              )}
            </div>
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 outline-none sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
