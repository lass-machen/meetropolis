import { describe, it, expect, vi, afterEach } from 'vitest';
import Phaser from 'phaser';
import { buildPhaserGameConfig } from './phaserGame';

function makeSoundProbeGame(config: Phaser.Core.Config): Phaser.Game {
  const audio: Phaser.Device.Audio = {
    audioData: false,
    dolby: false,
    m4a: false,
    aac: false,
    flac: false,
    mp3: false,
    ogg: false,
    opus: false,
    wav: false,
    webAudio: false,
    webm: false,
  };
  return { config, device: { audio } } as Phaser.Game;
}

describe('buildPhaserGameConfig audio', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('selects NoAudioSoundManager even when the device supports Web Audio', () => {
    const config = new Phaser.Core.Config(buildPhaserGameConfig(document.createElement('div')));
    const game = makeSoundProbeGame(config);
    game.device.audio.webAudio = true;
    game.device.audio.audioData = true;

    const audioContextSpy = vi.fn();
    vi.stubGlobal('AudioContext', audioContextSpy);

    const manager = Phaser.Sound.SoundManagerCreator.create(game);

    expect(manager).toBeInstanceOf(Phaser.Sound.NoAudioSoundManager);
    expect(audioContextSpy).not.toHaveBeenCalled();
  });
});
