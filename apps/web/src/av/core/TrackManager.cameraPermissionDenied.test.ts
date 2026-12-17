import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TrackManager } from './TrackManager';
import { ensureVideoPermissions } from './cameraPublishing';

vi.mock('./cameraPublishing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cameraPublishing')>();
  return {
    ...actual,
    ensureVideoPermissions: vi.fn(),
  };
});

describe('TrackManager camera permission denied (no room)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects setCameraEnabled(true), clears pending, does not call ensureConnected', async () => {
    vi.mocked(ensureVideoPermissions).mockResolvedValue(false);
    const ensureConnected = vi.fn(async () => {});

    const tm = new TrackManager({
      isDND: () => false,
      getRoom: () => null,
      isSignalOpen: () => false,
      onTrackPublished: vi.fn(),
      onAllTracksUnpublished: vi.fn(),
      ensureConnected,
    });

    await expect(tm.setCameraEnabled(true)).rejects.toThrow('Camera permission denied');
    expect(tm.state.camera.pending).toBe(false);
    expect(ensureConnected).not.toHaveBeenCalled();
  });
});
