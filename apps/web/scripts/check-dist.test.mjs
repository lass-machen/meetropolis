// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveConfig } from 'vite';
import { findSourceMapLeaks } from './check-dist.mjs';

const WEB_ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = join(import.meta.dirname, 'check-dist.mjs');

let dist;

function write(file, content) {
  const target = join(dist, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'check-dist-'));
  write('index.html', '<!doctype html><script type="module" src="/assets/index-abc.js"></script>');
  write('assets/index-abc.js', 'console.log("app");\n');
  write('assets/index-abc.css', 'body{margin:0}\n');
});

afterEach(() => {
  rmSync(dist, { recursive: true, force: true });
});

describe('check-dist', () => {
  it('accepts a build output without source maps', () => {
    expect(findSourceMapLeaks(dist)).toEqual([]);
    expect(spawnSync(process.execPath, [SCRIPT, dist]).status).toBe(0);
  });

  it('reports map files that no comment points to', () => {
    write('assets/index-abc.js.map', '{"version":3}');
    expect(findSourceMapLeaks(dist)).toEqual(['assets/index-abc.js.map: source map file']);
  });

  it('reports linked and inlined source maps in scripts and styles', () => {
    write('assets/index-abc.js', 'console.log("app");\n//# sourceMappingURL=index-abc.js.map\n');
    write('assets/index-abc.css', 'body{margin:0}\n/*# sourceMappingURL=data:application/json;base64,e30= */\n');
    expect(findSourceMapLeaks(dist)).toEqual([
      'assets/index-abc.css: sourceMappingURL comment',
      'assets/index-abc.js: sourceMappingURL comment',
    ]);
  });

  it('exits non-zero and names the file when started as a script', () => {
    write('assets/index-abc.js.map', '{"version":3}');
    const result = spawnSync(process.execPath, [SCRIPT, dist], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('assets/index-abc.js.map');
  });

  it('refuses a directory that is not a build output', () => {
    rmSync(join(dist, 'index.html'));
    expect(() => findSourceMapLeaks(dist)).toThrow(/not a web build output/);
    expect(spawnSync(process.execPath, [SCRIPT, join(dist, 'missing')]).status).toBe(1);
  });
});

describe('web build configuration', () => {
  it('does not emit source maps for production builds', async () => {
    const config = await resolveConfig({ root: WEB_ROOT, logLevel: 'silent' }, 'build', 'production');
    expect(config.build.sourcemap).toBe(false);
  });
});
