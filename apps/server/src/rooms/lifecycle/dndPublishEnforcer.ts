import { RoomServiceClient, type ParticipantInfo, type ParticipantPermission } from 'livekit-server-sdk';
import { logger } from '../../logger.js';
import type { WorldRoom } from '../WorldRoom.js';
import { mapLivekitUrlToHttp } from '../audioZones/livekitAdmin.js';
import { isReservedAvIdentity, readAvSessionRef } from './avSessionRef.js';
import { collectDndPresences, resolveParticipantDnd, worldLivekitRoomName } from './dndPublishPolicy.js';
import { isAbsentError } from './livekitRevocation.js';

export interface DndPublishAdmin {
  /** Participant, or null for twirp not_found / HTTP 404. Throws otherwise. */
  getParticipant(roomName: string, identity: string): Promise<ParticipantInfo | null>;
  /** Replace the permission, or report a vanished participant. Throws otherwise. */
  updatePermission(
    roomName: string,
    identity: string,
    permission: ParticipantPermission,
  ): Promise<'updated' | 'absent'>;
}

export type DndResolver = (tenantSlug: string, identity: string, sessionRef: string | null) => boolean | null;

export interface DndPublishEnforcerOptions {
  admin: DndPublishAdmin;
  resolve?: DndResolver;
  retryMs?: number[];
  absentRecheckMs?: number[];
  maxEntries?: number;
  maxConcurrent?: number;
}

export interface DndPublishEnforcer {
  request(tenantSlug: string, identity: string): boolean;
  stop(): Promise<void>;
  pendingCount(): number;
}

type Outcome = 'done' | 'undecided' | 'absent' | 'failed';
interface Entry {
  key: string;
  slug: string;
  identity: string;
  dirty: boolean;
  failures: number;
  absences: number;
  wake?: () => void;
}
interface State {
  admin: DndPublishAdmin;
  resolve: DndResolver;
  retryMs: number[];
  absentRecheckMs: number[];
  maxEntries: number;
  maxConcurrent: number;
  entries: Map<string, Entry>;
  waiters: Array<() => void>;
  inflight: Set<Promise<void>>;
  running: number;
  stopped: boolean;
}

function releaseSlot(state: State): void {
  const next = state.waiters.shift();
  if (next) next();
  else state.running -= 1;
}

function acquireSlot(state: State): Promise<boolean> {
  if (state.stopped) return Promise.resolve(false);
  if (state.running < state.maxConcurrent) {
    state.running += 1;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    state.waiters.push(() => resolve(!state.stopped));
  });
}

function sleep(entry: Entry, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      entry.wake = undefined;
      resolve();
    };
    const timer = setTimeout(wake, ms);
    timer.unref();
    entry.wake = wake;
  });
}

async function syncParticipant(state: State, entry: Entry): Promise<Outcome> {
  const roomName = worldLivekitRoomName(entry.slug);
  try {
    const participant = await state.admin.getParticipant(roomName, entry.identity);
    if (!participant) return 'absent';
    // Read the latest world state after the network read, including session takeovers.
    const dnd = state.resolve(entry.slug, entry.identity, readAvSessionRef(participant.metadata));
    if (dnd === null) return 'undecided';
    if (!participant.permission) throw new Error('Participant permission missing');
    // Restoring canPublish needs no health.ts resolveEffectiveCanPublish version gate:
    // onAuth.ts rejects old clients with 4426, so they cannot hold world presence;
    // without presence the policy returns null. A client lying about its version
    // already receives canPublish:true from the token endpoint.
    const desired = !dnd;
    if (participant.permission.canPublish === desired) return 'done';
    // LiveKit UpdateParticipant has no CAS. This enforcer is the only permission
    // writer (audioZones/livekitAdmin.ts only writes attributes); per-key
    // serialization prevents races between this enforcer's own updates.
    const next = participant.permission.clone();
    next.canPublish = desired;
    if ((await state.admin.updatePermission(roomName, entry.identity, next)) === 'absent') return 'absent';
    logger.info({ event: 'av.dnd_publish_applied', roomName, identity: entry.identity, canPublish: desired });
    return 'done';
  } catch (error: unknown) {
    logger.warn({
      event: 'av.dnd_publish_failed',
      roomName,
      identity: entry.identity,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

function nextGap(state: State, entry: Entry, outcome: Outcome): number | undefined {
  if (outcome === 'absent') return state.absentRecheckMs[entry.absences++];
  if (outcome !== 'failed') return undefined;
  const gap = state.retryMs[entry.failures++];
  if (gap === undefined)
    logger.warn({
      event: 'av.dnd_publish_gave_up',
      roomName: worldLivekitRoomName(entry.slug),
      identity: entry.identity,
    });
  return gap;
}

async function runEntry(state: State, entry: Entry): Promise<void> {
  while (!state.stopped) {
    entry.dirty = false;
    const admitted = await acquireSlot(state);
    if (!admitted) return;
    let outcome: Outcome;
    try {
      if (state.stopped) return;
      outcome = await syncParticipant(state, entry);
    } finally {
      releaseSlot(state);
    }
    if (state.stopped) return;
    if (entry.dirty) continue;
    const gap = nextGap(state, entry, outcome);
    if (gap === undefined) {
      state.entries.delete(entry.key);
      return;
    }
    await sleep(entry, gap);
  }
}

function request(state: State, slug: string, identity: string): boolean {
  if (state.stopped || isReservedAvIdentity(identity)) return false;
  const key = JSON.stringify([slug, identity]);
  const existing = state.entries.get(key);
  if (existing) {
    existing.dirty = true;
    existing.failures = 0;
    existing.absences = 0;
    existing.wake?.();
    return true;
  }
  if (state.entries.size >= state.maxEntries) {
    logger.warn({ event: 'av.dnd_publish_overflow' });
    return false;
  }
  const entry: Entry = { key, slug, identity, dirty: false, failures: 0, absences: 0 };
  state.entries.set(key, entry);
  const task = runEntry(state, entry).finally(() => {
    state.inflight.delete(task);
  });
  state.inflight.add(task);
  return true;
}

async function stop(state: State): Promise<void> {
  state.stopped = true;
  for (const entry of state.entries.values()) entry.wake?.();
  state.entries.clear();
  for (const wake of state.waiters.splice(0)) wake();
  await Promise.all(state.inflight);
}

export function createDndPublishEnforcer(options: DndPublishEnforcerOptions): DndPublishEnforcer {
  const state: State = {
    admin: options.admin,
    resolve:
      options.resolve ?? ((slug, identity, ref) => resolveParticipantDnd(collectDndPresences(slug, identity), ref)),
    retryMs: options.retryMs ?? [500, 1000, 2000, 4000, 8000],
    absentRecheckMs: options.absentRecheckMs ?? [1000, 3000, 10000],
    maxEntries: options.maxEntries ?? 4096,
    maxConcurrent: options.maxConcurrent ?? 4,
    entries: new Map(),
    waiters: [],
    inflight: new Set(),
    running: 0,
    stopped: false,
  };
  return {
    request: (slug, identity) => request(state, slug, identity),
    stop: () => stop(state),
    pendingCount: () => state.entries.size,
  };
}

let phase: 'idle' | 'running' | 'stopped' = 'idle';
let singleton: DndPublishEnforcer | null = null;
let warnedDisabled = false;

function productionAdmin(): DndPublishAdmin | null {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;
  if (!url || !key || !secret) return null;
  const client = new RoomServiceClient(mapLivekitUrlToHttp(url), key, secret, { requestTimeout: 5 });
  return {
    getParticipant: async (roomName, identity) => {
      try {
        return await client.getParticipant(roomName, identity);
      } catch (error: unknown) {
        if (isAbsentError(error)) return null;
        throw error;
      }
    },
    updatePermission: async (roomName, identity, permission) => {
      try {
        await client.updateParticipant(roomName, identity, { permission });
        return 'updated';
      } catch (error: unknown) {
        if (isAbsentError(error)) return 'absent';
        throw error;
      }
    },
  };
}

export function ensureDndPublishEnforcement(): void {
  if (phase === 'running' && singleton) return;
  const admin = productionAdmin();
  if (!admin) {
    if (!warnedDisabled) logger.warn({ event: 'av.dnd_publish_disabled' });
    warnedDisabled = true;
    return;
  }
  singleton = createDndPublishEnforcer({ admin });
  phase = 'running';
}

export function requestDndPublishSync(tenantSlug: string, identity: string): boolean {
  if (phase === 'stopped' || isReservedAvIdentity(identity)) return false;
  ensureDndPublishEnforcement();
  return singleton?.request(tenantSlug, identity) ?? false;
}

export function requestDndPublishSyncFor(room: WorldRoom, sessionId: string): boolean {
  const player = room.state.players.get(sessionId);
  if (!player || player.isNpc) return false;
  const entry = room.worldAccess?.entryFor(sessionId);
  return entry ? requestDndPublishSync(entry.tenantSlug, entry.userId) : false;
}

export async function stopDndPublishEnforcement(): Promise<void> {
  phase = 'stopped';
  const current = singleton;
  singleton = null;
  if (current) await current.stop();
}
