import { defineConfig } from 'vite';
import { resolve } from 'path';
import react from '@vitejs/plugin-react';
import { optionalSubmodules } from './optional-submodules';

export default defineConfig({
  plugins: [
    optionalSubmodules(),
    // Two vite versions coexist (root 5.x as transitive, apps/web 6.x direct).
    // The plugin-react types resolve against root's vite — runtime is fine,
    // tsc just sees mismatching nominal types. Double-cast keeps the check clean.
    react(),
  ],
  // Dedicated cache folder to safely bypass stale optimizations (Docker).
  cacheDir: '/tmp/.vite',
  resolve: {
    // Prevents duplicate React instances (Invalid hook call #321).
    //
    // The i18n pair belongs here for the same reason. The optional submodules
    // are resolved from their own checkouts, so each one that carries its own
    // copy contributes another instance: a build with brand + enterprise
    // present bundled react-i18next three times over. It survived only because
    // i18next itself stayed single and react-i18next falls back to the
    // globally registered instance when it finds no context — put an
    // <I18nextProvider> in the tree, or let a second i18next slip in, and the
    // submodule components would silently read from a different catalogue.
    // vitest.config.ts already dedupes react-i18next; this keeps the real
    // build honest, and makes a local submodule build resolve the same single
    // copies that the Docker image gets from its merged install.
    //
    // livekit-client for the same reason, before it costs anything: the
    // desktop submodule declares its own livekit-client and resolves bare
    // imports against its own node_modules first, so a second SDK copy would
    // ship two Room classes with two identities — and every `instanceof`
    // across the boundary would start answering false. Today the only import
    // from there is a type import, which erases; the first value import would
    // do it silently.
    dedupe: ['react', 'react-dom', 'i18next', 'react-i18next', 'livekit-client'],
    alias: {
      // The desktop submodule (packages/desktop) imports UI components from the web app.
      // This alias enables clean imports like '@app/ui/system' instead of long relative paths.
      '@app': resolve(__dirname, 'src'),
    },
  },
  build: {
    // Production builds ship no source maps: nothing consumes them, and the
    // whole output directory is public (web image) or embedded (desktop).
    // scripts/check-dist.mjs enforces this as part of `npm run build`.
    // For local debugging: `npx vite build --sourcemap`.
    sourcemap: false,
    minify: 'esbuild',
    target: 'es2020',
    // Never inline AudioWorklet modules. They are loaded through
    // `audioContext.audioWorklet.addModule(url)`, and a module URL is governed
    // by the `script-src` CSP directive — an inlined one becomes a `data:` URL,
    // which `script-src 'self'` refuses. The noise-gate worklet sits just under
    // Vite's 4096-byte inline threshold, so it was silently embedded and the
    // desktop build (the only one with a CSP) could not publish a microphone
    // track at all: voice isolation threw, and the whole mic publish failed
    // with it. Keeping the worklet a real asset keeps `script-src 'self'`
    // sufficient, instead of weakening the policy with `data:`.
    assetsInlineLimit: (filePath: string) => (filePath.includes('/worklets/') ? false : undefined),
    chunkSizeWarningLimit: 1500, // Increase limit - large deps like Phaser, LiveKit are unavoidable
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Split large dependencies into separate chunks
          if (id.includes('node_modules')) {
            if (id.includes('phaser')) return 'vendor-phaser';
            if (id.includes('livekit-client')) return 'vendor-livekit';
            if (id.includes('colyseus') || id.includes('@colyseus')) return 'vendor-colyseus';
            if (id.includes('react-dom') || id.includes('react-router')) return 'vendor-react';
          }
        },
      },
    },
  },
  optimizeDeps: {
    force: true,
    include: ['react', 'react-dom'],
  },
  server: {
    port: 5173,
    host: true,
    hmr: {
      host: process.env.VITE_HMR_HOST || 'localhost',
      protocol: process.env.VITE_HMR_PROTOCOL || 'ws',
    },
    allowedHosts: ['localhost'],
    proxy: {
      // Only proxy /packs so static web assets (e.g. /maps/office.json) stay untouched.
      '/packs': {
        // Note: In the browser we use VITE_API_BASE (localhost),
        // but the proxy runs inside the container. Use VITE_PROXY_TARGET (e.g. http://server:2567) for that case.
        target: process.env.VITE_PROXY_TARGET || process.env.VITE_API_BASE || 'http://localhost:2567',
        changeOrigin: true,
        secure: false,
      },
    },
  },
});
