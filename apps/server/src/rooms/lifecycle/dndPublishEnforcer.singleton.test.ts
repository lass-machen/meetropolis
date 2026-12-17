import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ParticipantInfo, ParticipantPermission } from 'livekit-server-sdk';
import type { WorldRoom } from '../WorldRoom.js';

const mocks = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), construct: vi.fn(), warn: vi.fn() }));
vi.mock('livekit-server-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('livekit-server-sdk')>()),
  RoomServiceClient: class {
    constructor(...args: unknown[]) {
      mocks.construct(...args);
    }
    getParticipant = mocks.get;
    updateParticipant = mocks.update;
  },
}));
vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: mocks.warn, debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'dnd-singleton-test-secret' }));

type EnforcerModule = typeof import('./dndPublishEnforcer.js');
let current: EnforcerModule;
let participant: ParticipantInfo;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubEnv('LIVEKIT_URL', 'wss://sfu.invalid');
  vi.stubEnv('LIVEKIT_API_KEY', 'test-key');
  vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret');
  current = await import('./dndPublishEnforcer.js');
  const { avSessionMetadata } = await import('./avSessionRef.js');
  participant = new ParticipantInfo({
    metadata: avSessionMetadata('login'),
    permission: new ParticipantPermission({ canPublish: true, canPublishData: true }),
  });
  mocks.get.mockReset().mockResolvedValue(participant);
  mocks.update.mockReset().mockResolvedValue(participant);
  globalThis.activeWorldRooms = new Set([world()]);
});

afterEach(async () => {
  await current.stopDndPublishEnforcement();
  globalThis.activeWorldRooms = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function world(): WorldRoom {
  return {
    state: { players: new Map([['sid', { identity: 'user', isNpc: false, dnd: true }]]) },
    worldAccess: { entryFor: () => ({ tenantSlug: 'acme', userId: 'user', authSessionId: 'login' }) },
  } as unknown as WorldRoom;
}

it('lazily uses the admin API with cloned permissions and no metadata replacement', async () => {
  expect(current.requestDndPublishSync('acme', 'user')).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.construct).toHaveBeenCalledWith('https://sfu.invalid', 'test-key', 'test-secret', { requestTimeout: 3 });
  expect(mocks.get).toHaveBeenCalledWith('acme:world', 'user');
  expect(mocks.update).toHaveBeenCalledWith('acme:world', 'user', {
    permission: expect.objectContaining({ canPublish: false, canPublishData: true }),
  });
  expect(participant.permission?.canPublish).toBe(true);
});

it.each([{ code: 'not_found' }, { status: 404 }])('maps absence to delayed rechecks: %j', async (error) => {
  mocks.get.mockRejectedValueOnce(error);
  current.requestDndPublishSync('acme', 'user');
  await vi.advanceTimersByTimeAsync(999);
  expect(mocks.get).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.get).toHaveBeenCalledTimes(3);
  expect(mocks.update).toHaveBeenCalledTimes(1);
});

it('retries other admin errors as failures rather than absence', async () => {
  mocks.get.mockRejectedValueOnce({ code: 'permission_denied', status: 403 });
  current.requestDndPublishSync('acme', 'user');
  await vi.advanceTimersByTimeAsync(499);
  expect(mocks.get).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.update).toHaveBeenCalledTimes(1);
});

it('warns once and accepts nothing without LiveKit configuration', () => {
  vi.stubEnv('LIVEKIT_URL', '');
  expect(current.requestDndPublishSync('acme', 'user')).toBe(false);
  current.ensureDndPublishEnforcement();
  expect(current.requestDndPublishSync('acme', 'user')).toBe(false);
  expect(mocks.construct).not.toHaveBeenCalled();
  expect(mocks.warn.mock.calls.filter(([value]) => value.event === 'av.dnd_publish_disabled')).toHaveLength(1);
});

it('keeps running work across ensure and starts a fresh epoch only when explicitly restarted', async () => {
  mocks.get.mockResolvedValue(null);
  expect(current.requestDndPublishSync('acme', 'user')).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  current.ensureDndPublishEnforcement();
  expect(mocks.construct).toHaveBeenCalledTimes(1);
  await current.stopDndPublishEnforcement();
  expect(current.requestDndPublishSync('acme', 'user')).toBe(false);
  current.ensureDndPublishEnforcement();
  expect(current.requestDndPublishSync('acme', 'user')).toBe(true);
  expect(mocks.construct).toHaveBeenCalledTimes(2);
});

it('takes the verified tenant and user from the world entry and skips NPCs and missing entries', async () => {
  const room = world();
  expect(current.requestDndPublishSyncFor(room, 'sid')).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.get).toHaveBeenCalledWith('acme:world', 'user');
  room.state.players.get('sid')!.isNpc = true;
  expect(current.requestDndPublishSyncFor(room, 'sid')).toBe(false);
  room.state.players.get('sid')!.isNpc = false;
  room.worldAccess.entryFor = () => undefined;
  expect(current.requestDndPublishSyncFor(room, 'sid')).toBe(false);
  expect(current.requestDndPublishSyncFor(room, 'missing')).toBe(false);
  for (const identity of ['npc-agent', 'svc-transcriber', 'probe'])
    expect(current.requestDndPublishSync('acme', identity)).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.get).toHaveBeenCalledTimes(2);
});
