import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EslHealth } from '@azidtalk/shared-types';
import { type Observable, Subject } from 'rxjs';
import { type CallEvent, CallEventSource, type LiveLegs } from '../../../common/contracts/index.js';
import type { Env } from '../../../config/env.schema.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { type TenantId, tenantIdSchema } from '../../../database/tenant-id.js';
import { EslConnection } from './esl-connection.js';
import { EslEventMapper } from './esl-mapper.js';
import { LegLifecycle } from './leg-lifecycle.js';
import type { RawEventListener } from './playback-completion.js';

/** D20 cache rules: hits 5 min, misses 30 s, lookup errors never cached. */
const HIT_TTL_MS = 5 * 60 * 1000;
const MISS_TTL_MS = 30 * 1000;
const RESYNC_MS = 60_000;
const SLUG_CACHE_MAX = 10_000;
const CHANNEL_EVENTS = new Set(['CHANNEL_CREATE', 'CHANNEL_ANSWER', 'CHANNEL_BRIDGE', 'CHANNEL_HANGUP_COMPLETE']);

interface CacheEntry {
  readonly tenantId: TenantId | null;
  readonly expiresAt: number;
}

/**
 * The ESL Bridge (spec 21 D19-D21): one `EslConnection` per `FS_ESL_NODES` entry, raw events -> `CallEvent`s on
 * the hot `events$` (the `CallEventSource` contract).
 *
 * - Tenant only from `azid_tenant_slug` via `tenant_id_by_slug` (definer function, no tenant context needed).
 * - Events of one leg are processed strictly in arrival order (a per-leg promise chain), so an async slug lookup
 *   can never reorder `started -> answered -> hungup`. Different legs do not wait for each other.
 * - `LegLifecycle` guarantees one `call.started` per leg and drops duplicates and post-hangup events.
 * - `api`/`bgapi` exist for `EslCommands` and diagnostics only; callers outside this folder use `EslCommands`.
 */
@Injectable()
export class EslBridgeService extends CallEventSource implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EslBridgeService.name);
  private readonly connections = new Map<string, EslConnection>();
  private readonly subject = new Subject<CallEvent>();
  private readonly slugCache = new Map<string, CacheEntry>();
  private readonly slugInFlight = new Map<string, Promise<TenantId | null>>();
  private readonly legChains = new Map<string, Promise<void>>();
  private readonly lifecycle = new LegLifecycle();
  private readonly mapper = new EslEventMapper((slug) => this.lookupTenantId(slug));
  private readonly nodes: readonly { host: string; port: number }[];
  private readonly password: string | undefined;

  private readonly liveLegs = new Subject<LiveLegs>();
  /** Every raw event of every node, before the channel filter (playback waiters need BACKGROUND/PLAYBACK events). */
  private readonly rawListeners = new Set<RawEventListener>();
  private resyncTimer: NodeJS.Timeout | undefined;

  override readonly liveLegs$: Observable<LiveLegs> = this.liveLegs.asObservable();
  override readonly events$: Observable<CallEvent> = this.subject.asObservable();

  constructor(
    @Inject(ConfigService) config: ConfigService<Env, true>,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {
    super();
    this.nodes = config.get('FS_ESL_NODES', { infer: true });
    this.password = config.get('FS_ESL_PASSWORD', { infer: true });
  }

  /** Drop counters (D20): missing slug, bad/unknown slug, malformed ids. */
  get stats(): EslEventMapper['stats'] {
    return this.mapper.stats;
  }

  /** `up` if at least one node is connected and subscribed. */
  getStatus(): EslHealth {
    if (this.nodes.length === 0) return 'disabled';
    for (const conn of this.connections.values()) {
      if (conn.isConnected) return 'up';
    }
    return 'down';
  }

  onModuleInit(): void {
    if (this.nodes.length === 0) {
      this.logger.warn('FS_ESL_NODES is empty: ESL bridge is disabled');
      return;
    }
    if (!this.password) {
      this.logger.error('FS_ESL_PASSWORD is not set: ESL bridge cannot start');
      return;
    }
    for (const { host, port } of this.nodes) {
      const node = `${host}:${port}`;
      if (this.connections.has(node)) continue;
      const conn = new EslConnection({ host, port, password: this.password });
      conn.on('event', (raw: Record<string, unknown>) => {
        this.emitRaw(raw, node);
        this.onRawEvent(raw, node);
      });
      conn.on('connected', () => {
        this.logger.log(`ESL connected to ${node}`);
        void this.resync(node);
      });
      conn.on('disconnected', () => this.logger.warn(`ESL disconnected from ${node}`));
      this.connections.set(node, conn);
      conn.start();
    }
    this.resyncTimer = setInterval(() => {
      for (const [node, conn] of this.connections) if (conn.isConnected) void this.resync(node);
    }, RESYNC_MS);
    this.resyncTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.resyncTimer);
    this.liveLegs.complete();
    for (const conn of this.connections.values()) conn.stop();
    this.connections.clear();
    this.rawListeners.clear();
    this.subject.complete();
  }

  /** Receives every raw event of every node. Returns the function that removes the listener. */
  watchRawEvents(listener: RawEventListener): () => void {
    this.rawListeners.add(listener);
    return () => {
      this.rawListeners.delete(listener);
    };
  }

  /** Subscribes the node to PLAYBACK_STOP (once per connection). Used by the playback waiter before it plays. */
  ensurePlaybackEvents(node: string): Promise<void> {
    const conn = this.connections.get(node);
    if (!conn) return Promise.reject(new Error('Unknown ESL node'));
    return conn.ensureExtraEvents();
  }

  api(node: string, command: string, timeoutMs?: number): Promise<string> {
    const conn = this.connections.get(node);
    if (!conn) return Promise.reject(new Error('Unknown ESL node'));
    return conn.api(command, timeoutMs);
  }

  bgapi(node: string, command: string, timeoutMs?: number): Promise<string> {
    const conn = this.connections.get(node);
    if (!conn) return Promise.reject(new Error('Unknown ESL node'));
    return conn.bgapi(command, timeoutMs);
  }

  /** Only a well-formed answer is published: anything else would mark every Agent free. */
  private async resync(node: string): Promise<void> {
    try {
      const parsed = JSON.parse(await this.api(node, 'show channels as json')) as { row_count?: unknown; rows?: unknown };
      const rows = parsed.rows === undefined && parsed.row_count === 0 ? [] : parsed.rows;
      if (!Array.isArray(rows)) return;
      const legIds = new Set(
        (rows as Array<{ uuid?: unknown }>).flatMap((r) => (typeof r.uuid === 'string' ? [r.uuid.toLowerCase()] : [])),
      );
      if (legIds.size !== rows.length) return;
      this.liveLegs.next({ node, legIds });
    } catch {
      // Not connected, or not JSON: the next tick tries again.
    }
  }

  /** A throwing listener is logged and skipped: it must not stop the others or the channel path. */
  private emitRaw(raw: Record<string, unknown>, node: string): void {
    for (const listener of [...this.rawListeners]) {
      try {
        listener(raw, node);
      } catch (err) {
        this.logger.warn(`raw ESL listener failed: ${err instanceof Error ? err.name : 'unknown'}`);
      }
    }
  }

  private onRawEvent(raw: Record<string, unknown>, node: string): void {
    if (typeof raw['Event-Name'] !== 'string' || !CHANNEL_EVENTS.has(raw['Event-Name'])) return;
    const key = typeof raw['Unique-ID'] === 'string' ? raw['Unique-ID'].toLowerCase() : '';
    const prev = this.legChains.get(key) ?? Promise.resolve();
    const next = prev.then(() => this.process(raw, node));
    this.legChains.set(key, next);
    void next.finally(() => {
      if (this.legChains.get(key) === next) this.legChains.delete(key);
    });
  }

  private async process(raw: Record<string, unknown>, node: string): Promise<void> {
    try {
      const mapped = await this.mapper.mapDetailed(raw, node);
      if (!mapped) return;
      for (const ev of this.lifecycle.accept(mapped)) this.subject.next(ev);
    } catch (err) {
      this.logger.warn(`Dropped ESL event from ${node}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private lookupTenantId(slug: string): Promise<TenantId | null> {
    const cached = this.slugCache.get(slug);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.tenantId);
    const inFlight = this.slugInFlight.get(slug);
    if (inFlight) return inFlight;

    const p = this.queryTenantId(slug).finally(() => this.slugInFlight.delete(slug));
    this.slugInFlight.set(slug, p);
    return p;
  }

  private async queryTenantId(slug: string): Promise<TenantId | null> {
    let rawId: unknown;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ id: string | null }>>`SELECT tenant_id_by_slug(${slug}) AS id`;
      rawId = rows[0]?.id ?? null;
    } catch (err) {
      // Not cached: a DB blip must not turn a real tenant into a 30 s miss.
      this.logger.warn(`tenant_id_by_slug failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const parsed = rawId === null ? null : tenantIdSchema.safeParse(rawId);
    const tenantId = parsed?.success ? parsed.data : null;
    this.slugCache.delete(slug);
    this.slugCache.set(slug, { tenantId, expiresAt: Date.now() + (tenantId !== null ? HIT_TTL_MS : MISS_TTL_MS) });
    while (this.slugCache.size > SLUG_CACHE_MAX) {
      const oldest = this.slugCache.keys().next().value;
      if (oldest === undefined) break;
      this.slugCache.delete(oldest);
    }
    return tenantId;
  }
}
