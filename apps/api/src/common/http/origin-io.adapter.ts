import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { Server, ServerOptions } from 'socket.io';
import { isAllowedOrigin } from './origin.js';

/**
 * Socket.IO WebSocket-only adapter that validates HTTP upgrade `Origin` strictly against `WEB_ORIGIN` (spec 21 D23).
 */
export class OriginIoAdapter extends IoAdapter {
  constructor(
    appOrHttpServer: INestApplicationContext,
    private readonly allowedOrigin: string,
  ) {
    super(appOrHttpServer);
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    const serverOptions: Partial<ServerOptions> = {
      ...options,
      transports: ['websocket'],
      allowRequest: (req, callback) => {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        callback(null, isAllowedOrigin(origin, this.allowedOrigin));
      },
    };
    return super.createIOServer(port, serverOptions as ServerOptions);
  }
}
