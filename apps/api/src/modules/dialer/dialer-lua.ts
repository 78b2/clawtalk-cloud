/**
 * Power dialer Lua scripts (Sprint 8 task 8.3; vault 07_Redis_Realtime_Presence §3.1 `dialer_pop_due`). Each runs as
 * one Redis command, so two workers can never interleave inside it. They live in TypeScript, not in .lua files,
 * because `nest build` does not copy non-TS assets into dist/.
 *
 * Keys (one campaign):
 *   KEYS[1] dialer:{tenant}:{campaign}            queue: member contactId, score = next-eligible time (ms)
 *   KEYS[2] dialer:{tenant}:{campaign}:inflight   leases: member contactId, score = lease expiry (ms)
 *   KEYS[3] dialer:{tenant}:{campaign}:state      RUNNING | PAUSED | STOPPED (missing = dial nothing)
 */

/**
 * Pops the earliest DUE contact (score <= now) and moves it to the lease set. Refuses everything unless the campaign
 * is RUNNING, so a paused or stopped campaign dials nothing even if a worker still holds an old timer.
 * ARGV[1] = now_ms, ARGV[2] = lease_until_ms. Returns the contactId, or nil.
 */
export const DIALER_POP_DUE_LUA = `
if redis.call('GET', KEYS[3]) ~= 'RUNNING' then return nil end
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1)
if #due == 0 then return nil end
redis.call('ZREM', KEYS[1], due[1])
redis.call('ZADD', KEYS[2], ARGV[2], due[1])
return due[1]
`;

/**
 * Releases a lease and puts the contact back in the queue at a new score: a callback at its chosen time, or a retry
 * after a backoff. ARGV[1] = contactId, ARGV[2] = due_ms. Removal and insert happen together.
 */
export const DIALER_REQUEUE_LUA = `
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
return 1
`;

/**
 * Moves every expired lease back to the queue, due now. A crashed worker therefore never strands a contact.
 * ARGV[1] = now_ms. Returns how many contacts were reclaimed.
 */
export const DIALER_REAP_EXPIRED_LUA = `
local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
for _, id in ipairs(expired) do
  redis.call('ZREM', KEYS[2], id)
  redis.call('ZADD', KEYS[1], ARGV[1], id)
end
return #expired
`;
