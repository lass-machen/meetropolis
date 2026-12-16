import express from 'express';
import { WebhookReceiver } from 'livekit-server-sdk';
import { logger } from '../../logger.js';
import { parseWorldSlug } from '../../rooms/lifecycle/avAccessReconciler.js';
import { isReservedAvIdentity } from '../../rooms/lifecycle/avSessionRef.js';
import { requestDndPublishSync } from '../../rooms/lifecycle/dndPublishEnforcer.js';

/** Install before global body parsers, tenancy and API rate limiting. */
export function registerLivekitDndWebhook(app: express.Application): void {
  // Case-sensitive on purpose: internal routes answer to exactly one spelling.
  const router = express.Router({ caseSensitive: true });
  router.post(
    '/internal/livekit/webhook',
    express.raw({ type: 'application/webhook+json', limit: '64kb', inflate: false }),
    async (req, res) => {
      const key = process.env.LIVEKIT_API_KEY;
      const secret = process.env.LIVEKIT_API_SECRET;
      if (!key || !secret) {
        res.sendStatus(503);
        return;
      }
      if (!Buffer.isBuffer(req.body)) {
        res.sendStatus(415);
        return;
      }
      let event;
      try {
        event = await new WebhookReceiver(key, secret).receive(req.body.toString('utf8'), req.get('Authorization'));
      } catch {
        // Never log webhook bodies, headers or verifier errors (they may contain credentials).
        res.sendStatus(401);
        return;
      }
      if (event.event === 'participant_joined' || event.event === 'track_published') {
        const slug = parseWorldSlug(event.room?.name ?? '');
        const identity = event.participant?.identity;
        if (slug && identity && !isReservedAvIdentity(identity)) {
          const priority = event.event === 'track_published' ? 'high' : 'normal';
          if (!requestDndPublishSync(slug, identity, priority))
            logger.warn({ event: 'av.dnd_publish_request_rejected', source: 'webhook', tenantSlug: slug, identity });
        }
      }
      res.status(204).end();
    },
  );
  app.use(router);
}
