import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    base: env.VITE_BASE_PATH || '/',
    plugins: [
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        injectRegister: 'auto',
        includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png'],
        manifest: {
          name: 'Shopping Assistant',
          short_name: 'Shopping',
          description: 'Offline-first shopping assistant',
          theme_color: '#123b34',
          background_color: '#f3eee4',
          display: 'standalone',
          start_url: './',
          scope: './',
          icons: [
            { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest}'],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          navigateFallback: 'index.html',
          maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        },
      }),
    ],
    build: {
      chunkSizeWarningLimit: 1500,
    },
    server: {
      port: 4300,
      strictPort: true,
      https: {
        key: './infra/devcert/key.pem',
        cert: './infra/devcert/cert.pem',
      },
      proxy: {
        '/relay': {
          target: 'ws://127.0.0.1:8787',
          ws: true,
          changeOrigin: true,
          secure: false,
          rewriteWsOrigin: true,
          rewrite: (path) => path.replace(/^\/relay/, ''),
        },
      },
    },
    preview: {
      port: 4173,
      strictPort: true,
    },
  };
});
