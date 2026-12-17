/**
 * Timeouts of the public HTTP server.
 *
 * Node's defaults close an idle keep-alive connection after 5 seconds
 * (plus a 1 second buffer on the socket). A reverse proxy keeps its idle
 * upstream connections much longer (Traefik 90 s, Caddy 120 s) and may send
 * the next request on a connection the server is closing at that moment. The
 * proxy then answers 502. The server must therefore keep idle connections
 * open longer than any proxy in front of it, so that the proxy always closes
 * first.
 *
 * The headers and request timeouts keep Node's defaults. In Node 24 an idle
 * keep-alive connection is not on the list the headers and request timeouts
 * are checked against; both count from the first byte of a request. A long
 * keep-alive timeout does not need a longer headers timeout.
 *
 * Websocket connections are not affected: after the upgrade the socket
 * leaves the HTTP server's request handling.
 */

import type { Server } from 'node:http';

export const HTTP_KEEP_ALIVE_TIMEOUT_KEY = 'HTTP_KEEP_ALIVE_TIMEOUT_MS';
export const HTTP_HEADERS_TIMEOUT_KEY = 'HTTP_HEADERS_TIMEOUT_MS';
export const HTTP_REQUEST_TIMEOUT_KEY = 'HTTP_REQUEST_TIMEOUT_MS';

/** Above Traefik's 90 s and Caddy's 120 s idle timeout for upstream connections. */
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 125_000;

/** Node's default headers timeout. */
export const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;

/** Node's default request timeout. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

/** Lower bound for every timeout: below one second the server is unusable. */
const MIN_TIMEOUT_MS = 1_000;

/** Upper bound for every timeout: one day. */
const MAX_TIMEOUT_MS = 86_400_000;

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

export interface HttpServerTimeouts {
  keepAliveTimeoutMs: number;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
}

/**
 * Read the timeouts from the environment. A missing or empty value takes the
 * default; a value that is set but is not a plain decimal integer inside the
 * allowed range is a configuration error. The headers timeout must not exceed
 * the request timeout, as Node requires. Errors name the key, never the value.
 */
export function resolveHttpServerTimeouts(env: NodeJS.ProcessEnv): HttpServerTimeouts {
  const timeouts: HttpServerTimeouts = {
    keepAliveTimeoutMs: resolveHttpTimeoutSetting(env, HTTP_KEEP_ALIVE_TIMEOUT_KEY),
    headersTimeoutMs: resolveHttpTimeoutSetting(env, HTTP_HEADERS_TIMEOUT_KEY),
    requestTimeoutMs: resolveHttpTimeoutSetting(env, HTTP_REQUEST_TIMEOUT_KEY),
  };
  if (timeouts.headersTimeoutMs > timeouts.requestTimeoutMs) {
    throw new Error(`${HTTP_HEADERS_TIMEOUT_KEY} must not exceed ${HTTP_REQUEST_TIMEOUT_KEY}`);
  }
  return timeouts;
}

/** The timeout keys with their defaults, in the order the server reads them. */
export const HTTP_TIMEOUT_DEFAULTS = {
  [HTTP_KEEP_ALIVE_TIMEOUT_KEY]: DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  [HTTP_HEADERS_TIMEOUT_KEY]: DEFAULT_HEADERS_TIMEOUT_MS,
  [HTTP_REQUEST_TIMEOUT_KEY]: DEFAULT_REQUEST_TIMEOUT_MS,
} as const;

export type HttpTimeoutKey = keyof typeof HTTP_TIMEOUT_DEFAULTS;

/**
 * Read one timeout on its own, without the check between the headers and the
 * request timeout. Throws for a value that is set but unusable.
 */
export function resolveHttpTimeoutSetting(env: NodeJS.ProcessEnv, key: HttpTimeoutKey): number {
  const fallback = HTTP_TIMEOUT_DEFAULTS[key];
  const raw = (env[key] ?? '').trim();
  if (raw === '') return fallback;
  if (!POSITIVE_INTEGER.test(raw)) {
    throw new Error(`${key} must be a decimal integer without a sign`);
  }
  const value = Number(raw);
  if (value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new Error(`${key} must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

/**
 * Apply the timeouts to a server. Node reads all three properties per
 * connection and per check, so setting them before listen() takes effect for
 * every connection.
 */
export function applyHttpServerTimeouts(server: Server, timeouts: HttpServerTimeouts): void {
  server.keepAliveTimeout = timeouts.keepAliveTimeoutMs;
  server.headersTimeout = timeouts.headersTimeoutMs;
  server.requestTimeout = timeouts.requestTimeoutMs;
}
