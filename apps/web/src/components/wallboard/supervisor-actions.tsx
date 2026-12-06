'use client';

import { useState } from 'react';
import { Headphones, Mic, Volume2, type LucideIcon } from 'lucide-react';
import type { SupervisorInterventionMode } from '@azidtalk/shared-types';
import { ApiClientError } from '../../lib/api/client';
import { useOptionalSoftphone } from '../softphone/softphone-context';

// Sprint 7 (spec 25): Listen, Whisper and Barge on one agent's live call. The server decides; `onCall` only
// enables the buttons so a supervisor is not offered an action that will be refused.
const MODES: Readonly<Record<SupervisorInterventionMode, { text: string; title: string; icon: LucideIcon }>> = {
  listen: { text: 'Listen', title: 'Listen silently', icon: Headphones },
  whisper: { text: 'Whisper', title: 'Speak to the agent only', icon: Mic },
  barge: { text: 'Barge', title: 'Join the call as a 3-way participant', icon: Volume2 },
};

const REFUSALS: Readonly<Record<string, string>> = {
  agent_not_on_call: 'This agent is not on a call.',
  no_supervisor_extension: 'You need a softphone extension to supervise a call.',
  not_found: 'This agent cannot be supervised.',
  unavailable: 'The call switch is unavailable. Try again.',
};

export interface SupervisorActionsProps {
  /** The agent's user id (the grid row), never a channel id: the server finds the live call. */
  agentUserId: string;
  /** Whether the agent is on a call now. Enables the buttons only. */
  onCall: boolean;
}

export function SupervisorActions({ agentUserId, onCall }: SupervisorActionsProps) {
  const softphone = useOptionalSoftphone();
  const client = softphone?.apiClient ?? null;
  const [busy, setBusy] = useState<SupervisorInterventionMode | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function run(mode: SupervisorInterventionMode) {
    if (!client || busy !== null) return;
    setBusy(mode);
    setMessage(null);
    try {
      await client.superviseAgent(agentUserId, mode);
      setMessage(`${MODES[mode].text} started.`);
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : null;
      setMessage((code !== null ? REFUSALS[code] : undefined) ?? 'Could not start. Try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-2" data-testid={`supervisor-actions-${agentUserId}`}>
      <div className="grid grid-cols-3 gap-1">
        {(Object.keys(MODES) as SupervisorInterventionMode[]).map((mode) => {
          const { text, title, icon: Icon } = MODES[mode];
          return (
            <button
              key={mode}
              type="button"
              title={title}
              data-testid={`supervise-${mode}`}
              disabled={!onCall || client === null || busy !== null}
              onClick={() => void run(mode)}
              className="flex items-center justify-center gap-1 rounded-md border border-border bg-background py-1.5 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon className="size-3.5" aria-hidden="true" />
              {text}
            </button>
          );
        })}
      </div>
      <p role="status" aria-live="polite" className="min-h-4 text-xs text-muted-foreground">
        {message}
      </p>
    </div>
  );
}
