/**
 * Sprint 3 contract interfaces (spec 21 §2 WP0). Frozen: WP1-WP5 build against these in parallel.
 * Each is an abstract class with no implementation, so it is both the TypeScript interface and the Nest DI token
 * (`constructor(private readonly revoker: SipRevoker)`; providers bind `{ provide: SipRevoker, useClass: ... }`).
 * The one exception is the in-process SessionEventsBus adapter, which the spec asks WP0 to provide.
 */
export { DependencyUnavailableError, type Dependency } from './dependency-unavailable.error.js';
export { SipRevoker, SIP_USER_RE } from './sip-revoker.js';
export { RateLimiter, RATE_LIMIT_RULES, type RateLimitRule, type RateLimitDecision, type RateLimitSlot } from './rate-limiter.js';
export { SessionLiveness, type LiveSessionUser } from './session-liveness.js';
export {
  SessionEventsBus,
  InProcessSessionEventsBus,
  SessionEventsModule,
  type SessionEvent,
  type SessionRevoked,
} from './session-events.js';
export {
  PresenceEventsBus,
  InProcessPresenceEventsBus,
  PresenceEventsModule,
  type PresenceChangedEvent,
} from './presence.js';
export {
  RoutingEventsBus,
  InProcessRoutingEventsBus,
  RoutingEventsModule,
  type VoicemailCreatedEvent,
} from './routing-events.js';
export {
  CallEventSource,
  type CallEvent,
  type CallEventBase,
  type CallStarted,
  type CallAnswered,
  type CallBridged,
  type CallHungUp,
  type CallLeg,
  type LiveLegs,
} from './call-events.js';
