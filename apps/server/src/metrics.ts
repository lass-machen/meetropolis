import client from 'prom-client';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { getRequestRouteTemplate } from './api/utils/requestRoute.js';

// Central registry object (not global)
export const registry = new client.Registry();

// Default metrics (CPU, RSS, event loop, GC)
client.collectDefaultMetrics({ register: registry, prefix: 'meetropolis_' });

// The module may be evaluated more than once in tests: reuse the metric
// instead of registering it twice on the process-global registry.
export function reuseOrCreateMetric<T extends client.Metric<string>>(name: string, create: () => T): T {
  const existing = client.register.getSingleMetric(name);
  if (existing !== undefined) {
    return existing as T;
  }
  return create();
}

// HTTP request duration
export const httpRequestDuration = reuseOrCreateMetric(
  'meetropolis_http_request_duration_seconds',
  () =>
    new client.Histogram({
      name: 'meetropolis_http_request_duration_seconds',
      help: 'HTTP request duration in seconds',
      labelNames: ['method', 'route', 'status'] as const,
      buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    }),
);
registry.registerMetric(httpRequestDuration);

// Colyseus: rooms and players.
export const colyseusRooms = reuseOrCreateMetric(
  'meetropolis_colyseus_rooms',
  () =>
    new client.Gauge({
      name: 'meetropolis_colyseus_rooms',
      help: 'Number of active Colyseus rooms',
    }),
);
registry.registerMetric(colyseusRooms);

export const colyseusPlayers = reuseOrCreateMetric(
  'meetropolis_colyseus_players',
  () =>
    new client.Gauge({
      name: 'meetropolis_colyseus_players',
      help: 'Number of connected players across rooms',
    }),
);
registry.registerMetric(colyseusPlayers);

// LiveKit/WebRTC client-reported stats
export const livekitSamples = reuseOrCreateMetric(
  'meetropolis_livekit_stats_samples_total',
  () =>
    new client.Counter({
      name: 'meetropolis_livekit_stats_samples_total',
      help: 'Number of client-reported WebRTC stats samples',
    }),
);
registry.registerMetric(livekitSamples);

export const livekitRttSeconds = reuseOrCreateMetric(
  'meetropolis_livekit_rtt_seconds',
  () =>
    new client.Histogram({
      name: 'meetropolis_livekit_rtt_seconds',
      help: 'Round-trip-time (RTT) reported by clients',
      buckets: [0.01, 0.03, 0.05, 0.1, 0.2, 0.5, 1, 2],
    }),
);
registry.registerMetric(livekitRttSeconds);

export const livekitJitterSeconds = reuseOrCreateMetric(
  'meetropolis_livekit_jitter_seconds',
  () =>
    new client.Histogram({
      name: 'meetropolis_livekit_jitter_seconds',
      help: 'Jitter reported by clients',
      buckets: [0.001, 0.003, 0.005, 0.01, 0.02, 0.05, 0.1],
    }),
);
registry.registerMetric(livekitJitterSeconds);

export const livekitInboundBitrateBps = reuseOrCreateMetric(
  'meetropolis_livekit_inbound_bitrate_bps',
  () =>
    new client.Histogram({
      name: 'meetropolis_livekit_inbound_bitrate_bps',
      help: 'Inbound bitrate in bits per second reported by clients',
      buckets: [1e3, 5e3, 1e4, 5e4, 1e5, 3e5, 6e5, 1e6, 2e6, 5e6, 1e7],
    }),
);
registry.registerMetric(livekitInboundBitrateBps);

export const livekitOutboundBitrateBps = reuseOrCreateMetric(
  'meetropolis_livekit_outbound_bitrate_bps',
  () =>
    new client.Histogram({
      name: 'meetropolis_livekit_outbound_bitrate_bps',
      help: 'Outbound bitrate in bits per second reported by clients',
      buckets: [1e3, 5e3, 1e4, 5e4, 1e5, 3e5, 6e5, 1e6, 2e6, 5e6, 1e7],
    }),
);
registry.registerMetric(livekitOutboundBitrateBps);

export const livekitPacketLossRatio = reuseOrCreateMetric(
  'meetropolis_livekit_packet_loss_ratio',
  () =>
    new client.Histogram({
      name: 'meetropolis_livekit_packet_loss_ratio',
      help: 'Packet loss ratio (0..1) reported by clients',
      buckets: [0.001, 0.003, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2],
    }),
);
registry.registerMetric(livekitPacketLossRatio);

export function metricsMiddleware(): RequestHandler {
  return function (req: Request, res: Response, next: NextFunction) {
    const start = process.hrtime.bigint();
    // The route becomes available after routing; unmatched requests use "<unmatched>".
    res.on('finish', () => {
      try {
        const end = process.hrtime.bigint();
        const dur = Number(end - start) / 1e9; // Seconds.
        const method = (req.method || 'GET').toUpperCase();
        const route = getRequestRouteTemplate(req);
        const status = String(res.statusCode || 0);
        httpRequestDuration.labels(method, route, status).observe(dur);
      } catch (_error) {
        // Silently ignore metrics errors - metrics should never break request handling
        // This is an acceptable silent catch because:
        // 1. We're in a response finalizer (res.on('finish'))
        // 2. Metrics are non-critical observability data
        // 3. Logging here could cause infinite loops if logger uses HTTP
      }
    });
    next();
  };
}

export const dndPersistFailures = reuseOrCreateMetric(
  'meetropolis_av_dnd_persist_failures_total',
  () =>
    new client.Counter({ name: 'meetropolis_av_dnd_persist_failures_total', help: 'Failed DND persistence attempts' }),
);
registry.registerMetric(dndPersistFailures);

export const dndPublishResults = reuseOrCreateMetric(
  'meetropolis_av_dnd_publish_results_total',
  () =>
    new client.Counter({
      name: 'meetropolis_av_dnd_publish_results_total',
      help: 'DND synchronization outcomes',
      labelNames: ['result'] as const,
    }),
);
registry.registerMetric(dndPublishResults);

export const dndPublishQueueEvents = reuseOrCreateMetric(
  'meetropolis_av_dnd_publish_queue_total',
  () =>
    new client.Counter({
      name: 'meetropolis_av_dnd_publish_queue_total',
      help: 'DND queue overload events',
      labelNames: ['result'] as const,
    }),
);
registry.registerMetric(dndPublishQueueEvents);

export const dndPublishPending = reuseOrCreateMetric(
  'meetropolis_av_dnd_publish_pending',
  () => new client.Gauge({ name: 'meetropolis_av_dnd_publish_pending', help: 'Open DND synchronization entries' }),
);
registry.registerMetric(dndPublishPending);
