import { afterEach, describe, expect, it, vi } from 'vitest';
import { unmutedAudioForIdentity } from '../../../e2e/av/remoteAudio';

class TestStream {
  constructor(private readonly tracks: Array<{ id: string; enabled: boolean; muted: boolean; readyState: string }>) {}
  getAudioTracks() {
    return this.tracks;
  }
}

function audio(identity: string, sid: string, overrides = {}) {
  const element = document.createElement('audio');
  element.dataset.participantIdentity = identity;
  element.dataset.avRemote = sid;
  Object.defineProperty(element, 'srcObject', {
    value: new TestStream([{ id: `${sid}-mic`, enabled: true, muted: false, readyState: 'live', ...overrides }]),
  });
  return element;
}

afterEach(() => vi.unstubAllGlobals());

describe('DND sender audio measurement', () => {
  it('ignores live audio from another sender in a parallel test', () => {
    vi.stubGlobal('MediaStream', TestStream);
    expect(unmutedAudioForIdentity([audio('other-test-sender', 'other')], 'sender')).toEqual([]);
  });

  it('counts only live unmuted tracks belonging to the requested sender identity', () => {
    vi.stubGlobal('MediaStream', TestStream);
    const elements = [audio('other-test-sender', 'other'), audio('sender', 'own')];
    expect(unmutedAudioForIdentity(elements, 'sender')).toEqual([{ participantSid: 'own', trackId: 'own-mic' }]);
  });

  it.each([{ enabled: false }, { muted: true }, { readyState: 'ended' }])(
    'ignores silent sender tracks (%j)',
    (flags) => {
      vi.stubGlobal('MediaStream', TestStream);
      expect(unmutedAudioForIdentity([audio('sender', 'own', flags)], 'sender')).toEqual([]);
    },
  );
});
