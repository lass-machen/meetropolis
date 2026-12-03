import crypto from 'crypto';
import { fileURLToPath } from 'url';
import type { APIRequestContext, Page } from '@playwright/test';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { test, expect } from '../fixtures';
import { MeetropolisApi, createApiRequest, renewApiRequest } from '../support/api';

// Browser globals this spec installs: the livekit-client UMD bundle and the bare call handle.
declare global {
  interface Window {
    LivekitClient: typeof import('livekit-client');
    __call: {
      room: { state: string };
      state: { reconnected: number; disconnectReason: number | null };
    };
  }
}

/**
 * AV calls against the REAL LiveKit of the test stack.
 *
 * The call is joined by a bare LiveKit client in the browser, not by the app:
 * the app may leave the call on its own once the world disconnects it, but a
 * client that does not cooperate keeps its LiveKit connection. Only the server
 * removing the participant ends that call.
 */

const LIVEKIT_UMD = fileURLToPath(
  new URL('../../../../node_modules/livekit-client/dist/livekit-client.umd.js', import.meta.url),
);

/** livekit protocol DisconnectReason.PARTICIPANT_REMOVED */
const PARTICIPANT_REMOVED = 4;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: run scripts/teststack.sh up`);
  return value;
}

function roomService(): RoomServiceClient {
  const url = requiredEnv('LIVEKIT_URL').replace(/^ws(s?):\/\//, 'http$1://');
  return new RoomServiceClient(url, requiredEnv('LIVEKIT_API_KEY'), requiredEnv('LIVEKIT_API_SECRET'));
}

async function participantIdentities(service: RoomServiceClient, roomName: string): Promise<string[]> {
  const rooms = await service.listRooms([roomName]);
  if (rooms.length === 0) return [];
  return (await service.listParticipants(roomName)).map((p) => p.identity);
}

/**
 * Join `token`'s room with a bare livekit-client in `page`; resolves once connected.
 *
 * The page must be a document the web server really served: Chromium's local
 * network access checks block the LiveKit WebSocket from a document fulfilled
 * by `page.route` (net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS). The page
 * belongs to a fresh context without a session, so the app stays on its login
 * screen and does not join a call itself. Returns the URLs of every WebSocket
 * the page opens, so a test can show that only the bare client was connected.
 */
async function joinCall(page: Page, token: string, livekitUrl: string): Promise<string[]> {
  const base = requiredEnv('E2E_BASE_URL').replace(/\/+$/, '');
  const sockets: string[] = [];
  page.on('websocket', (socket) => sockets.push(socket.url()));
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ path: LIVEKIT_UMD });
  await page.evaluate(
    async ({ url, token: jwt }) => {
      const lk = window.LivekitClient;
      const room = new lk.Room();
      const state = { reconnected: 0, disconnectReason: null as number | null };
      room.on(lk.RoomEvent.Reconnected, () => {
        state.reconnected += 1;
      });
      room.on(lk.RoomEvent.Disconnected, (reason) => {
        state.disconnectReason = reason ?? null;
      });
      Object.assign(window, { __call: { room, state } });
      await room.connect(url, jwt);
    },
    { url: livekitUrl, token },
  );
  return sockets;
}

function callState(page: Page) {
  return page.evaluate(() => {
    const call = window.__call;
    return { connection: call.room.state, reconnected: call.state.reconnected };
  });
}

test.describe('AV calls end with the tenant access', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'bare LiveKit client checked in chromium');

  test('removing a member puts them out of the tenant call at once', async ({
    seed,
    stack,
    playwright,
    browser,
    loginAs,
  }) => {
    const tenant = seed.tenants.acme ?? seed.tenants.default ?? Object.values(seed.tenants)[0];
    const owner = tenant?.users.owner;
    if (!tenant || !owner) throw new Error('Seed tenant with owner is missing.');

    const ownerRequest = await createApiRequest(playwright.request, stack.apiUrl, tenant.slug);
    const ownerApi = new MeetropolisApi(ownerRequest, stack.apiUrl, tenant.slug);
    await ownerApi.login(owner.email, owner.password ?? stack.userPassword);

    const email = `call-revoke-${crypto.randomUUID()}@example.test`;
    const password = 'Acct-E2E-Password-1';
    const { code } = await ownerApi.invite(email, 'member');
    const memberRequest = await createApiRequest(playwright.request, stack.apiUrl, tenant.slug);
    const memberApi = new MeetropolisApi(memberRequest, stack.apiUrl, tenant.slug);
    const name = `Call member ${crypto.randomUUID().slice(0, 8)}`;
    const member = await memberApi.registerWithInvite({ code, email, name, password });

    const livekitUrlResponse = await memberRequest.get(`${stack.apiUrl}/livekit/url`);
    expect(livekitUrlResponse.status()).toBe(200);
    const livekitUrl = ((await livekitUrlResponse.json()) as { url: string }).url;

    // A media token belongs to a login session with a live world session
    // (resolveAvWorldPresence in apps/server/src/api/routes/health.ts), so the
    // member signs in to the app and the token is requested from that session.
    // The call itself is still joined by the bare client below.
    const { context: memberApp, page: memberPage } = await loginAs({
      userId: member.id,
      email,
      displayName: name,
      password,
      role: 'member',
      tenantSlug: tenant.slug,
    });
    // The roster shows the name from /presence/recent before the world room is
    // joined; only the online row comes from the live room state, i.e. after
    // WorldRoom.onJoin registered the session.
    await expect(
      memberPage.getByRole('complementary').getByRole('button', { name: new RegExp(`${name} online$`) }),
    ).toBeVisible({ timeout: 60_000 });
    const roomName = 'world';
    const tokenResponse = await memberApp.request.post(`${stack.apiUrl}/livekit/token`, {
      data: { roomName, identity: member.id },
    });
    expect(tokenResponse.status()).toBe(200);
    const token = await tokenResponse.text();
    // The app joins the tenant call with the same identity; LiveKit allows only
    // one participant per identity, kicks the older one (duplicate identity),
    // and the app reconnects. Close the app before the bare client joins so it
    // alone holds the identity. The token stays valid; the login session remains.
    await memberApp.close();

    let ownerNow: APIRequestContext | undefined;
    const page = await browser.newPage();
    try {
      const sockets = await joinCall(page, token, livekitUrl);
      const service = roomService();
      const livekitRoom = `${tenant.slug}:world`;
      await expect.poll(() => participantIdentities(service, livekitRoom), { timeout: 30_000 }).toContain(member.id);

      ownerNow = await renewApiRequest(playwright.request, ownerRequest, stack.apiUrl, tenant.slug);
      const removal = await ownerNow.delete(`${stack.apiUrl}/users/${member.id}`);
      expect(removal.status()).toBe(200);

      await expect
        .poll(() => participantIdentities(service, livekitRoom), { timeout: 15_000 })
        .not.toContain(member.id);
      await expect.poll(async () => (await callState(page)).connection, { timeout: 15_000 }).toBe('disconnected');
      expect(await page.evaluate(() => window.__call.state.disconnectReason)).toBe(PARTICIPANT_REMOVED);
      // No world connection on the page: the server ended the call, the app did not cooperate.
      expect(sockets.filter((url) => !url.startsWith(livekitUrl))).toEqual([]);
    } finally {
      await page.close();
      await ownerNow?.dispose();
      await ownerRequest.dispose();
      await memberRequest.dispose();
    }
  });

  test('a call reconnects after a network drop once its first token has expired', async ({
    browser,
    playwright,
    stack,
  }) => {
    // Measurement behind the token lifetime decision (apps/server/src/livekit.ts):
    // the LiveKit server hands connected participants refreshed tokens, so a
    // short lifetime must not break a call that loses its network later.
    const roomName = `ttl-${crypto.randomUUID().slice(0, 8)}`;
    const token = new AccessToken(requiredEnv('LIVEKIT_API_KEY'), requiredEnv('LIVEKIT_API_SECRET'), {
      identity: `ttl-probe-${crypto.randomUUID().slice(0, 8)}`,
      ttl: 20,
    });
    token.addGrant({ room: roomName, roomJoin: true, canPublish: false, canSubscribe: true });

    const anonymous = await playwright.request.newContext();
    const livekitUrlResponse = await anonymous.get(`${stack.apiUrl}/livekit/url`);
    expect(livekitUrlResponse.status()).toBe(200);
    const livekitUrl = ((await livekitUrlResponse.json()) as { url: string }).url;
    await anonymous.dispose();

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await joinCall(page, await token.toJwt(), livekitUrl);
      await page.waitForTimeout(35_000);
      await context.setOffline(true);
      await page.waitForTimeout(5_000);
      await context.setOffline(false);
      // Playwright 1.65.1 (project chrome) delivers the page's `online` event
      // before the page can fetch again: in the trace, livekit-client's online
      // probe (a HEAD to the LiveKit URL) started within about 1 ms after
      // setOffline(false) returned and still failed as disconnected, so the
      // client never reconnected. Wait until the page reaches LiveKit, then
      // deliver the one `online` event a real network change would bring.
      const livekitHttpUrl = livekitUrl.replace(/^ws(s?):\/\//, 'http$1://');
      await expect
        .poll(() =>
          page.evaluate(
            (url) =>
              fetch(url, { method: 'HEAD' }).then(
                (response) => response.ok,
                () => false,
              ),
            livekitHttpUrl,
          ),
        )
        .toBe(true);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
      });
      await expect
        .poll(async () => callState(page), { timeout: 60_000 })
        .toEqual({
          connection: 'connected',
          reconnected: 1,
        });
    } finally {
      await context.close();
    }
  });
});
