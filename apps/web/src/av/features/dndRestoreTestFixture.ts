import { vi } from 'vitest';
import { ParticipantEvent, Room } from 'livekit-client';
import { TrackManager } from '../core/TrackManager';
import { waitForPublishPermission } from '../core/publishPermission';
import { PublishingManager } from '../manager/publishingManager';
import { DoNotDisturb } from './DoNotDisturb';
import { AVManager } from '../avManager';

export function dndRestoreFixture() {
  const room = new Room();
  let currentRoom = room;
  const permissions = { canPublish: false };
  Object.defineProperty(room.localParticipant, 'permissions', { value: permissions });
  const media = { microphone: true, camera: true };
  // A variable, not an inline literal: branches that add the isDND gate to
  // TrackManagerDeps then accept it, branches without it ignore it.
  // Track methods are mocked below; DND gating runs through DoNotDisturb.
  const trackManagerDeps = {
    isDND: () => false,
    getRoom: () => currentRoom,
    isSignalOpen: () => true,
    onTrackPublished: () => {},
    onAllTracksUnpublished: () => {},
    ensureConnected: async () => {},
  };
  const trackManager = new TrackManager(trackManagerDeps);
  const mic = vi.spyOn(trackManager, 'setMicrophoneEnabled').mockImplementation((enabled) => {
    media.microphone = enabled;
    return Promise.resolve();
  });
  const cam = vi.spyOn(trackManager, 'setCameraEnabled').mockImplementation((enabled) => {
    media.camera = enabled;
    return Promise.resolve();
  });
  const deps = {
    getRoom: () => currentRoom,
    waitForPublishPermission: (ms: number, signal?: AbortSignal) => waitForPublishPermission(room, ms, signal),
    setMicrophoneEnabled: (enabled: boolean) => trackManager.setMicrophoneEnabled(enabled),
    setCameraEnabled: (enabled: boolean) => trackManager.setCameraEnabled(enabled),
    stopScreenshare: async () => {},
    isMicrophoneEnabled: () => media.microphone,
    isCameraEnabled: () => media.camera,
    muteAllRemote: () => {},
    restoreAllRemote: () => {},
  };
  const dnd = new DoNotDisturb(deps);
  const publishing = new PublishingManager({ trackManager, dnd });
  const grant = () => {
    permissions.canPublish = true;
    room.localParticipant.emit(ParticipantEvent.ParticipantPermissionsChanged);
  };
  return { room, media, mic, cam, dnd, publishing, grant, replaceRoom: () => (currentRoom = new Room()) };
}

export function managerDndRestoreFixture() {
  const fixture = dndRestoreFixture();
  const manager = new AVManager({ baseUrl: 'http://localhost:2568', identity: 'dnd-test', useVideo: true });
  manager.current = fixture.room;
  const tracks = manager['trackManager'];
  vi.spyOn(tracks, 'isMicrophoneEnabled', 'get').mockImplementation(() => fixture.media.microphone);
  vi.spyOn(tracks, 'isCameraEnabled', 'get').mockImplementation(() => fixture.media.camera);
  vi.spyOn(tracks, 'setMicrophoneEnabled').mockImplementation((enabled) => fixture.mic(enabled));
  vi.spyOn(tracks, 'setCameraEnabled').mockImplementation((enabled) => fixture.cam(enabled));
  let releaseLeave: () => void = () => {};
  vi.spyOn(tracks, 'stopAllTracks').mockImplementation(() => new Promise<void>((resolve) => (releaseLeave = resolve)));
  return { ...fixture, manager, dnd: manager['dnd'], releaseLeave: () => releaseLeave() };
}
