/**
 * Timeouts of the public HTTP server, exercised over real sockets.
 *
 * Every case binds its own server on 127.0.0.1 with port 0 and talks to it
 * with a real client, so what is asserted is Node's own behaviour and not a
 * simulated clock. The cases wait in real time (7.5 s, 2.5 s, 3 s) and run
 * concurrently, which keeps the whole file at about eight seconds.
 *
 * Cleanup is per case: the resources of a case are registered under the id of
 * its task and afterEach closes exactly those. One shared list would let the
 * afterEach of a finished case close the server of a case that still runs.
 *
 * Only node:http and node:net are used; the ws library is a transitive
 * dependency and is not imported.
 */
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, type TestContext } from 'vitest';
import { applyHttpServerTimeouts, resolveHttpServerTimeouts, type HttpServerTimeouts } from './httpServerTimeouts.js';

const TEST_TIMEOUT_MS = 20_000;

/**
 * Longer than Node's default keep-alive timeout of 5 s plus its 1 s buffer,
 * with margin for a late timer on a loaded machine.
 */
const IDLE_WAIT_MS = 7_500;

/** Longer than the headers timeout of one second used by the headers cases. */
const HEADERS_WAIT_MS = 2_500;

/** Three times the one-second timeouts of the upgrade cases. */
const UPGRADE_WAIT_MS = 3_000;

const PING = 'ping';
const UPGRADE_REQUEST = 'GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: test-echo\r\n\r\n';
const PLAIN_REQUEST = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n';

/** A request whose header block never ends: no terminating empty line. */
const INCOMPLETE_REQUEST = 'GET / HTTP/1.1\r\nHost: x\r\n';

const ONE_KIB = Buffer.alloc(1024, 0x61);

const ONE_SECOND_EACH: HttpServerTimeouts = {
  keepAliveTimeoutMs: 1_000,
  headersTimeoutMs: 1_000,
  requestTimeoutMs: 1_000,
};

interface Resources {
  servers: http.Server[];
  agents: http.Agent[];
  sockets: net.Socket[];
}

const resourcesByTask = new Map<string, Resources>();

function resourcesFor(ctx: TestContext): Resources {
  const existing = resourcesByTask.get(ctx.task.id);
  if (existing) return existing;
  const created: Resources = { servers: [], agents: [], sockets: [] };
  resourcesByTask.set(ctx.task.id, created);
  return created;
}

/**
 * Teardown of one case. It does not wait for the close callback of the
 * server: closeAllConnections() only reaches sockets the HTTP server still
 * tracks, so after an upgrade the callback depends on the peer closing the
 * upgraded socket. The listening handle stops accepting at once and every
 * client socket and agent of the case is destroyed here.
 */
afterEach((ctx) => {
  const resources = resourcesByTask.get(ctx.task.id);
  if (!resources) return;
  resourcesByTask.delete(ctx.task.id);
  for (const socket of resources.sockets) socket.destroy();
  for (const agent of resources.agents) agent.destroy();
  for (const server of resources.servers) {
    server.closeAllConnections();
    server.close();
  }
});

interface ServerSetup {
  /** Node's own server options; the timeout cases shorten the check interval. */
  options?: http.ServerOptions;
  /** The timeouts to apply; without them the server keeps Node's defaults. */
  timeouts?: HttpServerTimeouts;
  /** The upgrade handler of the case, if it has one. */
  onUpgrade?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void;
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface RequestOptions {
  method: 'GET' | 'POST';
  body?: Buffer;
  onSocket?: (socket: net.Socket) => void;
}

interface RawReader {
  headers(): Promise<string>;
  bytes(count: number): Promise<string>;
}

interface Waiter {
  read: () => string | undefined;
  resolve: (value: string) => void;
}

/** Reads the request body completely, then answers with the client port. */
function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = JSON.stringify({ port: req.socket.remotePort });
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(body);
  });
}

/**
 * The upgrade handler of the websocket cases. It deliberately does NOT call
 * socket.setTimeout(0): the ws library does that on top
 * (node_modules/ws/lib/websocket.js:268), so leaving it out is the stricter
 * case and shows that the HTTP timeouts alone never touch an upgraded socket.
 */
function echoUpgrade(_req: http.IncomingMessage, socket: net.Socket, _head: Buffer): void {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test-echo\r\nConnection: Upgrade\r\n\r\n');
  socket.on('data', (chunk: Buffer) => {
    socket.write(chunk);
  });
}

async function startServer(ctx: TestContext, setup: ServerSetup = {}): Promise<number> {
  const server = setup.options ? http.createServer(setup.options, handler) : http.createServer(handler);
  if (setup.timeouts) applyHttpServerTimeouts(server, setup.timeouts);
  if (setup.onUpgrade) server.on('upgrade', setup.onUpgrade);
  resourcesFor(ctx).servers.push(server);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server did not bind a TCP port');
  return address.port;
}

function sendRequest(port: number, agent: http.Agent, options: RequestOptions): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {};
    if (options.body) headers['content-length'] = String(options.body.length);
    const request = http.request(
      { host: '127.0.0.1', port, path: '/', method: options.method, headers, agent },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    request.on('error', reject);
    if (options.onSocket) request.on('socket', options.onSocket);
    request.end(options.body);
  });
}

function connectRaw(ctx: TestContext, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    resourcesFor(ctx).sockets.push(socket);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/**
 * Buffered reader for a raw socket. Head and body of a response can arrive in
 * one chunk, so every wait reads from one shared buffer instead of from the
 * chunk that happens to trigger it.
 */
function createReader(socket: net.Socket): RawReader {
  let buffer = Buffer.alloc(0);
  const waiters: Waiter[] = [];

  const pump = (): void => {
    for (let index = waiters.length - 1; index >= 0; index--) {
      const waiter = waiters[index];
      const value = waiter.read();
      if (value === undefined) continue;
      waiters.splice(index, 1);
      waiter.resolve(value);
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    pump();
  });
  socket.on('close', pump);
  socket.on('error', pump);

  const wait = (read: () => string | undefined): Promise<string> =>
    new Promise((resolve) => {
      waiters.push({ read, resolve });
      pump();
    });

  return {
    headers: () =>
      wait(() => {
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return undefined;
        const head = buffer.subarray(0, end + 4).toString('latin1');
        buffer = buffer.subarray(end + 4);
        return head;
      }),
    bytes: (count: number) =>
      wait(() => {
        if (buffer.length < count) return undefined;
        const value = buffer.subarray(0, count).toString('latin1');
        buffer = buffer.subarray(count);
        return value;
      }),
  };
}

function readPort(body: string): number {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null || !('port' in parsed)) {
    throw new Error('the response body is not an object with a port');
  }
  const port = parsed.port;
  if (typeof port !== 'number') throw new Error('the response body has no numeric port');
  return port;
}

function readContentLength(head: string): number {
  const match = /^content-length:\s*(\d+)\s*$/im.exec(head);
  if (!match) throw new Error(`the response head has no content length: ${head}`);
  return Number(match[1]);
}

function waitForClose(socket: net.Socket): Promise<string> {
  return new Promise((resolve) => {
    socket.once('close', () => resolve('closed'));
    socket.once('error', () => resolve('closed'));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.concurrent('HTTP server timeouts over real sockets', () => {
  it.concurrent(
    'reuses an idle keep-alive connection after 7.5 s with the production defaults',
    async (ctx) => {
      const port = await startServer(ctx, { timeouts: resolveHttpServerTimeouts({}) });
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      resourcesFor(ctx).agents.push(agent);

      const first = await sendRequest(port, agent, { method: 'GET' });
      expect(first.status).toBe(200);
      expect(first.headers['keep-alive']).toContain('timeout=125');
      const firstPort = readPort(first.body);

      await sleep(IDLE_WAIT_MS);

      const second = await sendRequest(port, agent, { method: 'POST', body: ONE_KIB });
      expect(second.status).toBe(200);
      expect(readPort(second.body)).toBe(firstPort);
    },
    TEST_TIMEOUT_MS,
  );

  it.concurrent(
    'Node defaults close the same idle connection after 5 s plus the 1 s buffer',
    async (ctx) => {
      const port = await startServer(ctx);
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      resourcesFor(ctx).agents.push(agent);

      const clientSockets: net.Socket[] = [];
      const answer = await sendRequest(port, agent, {
        method: 'GET',
        onSocket: (socket) => clientSockets.push(socket),
      });
      expect(answer.status).toBe(200);
      const clientSocket = clientSockets[0];
      if (!clientSocket) throw new Error('the request never received a socket');
      let closed = false;
      clientSocket.on('close', () => {
        closed = true;
      });

      await sleep(IDLE_WAIT_MS);
      expect(closed).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it.concurrent(
    'headers timeout does not cut an idle keep-alive connection',
    async (ctx) => {
      const port = await startServer(ctx, {
        options: { connectionsCheckingInterval: 50 },
        timeouts: { keepAliveTimeoutMs: 5_000, headersTimeoutMs: 1_000, requestTimeoutMs: 1_000 },
      });
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      resourcesFor(ctx).agents.push(agent);

      const first = await sendRequest(port, agent, { method: 'GET' });
      const firstPort = readPort(first.body);

      await sleep(HEADERS_WAIT_MS);

      const second = await sendRequest(port, agent, { method: 'GET' });
      expect(second.status).toBe(200);
      expect(readPort(second.body)).toBe(firstPort);

      // Control: the same headers timeout cuts a request whose header block
      // never ends, so the idle connection above is not simply untested.
      const raw = await connectRaw(ctx, port);
      const reader = createReader(raw);
      raw.write(INCOMPLETE_REQUEST);
      const outcome = await Promise.race([
        reader.headers().then((head) => head.split('\r\n')[0] ?? ''),
        waitForClose(raw),
        sleep(HEADERS_WAIT_MS).then(() => 'still open'),
      ]);
      expect(outcome).toMatch(/^(HTTP\/1\.1 408|closed)/);
    },
    TEST_TIMEOUT_MS,
  );

  it.concurrent(
    'websocket upgrade is not cut by any HTTP timeout on a fresh connection',
    async (ctx) => {
      const port = await startServer(ctx, {
        options: { connectionsCheckingInterval: 50 },
        timeouts: ONE_SECOND_EACH,
        onUpgrade: echoUpgrade,
      });
      const raw = await connectRaw(ctx, port);
      const reader = createReader(raw);

      const handshake = reader.headers();
      raw.write(UPGRADE_REQUEST);
      expect(await handshake).toContain('101 Switching Protocols');

      await sleep(UPGRADE_WAIT_MS);

      const echo = reader.bytes(PING.length);
      raw.write(PING);
      expect(await echo).toBe(PING);
      expect(raw.destroyed).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it.concurrent(
    'websocket upgrade is not cut by any HTTP timeout on a reused connection',
    async (ctx) => {
      const port = await startServer(ctx, {
        options: { connectionsCheckingInterval: 50 },
        timeouts: ONE_SECOND_EACH,
        onUpgrade: echoUpgrade,
      });
      const raw = await connectRaw(ctx, port);
      const reader = createReader(raw);

      const head = reader.headers();
      raw.write(PLAIN_REQUEST);
      const answerHead = await head;
      const body = await reader.bytes(readContentLength(answerHead));
      expect(readPort(body)).toBe(raw.localPort);

      const handshake = reader.headers();
      raw.write(UPGRADE_REQUEST);
      expect(await handshake).toContain('101 Switching Protocols');

      await sleep(UPGRADE_WAIT_MS);

      const echo = reader.bytes(PING.length);
      raw.write(PING);
      expect(await echo).toBe(PING);
      expect(raw.destroyed).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
