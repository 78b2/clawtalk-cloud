'use client';

// `/automations` (Sprint 11): rules-only automations and the webhook host allow-list. Supervisors read; Admins write.
// Every choice is from a closed list. A rule is one trigger, one condition and one action. The form checks its fields
// first (lib/automations/rule-draft.ts) and shows the reason next to each field; the API applies the same rules again.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AUTOMATION_DISPOSITIONS,
  AUTOMATION_TRIGGERS,
  UserRole,
  type AutomationAction,
  type AutomationCondition,
  type AutomationRuleRecord,
  type AutomationTaskRecord,
  type AutomationTrigger,
  type CdrDispositionType,
} from '@azidtalk/shared-types';
import { GitBranch } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';
import {
  EMPTY_RULE_DRAFT,
  validateRuleDraft,
  type RuleActionType,
  type RuleConditionType,
  type RuleDraft,
  type RuleDraftField,
} from '../../../lib/automations/rule-draft';

const TRIGGER_LABEL: Readonly<Record<AutomationTrigger, string>> = {
  'call.hungup': 'A call ends',
  'voicemail.received': 'A voicemail arrives',
  'campaign.disposition': 'A campaign call is dispositioned',
};

const input =
  'h-9 w-full rounded-lg border border-input bg-background px-3 text-sm transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30';
const fieldError = 'text-xs text-destructive';

const RULE_CODES: Readonly<Record<string, string>> = {
  bad_request:
    'The server refused this rule. Check the name, the duration (0 to 86400 seconds), the title, and that a webhook address is https on the allow-list.',
};

const HOSTS_CODES: Readonly<Record<string, string>> = {
  bad_request: 'Each entry must be a plain domain name, such as crm.example.com. No addresses, wildcards or paths.',
};

function describeCondition(c: AutomationCondition): string {
  return c.type === 'disposition_equals' ? `Disposition is ${c.disposition}` : `Longer than ${c.seconds} seconds`;
}

function describeAction(a: AutomationAction): string {
  return a.type === 'send_webhook' ? `Send the event to ${a.url}` : `Create task "${a.title}"`;
}

const FIELD_IDS: Readonly<Record<RuleDraftField, string>> = {
  name: 'rule-name',
  seconds: 'rule-seconds',
  title: 'rule-title',
  url: 'rule-url',
};
const FIELD_KEYS: readonly RuleDraftField[] = ['name', 'seconds', 'title', 'url'];

export default function AutomationsPage() {
  const { user } = useAuth();
  const { apiClient } = useSoftphone();
  const canRead = user.role !== UserRole.AGENT;
  const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;

  const [rules, setRules] = useState<readonly AutomationRuleRecord[] | null>(null);
  const [tasks, setTasks] = useState<readonly AutomationTaskRecord[] | null>(null);
  const [hosts, setHosts] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [draft, setDraft] = useState<RuleDraft>(EMPTY_RULE_DRAFT);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RuleDraftField, string>>>({});
  // Editing a field clears its own reason, so the message does not outlive the value it described.
  const patch = (p: Partial<RuleDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
    setFieldErrors((prev) => {
      const next = { ...prev };
      for (const field of FIELD_KEYS) if (field in p) delete next[field];
      return next;
    });
  };

  /** Reloads the three lists. Callers that change data handle their own errors. */
  const load = useCallback(async () => {
    const [r, h, t] = await Promise.all([apiClient.listAutomations(), apiClient.listWebhookHosts(), apiClient.listAutomationTasks()]);
    setRules(r);
    setHosts(h.hosts.join('\n'));
    setTasks(t);
  }, [apiClient]);

  // The first load runs as promise callbacks with a cancel flag, so no state is set synchronously inside the effect.
  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    Promise.all([apiClient.listAutomations(), apiClient.listWebhookHosts(), apiClient.listAutomationTasks()])
      .then(([r, h, t]) => {
        if (cancelled) return;
        setRules(r);
        setHosts(h.hosts.join('\n'));
        setTasks(t);
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(describeApiError(err));
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, canRead]);

  // A voicemail has no disposition, so the disposition condition is offered only for call triggers.
  const dispositionAllowed = draft.trigger !== 'voicemail.received';
  const effectiveCond: RuleConditionType = dispositionAllowed ? draft.conditionType : 'duration_over';

  function focusField(field: RuleDraftField | undefined) {
    if (!field) return;
    // After the state update has rendered, so the field is focusable.
    window.setTimeout(() => document.getElementById(FIELD_IDS[field])?.focus(), 0);
  }

  async function createRule(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    const checked = validateRuleDraft(draft);
    if (!checked.ok) {
      setFieldErrors(checked.errors);
      focusField(Object.keys(checked.errors)[0] as RuleDraftField | undefined);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      await apiClient.createAutomation(checked.request);
      // Keep the closed choices the Admin just made; clear the typed values.
      setDraft((d) => ({ ...d, name: '', seconds: '', title: '', url: 'https://' }));
      setMessage('Rule saved.');
      await load();
    } catch (err) {
      setError(describeApiError(err, { codes: RULE_CODES }));
    } finally {
      setSaving(false);
    }
  }

  async function setEnabled(rule: AutomationRuleRecord, enabled: boolean) {
    setError(null);
    try {
      await apiClient.updateAutomation(rule.id, { enabled });
      await load();
    } catch (err) {
      setError(describeApiError(err));
    }
  }

  async function remove(rule: AutomationRuleRecord) {
    setError(null);
    try {
      await apiClient.deleteAutomation(rule.id);
      await load();
    } catch (err) {
      setError(describeApiError(err));
    }
  }

  async function saveHosts(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    const list = hosts
      .split(/[\s,]+/)
      .map((h) => h.trim())
      .filter((h) => h.length > 0);
    try {
      const saved = await apiClient.saveWebhookHosts({ hosts: list });
      setHosts(saved.hosts.join('\n'));
      setMessage('Allow-list saved. An empty list refuses every webhook.');
    } catch (err) {
      setError(describeApiError(err, { codes: HOSTS_CODES }));
    }
  }

  if (!canRead) {
    return <p className="text-sm text-muted-foreground">Automations are for Supervisors and Admins.</p>;
  }

  const invalid = (field: RuleDraftField) => (fieldErrors[field] ? { 'aria-invalid': true, 'aria-describedby': `${FIELD_IDS[field]}-error` } : {});
  const errorLine = (field: RuleDraftField) =>
    fieldErrors[field] ? (
      <span id={`${FIELD_IDS[field]}-error`} className={fieldError}>
        {fieldErrors[field]}
      </span>
    ) : null;

  return (
    <section className="space-y-6">
      <header className="surface-card flex flex-wrap items-center gap-3.5 rounded-2xl p-5">
        <span className="flex size-11 items-center justify-center rounded-xl bg-primary/12 text-primary ring-1 ring-primary/20">
          <GitBranch className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-xl font-bold tracking-tight">Automations</h1>
          <p className="text-xs text-muted-foreground">
            Deterministic event triggers for call completion, voicemails, and campaign dispositions.
          </p>
        </div>
      </header>

      {error && (
        <p role="alert" data-testid="automations-error" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}
      {message && (
        <p role="status" data-testid="automations-message" className="text-sm text-emerald-600 dark:text-emerald-400">
          {message}
        </p>
      )}

      <div className="surface-card rounded-2xl p-5">
        <h2 className="text-sm font-semibold">Rules</h2>
        <ul className="mt-3 divide-y divide-border text-sm" data-testid="rule-list">
          {rules?.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="space-y-0.5">
                <p className="font-medium">{r.name}</p>
                <p className="text-xs text-muted-foreground">
                  {TRIGGER_LABEL[r.trigger]} · {describeCondition(r.condition)} · {describeAction(r.action)}
                </p>
              </div>
              {isAdmin && (
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => void setEnabled(r, !r.enabled)}>
                    {r.enabled ? 'Pause' : 'Enable'}
                  </Button>
                  <Button type="button" size="sm" variant="destructive" onClick={() => void remove(r)}>
                    Delete
                  </Button>
                </div>
              )}
              {!isAdmin && <span className="text-xs text-muted-foreground">{r.enabled ? 'Enabled' : 'Paused'}</span>}
            </li>
          ))}
          {!loaded && <li className="py-4 text-center text-muted-foreground">Loading rules…</li>}
          {loaded && rules?.length === 0 && <li className="py-4 text-center text-muted-foreground">No automations yet.</li>}
        </ul>

        {isAdmin && (
          <form
            onSubmit={(e) => void createRule(e)}
            noValidate
            className="mt-5 grid gap-3 border-t border-border pt-5 md:grid-cols-2"
            data-testid="rule-form"
            aria-label="New automation rule"
          >
            <div className="space-y-1 text-sm">
              <label htmlFor="rule-name" className="text-xs font-medium">
                Name
              </label>
              <input
                id="rule-name"
                maxLength={200}
                value={draft.name}
                onChange={(e) => patch({ name: e.target.value })}
                className={input}
                {...invalid('name')}
              />
              {errorLine('name')}
            </div>
            <label className="space-y-1 text-sm">
              <span className="text-xs font-medium">When</span>
              <select aria-label="Trigger" value={draft.trigger} onChange={(e) => patch({ trigger: e.target.value as AutomationTrigger })} className={input}>
                {AUTOMATION_TRIGGERS.map((t) => (
                  <option key={t} value={t}>
                    {TRIGGER_LABEL[t]}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              <span className="text-xs font-medium">If</span>
              <select
                aria-label="Condition"
                value={effectiveCond}
                onChange={(e) => patch({ conditionType: e.target.value as RuleConditionType })}
                className={input}
              >
                {dispositionAllowed && <option value="disposition_equals">Disposition is</option>}
                <option value="duration_over">Longer than (seconds)</option>
              </select>
            </label>
            {effectiveCond === 'disposition_equals' ? (
              <label className="space-y-1 text-sm">
                <span className="text-xs font-medium">Disposition</span>
                <select
                  aria-label="Disposition"
                  value={draft.disposition}
                  onChange={(e) => patch({ disposition: e.target.value as CdrDispositionType })}
                  className={input}
                >
                  {AUTOMATION_DISPOSITIONS.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <div className="space-y-1 text-sm">
                <label htmlFor="rule-seconds" className="text-xs font-medium">
                  Seconds
                </label>
                <input
                  id="rule-seconds"
                  type="text"
                  inputMode="numeric"
                  placeholder="0 to 86400"
                  value={draft.seconds}
                  onChange={(e) => patch({ seconds: e.target.value })}
                  className={input}
                  {...invalid('seconds')}
                />
                {errorLine('seconds')}
              </div>
            )}
            <label className="space-y-1 text-sm">
              <span className="text-xs font-medium">Then</span>
              <select
                aria-label="Action"
                value={draft.actionType}
                onChange={(e) => patch({ actionType: e.target.value as RuleActionType })}
                className={input}
              >
                <option value="create_task">Create a task</option>
                <option value="send_webhook">Send the event to a webhook</option>
              </select>
            </label>
            {draft.actionType === 'create_task' ? (
              <div className="space-y-1 text-sm">
                <label htmlFor="rule-title" className="text-xs font-medium">
                  Task title
                </label>
                <input
                  id="rule-title"
                  maxLength={200}
                  value={draft.title}
                  onChange={(e) => patch({ title: e.target.value })}
                  className={input}
                  {...invalid('title')}
                />
                {errorLine('title')}
              </div>
            ) : (
              <div className="space-y-1 text-sm">
                <label htmlFor="rule-url" className="text-xs font-medium">
                  HTTPS address
                </label>
                <input
                  id="rule-url"
                  type="text"
                  inputMode="url"
                  maxLength={2048}
                  value={draft.url}
                  onChange={(e) => patch({ url: e.target.value })}
                  className={input}
                  {...invalid('url')}
                />
                {errorLine('url')}
              </div>
            )}
            <div className="md:col-span-2">
              <Button type="submit" size="sm" disabled={saving}>
                {saving ? 'Saving…' : 'Add rule'}
              </Button>
            </div>
          </form>
        )}
      </div>

      <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
        <h2 className="text-sm font-semibold">Webhook allow-list</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          A webhook can only call these domains, over https on port 443, and never an address on a private or metadata network. One domain per line.
          A domain includes its subdomains. Empty refuses every webhook.
        </p>
        <form onSubmit={(e) => void saveHosts(e)} className="mt-3 space-y-3">
          <textarea
            aria-label="Allowed webhook domains"
            value={hosts}
            onChange={(e) => setHosts(e.target.value)}
            disabled={!isAdmin}
            rows={4}
            className="w-full rounded-md border border-input bg-transparent p-2 font-mono text-sm"
            placeholder="crm.example.com"
          />
          {isAdmin && (
            <Button type="submit" size="sm">
              Save allow-list
            </Button>
          )}
        </form>
      </div>

      <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
        <h2 className="text-sm font-semibold">Recent tasks</h2>
        <ul className="mt-3 divide-y divide-border text-sm" data-testid="task-list">
          {tasks?.map((t) => (
            <li key={t.id} className="flex flex-wrap justify-between gap-2 py-2">
              <span>{t.title}</span>
              <span className="text-xs text-muted-foreground">{new Date(t.createdAt).toLocaleString()}</span>
            </li>
          ))}
          {!loaded && <li className="py-4 text-center text-muted-foreground">Loading tasks…</li>}
          {loaded && tasks?.length === 0 && <li className="py-4 text-center text-muted-foreground">No tasks yet.</li>}
        </ul>
      </div>
    </section>
  );
}
