import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { defineConfig, Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readAppVersionMeta() {
  const versionFilePath = path.resolve(__dirname, 'src/utils/version.ts');
  const content = fs.readFileSync(versionFilePath, 'utf-8');
  const extract = (key: string, fallback: string) => {
    const match = content.match(new RegExp(`export\\s+const\\s+${key}\\s*=\\s*['"\`]([^'"\`]+)['"\`]`));
    return match ? match[1] : fallback;
  };
  return {
    version: extract('APP_VERSION', '1.4.1'),
    releaseDate: extract('APP_RELEASE_DATE', ''),
    buildName: extract('APP_BUILD_NAME', ''),
    builtAt: new Date().toISOString(),
  };
}

function tehKotaVersionPlugin(): Plugin {
  return {
    name: 'tehkota-version-manifest',
    configureServer(server) {
      server.middlewares.use('/version.json', (_req, res) => {
        const meta = readAppVersionMeta();
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.end(JSON.stringify(meta, null, 2));
      });
    },
    generateBundle() {
      const meta = readAppVersionMeta();
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(meta, null, 2),
      });
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      tehKotaVersionPlugin(),
      VitePWA({
        registerType: 'prompt',
        includeAssets: ['icon.svg', 'audio/tehkota_greeting.mp3'],
        workbox: {
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,jpeg,jpg,mp3,wav}'],
          globIgnores: ['**/version.json', '**/assets/aistudio/*.tmp'],
          navigateFallbackDenylist: [/^\/api\//, /^\/version\.json$/],
        },
        manifest: {
          id: '/',
          name: 'Rekapan Teh Kota',
          short_name: 'Teh Kota',
          description: 'Aplikasi pencatatan stok dan omset Teh Kota Sompok & Suyudono',
          theme_color: '#064e3b',
          background_color: '#064e3b',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/assets/aistudio/image_764559de.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/assets/aistudio/image_764559de.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/assets/aistudio/image_764559de.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        devOptions: {
          enabled: true,
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      hmr: false,
      watch: null,
    },
  };
});
