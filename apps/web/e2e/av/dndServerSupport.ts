import type { ConsoleMessage, Page, TestInfo } from '@playwright/test';
import { RoomServiceClient } from 'livekit-server-sdk';

import { expect } from '../fixtures';
import type { RoomUser, RoomUsersFactory, TestStackEnv } from '../fixtures';
import { appRouteUrl, waitForParticipant } from '../fixtures/helpers';
import { installMediaFlowObserver, readMediaFlowSnapshot } from './mediaFlow';

export type MediaKind = 'audio' | 'video';
export type ServerState = {
  sid: string;
  canPublish: boolean | null;
  tracks: Array<{ sid: string; type: number; muted: boolean }>;
};

export async function fullConsoleText(message: ConsoleMessage): Promise<string> {
  const parts: string[] = [];
  try {
    parts.push(message.text());
  } catch {
    /* detached console message */
  }
  let args: Awaited<ReturnType<ConsoleMessage['args']>> = [];
  try {
    args = message.args();
  } catch {
    /* detached console message */
  }
  for (const arg of args) {
    try {
      const value = await arg.jsonValue();
      parts.push(typeof value === 'string' ? value : JSON.stringify(value));
    } catch {
      // A detached console handle is best effort; message.text() remains usable.
    }
  }
  return parts.filter(Boolean).join(' ');
}

// Capture stays entirely in the browser; no device or media file is required on the host.
function installSyntheticMicrophone(): void {
  const prototype = Object.getPrototypeOf(navigator.mediaDevices) as MediaDevices;
  const original = prototype.getUserMedia;
  // WebKit may replace navigator.mediaDevices, so patch the prototype.
  prototype.getUserMedia = async function (this: MediaDevices, constraints?: MediaStreamConstraints) {
    if (!constraints?.audio || constraints.video) return original.call(this, constraints);
    const context = new AudioContext();
    const tone = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    tone.connect(destination);
    tone.start();
    // Firefox only resolves resume() once a real audio device runs; the track still delivers packets while the context stays suspended.
    void context
      .resume()
      .catch((error: unknown) =>
        console.warn(
          'Synthetic microphone AudioContext resume failed',
          error instanceof Error ? error.name : 'Unknown',
        ),
      );
    const stream = destination.stream;
    for (const track of stream.getTracks()) {
      let stopped = false;
      const cleanup = () => {
        if (stopped) return;
        stopped = true;
        tone.stop();
        void context.close();
      };
      const stop = track.stop.bind(track);
      track.stop = () => {
        cleanup();
        stop();
      };
      track.addEventListener('ended', cleanup, { once: true });
    }
    return stream;
  };
}

// Always installed: a remote run-server drops the fake-device launch args, so its browser has no camera.
function installSyntheticCamera(): void {
  const devices = navigator.mediaDevices;
  const nativeCapture = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints) => {
    if (!constraints?.video) return nativeCapture(constraints);
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Synthetic camera requires a 2D canvas context.');
    let frame = 0;
    const draw = () => {
      context.fillStyle = '#164e63';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#ffffff';
      context.fillRect((frame++ * 16) % canvas.width, 40, 80, 400);
    };
    draw();
    const timer = window.setInterval(draw, 100);
    const stream = canvas.captureStream(10);
    const track = stream.getVideoTracks()[0];
    if (!track) {
      window.clearInterval(timer);
      throw new Error('Synthetic camera produced no video track.');
    }
    const stop = track.stop.bind(track);
    track.stop = () => {
      window.clearInterval(timer);
      stop();
    };
    track.addEventListener('ended', () => window.clearInterval(timer), { once: true });
    if (constraints.audio) {
      const audio = await nativeCapture({ audio: constraints.audio, video: false });
      for (const audioTrack of audio.getAudioTracks()) stream.addTrack(audioTrack);
    }
    console.info('[dnd-e2e] synthetic canvas camera delivered 640x480 video at 10 fps');
    return stream;
  };
}

export function mediaToggle(page: Page, kind: MediaKind, enabled: boolean) {
  if (kind === 'audio') {
    return page.getByTitle(
      enabled ? /^(Mute microphone|Mikrofon ausschalten)/ : /^(Unmute microphone|Mikrofon einschalten)/,
    );
  }
  return page.getByTitle(enabled ? /^(Turn camera off|Kamera ausschalten)/ : /^(Turn camera on|Kamera einschalten)/);
}

export function dndToggle(page: Page, enabled: boolean) {
  return page.getByTitle(
    enabled ? /^(Do not disturb: on|Bitte nicht stören: an)/ : /^(Do not disturb: off|Bitte nicht stören: aus)/,
  );
}

export function serverReader(stack: TestStackEnv, sender: RoomUser): () => Promise<ServerState | null> {
  const url = new URL(stack.livekitUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  const client = new RoomServiceClient(url.toString(), stack.livekitApiKey, stack.livekitApiSecret);
  return async () => {
    const participants = await client.listParticipants(`${sender.user.tenantSlug}:world`);
    const participant = participants.find((entry) => entry.identity === sender.user.userId);
    if (!participant) return null;
    return {
      sid: participant.sid,
      canPublish: participant.permission?.canPublish ?? null,
      tracks: participant.tracks.map(({ sid, type, muted }) => ({ sid, type, muted })),
    };
  };
}

export async function joinDndUsers(roomUsers: RoomUsersFactory, stack: TestStackEnv) {
  const [sender, listener] = await roomUsers(2, { join: false, ...(stack.edition === 'oss' && { tenant: 'seed' }) });
  if (!sender || !listener) throw new Error('Expected two DND participants.');
  for (const participant of [sender, listener]) {
    const { page, user } = participant;
    await page.addInitScript(installSyntheticMicrophone);
    await page.addInitScript(installSyntheticCamera);
    await page.addInitScript(installMediaFlowObserver);
    const connected = page.waitForEvent('console', {
      predicate: (message) => /\[manager\.connected\]/.test(message.text()),
    });
    await page.goto(appRouteUrl(stack.baseUrl, 'app'));
    await page.getByRole('button', { name: 'Get started', exact: true }).click();
    await expect(page.getByRole('heading', { name: `Welcome, ${user.displayName}!` })).toBeHidden();
    await connected;
  }
  await waitForParticipant(sender.page, listener.user);
  await waitForParticipant(listener.page, sender.user);
  return { sender, listener, readServer: serverReader(stack, sender) };
}

export async function remoteTracks(page: Page, sid: string, kind: MediaKind): Promise<string[]> {
  return page.locator('audio[data-av-remote], video[data-participant-sid]').evaluateAll(
    (elements, args) =>
      elements.flatMap((element) => {
        if (!(element instanceof HTMLMediaElement) || !(element.srcObject instanceof MediaStream)) return [];
        if (element.dataset['participantSid'] !== args.sid && element.dataset['avRemote'] !== args.sid) return [];
        return element.srcObject
          .getTracks()
          .filter((track) => track.kind === args.kind && track.readyState === 'live' && track.enabled && !track.muted)
          .map((track) => track.id);
      }),
    { sid, kind },
  );
}

export async function expectRemoteFlow(page: Page, sid: string, kind: MediaKind, timeout: number): Promise<void> {
  let baseline: { key: string; bytes: number } | undefined;
  // Last observation, attached on failure so a timeout tells delayed media apart from missing media.
  let observed: { at: number; trackIds: number; inbound: number; bytes: number | null } | undefined;
  const startedAt = Date.now();
  try {
    await expect
      .poll(
        async () => {
          const trackIds = await remoteTracks(page, sid, kind);
          const snapshot = await readMediaFlowSnapshot(page);
          const bindings = snapshot.peers.flatMap((peer) => peer.bindings);
          const inbound = bindings.filter(
            (binding) => binding.direction === 'inbound' && binding.remoteSid === sid && binding.kind === kind,
          );
          observed = {
            at: Date.now() - startedAt,
            trackIds: trackIds.length,
            inbound: inbound.length,
            bytes: inbound.reduce<number | null>((sum, binding) => (binding.bytesReceived ?? 0) + (sum ?? 0), null),
          };
          for (const binding of bindings) {
            if (
              binding.direction !== 'inbound' ||
              binding.remoteSid !== sid ||
              binding.kind !== kind ||
              !binding.trackId ||
              !trackIds.includes(binding.trackId) ||
              binding.bytesReceived === null
            )
              continue;
            const key = `${binding.peer}:${binding.trackId}:${binding.statsId}:${binding.ssrc}`;
            if (baseline?.key === key && baseline.bytes > 0 && binding.bytesReceived > baseline.bytes) return true;
            baseline = { key, bytes: binding.bytesReceived };
          }
          return false;
        },
        { timeout, intervals: [100, 250, 500], message: `Listener receives growing ${kind} RTP from ${sid}` },
      )
      .toBe(true);
  } catch (error) {
    const detail = `budget=${timeout}ms last=${JSON.stringify(observed ?? null)}`;
    if (error instanceof Error) error.message = `${error.message}\n${detail}`;
    throw error;
  }
}

export function consoleCounters(pages: Page[]) {
  const counts = { insufficientPermissions: 0, publishTimeout: 0, pageErrors: 0 };
  const pending: Promise<void>[] = [];
  for (const page of pages) {
    page.on('pageerror', () => counts.pageErrors++);
    page.on('console', (message) => {
      pending.push(
        fullConsoleText(message)
          .catch(() => '')
          .then((text) => {
            if (/insufficient permissions/i.test(text)) counts.insufficientPermissions++;
            if (/publish_timeout/i.test(text)) {
              counts.publishTimeout++;
            }
          }),
      );
    });
  }
  return { counts, flush: () => Promise.all(pending) };
}

export async function recordEvidence(testInfo: TestInfo, label: string, startedAt: number, state: ServerState | null) {
  const evidence = { phase: label, elapsedMs: Date.now() - startedAt, state };
  console.info(`[dnd-server-e2e] ${JSON.stringify(evidence)}`);
  await testInfo.attach(label, { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
}
