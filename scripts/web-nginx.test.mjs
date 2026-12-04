import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The effective configuration of the web image, read from nginx itself: the
// dump of `nginx -T` shows what nginx:alpine really applies, including the
// values it would otherwise inherit from /etc/nginx/nginx.conf.
const NGINX_CONF = fileURLToPath(new URL('../apps/web/nginx.conf', import.meta.url));
const SECTION_HEADER = '# configuration file /etc/nginx/conf.d/default.conf:';

function dumpEffectiveConfig() {
  const result = spawnSync(
    'docker',
    ['run', '--rm', '-v', `${NGINX_CONF}:/etc/nginx/conf.d/default.conf:ro`, 'nginx:alpine', 'nginx', '-T'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  assert.equal(result.error, undefined, `docker could not be started: ${result.error?.message ?? 'unknown error'}`);
  assert.equal(result.status, 0, `nginx -T did not accept the configuration:\n${result.stderr}`);
  return result.stdout;
}

/** The dumped text of default.conf alone, without the files included before it. */
function defaultConfSection(dump) {
  const start = dump.indexOf(SECTION_HEADER);
  assert.notEqual(start, -1, `nginx -T printed no "${SECTION_HEADER}" section`);
  const body = dump.slice(start + SECTION_HEADER.length);
  const next = body.indexOf('# configuration file ');
  return next === -1 ? body : body.slice(0, next);
}

/** keepalive_timeout in seconds; nginx counts seconds when no unit is given. */
function keepAliveTimeoutSeconds(section) {
  const match = /^[ \t]*keepalive_timeout[ \t]+([0-9]+)(ms|s|m|h)?[ \t]*;/m.exec(section);
  if (match === null) return null;
  const value = Number(match[1]);
  const unit = match[2] ?? 's';
  if (unit === 'ms') return value / 1000;
  if (unit === 'm') return value * 60;
  if (unit === 'h') return value * 3600;
  return value;
}

test('web nginx config is valid and holds idle connections longer than the proxies in front of it', () => {
  const section = defaultConfSection(dumpEffectiveConfig());
  assert.match(section, /^[ \t]*keepalive_timeout[ \t]+125s[ \t]*;/m);
  const seconds = keepAliveTimeoutSeconds(section);
  assert.notEqual(seconds, null, 'default.conf sets no keepalive_timeout, so nginx:alpine inherits 65 s');
  assert.ok(seconds > 120, `keepalive_timeout is ${seconds} s; it must exceed the 120 s Caddy holds upstream`);
});
