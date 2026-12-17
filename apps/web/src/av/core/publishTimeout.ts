import { AVLogger } from '../AVLogger';

// Bounds a publish operation (getUserMedia + SDP) so a stuck signal or an
// unanswered device-permission prompt cannot leave it pending forever. Shared by
// the microphone and camera publish paths so both clear their in-flight state on
// the same contract. On timeout the caller gets an error immediately, and a
// track that resolves after the deadline is discarded via onLateResult.
export async function withPublishTimeout<T>(
  op: Promise<T>,
  timeoutMs: number,
  onLateResult?: (value: T) => void | Promise<void>,
): Promise<T> {
  const TIMEOUT_SENTINEL = Symbol('publish_timeout');
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    timeoutId = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
  });
  try {
    const result = await Promise.race([op, timeoutPromise]);
    if (result === TIMEOUT_SENTINEL) {
      void op
        .then(onLateResult, () => undefined)
        .catch((error) => {
          AVLogger.warn('track.late_publish_cleanup_failed', { error: String(error) });
        });
      throw new Error('publish_timeout');
    }
    return result;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
