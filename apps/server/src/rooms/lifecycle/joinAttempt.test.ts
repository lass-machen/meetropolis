import { describe, expect, it } from 'vitest';
import type { Client } from '@colyseus/core';
import type { WorldRoom } from '../WorldRoom.js';
import { hasNewerJoinAttempt, rememberJoinAttempt } from './joinAttempt.js';

const instance = 'instance-0123456789';

function client(identity: string, seq: number, clientInstance = instance): Client {
  const result = {
    sessionId: `sid-${identity}-${seq}`,
    auth: { identity, isNpc: false, zonePrivacyVersion: 1 },
  } as Client;
  rememberJoinAttempt(result, { instance: clientInstance, seq });
  return result;
}

function rooms(...clients: Client[]): Set<WorldRoom> {
  // Only the active client list is read by this predicate; no room lifecycle or DB.
  return new Set([{ clients } as WorldRoom]);
}

describe('hasNewerJoinAttempt', () => {
  it('finds a newer attempt of the same identity and instance across rooms', () => {
    const joining = client('user-1', 1);
    const active = new Set([...rooms(joining), ...rooms(client('user-1', 2))]);
    expect(hasNewerJoinAttempt(active, joining, 'user-1', { instance, seq: 1 })).toBe(true);
  });

  it.each([
    ['different identity', 'user-2', 2, instance],
    ['different instance', 'user-1', 2, 'other-instance-012345'],
    ['older attempt', 'user-1', 1, instance],
    ['equal attempt', 'user-1', 2, instance],
  ])('ignores a client with %s', (_label, identity, seq, clientInstance) => {
    const joining = client('user-1', 2);
    expect(
      hasNewerJoinAttempt(rooms(client(identity, seq, clientInstance)), joining, 'user-1', { instance, seq: 2 }),
    ).toBe(false);
  });

  it('ignores the joining client itself even if its remembered sequence is newer', () => {
    const joining = client('user-1', 3);
    expect(hasNewerJoinAttempt(rooms(joining), joining, 'user-1', { instance, seq: 2 })).toBe(false);
  });

  it('ignores clients without attempt metadata or authenticated identity', () => {
    const joining = client('user-1', 1);
    const missingAttempt = { sessionId: 'legacy', auth: joining.auth } as Client;
    const missingAuth = { sessionId: 'unauthenticated' } as Client;
    rememberJoinAttempt(missingAuth, { instance, seq: 2 });
    expect(hasNewerJoinAttempt(rooms(missingAttempt, missingAuth), joining, 'user-1', { instance, seq: 1 })).toBe(
      false,
    );
  });
});
