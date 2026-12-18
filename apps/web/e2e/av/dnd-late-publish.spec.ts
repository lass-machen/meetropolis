import type { Page } from '@playwright/test';

import { expect, test } from '../fixtures';
import type { RoomUsersFactory, TestStackEnv } from '../fixtures';
import { appRouteUrl, waitForParticipant } from '../fixtures/helpers';
import { fullConsoleText } from './dndServerSupport';
import { installMediaFlowObserver, readMediaFlowSnapshot } from './mediaFlow';
import { unmutedAudioForIdentity } from './remoteAudio';

test.describe.configure({ mode: 'default', timeout: 150_000 });

const scenarios = [
  {
    title: 'do not disturb mutes a microphone that publishes after DND is enabled',
    captureDelayMs: 20_000,
    dndDelayMs: 12_000,
    settleMs: 8_000,
    dndBeforeCapture: true,
  },
  // When the track is already published, DND can find it in LiveKit and unpublish it.
  {
    title: 'do not disturb mutes a late microphone that publishes before DND is enabled',
    captureDelayMs: 12_000,
    dndDelayMs: 15_000,
    settleMs: 3_000,
    dndBeforeCapture: false,
  },
];

function delayMicrophoneCapture(delayMs: number): void {
  const prototype = Object.getPrototypeOf(navigator.mediaDevices) as MediaDevices;
  const original = prototype.getUserMedia;
  // WebKit may replace navigator.mediaDevices, so patch the prototype.
  prototype.getUserMedia = async function (this: MediaDevices, constraints?: MediaStreamConstraints) {
    if (!constraints?.audio || constraints.video) return original.call(this, constraints);

    const start = performance.now();
    let source = 'native';
    let stream: MediaStream;
    try {
      stream = await original.call(this, constraints);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
      source = 'synthetic';
      const context = new AudioContext();
      const tone = context.createOscillator();
      const destination = context.createMediaStreamDestination();
      tone.connect(destination);
      tone.start();
      await context.resume();
      stream = destination.stream;
    }

    // Hold the capture result until after the application's publish timeout.
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, delayMs - (performance.now() - start))));
    if (!stream.getAudioTracks().some((track) => track.readyState === 'live')) {
      throw new Error(`The delayed ${source} microphone produced no live audio track.`);
    }
    console.info(
      `[dnd-e2e] ${source} microphone delivered a live track after ${Math.round(performance.now() - start)} ms`,
    );
    return stream;
  };
}

async function liveKitPeerStates(page: Page): Promise<string[]> {
  const snapshot = await readMediaFlowSnapshot(page);
  return snapshot.peers.map((peer) => `${peer.connectionState}/${peer.selectedPair?.state ?? 'no selected pair'}`);
}

async function unmutedRemoteAudio(page: Page, senderIdentity: string) {
  return page.locator('audio[data-av-remote]').evaluateAll(unmutedAudioForIdentity, senderIdentity);
}

async function joinNearbyUsers(roomUsers: RoomUsersFactory, stack: TestStackEnv, captureDelayMs: number) {
  const [sender, listener] = await roomUsers(2, { join: false, ...(stack.edition === 'oss' && { tenant: 'seed' }) });
  if (!sender || !listener) throw new Error('Expected two participants.');
  await sender.page.addInitScript(delayMicrophoneCapture, captureDelayMs);
  for (const { page, user } of [sender, listener]) {
    await page.addInitScript(installMediaFlowObserver);
    await page.goto(appRouteUrl(stack.baseUrl, 'app'));
    await page.getByRole('button', { name: 'Get started', exact: true }).click();
    await expect(page.getByRole('heading', { name: `Welcome, ${user.displayName}!` })).toBeHidden();
  }
  await waitForParticipant(sender.page, listener.user);
  await waitForParticipant(listener.page, sender.user);
  for (const { page, user } of [sender, listener]) {
    await expect
      .poll(() => liveKitPeerStates(page), { timeout: 25_000, message: `${user.displayName} connects to LiveKit` })
      .toContain('connected/succeeded');
  }
  return { sender, listener };
}

for (const { title, captureDelayMs, dndDelayMs, settleMs, dndBeforeCapture } of scenarios) {
  // Carries real media under load, so it runs in its own single-worker gate pass.
  test(title, { tag: '@timing' }, async ({ roomUsers, stack }) => {
    const { sender, listener } = await joinNearbyUsers(roomUsers, stack, captureDelayMs);
    const micOff = sender.page.getByTitle(/^(Unmute microphone|Mikrofon einschalten)/);
    const mic = sender.page.getByTitle(
      /^(Unmute microphone|Mute microphone|Mikrofon ein|Mikrofon aus|Not ready to speak yet|Noch nicht sprechbereit)/,
    );
    const dndOff = sender.page.getByTitle(/^(Do not disturb: off|Bitte nicht stören: aus)/);
    const dndOn = sender.page.getByTitle(/^(Do not disturb: on|Bitte nicht stören: an)/);
    await expect(micOff).toBeEnabled();
    await expect(dndOff).toBeEnabled();

    let captureAt = 0;
    let timeoutAt = 0;
    const pendingConsoleReads: Promise<void>[] = [];
    sender.page.on('console', (message) => {
      const messageAt = Date.now();
      pendingConsoleReads.push(
        fullConsoleText(message)
          .catch(() => '')
          .then((text) => {
            if (text.startsWith('[dnd-e2e]') && captureAt === 0) {
              captureAt = messageAt;
              console.info(text);
            }
            if (/\[track\.mic\.publish_failed\].*publish_timeout/.test(text) && timeoutAt === 0) {
              timeoutAt = messageAt;
              console.info(text);
            }
          }),
      );
    });
    await micOff.click();
    const clickedAt = Date.now();
    await sender.page.waitForTimeout(dndDelayMs);
    await Promise.all(pendingConsoleReads);
    expect(timeoutAt, 'Microphone publish timeout must be reported before enabling DND').toBeGreaterThan(0);
    console.info(
      `Sender before DND at ${Date.now() - clickedAt} ms: publish_timeout at ${timeoutAt - clickedAt} ms, mic=${await mic.getAttribute('title')}`,
    );
    expect(captureAt > 0, 'Microphone capture must be on the expected side of the DND toggle').toBe(!dndBeforeCapture);
    await dndOff.click();
    await expect(dndOn).toBeVisible();
    const dndAt = Date.now();
    if (dndBeforeCapture) expect(captureAt, 'DND must be active before the delayed track is delivered').toBe(0);

    await expect
      .poll(() => captureAt, { timeout: 20_000, message: 'Sender receives a live microphone track' })
      .toBeGreaterThan(0);
    await sender.page.waitForTimeout(Math.max(0, Math.max(captureAt, dndAt) + settleMs - Date.now()));
    const measuredAt = Date.now();
    console.info(
      `Sender at measurement ${measuredAt - clickedAt} ms (${measuredAt - captureAt} ms after capture, DND active at ${dndAt - clickedAt} ms): mic=${await mic.getAttribute('title')}, DND=${await dndOn.getAttribute('title')}`,
    );

    // Parallel OSS tests share the room; measure only this test's sender.
    expect(
      await unmutedRemoteAudio(listener.page, sender.user.userId),
      'Listener must receive no unmuted microphone track from sender with DND on',
    ).toEqual([]);
  });
}
