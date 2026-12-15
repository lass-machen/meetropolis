import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorldRoom } from '../WorldRoom.js';
import { avSessionRef } from './avSessionRef.js';
import { collectDndPresences, resolveParticipantDnd, worldLivekitRoomName } from './dndPublishPolicy.js';

vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'dnd-policy-test-secret' }));

type PresenceRoom = Pick<WorldRoom, 'state' | 'worldAccess'>;

function room(
  overrides: { npc?: boolean; identity?: string; tenant?: string; user?: string; missing?: boolean } = {},
): PresenceRoom {
  return {
    state: {
      players: new Map([['sid', { identity: overrides.identity ?? 'user', isNpc: overrides.npc ?? false, dnd: true }]]),
    },
    worldAccess: {
      entryFor: () =>
        overrides.missing
          ? undefined
          : { tenantSlug: overrides.tenant ?? 'acme', userId: overrides.user ?? 'user', authSessionId: 'login' },
    },
  } as unknown as PresenceRoom;
}

afterEach(() => {
  globalThis.activeWorldRooms = undefined;
});

describe('DND publish policy', () => {
  it('names the tenant world room', () => {
    expect(worldLivekitRoomName('acme')).toBe('acme:world');
  });
  it('collects human presences from the process registry', () => {
    globalThis.activeWorldRooms = new Set([room() as WorldRoom]);
    expect(collectDndPresences('acme', 'user')).toEqual([{ dnd: true, authSessionId: 'login' }]);
  });
  it.each([{ npc: true }, { tenant: 'foreign' }, { identity: 'other' }, { user: 'other' }, { missing: true }])(
    'ignores an ineligible presence: %j',
    (overrides) => {
      expect(collectDndPresences('acme', 'user', [room(overrides)])).toEqual([]);
    },
  );
  it('leaves a participant without a presence undecided', () => {
    expect(resolveParticipantDnd([], null)).toBeNull();
    expect(collectDndPresences('acme', 'user')).toEqual([]);
  });
  it('lets the bound login decide rather than a different DND login', () => {
    expect(
      resolveParticipantDnd(
        [
          { dnd: false, authSessionId: 'bound' },
          { dnd: true, authSessionId: 'other' },
        ],
        avSessionRef('bound'),
      ),
    ).toBe(false);
  });
  it('fails closed across multiple presences of the bound login', () => {
    expect(
      resolveParticipantDnd(
        [
          { dnd: false, authSessionId: 'bound' },
          { dnd: true, authSessionId: 'bound' },
        ],
        avSessionRef('bound'),
      ),
    ).toBe(true);
  });
  it.each([null, avSessionRef('missing')])('uses OR when no login binds: %s', (ref) => {
    expect(
      resolveParticipantDnd(
        [
          { dnd: false, authSessionId: null },
          { dnd: true, authSessionId: 'other' },
        ],
        ref,
      ),
    ).toBe(true);
    expect(resolveParticipantDnd([{ dnd: false, authSessionId: null }], ref)).toBe(false);
  });
});
