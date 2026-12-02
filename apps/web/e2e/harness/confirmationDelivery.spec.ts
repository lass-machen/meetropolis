import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { expect, test } from '@playwright/test';

import { MeetropolisApi } from '../support/api';

test.skip(({ browserName }) => browserName !== 'chromium', 'harness check runs once');

async function withDeliveryServer(
  delivery: 'unavailable' | 'admin',
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method === 'POST' && request.url === '/auth/login') {
      response.writeHead(409, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          code: 'EMAIL_VERIFICATION_REQUIRED',
          error: 'Confirm your email address before continuing.',
          delivery,
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('The confirmation delivery mock server has no TCP address.');
    }
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('names unavailable confirmation delivery', async ({ request }) => {
  await withDeliveryServer('unavailable', async (baseUrl) => {
    await expect(new MeetropolisApi(request, baseUrl).login('a@example.test', 'x')).rejects.toThrow(
      /delivery: unavailable/,
    );
  });
});

test('names admin confirmation delivery', async ({ request }) => {
  await withDeliveryServer('admin', async (baseUrl) => {
    await expect(new MeetropolisApi(request, baseUrl).login('a@example.test', 'x')).rejects.toThrow(/delivery: admin/);
  });
});
