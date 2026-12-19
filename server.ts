import app from './api/app';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseCliArg(flag: string): string | undefined {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

async function resolveInlineViteConfig(command: 'serve' | 'build', mode: string) {
  const mod = await import('./vite.config');
  const rawConfig = mod.default as any;
  return typeof rawConfig === 'function' ? await rawConfig({ command, mode }) : rawConfig;
}

async function startServer() {
  const distPath = path.resolve(__dirname, 'dist');
  const isProduction = process.env.NODE_ENV === 'production';

  if (isProduction) {
    // Ensure dist exists on production boot if Cloud Run didn't run npm run build
    if (!fs.existsSync(path.resolve(distPath, 'index.html'))) {
      console.log('[Teh Kota Server] dist/ not found, building Vite app on the fly for production...');
      try {
        const { build } = await import('vite');
        const inlineConfig = await resolveInlineViteConfig('build', 'production');
        await build({
          ...inlineConfig,
          configFile: false,
        });
        console.log('[Teh Kota Server] Vite build completed successfully on startup.');
      } catch (e) {
        console.error('[Teh Kota Server] Failed to build Vite app on startup:', e);
      }
    }

    if (fs.existsSync(distPath)) {
      app.use(
        express.static(distPath, {
          setHeaders: (res, filePath) => {
            if (
              filePath.endsWith('.html') ||
              filePath.endsWith('sw.js') ||
              filePath.endsWith('.webmanifest') ||
              filePath.endsWith('registerSW.js') ||
              filePath.endsWith('version.json')
            ) {
              res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
              res.setHeader('Pragma', 'no-cache');
              res.setHeader('Expires', '0');
            } else if (filePath.includes('/assets/')) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
          },
        })
      );
    }
    app.use(express.static(path.resolve(__dirname, 'public')));
    app.get('*', (_req, res) => {
      const indexPath = path.resolve(distPath, 'index.html');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.sendFile(path.resolve(__dirname, 'index.html'));
      }
    });
  } else {
    const inlineConfig = await resolveInlineViteConfig('serve', process.env.NODE_ENV || 'development');
    const vite = await createViteServer({
      ...inlineConfig,
      configFile: false,
      server: {
        ...(inlineConfig?.server || {}),
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const cliPort = Number(parseCliArg('--port'));
  const PORT = (Number.isFinite(cliPort) && cliPort > 0 ? cliPort : 0) || Number(process.env.PORT) || 3000;
  const HOST = parseCliArg('--host') || '0.0.0.0';

  await new Promise<void>((resolve, reject) => {
    const server = app.listen(PORT, HOST, () => {
      console.log(`[Teh Kota Server] running on http://${HOST}:${PORT}`);
      resolve();
    });
    server.on('error', reject);
  });

  // Persistent Node runtime timer: check every 60s for >= 22:00 WIB auto-closing
  const { runAutoClosingCatchupIfNeeded } = await import('./api/closing');
  setInterval(() => {
    runAutoClosingCatchupIfNeeded('server_timer').catch((err) => {
      console.warn('[Auto-Closing Timer] Check failed:', err);
    });
  }, 60 * 1000);
}

if (!process.env.VERCEL) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

export default app;
