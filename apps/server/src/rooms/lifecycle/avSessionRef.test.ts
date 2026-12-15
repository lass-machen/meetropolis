import { expect, it, vi } from 'vitest';
import { avSessionMetadata, avSessionRef, readAvPublishCeiling, readAvSessionRef } from './avSessionRef.js';
vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'metadata-unit-secret' }));
it('keeps session references readable when the publish ceiling is present', () => {
  const metadata = avSessionMetadata('login', false);
  expect(readAvSessionRef(metadata)).toBe(avSessionRef('login'));
  expect(readAvPublishCeiling(metadata)).toBe(false);
  expect(readAvPublishCeiling(avSessionMetadata('login'))).toBe(true);
});
it.each([undefined, '', '{}', '{"sessionRef":"legacy"}', 'invalid'])(
  'defaults absent legacy ceilings to true: %s',
  (metadata) => {
    expect(readAvPublishCeiling(metadata)).toBe(true);
  },
);
it.each(['false', 'true', null, 0])('does not trust an explicitly malformed ceiling: %s', (canPublish) => {
  expect(readAvPublishCeiling(JSON.stringify({ canPublish }))).toBe(false);
});
