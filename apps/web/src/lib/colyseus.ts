import { Client, Room } from '@colyseus/sdk';
import {
  ASSET_PROTOCOL_VERSION,
  JOIN_SEED_PROTOCOL_VERSION,
  ZONE_PRIVACY_PROTOCOL_VERSION,
  type JoinAttempt,
} from '@meetropolis/shared';
import { logger } from './logger';
import { readTimeoutMs } from './runtimeConfig';
import type { WorldRoomState } from '../types/colyseus';

function normalizeServerUrl(serverUrl: string): string {
  let baseUrl = serverUrl;
  if (typeof baseUrl !== 'string') {
    logger.error('[Colyseus] serverUrl is not a string:', baseUrl, typeof baseUrl);
    throw new Error(`Invalid serverUrl type: ${typeof baseUrl}`);
  }
  // normalize base: remove trailing slashes to avoid double '//'
  if (baseUrl.endsWith('/')) baseUrl = baseUrl.replace(/\/+$/g, '');
  // Properly handle both http and https URLs
  if (baseUrl.startsWith('https://')) {
    return baseUrl.replace('https://', 'wss://');
  }
  if (baseUrl.startsWith('http://')) {
    return baseUrl.replace('http://', 'ws://');
  }
  return baseUrl;
}

// The authenticated tenant slug (from /auth/me). Set once the session is known;
// it is the AUTHORITATIVE Colyseus room partition key. Needed because an apex
// domain (meetropolis.me, or dev meetropolis.localhost) yields no subdomain, so
// without this every tenant would derive 'default' and share one WorldRoom.
let authTenantSlug: string | null = null;

/** Set/clear the authenticated tenant slug used for the world-room partition. */
export function setAuthTenantSlug(slug: string | null | undefined): void {
  authTenantSlug = slug || null;
}

// Exported for tests. The world join uses this as options.tenant.
export function deriveTenant(): string {
  // Authenticated tenant wins: it is verified server-side (onAuth) and keeps the
  // room partition consistent with REST regardless of hostname shape.
  if (authTenantSlug) return authTenantSlug;
  // Fallback (no session yet / token-less): derive from a subdomain, else 'default'.
  let tenant = 'default';
  try {
    const webBase = (typeof window !== 'undefined' ? window.__MEETROPOLIS_WEB_BASE__ : '') || '';

    // Extract tenant from subdomain (≥3 hostname parts)
    // e.g., "https://demo.meetropolis.me" → "demo"
    // Apex domains (e.g., "https://meetropolis.me") → keep default
    if (webBase) {
      try {
        const hostname = new URL(webBase).hostname;
        const parts = hostname.split('.');
        if (parts.length >= 3) tenant = parts[0];
      } catch {}
    } else {
      // Fallback: extract from browser hostname (Web)
      const host = typeof window !== 'undefined' ? window.location.hostname : '';
      const parts = host.split('.');
      if (parts.length >= 3) tenant = parts[0];
    }
  } catch {}
  return tenant;
}

/**
 * Concrete join-options shape this app sends to the Colyseus server. The
 * upstream SDK declares `JoinOptions = any`; we narrow to the fields the
 * `world` room actually consumes so the call site stays type-safe.
 */
interface WorldJoinOptions {
  identity?: string | undefined;
  name?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  direction?: string | undefined;
  tenant?: string | undefined;
  avatarId?: string | undefined;
  mapName?: string | undefined;
  // Local Do-Not-Disturb state, re-asserted on every (re-)join so the
  // server's in-memory Player.dnd survives reconnects/restarts/takeovers
  // (see apps/server/src/rooms/lifecycle/onJoin.completion.ts).
  dnd?: boolean | undefined;
  // H4 hardening: honesty-based protocol version, checked server-side
  // against MIN_ZONE_PRIVACY_CLIENT_VERSION (see
  // apps/server/src/rooms/lifecycle/onAuth.ts). Always the current build's
  // constant; there is no reason for a caller to override it.
  zonePrivacyVersion?: number | undefined;
  // Member-asset protocol version, checked server-side once enforcement is
  // on (see apps/server/src/rooms/lifecycle/onAuth.ts). Compatibility
  // marker, not a credential; no reason for a caller to override it.
  assetProtocol?: number | undefined;
  // Join-seed handshake: announces that this client will signal ready after
  // registering one-shot handlers (see packages/shared/src/joinSeed.ts).
  joinSeedProtocol?: number | undefined;
  // Join attempt ordering (see packages/shared/src/joinAttempt.ts): the server
  // never lets an older attempt of this instance displace a newer one.
  clientInstance?: string | undefined;
  joinAttempt?: number | undefined;
}

let clientInstanceId: string | null = null;
let lastJoinAttemptSeq = 0;

function createClientInstanceId(): string {
  const bytes = new Uint8Array(16);
  // getRandomValues also works outside a secure context (plain http on a LAN
  // address), unlike crypto.randomUUID.
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The next join attempt of this client instance (one JS realm: a browser tab or
 * a desktop window). The instance id lives as long as the page, the sequence
 * grows with every world join. Exported for tests.
 */
export function nextJoinAttempt(): JoinAttempt {
  clientInstanceId ??= createClientInstanceId();
  lastJoinAttemptSeq += 1;
  return { instance: clientInstanceId, seq: lastJoinAttemptSeq };
}

/**
 * Leaves a world room the app will not use: a join that resolved after the app
 * gave up on it, or one that never became usable. No listeners of the app are
 * attached to such a room. Consented, so the server frees the seat, and without
 * SDK auto-reconnection, so nothing rejoins behind the app's own attempts.
 * Not awaited by callers: on a dead socket the leave only settles once it closes.
 */
export async function discardWorldRoom(room: Room<WorldRoomState>): Promise<void> {
  try {
    room.reconnection.enabled = false;
    await room.leave(true);
  } catch (error) {
    logger.warn('[Colyseus] Failed to leave a discarded world room', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function joinRoomWithTimeout(client: Client, joinOptions: WorldJoinOptions): Promise<Room<WorldRoomState>> {
  const joinTimeoutMs = readTimeoutMs('VITE_COLYSEUS_JOIN_TIMEOUT_MS', 15_000);
  const JOIN_TIMEOUT_SENTINEL = Symbol('colyseus_join_timeout');
  // The SDK types an untyped join as Room<any>; this app's world room is Room<WorldRoomState>.
  const joinPromise = client.joinOrCreate('world', joinOptions) as Promise<Room<WorldRoomState>>;
  let joinTimeoutId: ReturnType<typeof setTimeout> | undefined;
  const joinTimeoutPromise = new Promise<typeof JOIN_TIMEOUT_SENTINEL>((resolve) => {
    joinTimeoutId = setTimeout(() => resolve(JOIN_TIMEOUT_SENTINEL), joinTimeoutMs);
  });

  try {
    const result = await Promise.race([joinPromise, joinTimeoutPromise]);
    if (result === JOIN_TIMEOUT_SENTINEL) {
      // The SDK join cannot be cancelled. If it still succeeds, it is discarded
      // here; the server refuses it, or replaces it without a 4007, once the
      // app's retry (a newer join attempt of this instance) has reached it.
      void joinPromise.then((r) => discardWorldRoom(r)).catch(() => {});
      throw new Error('colyseus_join_timeout');
    }
    return result;
  } finally {
    if (joinTimeoutId !== undefined) clearTimeout(joinTimeoutId);
  }
}

async function awaitInitialStateSync(room: Room<WorldRoomState>): Promise<void> {
  // Wait for the initial state sync, bounded so the wait cannot hang forever.
  const stateTimeoutMs = readTimeoutMs('VITE_COLYSEUS_STATE_TIMEOUT_MS', 5_000);
  const stopAt = Date.now() + stateTimeoutMs;
  await new Promise<void>((resolve, reject) => {
    const checkState = () => {
      if (room.state && room.state.players) {
        resolve();
        return;
      }
      if (Date.now() >= stopAt) {
        reject(new Error('colyseus_state_timeout'));
        return;
      }
      setTimeout(checkState, 100);
    };
    // Give it one tick to potentially sync
    setTimeout(checkState, 0);
  });
}

export async function joinWorld(
  serverUrl: string,
  identity?: string,
  name?: string,
  position?: { x: number; y: number; direction?: string },
  mapName?: string,
  authToken?: string,
  dnd?: boolean,
) {
  logger.debug('[Colyseus] joinWorld called with serverUrl:', serverUrl);
  const wsUrl = normalizeServerUrl(serverUrl);
  logger.debug('[Colyseus] wsUrl after conversion:', wsUrl, 'type:', typeof wsUrl);

  const tenant = deriveTenant();
  logger.debug('[Colyseus] Creating client with wsUrl:', wsUrl, 'tenant:', tenant);

  const client = new Client(wsUrl);
  // H4 hardening: Native/Tauri clients cannot rely on the cross-site auth
  // cookie during the Colyseus join handshake (see
  // apps/server/src/rooms/lifecycle/onAuth.ts), so they must present the
  // JWT explicitly. The OSS browser build never passes authToken, so this
  // stays a no-op there and the cookie continues to authenticate the join.
  if (authToken) {
    client.auth.token = authToken;
  }
  logger.debug('[Colyseus] Client created, joining room...');
  const avatarId = typeof window !== 'undefined' ? localStorage.getItem('avatarId') || undefined : undefined;
  const attempt = nextJoinAttempt();

  const room = await joinRoomWithTimeout(client, {
    identity,
    name,
    x: position?.x,
    y: position?.y,
    direction: position?.direction,
    tenant,
    avatarId,
    mapName,
    dnd,
    zonePrivacyVersion: ZONE_PRIVACY_PROTOCOL_VERSION,
    assetProtocol: ASSET_PROTOCOL_VERSION,
    joinSeedProtocol: JOIN_SEED_PROTOCOL_VERSION,
    clientInstance: attempt.instance,
    joinAttempt: attempt.seq,
  });
  // No SDK auto-reconnection for world rooms: WorldRoom never calls
  // allowReconnection (see apps/server/src/matchmake/allowedMethods.ts), so the
  // server refuses every reconnection token. Left on, the SDK spent its retries
  // on a dead seat and reported the room's leave only afterwards, long after
  // useColyseusConnection had joined again. A drop now ends the room at once
  // and the app's own reconnect (a fresh joinOrCreate) is the only path back.
  room.reconnection.enabled = false;

  try {
    await awaitInitialStateSync(room);
  } catch (error) {
    void discardWorldRoom(room);
    throw error;
  }
  return room;
}
