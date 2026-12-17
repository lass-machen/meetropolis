/**
 * Run against an assigned teststack using the standard slot environment.
 * Microphones and cameras are synthesized in the browser (tone and canvas), so
 * the spec needs no capture device, local or remote.
 * PW_WS_ENDPOINT connects the Playwright projects to a remote browser server.
 */
import type { TestInfo } from '@playwright/test';

import { expect, test } from '../fixtures';
import type { RoomUser, RoomUsersFactory, TestStackEnv } from '../fixtures';
import {
  consoleCounters,
  dndToggle,
  expectRemoteFlow,
  joinDndUsers,
  mediaToggle,
  recordEvidence,
  remoteTracks,
} from './dndServerSupport';
import type { MediaKind, ServerState } from './dndServerSupport';

type Session = {
  sender: RoomUser;
  listener: RoomUser;
  readServer: () => Promise<ServerState | null>;
};
type SessionFixtures = { roomUsers: RoomUsersFactory; stack: TestStackEnv };

test.describe.configure({ mode: 'default', timeout: 150_000 });
// Measures real product time limits, so it runs in its own single-worker gate pass.

async function expectPublishing(session: Session, kind: MediaKind, timeout = 10_000) {
  const startedAt = Date.now();
  const { sender, listener, readServer } = session;
  const type = kind === 'audio' ? 0 : 1;
  await expect
    .poll(
      async () => {
        const state = await readServer();
        return state?.canPublish === true && state.tracks.some((track) => track.type === type && !track.muted);
      },
      { timeout, message: `Server permits and lists unmuted ${kind}` },
    )
    .toBe(true);
  const state = await readServer();
  if (!state) throw new Error('Sender disappeared after publication.');
  await expectRemoteFlow(listener.page, state.sid, kind, Math.max(1, timeout - (Date.now() - startedAt)));
  await expect(mediaToggle(sender.page, kind, true)).toBeVisible({
    timeout: Math.max(1, timeout - (Date.now() - startedAt)),
  });
  return state;
}

async function publishInitially(session: Session, kind: MediaKind, testInfo: TestInfo) {
  const startedAt = Date.now();
  await mediaToggle(session.sender.page, kind, false).click();
  const state = await expectPublishing(session, kind, 25_000);
  await recordEvidence(testInfo, `${kind}-initial-publication`, startedAt, state);
}

async function enterDnd(session: Session, kind: MediaKind, testInfo: TestInfo) {
  const { sender, listener, readServer } = session;
  const previous = await readServer();
  if (!previous) throw new Error('Sender missing before DND.');
  const startedAt = Date.now();
  await dndToggle(sender.page, false).click();
  await expect(dndToggle(sender.page, true)).toBeVisible();
  try {
    await expect
      .poll(
        async () => {
          const state = await readServer();
          const remote = await remoteTracks(listener.page, previous.sid, kind);
          return { canPublish: state?.canPublish, tracks: state?.tracks.length, remote: remote.length };
        },
        { timeout: Math.max(1, 5_000 - (Date.now() - startedAt)), intervals: [100, 250, 500] },
      )
      .toEqual({ canPublish: false, tracks: 0, remote: 0 });
  } finally {
    await recordEvidence(testInfo, `${kind}-dnd-enter`, startedAt, await readServer());
  }
}

async function proveServerDenial(session: Session, kind: MediaKind, testInfo: TestInfo) {
  const startedAt = Date.now();
  // Use the Admin-API fallback: the module-owned Room has no supported test
  // access here. Do not traverse React internals or add production hooks.
  for (let sample = 0; sample < 10; sample++) {
    const state = await session.readServer();
    expect(state?.canPublish).toBe(false);
    expect(state?.tracks).toEqual([]);
    if (!state) throw new Error('Sender disappeared during DND.');
    expect(await remoteTracks(session.listener.page, state.sid, kind)).toEqual([]);
    await session.sender.page.waitForTimeout(200);
  }
  await recordEvidence(testInfo, `${kind}-server-denial-stable`, startedAt, await session.readServer());
}

async function exitDnd(session: Session, kind: MediaKind, testInfo: TestInfo) {
  const startedAt = Date.now();
  await dndToggle(session.sender.page, true).click();
  await expect(dndToggle(session.sender.page, false)).toBeVisible();
  try {
    await expectPublishing(session, kind, Math.max(1, 10_000 - (Date.now() - startedAt)));
  } finally {
    await recordEvidence(testInfo, `${kind}-dnd-exit`, startedAt, await session.readServer());
  }
}

async function rejoinInDnd(session: Session, testInfo: TestInfo) {
  const { sender, listener, readServer } = session;
  const previous = await readServer();
  if (!previous) throw new Error('Sender missing before reload.');
  await dndToggle(sender.page, false).click();
  await expect(dndToggle(sender.page, true)).toBeVisible();
  // Wait for the ordinary client's mute without requiring server enforcement:
  // this independent reload scenario must reach its assertion on unfixed servers.
  await expect.poll(() => remoteTracks(listener.page, previous.sid, 'audio')).toEqual([]);
  const startedAt = Date.now();
  await sender.page.reload();
  await expect(dndToggle(sender.page, true)).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      async () => {
        const state = await readServer();
        return !!state && state.sid !== previous.sid;
      },
      { timeout: 30_000, message: 'A new LiveKit participant rejoins in persisted DND' },
    )
    .toBe(true);
  try {
    await expect
      .poll(
        async () => {
          const state = await readServer();
          return { canPublish: state?.canPublish, tracks: state?.tracks.length };
        },
        { timeout: 5_000, message: 'Rejoined DND participant cannot publish' },
      )
      .toEqual({ canPublish: false, tracks: 0 });
  } finally {
    await recordEvidence(testInfo, 'audio-reload-in-dnd', startedAt, await readServer());
  }
}

async function exitAfterReload(session: Session, testInfo: TestInfo) {
  const { sender, readServer } = session;
  const exitAt = Date.now();
  await dndToggle(sender.page, true).click();
  await expect(dndToggle(sender.page, false)).toBeVisible();
  try {
    // Product bound: the server restores the publish permission within 10 s of the exit.
    await expect.poll(async () => (await readServer())?.canPublish, { timeout: 10_000 }).toBe(true);
  } finally {
    await recordEvidence(testInfo, 'audio-reload-dnd-exit-permission', exitAt, await readServer());
  }
  // A reload does not retain pre-DND microphone intent. The explicit capture
  // after exit is a fresh microphone start, so it gets the same budget as the
  // initial publication instead of sharing the permission bound above.
  const micOnAt = Date.now();
  try {
    await mediaToggle(sender.page, 'audio', false).click();
    await expectPublishing(session, 'audio', 25_000);
  } finally {
    await recordEvidence(testInfo, 'audio-reload-dnd-exit-mic-on', micOnAt, await readServer());
  }
}

async function runObservedSession(
  fixtures: SessionFixtures,
  testInfo: TestInfo,
  label: string,
  flow: (session: Session) => Promise<void>,
) {
  const session = await joinDndUsers(fixtures.roomUsers, fixtures.stack);
  const counter = consoleCounters([session.sender.page, session.listener.page]);
  try {
    await flow(session);
    await counter.flush();
    expect(
      counter.counts,
      'DND transitions must finish without permission errors, publish timeouts or page errors',
    ).toEqual({
      insufficientPermissions: 0,
      publishTimeout: 0,
      pageErrors: 0,
    });
  } finally {
    await counter.flush();
    console.info(`[dnd-server-e2e] ${label} console=${JSON.stringify(counter.counts)}`);
    await testInfo.attach(`${label}-console-counts`, {
      body: JSON.stringify(counter.counts),
      contentType: 'application/json',
    });
    await recordEvidence(testInfo, `${label}-final-state`, Date.now(), await session.readServer());
  }
}

for (const kind of ['audio', 'video'] as const) {
  test(
    `DND server revokes ${kind} publication and restores it after exit`,
    { tag: '@timing' },
    async ({ roomUsers, stack }, testInfo) => {
      await runObservedSession({ roomUsers, stack }, testInfo, kind, async (session) => {
        await publishInitially(session, kind, testInfo);
        await enterDnd(session, kind, testInfo);
        await proveServerDenial(session, kind, testInfo);
        await exitDnd(session, kind, testInfo);
      });
    },
  );
}

test(
  'DND server denies audio publication after reload in DND and permits it after exit',
  { tag: '@timing' },
  async ({ roomUsers, stack }, testInfo) => {
    await runObservedSession({ roomUsers, stack }, testInfo, 'audio-reload', async (session) => {
      await publishInitially(session, 'audio', testInfo);
      await rejoinInDnd(session, testInfo);
      await proveServerDenial(session, 'audio', testInfo);
      await exitAfterReload(session, testInfo);
    });
  },
);
