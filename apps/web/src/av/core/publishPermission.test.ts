import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParticipantEvent, Room, RoomEvent } from 'livekit-client';
import { waitForPublishPermission } from './publishPermission';

describe('waitForPublishPermission', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([null, undefined])('resolves immediately without a room (%s)', async (room) => {
    await expect(waitForPublishPermission(room, 5000)).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, undefined])('resolves immediately when canPublish is %s', async (canPublish) => {
    const room = new Room();
    Object.defineProperty(room.localParticipant, 'permissions', { value: { canPublish } });
    await expect(waitForPublishPermission(room, 5000)).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves immediately without permissions', async () => {
    const room = new Room();
    expect(room.localParticipant.permissions).toBeUndefined();
    await expect(waitForPublishPermission(room, 5000)).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  function deniedRoom() {
    const room = new Room();
    const permissions = { canPublish: false };
    Object.defineProperty(room.localParticipant, 'permissions', { value: permissions });
    return { room, permissions };
  }

  function expectCleanedUp(room: Room, initialListeners: number, initialRoomListeners: number) {
    expect(room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged)).toBe(initialListeners);
    expect(room.listenerCount(RoomEvent.Disconnected)).toBe(initialRoomListeners);
    expect(vi.getTimerCount()).toBe(0);
  }

  it('waits for the local permission grant and removes listeners and timer', async () => {
    const { room, permissions } = deniedRoom();
    const listeners = room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged);
    const roomListeners = room.listenerCount(RoomEvent.Disconnected);
    let settled = false;
    const result = waitForPublishPermission(room, 5000).then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    permissions.canPublish = true;
    room.localParticipant.emit(ParticipantEvent.ParticipantPermissionsChanged);
    await expect(result).resolves.toBe(true);
    expectCleanedUp(room, listeners, roomListeners);
  });

  it('ignores permission events until canPublish is explicitly true', async () => {
    const { room, permissions } = deniedRoom();
    let settled = false;
    const result = waitForPublishPermission(room, 5000).then((value) => {
      settled = true;
      return value;
    });
    room.localParticipant.emit(ParticipantEvent.ParticipantPermissionsChanged);
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    permissions.canPublish = true;
    room.localParticipant.emit(ParticipantEvent.ParticipantPermissionsChanged);
    await expect(result).resolves.toBe(true);
  });

  it('times out at the requested deadline and removes listeners and timer', async () => {
    const { room } = deniedRoom();
    const listeners = room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged);
    const roomListeners = room.listenerCount(RoomEvent.Disconnected);
    const result = waitForPublishPermission(room, 1234);
    await vi.advanceTimersByTimeAsync(1234);
    await expect(result).resolves.toBe(false);
    expectCleanedUp(room, listeners, roomListeners);
  });

  it('resolves false on disconnect and removes listeners and timer', async () => {
    const { room } = deniedRoom();
    const listeners = room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged);
    const roomListeners = room.listenerCount(RoomEvent.Disconnected);
    const result = waitForPublishPermission(room, 5000);
    room.emit(RoomEvent.Disconnected);
    await expect(result).resolves.toBe(false);
    expectCleanedUp(room, listeners, roomListeners);
  });

  it.each([false, true])(
    'cancels a permission wait (already aborted=%s) and removes listeners and timer',
    async (aborted) => {
      const { room } = deniedRoom();
      const listeners = room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged);
      const roomListeners = room.listenerCount(RoomEvent.Disconnected);
      const controller = new AbortController();
      if (aborted) controller.abort();
      let result: boolean | undefined;
      void waitForPublishPermission(room, 5000, controller.signal).then((allowed) => (result = allowed));
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(result).toBe(false);
      expectCleanedUp(room, listeners, roomListeners);
    },
  );
});
