import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => {
  const isElectron = mode === 'electron';
  let resolvedOutDir = 'dist';

  return {
    base: isElectron ? './' : '/',
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'dev-csp-react-refresh',
        apply: 'serve',
        transformIndexHtml: {
          order: 'post',
          handler(html) {
            return html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'");
          },
        },
      },
      {
        name: 'exclude-aistudio-assets',
        configResolved(config) {
          resolvedOutDir = config.build.outDir || 'dist';
        },
        closeBundle() {
          const aistudioOut = path.resolve(resolvedOutDir, 'assets', 'aistudio');
          if (fs.existsSync(aistudioOut)) {
            fs.rmSync(aistudioOut, { recursive: true, force: true });
          }
        },
      },
      VitePWA({
        disable: isElectron,
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg', 'apple-touch-icon.png'],
              manifest: {
                id: '/',
                name: 'Disk & Partition Recovery Explorer',
                short_name: 'RecoveryExplorer',
                description:
                  'Offline-capable disk partition analyzer, boot sector inspector, file carver, and binary signature identifier.',
                theme_color: '#11151C',
                background_color: '#11151C',
                display: 'standalone',
                start_url: '/',
                scope: '/',
                icons: [
                  {
                    src: '/pwa-192x192.png',
                    sizes: '192x192',
                    type: 'image/png',
                    purpose: 'any',
                  },
                  {
                    src: '/pwa-512x512.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'any',
                  },
                  {
                    src: '/pwa-maskable-512x512.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'maskable',
                  },
                ],
              },
              workbox: {
                globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
                globIgnores: ['**/assets/aistudio/**'],
                runtimeCaching: [
                  {
                    urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
                    handler: 'CacheFirst',
                    options: {
                      cacheName: 'google-fonts-cache',
                      expiration: {
                        maxEntries: 10,
                        maxAgeSeconds: 60 * 60 * 24 * 365,
                      },
                      cacheableResponse: {
                        statuses: [0, 200],
                      },
                    },
                  },
                  {
                    urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
                    handler: 'CacheFirst',
                    options: {
                      cacheName: 'gstatic-fonts-cache',
                      expiration: {
                        maxEntries: 10,
                        maxAgeSeconds: 60 * 60 * 24 * 365,
                      },
                      cacheableResponse: {
                        statuses: [0, 200],
                      },
                    },
                  },
                ],
              },
              devOptions: {
                enabled: false,
              },
      }),
    ],
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true,
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
