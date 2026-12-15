import { ParticipantEvent, RoomEvent, type Room } from 'livekit-client';

export function waitForPublishPermission(
  room: Room | null | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (!room || room.localParticipant.permissions?.canPublish !== false) return Promise.resolve(true);

  const participant = room.localParticipant;
  return new Promise<boolean>((resolve) => {
    const finish = (allowed: boolean) => {
      clearTimeout(timer);
      participant.off(ParticipantEvent.ParticipantPermissionsChanged, onPermissionsChanged);
      room.off(RoomEvent.Disconnected, onDisconnected);
      signal?.removeEventListener('abort', onDisconnected);
      resolve(allowed);
    };
    const onPermissionsChanged = () => {
      if (participant.permissions?.canPublish === true) finish(true);
    };
    const onDisconnected = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    participant.on(ParticipantEvent.ParticipantPermissionsChanged, onPermissionsChanged);
    room.on(RoomEvent.Disconnected, onDisconnected);
    signal?.addEventListener('abort', onDisconnected, { once: true });
  });
}
