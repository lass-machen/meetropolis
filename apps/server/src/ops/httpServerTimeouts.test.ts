/**
 * Timeouts of the public HTTP server: defaults, validation and application.
 *
 * The defaults are asserted by value: changing one of them changes the
 * contract with the reverse proxy in front of the server. Every rejection
 * asserts the exact message and, wherever a configured value could leak into
 * it, that the message names the key only.
 */
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  applyHttpServerTimeouts,
  HTTP_HEADERS_TIMEOUT_KEY,
  HTTP_KEEP_ALIVE_TIMEOUT_KEY,
  HTTP_REQUEST_TIMEOUT_KEY,
  resolveHttpServerTimeouts,
  resolveHttpTimeoutSetting,
  type HttpTimeoutKey,
} from './httpServerTimeouts.js';

const KEYS: HttpTimeoutKey[] = [HTTP_KEEP_ALIVE_TIMEOUT_KEY, HTTP_HEADERS_TIMEOUT_KEY, HTTP_REQUEST_TIMEOUT_KEY];

/** Values a self-hoster may plausibly try that are not plain decimal integers. */
const NOT_DECIMAL_INTEGERS = ['-5000', '+5000', '5e3', '5000.5', '0x1388', '0'];

describe('resolveHttpServerTimeouts', () => {
  it('uses the production defaults without any setting', () => {
    const timeouts = resolveHttpServerTimeouts({});
    expect(timeouts).toEqual({ keepAliveTimeoutMs: 125_000, headersTimeoutMs: 60_000, requestTimeoutMs: 300_000 });
    // Above every idle timeout a proxy in front of the server keeps.
    expect(timeouts.keepAliveTimeoutMs).toBeGreaterThan(120_000);
  });

  it('treats an empty or blank value as unset', () => {
    const timeouts = resolveHttpServerTimeouts({
      HTTP_KEEP_ALIVE_TIMEOUT_MS: '',
      HTTP_HEADERS_TIMEOUT_MS: '   ',
      HTTP_REQUEST_TIMEOUT_MS: '\t\n',
    });
    expect(timeouts).toEqual({ keepAliveTimeoutMs: 125_000, headersTimeoutMs: 60_000, requestTimeoutMs: 300_000 });
  });

  it('reads every value from the environment, surrounding whitespace included', () => {
    const timeouts = resolveHttpServerTimeouts({
      HTTP_KEEP_ALIVE_TIMEOUT_MS: '  130000 ',
      HTTP_HEADERS_TIMEOUT_MS: '\t70000\n',
      HTTP_REQUEST_TIMEOUT_MS: ' 400000 ',
    });
    expect(timeouts).toEqual({ keepAliveTimeoutMs: 130_000, headersTimeoutMs: 70_000, requestTimeoutMs: 400_000 });
  });

  it('refuses a headers timeout above the request timeout', () => {
    expect(() => resolveHttpServerTimeouts({ HTTP_HEADERS_TIMEOUT_MS: '300001' })).toThrow(
      'HTTP_HEADERS_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS',
    );
  });

  it('accepts a headers timeout equal to the request timeout', () => {
    expect(resolveHttpServerTimeouts({ HTTP_HEADERS_TIMEOUT_MS: '300000' }).headersTimeoutMs).toBe(300_000);
  });

  it('is a limit Node itself enforces when the server is created', () => {
    expect(() => http.createServer({ headersTimeout: 300_001, requestTimeout: 300_000 })).toThrow(RangeError);
    expect(() => http.createServer({ headersTimeout: 300_001, requestTimeout: 300_000 })).toThrow(/headersTimeout/);
  });
});

describe('resolveHttpTimeoutSetting', () => {
  it.each(KEYS)('rejects a non-numeric %s and names the key only', (key) => {
    const resolve = () => resolveHttpTimeoutSetting({ [key]: 'Marker-Value-7k2' }, key);
    expect(resolve).toThrow(`${key} must be a decimal integer without a sign`);
    expect(resolve).not.toThrow(/Marker-Value-7k2/);
  });

  it.each(KEYS)('rejects every %s that is not a plain decimal integer', (key) => {
    for (const raw of NOT_DECIMAL_INTEGERS) {
      expect(() => resolveHttpTimeoutSetting({ [key]: raw }, key)).toThrow(
        `${key} must be a decimal integer without a sign`,
      );
    }
  });

  it.each(KEYS)('rejects a %s outside the allowed range', (key) => {
    expect(() => resolveHttpTimeoutSetting({ [key]: '999' }, key)).toThrow(`${key} must be between 1000 and 86400000`);
    expect(() => resolveHttpTimeoutSetting({ [key]: '86400001' }, key)).toThrow(
      `${key} must be between 1000 and 86400000`,
    );
  });

  it.each(KEYS)('accepts both bounds of %s', (key) => {
    expect(resolveHttpTimeoutSetting({ [key]: '1000' }, key)).toBe(1_000);
    expect(resolveHttpTimeoutSetting({ [key]: '86400000' }, key)).toBe(86_400_000);
  });
});

describe('applyHttpServerTimeouts', () => {
  it('finds Node defaults on a server nobody configured', () => {
    const server = http.createServer();
    expect(server.keepAliveTimeout).toBe(5_000);
    expect(server.headersTimeout).toBe(60_000);
    expect(server.requestTimeout).toBe(300_000);
  });

  it('writes the resolved timeouts onto the server', () => {
    const server = http.createServer();
    applyHttpServerTimeouts(server, resolveHttpServerTimeouts({}));
    expect(server.keepAliveTimeout).toBe(125_000);
    expect(server.headersTimeout).toBe(60_000);
    expect(server.requestTimeout).toBe(300_000);
  });
});
