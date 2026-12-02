/**
 * Two seat reservations of one login session must carry two room session ids.
 * Colyseus adopts `authData.sessionId` as the room session id when the auth
 * result has one, so the world auth must never carry a field of that name.
 *
 * The database-backed counterpart (takeover, AV presence) is
 * worldSessionPerJoin.integration.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../db.js', async () => {
  const { makeFakePrisma } = await import('../../testUtils/matchmakeHarness.js');
  return { createPrismaClient: () => makeFakePrisma() };
});

import {
  disposeAllRooms,
  startMatchmakeServer,
  stopMatchmakeServer,
  type MatchmakeTestServer,
} from '../../testUtils/matchmakeHarness.js';
import { memberAuth } from '../../testUtils/worldAuthStub.js';
import { WorldRoom } from '../WorldRoom.js';

let server: MatchmakeTestServer;

async function reservedSessionId(): Promise<string> {
  const response = await fetch(`${server.base}/matchmake/joinOrCreate/world`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant: 'acme' }),
  });
  const body = (await response.json()) as { sessionId?: unknown };
  if (typeof body.sessionId !== 'string') throw new Error(`no seat reserved: ${JSON.stringify(body)}`);
  return body.sessionId;
}

beforeAll(async () => {
  server = await startMatchmakeServer();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeAllRooms();
});

afterAll(async () => {
  await stopMatchmakeServer(server);
});

describe('seat reservations of one login session', () => {
  it('get two room session ids, neither being the login session id', async () => {
    const auth = memberAuth('acme');
    vi.spyOn(WorldRoom, 'onAuth').mockResolvedValue(auth);

    const first = await reservedSessionId();
    const second = await reservedSessionId();

    expect(second).not.toBe(first);
    expect([first, second]).not.toContain(auth.authSessionId);
  });
});
