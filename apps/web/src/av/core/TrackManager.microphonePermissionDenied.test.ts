import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TrackManager } from './TrackManager';
import { ensureAudioPermissions } from './microphonePublishing';

vi.mock('./microphonePublishing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./microphonePublishing')>();
  return {
    ...actual,
    ensureAudioPermissions: vi.fn(),
  };
});

describe('TrackManager microphone permission denied (no room)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects setMicrophoneEnabled(true), clears pending, does not call ensureConnected', async () => {
    vi.mocked(ensureAudioPermissions).mockResolvedValue(false);
    const ensureConnected = vi.fn(async () => {});

    const tm = new TrackManager({
      isDND: () => false,
      getRoom: () => null,
      isSignalOpen: () => false,
      onTrackPublished: vi.fn(),
      onAllTracksUnpublished: vi.fn(),
      ensureConnected,
    });

    await expect(tm.setMicrophoneEnabled(true)).rejects.toThrow('Microphone permission denied');
    expect(tm.state.microphone.pending).toBe(false);
    expect(ensureConnected).not.toHaveBeenCalled();
  });
});
