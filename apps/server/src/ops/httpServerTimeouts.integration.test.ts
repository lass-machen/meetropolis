/**
 * Keep-alive timeout of the running server. Node advertises the idle timeout
 * of a keep-alive connection in the `Keep-Alive` response header, so that
 * header is the observable proof that the resolved timeouts reach the real
 * HTTP server: a unit test on the resolver cannot see a server that never
 * applies them. Spawns the real server process. The port comes from the
 * environment or, if that key is unset, from an ephemeral loopback bind whose
 * assigned port is read back. Credentials are generated at runtime and never
 * logged.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HTTP_KEEP_ALIVE_TIMEOUT_KEY } from './httpServerTimeouts.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(HERE, '..', '..');
const PORT_KEY = 'HTTP_TIMEOUTS_TEST_PORT';
const READY_PATH = '/healthz';
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 20_000;
const PORT_PROBE_MS = 5_000;
const KILL_GRACE_MS = 5_000;

interface RunningServer {
  child: ChildProcess;
  port: number;
}

interface KeepAliveResponse {
  status: number;
  keepAlive: string | undefined;
}

const children: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(children.splice(0).map((child) => stopChild(child)));
}, STOP_TIMEOUT_MS + KILL_GRACE_MS);

describe('http server keep-alive timeout', { timeout: 180_000 }, () => {
  it('the running server advertises the 125 s keep-alive timeout by default', async () => {
    const server = await startServer();
    const response = await readKeepAliveHeader(server.port);
    expect(response.status).toBe(200);
    // 125 s is the server's own default (125000 ms). Node's built-in default
    // of 5 s would answer `timeout=5` here.
    expect(response.keepAlive).toContain('timeout=125');
  });

  it('HTTP_KEEP_ALIVE_TIMEOUT_MS reaches the running server', async () => {
    const server = await startServer({ keepAliveTimeoutMs: '95000' });
    const response = await readKeepAliveHeader(server.port);
    expect(response.status).toBe(200);
    expect(response.keepAlive).toContain('timeout=95');
  });

  it('an invalid timeout setting stops the start', async () => {
    const port = await allocatePort(PORT_KEY);
    await assertPortFree(port);
    const child = startChild({ port, keepAliveTimeoutMs: 'not-a-number' });
    expect(await waitForListeningOrExit(child, port)).toBe('exited');
    expect(child.exitCode).toBe(1);
  });
});

async function startServer(options: { keepAliveTimeoutMs?: string } = {}): Promise<RunningServer> {
  const port = await allocatePort(PORT_KEY);
  await assertPortFree(port);
  const child = startChild({ port, keepAliveTimeoutMs: options.keepAliveTimeoutMs });
  const outcome = await waitForListeningOrExit(child, port);
  expect(outcome).toBe('listening');
  return { child, port };
}

function startChild(options: { port: number; keepAliveTimeoutMs: string | undefined }): ChildProcess {
  const child = spawn(process.execPath, [resolveTsx(), 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: childEnv(options),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {
    // Drain so a chatty child never blocks on a full pipe.
  });
  child.stderr?.on('data', () => {
    // Drain; never echo. The child env holds runtime credentials.
  });
  children.push(child);
  return child;
}

function childEnv(options: { port: number; keepAliveTimeoutMs: string | undefined }): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    NODE_ENV: 'production',
    NODE_OPTIONS: '--no-warnings',
    PORT: String(options.port),
    // The server refuses to start without an origin allowlist. This test does
    // not exercise the origin rules, it only needs the server to come up.
    CORS_ORIGIN: 'https://app.example',
    DATABASE_URL: requiredDatabaseUrl(),
    LIVEKIT_API_KEY: syntheticSecret(),
    LIVEKIT_API_SECRET: syntheticSecret(),
    JWT_SECRET: syntheticSecret(),
    API_TOKEN_PEPPER: syntheticSecret(),
    DOTENV_CONFIG_PATH: emptyEnvFile(),
    LOG_LEVEL: 'error',
  };
  // No HTTP_* key is set unless the case asks for one, so the default case
  // measures the server's own default and not an inherited value.
  if (options.keepAliveTimeoutMs !== undefined) {
    env[HTTP_KEEP_ALIVE_TIMEOUT_KEY] = options.keepAliveTimeoutMs;
  }
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  return env;
}

function requiredDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('DATABASE_URL is required');
  }
  return url;
}

function syntheticSecret(): string {
  return randomBytes(32).toString('hex');
}

let emptyEnvPath: string | undefined;

function emptyEnvFile(): string {
  if (emptyEnvPath === undefined) {
    emptyEnvPath = path.join(os.tmpdir(), `http-timeouts-empty-env-${process.pid}`);
    fs.writeFileSync(emptyEnvPath, '');
  }
  return emptyEnvPath;
}

function resolveTsx(): string {
  const scopedRequire = createRequire(path.join(SERVER_DIR, 'package.json'));
  const packagePath = scopedRequire.resolve('tsx/package.json');
  const cliPath = path.join(path.dirname(packagePath), 'dist', 'cli.mjs');
  if (!fs.existsSync(cliPath)) {
    throw new Error('tsx runner is missing');
  }
  return cliPath;
}

async function allocatePort(key: string): Promise<number> {
  const raw = process.env[key];
  if (raw !== undefined && raw !== '') {
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${key} must be set to an integer between 1 and 65535`);
    }
    return port;
  }
  return reserveLoopbackPort();
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('failed to reserve a loopback port'));
        return;
      }
      const port = address.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`test port ${port} did not refuse a connection in time`));
    }, PORT_PROBE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`test port ${port} is already in use; refusing a foreign process`));
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      if (errnoCode(error) === 'ECONNREFUSED') {
        resolve();
      } else {
        reject(error);
      }
    });
  });
}

/**
 * One GET on a pooled connection: a keep-alive agent is what makes Node answer
 * with `Connection: keep-alive` plus the advertised idle timeout.
 */
function readKeepAliveHeader(port: number): Promise<KeepAliveResponse> {
  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: true });
    const request = http.request({ host: '127.0.0.1', port, path: READY_PATH, method: 'GET', agent }, (response) => {
      response.resume();
      response.once('end', () => {
        agent.destroy();
        const header = response.headers['keep-alive'];
        resolve({
          status: response.statusCode ?? 0,
          keepAlive: Array.isArray(header) ? header.join(', ') : header,
        });
      });
    });
    request.once('error', (error) => {
      agent.destroy();
      reject(error);
    });
    request.end();
  });
}

async function waitForListeningOrExit(child: ChildProcess, port: number): Promise<'listening' | 'exited'> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return 'exited';
    if (await answersHttp(port)) return 'listening';
    await sleep(50);
  }
  throw new Error('server neither listened nor exited');
}

/**
 * Whether the port already answers HTTP. A refused connection is the expected
 * state while the child is still starting up, so it is not an error here; any
 * HTTP answer means the listener is up.
 */
async function answersHttp(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${READY_PATH}`);
    await response.text();
    return true;
  } catch {
    return false;
  }
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      const exitTimer = setTimeout(resolve, KILL_GRACE_MS);
      if (typeof exitTimer.unref === 'function') exitTimer.unref();
      child.once('exit', () => {
        clearTimeout(exitTimer);
        resolve();
      });
    }, STOP_TIMEOUT_MS);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    child.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
