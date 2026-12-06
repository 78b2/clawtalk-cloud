// Fake FreeSWITCH ESL server over node:net for integration tests (spec 21 §11.2).
// Speaks the real ESL wire protocol: auth/request, command/reply, api/response, text/event-json, text/disconnect-notice.
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { TEST_FS_ESL_PASSWORD } from './env.js';

interface ClientState {
  socket: net.Socket;
  authed: boolean;
  subscribed: boolean;
  buf: string;
}

export class FakeEslServer {
  private server: net.Server | undefined;
  private clients = new Set<ClientState>();
  private apiHandler: (cmd: string) => Promise<string> | string = () => '+OK';
  private bgapiHandler: (cmd: string, jobUuid: string) => Promise<{ reply?: string; result: string }> | { reply?: string; result: string } =
    (_cmd, jobUuid) => ({ result: `+OK ${jobUuid}` });
  public acceptAuth = true;
  public password = TEST_FS_ESL_PASSWORD;
  public readonly commandsReceived: string[] = [];
  /** `bgapi` command lines (without the `bgapi ` prefix and Job-UUID header). */
  public readonly bgapiCommands: string[] = [];
  /** Job-UUID used per `bgapi`, and whether the client supplied it (`Job-UUID:` header) or the server made it up. */
  public readonly bgapiJobUuids: Array<{ jobUuid: string; fromClient: boolean }> = [];
  public port = 0;

  async start(): Promise<number> {
    this.server = net.createServer((socket) => this.handleClient(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as net.AddressInfo).port;
    return this.port;
  }

  get address(): string {
    return `127.0.0.1:${this.port}`;
  }

  setApiHandler(fn: (cmd: string) => Promise<string> | string): void {
    this.apiHandler = fn;
  }

  setBgapiHandler(
    fn: (cmd: string, jobUuid: string) => Promise<{ reply?: string; result: string }> | { reply?: string; result: string },
  ): void {
    this.bgapiHandler = fn;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get authedClientCount(): number {
    return [...this.clients].filter((c) => c.authed).length;
  }

  async waitForAuthedClients(count: number, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.authedClientCount >= count) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`FakeEslServer timed out waiting for ${count} authed client(s); have ${this.authedClientCount}`);
  }

  sendEvent(eventObj: Record<string, string>): void {
    const json = JSON.stringify(eventObj);
    const frame = `Content-Type: text/event-json\nContent-Length: ${Buffer.byteLength(json, 'utf8')}\n\n${json}`;
    for (const c of this.clients) {
      if (c.authed && c.subscribed) c.socket.write(frame);
    }
  }

  sendDisconnectNotice(): void {
    const body = 'Disconnected, goodbye.\n';
    const frame = `Content-Type: text/disconnect-notice\nContent-Disposition: disconnect\nContent-Length: ${Buffer.byteLength(body)}\n\n${body}`;
    for (const c of this.clients) {
      c.socket.write(frame);
      c.socket.end();
    }
  }

  dropAllConnections(): void {
    for (const c of this.clients) c.socket.destroy();
    this.clients.clear();
  }

  async stop(): Promise<void> {
    this.dropAllConnections();
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private handleClient(socket: net.Socket): void {
    const state: ClientState = { socket, authed: false, subscribed: false, buf: '' };
    this.clients.add(state);
    socket.setEncoding('utf8');
    socket.write('Content-Type: auth/request\n\n');

    socket.on('data', (chunk: string) => {
      state.buf += chunk;
      for (;;) {
        const idx = state.buf.indexOf('\n\n');
        if (idx === -1) break;
        const cmd = state.buf.slice(0, idx).trim();
        state.buf = state.buf.slice(idx + 2);
        if (!cmd) continue;
        void this.handleCommand(state, cmd);
      }
    });

    const cleanup = () => this.clients.delete(state);
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private async handleCommand(state: ClientState, cmd: string): Promise<void> {
    this.commandsReceived.push(cmd);
    if (!state.authed) {
      if (cmd.startsWith('auth ')) {
        const pw = cmd.slice('auth '.length);
        if (this.acceptAuth && pw === this.password) {
          state.authed = true;
          state.socket.write('Content-Type: command/reply\nReply-Text: +OK accepted\n\n');
        } else {
          state.socket.write('Content-Type: command/reply\nReply-Text: -ERR invalid\n\n');
          state.socket.end();
        }
      }
      return;
    }

    if (cmd.startsWith('event json')) {
      state.subscribed = true;
      state.socket.write('Content-Type: command/reply\nReply-Text: +OK event listener enabled json\n\n');
      return;
    }

    if (cmd.startsWith('api ')) {
      const apiCmd = cmd.slice('api '.length);
      const out = await this.apiHandler(apiCmd);
      if (!state.socket.destroyed) {
        state.socket.write(`Content-Type: api/response\nContent-Length: ${Buffer.byteLength(out, 'utf8')}\n\n${out}`);
      }
      return;
    }

    if (cmd.startsWith('bgapi ')) {
      // Like FreeSWITCH: `bgapi <cmd>\nJob-UUID: <uuid>\n\n` uses the client's Job-UUID (spec 21 D19 "bgapi with our own
      // Job-UUID"); without that header FreeSWITCH makes one up and returns it in the reply.
      const [firstLine, ...headerLines] = cmd.split('\n');
      const bgCmd = firstLine!.slice('bgapi '.length).trim();
      this.bgapiCommands.push(bgCmd);
      const headerJob = headerLines.map((l) => /^Job-UUID:\s*(\S+)\s*$/i.exec(l.trim())?.[1]).find(Boolean);
      const customJobMatch = /^custom_job_uuid=(\S+)\s+/.exec(bgCmd);
      const jobUuid = headerJob ?? (customJobMatch ? customJobMatch[1]! : randomUUID());
      this.bgapiJobUuids.push({ jobUuid, fromClient: headerJob !== undefined });
      state.socket.write(`Content-Type: command/reply\nReply-Text: +OK Job-UUID: ${jobUuid}\nJob-UUID: ${jobUuid}\n\n`);
      const res = await this.bgapiHandler(bgCmd, jobUuid);
      if (!state.socket.destroyed) {
        this.sendEvent({
          'Event-Name': 'BACKGROUND_JOB',
          'Job-UUID': jobUuid,
          'Job-Command': bgCmd.split(' ')[0] ?? 'bgapi',
          'Event-Date-Timestamp': String(Date.now() * 1000),
          _body: res.result,
        });
      }
      return;
    }

    state.socket.write('Content-Type: command/reply\nReply-Text: +OK\n\n');
  }
}
