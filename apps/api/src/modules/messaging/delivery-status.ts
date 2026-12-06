import type { MessageStatus } from '@azidtalk/shared-types';

/** Statuses of an outbound message. RECEIVED belongs to inbound messages and never changes. */
export type OutboundStatus = Extract<MessageStatus, 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED'>;

/** The statuses a message may move from, to reach each target. Anything else is an out-of-order or repeated receipt. */
const PREDECESSORS: Readonly<Record<'SENT' | 'DELIVERED' | 'FAILED', readonly OutboundStatus[]>> = {
  SENT: ['QUEUED'],
  DELIVERED: ['QUEUED', 'SENT'],
  FAILED: ['QUEUED', 'SENT'],
};

/**
 * Delivery status only moves forward: QUEUED -> SENT -> DELIVERED, and QUEUED or SENT -> FAILED. DELIVERED and FAILED
 * are terminal. A late "sent" receipt after "delivered" is ignored, so receipts may arrive in any order.
 */
export function canAdvanceStatus(from: OutboundStatus, to: OutboundStatus): boolean {
  if (to === 'QUEUED') return false;
  return PREDECESSORS[to].includes(from);
}

/** The predecessor set used as the WHERE clause of the conditional UPDATE (`status IN (...)`). */
export function statusPredecessors(to: 'SENT' | 'DELIVERED' | 'FAILED'): readonly OutboundStatus[] {
  return PREDECESSORS[to];
}

/** Provider receipt words (the relay's `status` field) to message statuses. */
export function providerStatusToMessageStatus(status: 'sent' | 'delivered' | 'failed'): 'SENT' | 'DELIVERED' | 'FAILED' {
  if (status === 'sent') return 'SENT';
  if (status === 'delivered') return 'DELIVERED';
  return 'FAILED';
}
