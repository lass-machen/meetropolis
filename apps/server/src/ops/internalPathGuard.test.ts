import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { foldsToInternalNamespace, internalPathGuard } from './internalPathGuard.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({ logger: { warn } }));

// Express matches routes case-insensitively by default, exactly like the
// enterprise loader routes registered with app.get('/internal/...').
const hits: string[] = [];
let server: http.Server;
let port: number;

beforeAll(async () => {
  const app = express();
  app.use(internalPathGuard());
  app.post('/internal/livekit/webhook', (req, res) => {
    hits.push(req.path);
    res.sendStatus(204);
  });
  app.get('/internal/transcription/tenants', (req, res) => {
    hits.push(req.path);
    res.sendStatus(200);
  });
  app.use((_req, res) => {
    res.sendStatus(418);
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  hits.length = 0;
  warn.mockClear();
});

/** Raw request: the path goes on the wire exactly as written, nothing is normalized. */
function send(method: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('internalPathGuard', () => {
  it.each([
    ['POST', '/internal/livekit/webhook', 204],
    ['POST', '/internal/livekit/webhook/', 204],
    ['GET', '/internal/transcription/tenants', 200],
  ])('lets the canonical spelling %s %s reach its route', async (method, path, status) => {
    expect(await send(method, path)).toBe(status);
    expect(hits).toHaveLength(1);
  });

  it.each([
    ['POST', '/INTERNAL/livekit/webhook'],
    ['POST', '/Internal/LiveKit/Webhook'],
    ['POST', '/iNTERNAL/livekit/webhook/'],
    ['GET', '/INTERNAL/transcription/tenants'],
    ['GET', '/INTERNAL'],
    ['GET', '/Internal/'],
    ['POST', '/%69nternal/livekit/webhook'],
    ['POST', '/%49NTERNAL/livekit/webhook'],
    ['POST', '/%2569nternal/livekit/webhook'],
    ['POST', '/internal%2Flivekit/webhook'],
    ['POST', '/internal%2flivekit/webhook'],
    ['POST', '//internal/livekit/webhook'],
    ['POST', '//INTERNAL/livekit/webhook'],
    ['POST', '/./internal/livekit/webhook'],
    ['POST', '/x/../internal/livekit/webhook'],
    ['POST', '/%2e/internal/livekit/webhook'],
    ['POST', '/\\internal/livekit/webhook'],
    ['POST', 'http://api.example/INTERNAL/livekit/webhook'],
  ])('answers 404 for the non-canonical spelling %s %s', async (method, path) => {
    expect(await send(method, path)).toBe(404);
    expect(hits).toEqual([]);
    // The path is attacker-controlled and never logged.
    expect(warn).toHaveBeenCalledWith({ event: 'http.internal_path_rejected', method });
  });

  it.each(['/internalize', '/api/internal/x', '/healthz', '/p1/internal/x', '/%zz/internal'])(
    'leaves %s outside the internal namespace alone',
    async (path) => {
      expect(await send('GET', path)).toBe(418);
    },
  );
});

describe('foldsToInternalNamespace', () => {
  it.each([
    ['/internal', true],
    ['/INTERNAL/x', true],
    ['/%69nternal', true],
    ['/a/b/../../internal/x', true],
    ['/internalx', false],
    ['/', false],
    ['', false],
    ['/../internal', true],
  ])('%s → %s', (path, expected) => {
    expect(foldsToInternalNamespace(path)).toBe(expected);
  });
});
