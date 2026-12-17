import type { RequestHandler } from 'express';
import { logger } from '../logger.js';

/**
 * The only spelling under which `/internal/*` routes (OSS LiveKit webhook,
 * enterprise transcription contract) may be reached.
 *
 * These routes serve service-to-service calls only. Express matches routes
 * case-insensitively, so several spellings would otherwise reach the same
 * handler. The guard serves the namespace under exactly one spelling: any
 * request whose path folds to `/internal` but is not spelled exactly
 * `/internal` (other letter case, percent-encoding, repeated slashes, dot
 * segments, backslashes) is answered with 404 before any route sees it.
 */
const CANONICAL_PREFIX = '/internal';
const MAX_DECODE_ROUNDS = 3;

/** Install before every route, including the ones the enterprise loaders add. */
export function internalPathGuard(): RequestHandler {
  return (req, res, next) => {
    // At application level req.path is the full pathname, also for absolute-form request targets.
    const pathname = req.path;
    if (isCanonicalInternalPath(pathname) || !foldsToInternalNamespace(pathname)) {
      next();
      return;
    }
    logger.warn({ event: 'http.internal_path_rejected', method: req.method });
    res.sendStatus(404);
  };
}

function isCanonicalInternalPath(pathname: string): boolean {
  return pathname === CANONICAL_PREFIX || pathname.startsWith(`${CANONICAL_PREFIX}/`);
}

/** Whether a path would be read as `/internal` or `/internal/...` by a lenient matcher. */
export function foldsToInternalNamespace(pathname: string): boolean {
  const segments = normalizeSegments(decodeRepeatedly(pathname).toLowerCase());
  return segments[0] === 'internal';
}

function decodeRepeatedly(value: string): string {
  let current = value;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    // Byte-wise on purpose: a malformed escape must not throw, and the
    // comparison only cares about ASCII letters, slashes and dots.
    const decoded = current.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

/** Split on slashes and backslashes, drop empty and `.` segments and resolve `..`. */
function normalizeSegments(value: string): string[] {
  const segments: string[] = [];
  for (const segment of value.split(/[/\\]+/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}
