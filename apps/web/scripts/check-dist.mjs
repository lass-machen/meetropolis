#!/usr/bin/env node
/**
 * Gate on the production web build: the output directory must not carry source
 * maps, neither as files nor referenced or inlined through a sourceMappingURL
 * comment.
 *
 * Part of `npm run build`, so every consumer of that script is covered: the
 * Docker images, CI and the desktop bundle, which embeds the same directory.
 * For a local build with source maps call Vite directly:
 * `npx vite build --sourcemap`.
 *
 * Usage: node scripts/check-dist.mjs [dist-dir]   (default: ../dist)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html']);
const SOURCE_MAP_COMMENT = /[#@]\s*sourceMappingURL\s*=/;

/**
 * Returns one line per violation, sorted by path. Throws when the directory is
 * not a web build output, so that the check can never pass vacuously.
 */
export function findSourceMapLeaks(distDir) {
  if (!existsSync(join(distDir, 'index.html')) || !existsSync(join(distDir, 'assets'))) {
    throw new Error(`'${distDir}' is not a web build output (index.html or assets/ missing)`);
  }
  const files = readdirSync(distDir, { recursive: true, encoding: 'utf8' }).sort();
  if (!files.some((file) => extname(file) === '.js')) {
    throw new Error(`'${distDir}' contains no JavaScript files`);
  }

  const leaks = [];
  for (const file of files) {
    const extension = extname(file).toLowerCase();
    if (extension === '.map') {
      leaks.push(`${file}: source map file`);
    } else if (TEXT_EXTENSIONS.has(extension) && SOURCE_MAP_COMMENT.test(readFileSync(join(distDir, file), 'utf8'))) {
      leaks.push(`${file}: sourceMappingURL comment`);
    }
  }
  return leaks;
}

function main() {
  const distDir = resolve(process.argv[2] ?? DEFAULT_DIST);
  let leaks;
  try {
    leaks = findSourceMapLeaks(distDir);
  } catch (error) {
    console.error(`check-dist: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (leaks.length > 0) {
    console.error(`check-dist: production builds must not ship source maps, found ${leaks.length}:`);
    for (const leak of leaks) console.error(`  - ${leak}`);
    process.exit(1);
  }
  console.log('check-dist: no source maps in the build output');
}

if (import.meta.main) main();
