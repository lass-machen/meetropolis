import { expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';

import { endOwnerSession, test } from './visualActor';

test('the owner session ends before the test body runs', ({ visualActor }) => {
  expect(visualActor.ownerLogout.ok).toBe(true);
  expect(visualActor.ownerLogout.error).toBeNull();
  expect(visualActor.ownerLogout.status).toBeGreaterThanOrEqual(200);
  expect(visualActor.ownerLogout.status).toBeLessThanOrEqual(299);
});

test('a failed owner logout stays a teardown error', async () => {
  const teardownErrors: Error[] = [];
  const ownerRequest = {
    post: () =>
      Promise.reject(
        new Error('apiRequestContext.post: socket hang up (ECONNRESET)\nCall log:\n  - cookie: auth_token=secret'),
      ),
    dispose: () => Promise.resolve(),
  } as unknown as Pick<APIRequestContext, 'post' | 'dispose'>;

  const report = await endOwnerSession(ownerRequest, teardownErrors);

  expect(report).toEqual({ status: null, ok: false, error: 'ECONNRESET' });
  expect(teardownErrors).toHaveLength(1);
  expect(teardownErrors[0]?.message).toBe('Owner-Logout: ECONNRESET');
  for (const error of teardownErrors) {
    expect(error.message).not.toContain('auth_token');
  }
});

test('a non-ok owner logout stays a teardown error', async () => {
  const teardownErrors: Error[] = [];
  const ownerRequest = {
    post: () => Promise.resolve({ status: () => 500, ok: () => false }),
    dispose: () => Promise.resolve(),
  } as unknown as Pick<APIRequestContext, 'post' | 'dispose'>;

  await endOwnerSession(ownerRequest, teardownErrors);

  expect(teardownErrors.map((error) => error.message)).toEqual(['Owner-Logout: HTTP 500.']);
});
