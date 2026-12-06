import net from 'node:net';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { FlowExecutorService } from './flow-executor.service.js';
import { OutboundEslSocketSession } from './outbound-esl-session.js';

const MAX_SESSIONS = 500;

/**
 * Outbound ESL listener (:8040): FreeSWITCH connects here once per inbound DID call. The protocol has no
 * authentication and the peer's first frame decides the call's identity, so only `OUTBOUND_ESL_ALLOWED_IPS` may connect
 * (loopback by default: Docker Desktop delivers `host.docker.internal` connections from 127.0.0.1). It starts only
 * when the ESL bridge is enabled.
 */
@Injectable()
export class OutboundEslServer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboundEslServer.name);
  private readonly sockets = new Set<net.Socket>();
  private server: net.Server | null = null;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService<Env, true>,
    @Inject(FlowExecutorService) private readonly executor: FlowExecutorService,
  ) {}

  /** The bound port (tests use 0), or null when not listening. */
  get port(): number | null {
    const addr = this.server?.address();
    return addr && typeof addr === 'object' ? addr.port : null;
  }

  async onModuleInit(): Promise<void> {
    if (this.config.get('FS_ESL_NODES', { infer: true }).length === 0) return;
    const allowed = new Set<string>(this.config.get('OUTBOUND_ESL_ALLOWED_IPS', { infer: true }));
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      const peer = (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      if (!allowed.has(peer) || this.sockets.size >= MAX_SESSIONS) {
        this.logger.warn(`Outbound ESL connection refused from ${peer}`);
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      void this.serve(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.get('OUTBOUND_ESL_PORT', { infer: true }), this.config.get('OUTBOUND_ESL_HOST', { infer: true }), () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => this.logger.error(`Outbound ESL server error: ${err.message}`));
    this.server = server;
  }

  async onModuleDestroy(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const s of this.sockets) s.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async serve(socket: net.Socket): Promise<void> {
    let session: OutboundEslSocketSession | null = null;
    try {
      session = await OutboundEslSocketSession.attach(socket);
      await this.executor.handleInboundSession(session);
    } catch (err) {
      this.logger.error(`Inbound call failed: ${err instanceof Error ? err.message : String(err)}`);
      await session?.hangup('NORMAL_TEMPORARY_FAILURE').catch(() => undefined);
    } finally {
      if (session) session.close();
      else socket.destroy();
    }
  }
}
