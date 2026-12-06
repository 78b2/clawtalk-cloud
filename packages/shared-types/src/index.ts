/**
 * API <-> web contracts. Sprint 1: spec 19 §6. Sprint 3: spec 21 §6 (frozen by WP0).
 * Types and string constants only: no runtime dependencies, safe to import from the browser and from Node.
 */

export * from './roles.js';
export * from './auth.js';
export * from './telephony.js';
export * from './realtime.js';
export * from './presence.js';
export * from './users.js';
export * from './calls.js';
export * from './routing.js';
export * from './flow-graph.js';
export * from './wallboard.js';
export * from './automations.js';
export * from './billing.js';
export * from './campaigns.js';
export * from './dispositions.js';
export * from './messaging.js';
export * from './dialer.js';
export * from './numbers-inventory.js';
export * from './reports.js';
export * from './audit.js';

/** ESL bridge state on `/health` (spec 21 WP4). `disabled` = `FS_ESL_NODES` is empty (non-production only). */
export type EslHealth = 'up' | 'down' | 'disabled';

/**
 * Body of `GET /health` (spec 19 §6). `200` carries the `ok` variant, `503` the `error` variant.
 * Never carries versions or stack traces. `esl` (Sprint 3) is optional only until WP4 adds it to every response.
 */
export type HealthResponse = { status: 'ok'; db: 'up'; esl?: EslHealth } | { status: 'error'; db: 'down'; esl?: EslHealth };

/** Sprint 7 supervisor controls (spec 25): the three interventions on an agent who is on an answered call. */
export type SupervisorInterventionMode = 'listen' | 'whisper' | 'barge';

/** `POST /supervisor/agents/:agentId/{listen|whisper|barge}`: `202` with the mode and the agent it applied to. */
export interface SupervisorInterventionResponse {
  action: SupervisorInterventionMode;
  targetUserId: string;
}
