/**
 * Unload and map-change position saves are fire-and-forget (keepalive); a
 * reload can reach /auth/me before the write lands. Only then is re-polling
 * worthwhile.
 */

const KEY = 'meetropolis.pendingPositionSave';

export function markPendingPositionSave(): void {
  try {
    localStorage.setItem(KEY, '1');
  } catch {
    /* ignore quota / private-mode failures */
  }
}

export function hasPendingPositionSave(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    // Conservative: behave as if a save may still be in flight.
    return true;
  }
}

export function clearPendingPositionSave(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
