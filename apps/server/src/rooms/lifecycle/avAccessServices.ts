import { startAvAccessReconciler } from './avAccessReconciler.js';
import { stopAvPendingRevocations } from './avPendingRevocations.js';
import { ensureDndPublishEnforcement, stopDndPublishEnforcement } from './dndPublishEnforcer.js';

type ReconcilerPrisma = Parameters<typeof startAvAccessReconciler>[0];

export interface AvAccessServices {
  /** Stop the reconciler, wait for a running round, then stop publish enforcement and the revocation backlog. */
  stop(): Promise<void>;
}

/**
 * Server wiring for tenant-call access: starts the periodic reconciler at boot.
 * `stop()` is idempotent: the reconciler ends before enforcement and the
 * backlog, so a running round cannot enqueue into stopped services.
 */
export function startAvAccessServices(prisma: ReconcilerPrisma): AvAccessServices {
  ensureDndPublishEnforcement();
  const reconciler = startAvAccessReconciler(prisma);
  let stopping: Promise<void> | null = null;
  return {
    stop: () => {
      stopping ??= (async () => {
        try {
          await reconciler.stop();
        } finally {
          try {
            await stopDndPublishEnforcement();
          } finally {
            await stopAvPendingRevocations();
          }
        }
      })();
      return stopping;
    },
  };
}
