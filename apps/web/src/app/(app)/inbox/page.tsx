'use client';

// `/inbox` (Sprint 10): omnichannel inbox for SMS and WhatsApp. A conversation list, a thread and a composer.
// The API applies the rules: WhatsApp free text only inside the 24-hour window, and templates only from the closed list.
// The composer mirrors them so the agent sees the right form. New inbound messages and delivery changes arrive on
// /realtime as `inbox.message` (identifiers only). The page then re-reads the list and the thread over REST.
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  type ConversationRecord,
  type ConversationStatus,
  INBOX_MESSAGE_EVENT,
  type InboxMessageEvent,
  MESSAGE_BODY_MAX_CHARS,
  type MessageRecord,
  REALTIME_NAMESPACE,
  UserRole,
  WHATSAPP_TEMPLATES,
} from '@azidtalk/shared-types';
import { MessageSquare } from 'lucide-react';
import { useAuth } from '../../../components/auth/auth-gate';
import { useSoftphone } from '../../../components/softphone/softphone-context';
import { Button } from '../../../components/ui/button';
import { describeApiError } from '../../../lib/api/errors';

const ERROR_TEXT: Readonly<Record<string, string>> = {
  outside_service_window: 'The 24-hour WhatsApp window is closed. Send an approved template instead.',
  conversation_closed: 'This conversation is closed. Reopen it to reply.',
  forbidden: 'Assign this conversation to yourself before you reply.',
  unknown_template: 'That template is not on the approved list.',
  template_params: 'Fill in every template variable. Each one is up to 200 characters, with no line breaks.',
  template_not_allowed: 'Templates are only available for WhatsApp.',
  body_too_long: `Messages are limited to ${MESSAGE_BODY_MAX_CHARS} characters.`,
  bad_request: 'The request was not accepted. Check the message and try again.',
  not_found: 'That conversation is no longer available.',
};

const describeError = (err: unknown): string => describeApiError(err, { codes: ERROR_TEXT });

const STATUS_LABEL: Readonly<Record<MessageRecord['status'], string>> = {
  RECEIVED: 'Received',
  QUEUED: 'Queued',
  SENT: 'Sent',
  DELIVERED: 'Delivered',
  FAILED: 'Failed',
};

const bodyLength = (text: string): number => [...text].length;

export default function InboxPage() {
  const { store, user } = useAuth();
  const { apiClient } = useSoftphone();
  const [status, setStatus] = useState<ConversationStatus>('OPEN');
  const [conversations, setConversations] = useState<ConversationRecord[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [text, setText] = useState('');
  const [templateId, setTemplateId] = useState<string>(WHATSAPP_TEMPLATES[0]!.id);
  const [variables, setVariables] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = conversations?.find((c) => c.id === selectedId) ?? null;
  const template = WHATSAPP_TEMPLATES.find((t) => t.id === templateId) ?? WHATSAPP_TEMPLATES[0]!;
  const freeTextBlocked = selected !== null && selected.channel === 'WHATSAPP' && !selected.canSendFreeText;
  const templateValues = Array.from({ length: template.paramCount }, (_, i) => variables[i] ?? '');
  const setVariable = (index: number, value: string) =>
    setVariables(Array.from({ length: template.paramCount }, (_, i) => (i === index ? value : (variables[i] ?? ''))));
  // Agents may reply only on a conversation they hold. Supervisors may reply on any.
  const canReply = selected !== null && (selected.assignedUserId === user.id || user.role !== UserRole.AGENT);

  const loadConversations = useCallback(async () => {
    try {
      setConversations(await apiClient.listConversations(status));
    } catch (err) {
      setError(describeError(err));
    }
  }, [apiClient, status]);

  const loadThread = useCallback(
    async (id: string) => {
      try {
        setMessages(await apiClient.listConversationMessages(id));
      } catch (err) {
        setError(describeError(err));
      }
    },
    [apiClient],
  );

  // Loads run as promise callbacks with a cancel flag, so no state is set synchronously inside an effect body.
  useEffect(() => {
    let cancelled = false;
    apiClient
      .listConversations(status)
      .then((list) => {
        if (!cancelled) setConversations(list);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, status]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    apiClient
      .listConversationMessages(selectedId)
      .then((list) => {
        if (!cancelled) setMessages(list);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, selectedId]);

  // The socket listener reads the latest loaders through a ref, so it is not rebuilt when the status filter changes.
  const latest = useRef({ loadConversations, loadThread, selectedId });
  useEffect(() => {
    latest.current = { loadConversations, loadThread, selectedId };
  });

  useEffect(() => {
    const base = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
    const socket: Socket = io(`${base}${REALTIME_NAMESPACE}`, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 1_000,
      reconnectionDelayMax: 10_000,
      auth: (cb) => {
        void store
          .getAccessToken()
          .then((token) => cb({ token: token ?? '' }))
          .catch(() => cb({ token: '' }));
      },
    });
    socket.on(INBOX_MESSAGE_EVENT, (event: InboxMessageEvent) => {
      const current = latest.current;
      void current.loadConversations();
      if (event.conversationId === current.selectedId) void current.loadThread(event.conversationId);
    });
    return () => {
      socket.close();
    };
  }, [store]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const updateSelected = (patch: { assignedUserId?: string | null; status?: ConversationStatus }) => {
    if (!selected) return;
    void run(async () => {
      await apiClient.updateConversation(selected.id, patch);
      await loadConversations();
    });
  };

  const sendText = (event: FormEvent) => {
    event.preventDefault();
    if (!selected || text.trim() === '' || bodyLength(text) > MESSAGE_BODY_MAX_CHARS) return;
    const conversationId = selected.id;
    void run(async () => {
      await apiClient.sendConversationMessage(conversationId, { text });
      setText('');
      await loadThread(conversationId);
    });
  };

  const sendTemplate = (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    const conversationId = selected.id;
    void run(async () => {
      await apiClient.sendConversationMessage(conversationId, { templateId: template.id, variables: templateValues });
      setVariables([]);
      await loadThread(conversationId);
    });
  };

  const isMine = selected !== null && selected.assignedUserId === user.id;
  const isClosed = selected?.status === 'CLOSED';

  return (
    <section className="space-y-6">
      <header className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
        <div className="flex items-center gap-3.5">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary/12 text-primary ring-1 ring-primary/20">
            <MessageSquare className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-bold tracking-tight">Inbox</h1>
            <p className="text-xs text-muted-foreground">
              Omnichannel SMS and WhatsApp conversations. Replies are queued and tracked cleanly in real time.
            </p>
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Show</span>
          <select
            aria-label="Conversation status"
            value={status}
            onChange={(e) => {
              setSelectedId(null);
              setStatus(e.target.value as ConversationStatus);
            }}
            className="h-9 rounded-full border border-input bg-background px-3 text-sm"
          >
            <option value="OPEN">Open</option>
            <option value="CLOSED">Closed</option>
          </select>
        </label>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="grid gap-4 md:grid-cols-[19rem_1fr]">
        <div className="surface-card space-y-2 rounded-2xl p-3">
          <h2 className="px-2 text-sm font-semibold">Conversations</h2>
          <ul data-testid="conversation-list" className="divide-y divide-border">
            {conversations?.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => {
                    setMessages([]);
                    setSelectedId(c.id);
                  }}
                  aria-current={c.id === selectedId ? 'true' : undefined}
                  className="flex w-full flex-col gap-1 rounded-lg px-2 py-2.5 text-left text-sm transition hover:bg-muted aria-[current=true]:bg-accent"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold">{c.contactNumber}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold">
                      {c.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {c.assignedUserId === user.id ? 'Assigned to you' : c.assignedUserId ? 'Assigned' : 'Unassigned'} ·{' '}
                    {new Date(c.lastMessageAt).toLocaleString()}
                  </span>
                </button>
              </li>
            ))}
            {conversations === null && !error && <li className="py-4 text-sm text-muted-foreground">Loading conversations…</li>}
            {conversations?.length === 0 && <li className="py-4 text-sm text-muted-foreground">No conversations here yet.</li>}
          </ul>
        </div>

        <div className="flex min-h-96 flex-col rounded-2xl border border-border bg-card shadow-xs">
          {selected === null ? (
            <p className="m-auto p-6 text-sm text-muted-foreground">Select a conversation to read it.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-4">
                <div className="text-sm">
                  <p className="font-mono font-semibold">{selected.contactNumber}</p>
                  <p className="text-xs text-muted-foreground">
                    {selected.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'} · from {selected.businessNumber} · {isClosed ? 'Closed' : 'Open'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {!isMine && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy || isClosed}
                      onClick={() => updateSelected({ assignedUserId: user.id })}
                    >
                      Assign to me
                    </Button>
                  )}
                  {isMine && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => updateSelected({ assignedUserId: null })}
                    >
                      Release
                    </Button>
                  )}
                  {isClosed ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => updateSelected({ status: 'OPEN' })}>
                      Reopen
                    </Button>
                  ) : (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => updateSelected({ status: 'CLOSED' })}>
                      Close
                    </Button>
                  )}
                </div>
              </div>

              <ol aria-label="Messages" className="flex-1 space-y-3 overflow-y-auto p-4">
                {messages.map((m) => (
                  <li
                    key={m.id}
                    data-direction={m.direction}
                    className={`flex ${m.direction === 'OUTBOUND' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm whitespace-pre-wrap ${
                        m.direction === 'OUTBOUND' ? 'bg-primary text-primary-foreground' : 'bg-muted'
                      }`}
                    >
                      <p>{m.body}</p>
                      <p className="mt-1 text-[10px] opacity-80">
                        {new Date(m.createdAt).toLocaleString()} · {STATUS_LABEL[m.status]}
                        {m.failureCode ? ` (${m.failureCode})` : ''}
                        {m.templateId ? ` · template ${m.templateId}` : ''}
                      </p>
                    </div>
                  </li>
                ))}
              </ol>

              <div className="border-t border-border p-4">
                {isClosed ? (
                  <p className="text-sm text-muted-foreground">Reopen this conversation to reply.</p>
                ) : freeTextBlocked ? (
                  <form className="space-y-3" onSubmit={sendTemplate} aria-label="Template composer">
                    <p className="text-xs text-amber-700 dark:text-amber-300">
                      The 24-hour WhatsApp window is closed. Only approved templates can be sent.
                    </p>
                    <label className="block text-sm">
                      <span className="mb-1 block text-muted-foreground">Template</span>
                      <select
                        value={template.id}
                        onChange={(e) => {
                          setTemplateId(e.target.value);
                          setVariables([]);
                        }}
                        className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm"
                      >
                        {WHATSAPP_TEMPLATES.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.id}
                          </option>
                        ))}
                      </select>
                    </label>
                    <p className="text-xs text-muted-foreground">{template.text}</p>
                    {templateValues.map((value, i) => (
                      <label key={i} className="block text-sm">
                        <span className="mb-1 block text-muted-foreground">Variable {i + 1}</span>
                        <input
                          value={value}
                          onChange={(e) => setVariable(i, e.target.value)}
                          className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm"
                        />
                      </label>
                    ))}
                    <Button type="submit" size="sm" disabled={busy || !canReply || templateValues.some((v) => v.trim() === '')}>
                      Send template
                    </Button>
                  </form>
                ) : (
                  <form className="space-y-2" onSubmit={sendText} aria-label="Message composer">
                    <label className="block text-sm">
                      <span className="sr-only">Message</span>
                      <textarea
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        rows={3}
                        className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
                        placeholder={canReply ? 'Write a reply' : 'Assign this conversation to yourself to reply'}
                        disabled={!canReply}
                      />
                    </label>
                    <div className="flex items-center justify-between">
                      <span
                        className={`text-xs ${bodyLength(text) > MESSAGE_BODY_MAX_CHARS ? 'text-destructive' : 'text-muted-foreground'}`}
                      >
                        {bodyLength(text)} / {MESSAGE_BODY_MAX_CHARS}
                      </span>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={busy || !canReply || text.trim() === '' || bodyLength(text) > MESSAGE_BODY_MAX_CHARS}
                      >
                        Send
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
