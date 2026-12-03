import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect } from '@playwright/test';
import type { ElementHandle, Locator, Page, TestInfo } from '@playwright/test';

import { openMapEditor, openTenantSettings, openWorld, selectTenantSettingsTab } from './appVisualHelpers';
import { test } from './visualActor';
import { SNAPSHOT_STYLE_PATH, THEMES, prepareSurface, surfaceScreenshotOptions } from './visualHelpers';

const MENU_BUTTON = 'button:has(svg.lucide-menu)';
const EDITOR_WINDOW = 'div[style*="z-index: 35"]';
const COLOR_INPUT = 'input[type="color"]';
const MEMBERS_TAB_INDEX = 1;

type Box = { x: number; y: number; width: number; height: number };

function roundedBox(box: Box | null): Box | null {
  if (!box) return null;
  return {
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
}

async function handleVisibility(canvas: ElementHandle<SVGElement | HTMLElement>): Promise<string> {
  return canvas.evaluate((element) => {
    if (!element.isConnected) {
      throw new Error('The world canvas was detached from the document during capture.');
    }
    return getComputedStyle(element).visibility;
  });
}

async function uniqueTargetBox(target: Locator): Promise<Box> {
  await expect(target).toHaveCount(1);
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  if (!box || box.width <= 0 || box.height <= 0) {
    throw new Error('The target of the masking regression has no visible area.');
  }
  return box;
}

async function assertTargetUnchanged(target: Locator, box: Box): Promise<void> {
  await expect(target).toHaveCount(1);
  await expect(target).toBeVisible();
  expect(roundedBox(await target.boundingBox())).toEqual(roundedBox(box));
}

async function readSnapshotStyle(): Promise<string> {
  return readFile(SNAPSHOT_STYLE_PATH, 'utf8');
}

/**
 * Count the elements every rule of the injected stylesheet matches, and how
 * many of them are still shown. The selectors come from the stylesheet itself,
 * so the check follows snapshot.css without a second list.
 */
async function dynamicSurfaceCounts(style: ElementHandle<Node>): Promise<{ matched: number; shown: number }> {
  return style.evaluate((element) => {
    const sheet = (element as HTMLStyleElement).sheet;
    let matched = 0;
    let shown = 0;
    for (const rule of Array.from(sheet?.cssRules ?? [])) {
      if (!(rule instanceof CSSStyleRule)) continue;
      for (const node of Array.from(document.querySelectorAll(rule.selectorText))) {
        matched += 1;
        if (getComputedStyle(node).visibility !== 'hidden') shown += 1;
      }
    }
    return { matched, shown };
  });
}

/**
 * The snapshot stylesheet may only hide the dynamic surfaces. With it applied
 * to the live page, every kept surface (HUD, editor window, dialog) must stay
 * visible, and every element the stylesheet addresses must be hidden,
 * starting with the world canvas.
 */
async function assertSnapshotStyleScope(
  page: Page,
  canvas: ElementHandle<SVGElement | HTMLElement>,
  kept: Locator[],
): Promise<void> {
  const style = await page.addStyleTag({ content: await readSnapshotStyle() });
  try {
    for (const surface of kept) {
      await expect(surface).toBeVisible();
    }
    expect(await handleVisibility(canvas)).toBe('hidden');
    const counts = await dynamicSurfaceCounts(style);
    expect(counts.matched).toBeGreaterThan(0);
    expect(counts.shown).toBe(0);
  } finally {
    await style.evaluate((element) => {
      element.parentNode?.removeChild(element);
    });
    await style.dispose();
  }
}

/**
 * Two consecutive captures of the same unchanged surface can still differ by
 * one intensity level where a translucent layer is composited. The caller pauses
 * the game loop first (pauseWorldLoop), so the capture only waits for the
 * compositor, not for a still frame of the world. Capture until
 * two consecutive captures are byte-identical, the way toHaveScreenshot
 * settles a page, bounded by the configured expect timeout. A surface that
 * never settles keeps the case red. The comparison after it stays byte-exact.
 */
async function stableScreenshot(label: string, capture: () => Promise<Buffer>): Promise<Buffer> {
  let previous: Buffer | null = null;
  let stable: Buffer | null = null;
  await expect
    .poll(
      async () => {
        const shot = await capture();
        if (previous?.equals(shot)) stable = shot;
        previous = shot;
        return stable !== null;
      },
      { message: `The ${label} capture never settled.` },
    )
    .toBe(true);
  if (!stable) throw new Error(`The ${label} capture did not settle.`);
  return stable;
}

/**
 * The snapshot stylesheet hides the world canvas, but the surfaces above it are
 * translucent, and the game loop keeps drawing a new frame on every tick. Under
 * load every capture then meets another frame and no two captures match. The
 * loop is paused through the game handle the app exposes, so the page is
 * really still while it is captured. Returns whether the loop ran before, so
 * the caller resumes only what it paused.
 */
async function pauseWorldLoop(page: Page): Promise<boolean> {
  const wasRunning = await page.evaluate(() => {
    const game = (window as unknown as { __PHASER_GAME__?: { isPaused: boolean; pause: () => void } }).__PHASER_GAME__;
    if (!game) throw new Error('The world game handle is missing, the capture cannot be frozen.');
    const running = !game.isPaused;
    game.pause();
    if (!game.isPaused) throw new Error('The world game loop did not pause.');
    return running;
  });
  // Let the last frame of the loop reach the screen before the first capture.
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  return wasRunning;
}

async function resumeWorldLoop(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __PHASER_GAME__?: { resume: () => void } }).__PHASER_GAME__?.resume();
  });
}

async function compareSurfaceWithReferenceStyle(
  page: Page,
  testInfo: TestInfo,
  target: Locator,
  kept: Locator[],
): Promise<void> {
  await prepareSurface(page);
  const resumeLoop = await pauseWorldLoop(page);

  try {
    const visibleCanvas = page.locator('canvas:visible').first();
    await expect(visibleCanvas).toBeVisible();
    const canvas = await visibleCanvas.elementHandle();
    if (!canvas) {
      throw new Error('The visible world canvas could not be captured.');
    }

    try {
      const box = await uniqueTargetBox(target);
      const clip: Box = { x: box.x, y: box.y, width: box.width, height: box.height };
      expect(await handleVisibility(canvas)).toBe('visible');

      const referenceStyle = await readSnapshotStyle();
      const reference = await stableScreenshot('reference', () =>
        page.screenshot({
          animations: 'disabled',
          caret: 'hide',
          fullPage: false,
          clip,
          style: referenceStyle,
        }),
      );

      expect(await handleVisibility(canvas)).toBe('visible');
      await assertTargetUnchanged(target, box);

      const { maxDiffPixelRatio: _tolerance, stylePath, ...options } = surfaceScreenshotOptions();
      const actualStyle = stylePath ? await readFile(path.resolve(testInfo.config.rootDir, stylePath), 'utf8') : null;
      const actual = await stableScreenshot('actual', () =>
        page.screenshot({
          ...options,
          fullPage: false,
          clip,
          ...(actualStyle !== null ? { style: actualStyle } : {}),
        }),
      );

      expect(await handleVisibility(canvas)).toBe('visible');
      await assertTargetUnchanged(target, box);

      const identical = reference.equals(actual);
      if (!identical) {
        await testInfo.attach('masking-reference.png', { body: reference, contentType: 'image/png' });
        await testInfo.attach('masking-actual.png', { body: actual, contentType: 'image/png' });
      }
      expect(identical).toBe(true);

      await assertSnapshotStyleScope(page, canvas, [target, ...kept]);
      expect(await handleVisibility(canvas)).toBe('visible');
    } finally {
      await canvas.dispose();
    }
  } finally {
    if (resumeLoop) await resumeWorldLoop(page);
  }
}

for (const theme of THEMES) {
  test.describe(`masking (${theme})`, () => {
    test.use({ colorScheme: theme });

    test('world menu button stays visible under the mask', async ({ page, stack, visualActor }, testInfo) => {
      await openWorld(page, stack, visualActor, theme);
      await compareSurfaceWithReferenceStyle(page, testInfo, page.locator(MENU_BUTTON), [
        page.getByRole('complementary').getByRole('button', { name: visualActor.user.displayName }),
      ]);
    });

    test('map editor stays visible under the mask', async ({ page, stack, visualActor }, testInfo) => {
      await openWorld(page, stack, visualActor, theme);
      await openMapEditor(page);
      await compareSurfaceWithReferenceStyle(
        page,
        testInfo,
        page.locator(EDITOR_WINDOW).filter({ has: page.locator(COLOR_INPUT) }),
        [page.locator(COLOR_INPUT)],
      );
    });

    test('members modal stays visible under the mask', async ({ page, stack, visualActor }, testInfo) => {
      await openWorld(page, stack, visualActor, theme);
      await openTenantSettings(page);
      await selectTenantSettingsTab(page, MEMBERS_TAB_INDEX);
      await compareSurfaceWithReferenceStyle(page, testInfo, page.locator('.sys-modal'), [
        page.locator('.sys-modal .sys-tabs__tab--active'),
      ]);
    });
  });
}
