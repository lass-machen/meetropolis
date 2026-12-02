import Phaser from 'phaser';
import { BootScene } from './scenes/BootScene';
import { MainScene } from './scenes/MainScene';

export function buildPhaserGameConfig(parent: HTMLElement): Phaser.Types.Core.GameConfig {
  return {
    type: Phaser.AUTO,
    parent,
    pixelArt: true,
    scale: {
      mode: Phaser.Scale.RESIZE,
      autoCenter: Phaser.Scale.CENTER_BOTH,
      parent,
    },
    scene: [BootScene, MainScene],
    physics: {
      default: 'arcade',
      arcade: { debug: false },
    },
    // App never plays Phaser sounds; avoid an AudioContext per world build.
    audio: { noAudio: true },
  };
}

export function createPhaserGame(parent: HTMLElement) {
  const env = (import.meta as unknown as { env?: { VITE_DEBUG_LOGS?: string } }).env;
  const allowDebug = window.DEBUG_LOGS || env?.VITE_DEBUG_LOGS === 'true';
  // Suppress Phaser banner logs unless debug explicitly enabled
  if (!allowDebug) {
    try {
      const prevLog = console.log;
      const prevInfo = console.info;
      console.log = (...args: unknown[]) => {
        try {
          if (typeof args[0] === 'string' && /Phaser v\d/i.test(args[0])) return;
        } catch {}
        return prevLog.apply(console, args);
      };
      console.info = (...args: unknown[]) => {
        try {
          if (typeof args[0] === 'string' && /Phaser v\d/i.test(args[0])) return;
        } catch {}
        return prevInfo.apply(console, args);
      };
      setTimeout(() => {
        try {
          console.log = prevLog;
          console.info = prevInfo;
        } catch {}
      }, 2000);
    } catch {}
  }
  const game = new Phaser.Game(buildPhaserGameConfig(parent));

  // Expose game globally for Tauri mini-mode refresh
  window.__PHASER_GAME__ = game;

  return game;
}

export function destroyPhaserGame(game: Phaser.Game) {
  game.destroy(true);
}
