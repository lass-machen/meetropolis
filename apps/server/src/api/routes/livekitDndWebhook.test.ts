import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { AccessToken } from 'livekit-server-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerLivekitDndWebhook } from './livekitDndWebhook.js';
const sync = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../rooms/lifecycle/dndPublishEnforcer.js', () => ({ requestDndPublishSync: sync }));

beforeEach(() => {
  vi.stubEnv('LIVEKIT_API_KEY', 'webhook-test-key');
  vi.stubEnv('LIVEKIT_API_SECRET', 'webhook-test-secret-at-least-thirty-two');
  sync.mockReset().mockReturnValue(true);
});
afterEach(() => vi.unstubAllEnvs());

function app() {
  const app = express();
  registerLivekitDndWebhook(app);
  app.use(express.json());
  app.use((_req, res) => {
    res.sendStatus(429);
  });
  return app;
}
async function post(event: string, room = 'acme:world', identity = 'user', tamper = false) {
  const body = JSON.stringify({ event, room: { name: room }, participant: { identity } });
  const token = new AccessToken('webhook-test-key', 'webhook-test-secret-at-least-thirty-two');
  token.sha256 = createHash('sha256')
    .update(tamper ? 'different body' : body)
    .digest('base64');
  return request(app())
    .post('/internal/livekit/webhook')
    .set('Content-Type', 'application/webhook+json')
    .set('Authorization', await token.toJwt())
    .send(body);
}
it.each([
  ['participant_joined', 'normal'],
  ['track_published', 'high'],
])('syncs signed %s with priority %s', async (event, priority) => {
  expect((await post(event)).status).toBe(204);
  expect(sync).toHaveBeenCalledWith('acme', 'user', priority);
});
it('rejects a signature for another body', async () => {
  expect((await post('participant_joined', 'acme:world', 'user', true)).status).toBe(401);
  expect(sync).not.toHaveBeenCalled();
});
it('rejects a token signed with another key', async () => {
  const body = JSON.stringify({ event: 'participant_joined' });
  const token = new AccessToken('webhook-test-key', 'wrong-secret');
  token.sha256 = createHash('sha256').update(body).digest('base64');
  const res = await request(app())
    .post('/internal/livekit/webhook')
    .set('Content-Type', 'application/webhook+json')
    .set('Authorization', await token.toJwt())
    .send(body);
  expect(res.status).toBe(401);
});
it.each(['acme:other', 'world', ':world'])('ignores a different room %s', async (room) => {
  expect((await post('participant_joined', room)).status).toBe(204);
  expect(sync).not.toHaveBeenCalled();
});
it.each(['probe', 'svc-transcriber', 'npc-one'])('ignores reserved identity %s', async (identity) => {
  expect((await post('track_published', 'acme:world', identity)).status).toBe(204);
  expect(sync).not.toHaveBeenCalled();
});
it('ignores other event types', async () => {
  expect((await post('participant_left')).status).toBe(204);
  expect(sync).not.toHaveBeenCalled();
});
it('returns unavailable without configured webhook verification', async () => {
  vi.stubEnv('LIVEKIT_API_SECRET', '');
  expect((await post('participant_joined')).status).toBe(503);
  expect(sync).not.toHaveBeenCalled();
});
it('bounds raw request bodies', async () => {
  const res = await request(app())
    .post('/internal/livekit/webhook')
    .set('Content-Type', 'application/webhook+json')
    .send('x'.repeat(65 * 1024));
  expect(res.status).toBe(413);
});
it.each(['/INTERNAL/livekit/webhook', '/internal/LiveKit/Webhook'])(
  'matches %s only in its exact spelling',
  async (path) => {
    const res = await request(app()).post(path).set('Content-Type', 'application/webhook+json').send('{}');
    // Falls through to the fallback of the test app instead of the webhook handler.
    expect(res.status).toBe(429);
    expect(sync).not.toHaveBeenCalled();
  },
);
