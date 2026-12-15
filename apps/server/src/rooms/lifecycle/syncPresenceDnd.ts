import { logger } from '../../logger.js';
import type { WorldRoom } from '../WorldRoom.js';
import { persistDndForPresence } from './dndPersistence.js';
import { requestDndPublishSyncFor } from './dndPublishEnforcer.js';

/** Live permission repair starts immediately, independently of durable writes. */
export function syncPresenceDnd(room: WorldRoom, sessionId: string, source: 'join' | 'dnd_status'): Promise<boolean> {
  if (!requestDndPublishSyncFor(room, sessionId))
    logger.warn({ event: 'av.dnd_publish_request_rejected', source, sessionId });
  return persistDndForPresence(room, sessionId);
}
