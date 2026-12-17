import type { Client } from '@colyseus/core';
import { parseJoinAttempt, type JoinAttempt } from '@meetropolis/shared';
import { isWorldAuth } from './onAuth.js';
import type { RoomOptions, WorldRoom } from '../WorldRoom.js';

// Join attempt per connected client. Server-side only (never synced) and
// released together with the client object.
const attempts = new WeakMap<Client, JoinAttempt>();

/** Reads the client's join attempt from the join options; null for clients that send none. */
export function readJoinAttempt(options: RoomOptions | undefined): JoinAttempt | null {
  if (!options) return null;
  return parseJoinAttempt(options.clientInstance, options.joinAttempt);
}

export function rememberJoinAttempt(client: Client, attempt: JoinAttempt): void {
  attempts.set(client, attempt);
}

/** True when both clients are attempts of the same client instance. */
export function isSameClientInstance(a: Client, b: Client): boolean {
  const first = attempts.get(a);
  const second = attempts.get(b);
  return first !== undefined && second !== undefined && first.instance === second.instance;
}

/**
 * True when a newer join attempt of the same client instance and identity is
 * connected to any world room, joined or still joining. Colyseus lists a client
 * in `room.clients` before its onJoin runs, so a newer attempt counts from the
 * moment its onJoin starts.
 */
export function hasNewerJoinAttempt(
  activeRooms: ReadonlySet<WorldRoom>,
  client: Client,
  identity: string,
  attempt: JoinAttempt,
): boolean {
  for (const room of activeRooms) {
    for (const other of room.clients) {
      if (other === client) continue;
      const otherAttempt = attempts.get(other);
      if (!otherAttempt || otherAttempt.instance !== attempt.instance || otherAttempt.seq <= attempt.seq) continue;
      if (isWorldAuth(other.auth) && other.auth.identity === identity) return true;
    }
  }
  return false;
}
