import { RoomServiceClient, type ParticipantInfo, type ParticipantPermission } from 'livekit-server-sdk';
import { dndPublishPending, dndPublishQueueEvents, dndPublishResults } from '../../metrics.js';
import { logger } from '../../logger.js';
import type { WorldRoom } from '../WorldRoom.js';
import { mapLivekitUrlToHttp } from '../audioZones/livekitAdmin.js';
import { isReservedAvIdentity, readAvSessionRef, readAvPublishCeiling } from './avSessionRef.js';
import { resolveDndPublish, worldLivekitRoomName, type DndDecision } from './dndPublishPolicy.js';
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

export type DndPriority = 'high' | 'normal';
export type DndResolver = (
  tenantSlug: string,
  identity: string,
  sessionRef: string | null,
) => DndDecision | Promise<DndDecision>;

export interface DndPublishEnforcerOptions {
  admin: DndPublishAdmin;
  resolve?: DndResolver;
  retryMs?: number[];
  absentRecheckMs?: number[];
  maxEntries?: number;
  maxConcurrent?: number;
}

export interface DndPublishEnforcer {
  request(tenantSlug: string, identity: string, priority?: DndPriority): boolean;
  stop(): Promise<void>;
  pendingCount(): number;
}

type Outcome = 'done' | 'absent' | 'failed';
interface Entry {
  key: string;
  priority: DndPriority;
  active: boolean;
  cancelled: boolean;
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
  waiters: Array<{ entry: Entry; admit: (allowed: boolean) => void }>;
  inflight: Set<Promise<void>>;
  running: number;
  stopped: boolean;
}

function releaseSlot(state: State): void {
  const high = state.waiters.findIndex(({ entry }) => entry.priority === 'high');
  const next = state.waiters.splice(high < 0 ? 0 : high, 1)[0];
  if (next) {
    next.entry.active = true;
    next.admit(!state.stopped);
  } else state.running -= 1;
}

function acquireSlot(state: State, entry: Entry): Promise<boolean> {
  if (state.stopped || entry.cancelled) return Promise.resolve(false);
  if (state.running < state.maxConcurrent) {
    state.running += 1;
    entry.active = true;
    return Promise.resolve(true);
  }
  return new Promise((admit) => {
    state.waiters.push({ entry, admit });
  });
}

function removeEntry(state: State, entry: Entry): void {
  if (state.entries.get(entry.key) !== entry) return;
  state.entries.delete(entry.key);
  dndPublishPending.dec();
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
    const dnd = await state.resolve(entry.slug, entry.identity, readAvSessionRef(participant.metadata));
    if (!participant.permission) throw new Error('Participant permission missing');
    const desired = readAvPublishCeiling(participant.metadata) && !dnd;
    // Without a local presence (`null`) nothing is granted; the publish ceiling still revokes.
    if (participant.permission.canPublish === desired || (desired && dnd === null)) return 'done';
    // LiveKit UpdateParticipant has no CAS, and several processes mean several
    // permission writers: each runs its own enforcer, and per-key serialization
    // only orders that one's updates (audioZones/livekitAdmin.ts only writes
    // attributes). The asymmetry above keeps this safe: a process without the
    // presence can only revoke, so a database row lagging behind a toggle never
    // undoes a revocation. Grants come from a presence, and the reconciler of
    // that process grants again after a revocation based on an outdated row.
    const sid = participant.sid;
    const next = participant.permission.clone();
    next.canPublish = desired;
    if ((await state.admin.updatePermission(roomName, entry.identity, next)) === 'absent') return 'absent';
    const after = await state.admin.getParticipant(roomName, entry.identity);
    if (!after) return 'absent';
    if (after.sid !== sid) {
      entry.dirty = true;
      logger.info({ event: 'av.dnd_publish_sid_changed', roomName, identity: entry.identity });
    }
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
  if (gap === undefined) {
    dndPublishResults.labels('gave_up').inc();
    logger.warn({
      event: 'av.dnd_publish_gave_up',
      roomName: worldLivekitRoomName(entry.slug),
      identity: entry.identity,
    });
  }
  return gap;
}

async function runEntry(state: State, entry: Entry): Promise<void> {
  while (!state.stopped && !entry.cancelled) {
    const admitted = await acquireSlot(state, entry);
    if (!admitted) return;
    entry.dirty = false;
    let outcome: Outcome;
    try {
      if (state.stopped) return;
      outcome = await syncParticipant(state, entry);
    } finally {
      entry.active = false;
      releaseSlot(state);
    }
    if (state.stopped) return;
    dndPublishResults.labels(outcome).inc();
    if (entry.dirty) continue;
    const gap = nextGap(state, entry, outcome);
    if (gap === undefined) {
      removeEntry(state, entry);
      return;
    }
    await sleep(entry, gap);
  }
}

function request(state: State, slug: string, identity: string, priority: DndPriority = 'normal'): boolean {
  if (state.stopped || isReservedAvIdentity(identity)) return false;
  const key = JSON.stringify([slug, identity]);
  const existing = state.entries.get(key);
  if (existing) {
    if (priority === 'high') existing.priority = 'high';
    existing.dirty = true;
    existing.failures = 0;
    existing.absences = 0;
    existing.wake?.();
    return true;
  }
  if (state.entries.size >= state.maxEntries && !admitOverflow(state, priority)) return false;
  const entry: Entry = {
    key,
    slug,
    identity,
    priority,
    active: false,
    cancelled: false,
    dirty: false,
    failures: 0,
    absences: 0,
  };
  state.entries.set(key, entry);
  dndPublishPending.inc();
  const task = runEntry(state, entry).finally(() => {
    removeEntry(state, entry);
    state.inflight.delete(task);
  });
  state.inflight.add(task);
  return true;
}

/** Urgent revocations are never dropped; only waiting normal work may be displaced. */
function admitOverflow(state: State, priority: DndPriority): boolean {
  if (priority === 'normal') {
    logger.warn({ event: 'av.dnd_publish_overflow' });
    dndPublishQueueEvents.labels('rejected').inc();
    return false;
  }
  const victim = [...state.entries.values()].find((entry) => !entry.active && entry.priority === 'normal');
  if (victim) {
    victim.cancelled = true;
    victim.wake?.();
    const at = state.waiters.findIndex(({ entry }) => entry === victim);
    if (at >= 0) state.waiters.splice(at, 1)[0].admit(false);
    removeEntry(state, victim);
    logger.warn({ event: 'av.dnd_publish_displaced', tenantSlug: victim.slug, identity: victim.identity });
    dndPublishQueueEvents.labels('displaced').inc();
  } else {
    logger.warn({ event: 'av.dnd_publish_urgent_overflow' });
    dndPublishQueueEvents.labels('urgent_overflow').inc();
  }
  return true;
}

async function stop(state: State): Promise<void> {
  state.stopped = true;
  for (const entry of state.entries.values()) {
    entry.wake?.();
    removeEntry(state, entry);
  }
  for (const { admit } of state.waiters.splice(0)) admit(false);
  await Promise.all(state.inflight);
}

export function createDndPublishEnforcer(options: DndPublishEnforcerOptions): DndPublishEnforcer {
  const state: State = {
    admin: options.admin,
    resolve: options.resolve ?? resolveDndPublish,
    retryMs: options.retryMs ?? [500, 1000, 2000, 4000, 8000],
    absentRecheckMs: options.absentRecheckMs ?? [1000, 3000, 10000],
    maxEntries: options.maxEntries ?? 4096,
    maxConcurrent: options.maxConcurrent ?? 8,
    entries: new Map(),
    waiters: [],
    inflight: new Set(),
    running: 0,
    stopped: false,
  };
  return {
    request: (slug, identity, priority) => request(state, slug, identity, priority),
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
  const client = new RoomServiceClient(mapLivekitUrlToHttp(url), key, secret, { requestTimeout: 3 });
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

export function requestDndPublishSync(tenantSlug: string, identity: string, priority: DndPriority = 'normal'): boolean {
  if (phase === 'stopped' || isReservedAvIdentity(identity)) return false;
  ensureDndPublishEnforcement();
  return singleton?.request(tenantSlug, identity, priority) ?? false;
}

export function requestDndPublishSyncFor(room: WorldRoom, sessionId: string): boolean {
  const player = room.state.players.get(sessionId);
  if (!player || player.isNpc) return false;
  const entry = room.worldAccess?.entryFor(sessionId);
  const accepted = entry
    ? requestDndPublishSync(entry.tenantSlug, entry.userId, player.dnd ? 'high' : 'normal')
    : false;
  return accepted;
}

export async function stopDndPublishEnforcement(): Promise<void> {
  phase = 'stopped';
  const current = singleton;
  singleton = null;
  if (current) await current.stop();
}
