/**
 * World join attempts.
 *
 * A client instance (one browser tab, one desktop window) sends its random
 * instance id (join option `clientInstance`) and a sequence number (join option
 * `joinAttempt`) with every world join. The sequence grows
 * with each attempt of that instance. The server never lets an older attempt
 * displace a newer one of the same instance: a join that timed out on the
 * client but reaches the server late must not take the retry's live session
 * over. Newest-wins between different instances (a second device or tab) stays
 * unchanged and keeps its 4007 takeover.
 *
 * Both values are client-supplied and scoped to the joining identity: they can
 * only order the joins of one user's own instance, never anybody else's.
 */

/**
 * Error code for a world session that a newer join attempt of the same client
 * instance replaced, or for a join that arrived after a newer one. Not terminal
 * on the client: the instance's newest attempt owns the connection.
 */
export const JOIN_ATTEMPT_SUPERSEDED_CODE = 4011;

/** Error reason sent together with JOIN_ATTEMPT_SUPERSEDED_CODE. */
export const JOIN_ATTEMPT_SUPERSEDED_REASON = 'join_attempt_superseded';

export interface JoinAttempt {
  instance: string;
  seq: number;
}

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Validates the two join options; null when either is missing or malformed. */
export function parseJoinAttempt(instance: unknown, seq: unknown): JoinAttempt | null {
  if (typeof instance !== 'string' || !INSTANCE_ID_PATTERN.test(instance)) return null;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
  return { instance, seq };
}
