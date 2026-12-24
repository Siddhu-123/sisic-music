import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isAllowedDevCacheRequest } from './vite-dev-cache-guard.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function sisicDevCachePlugin() {
  return {
    name: 'sisic-dev-cache',
    configureServer(server) {
      // The test page has no login or Cloudflare: answer /api/discover from the same source code the live site runs.
      server.middlewares.use('/api/discover', async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        try {
          if (!isAllowedDevCacheRequest(req.headers)) throw new Error('forbidden');
          const { discover } = await import('./functions/api/discover/_sources.js');
          const url = new URL(req.url, 'http://localhost');
          res.end(JSON.stringify(await discover(url.pathname.slice(1), url.searchParams)));
        } catch (error) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: error.message }));
        }
      });
      server.middlewares.use('/@sisic-dev-cache/snapshot', (req, res) => {
        if (!isAllowedDevCacheRequest(req.headers)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        try {
          const cacheRoot = path.resolve(__dirname, '../mac-app/.cache');
          const readJson = relPath => {
            const full = path.join(cacheRoot, relPath);
            return fs.existsSync(full) ? JSON.parse(fs.readFileSync(full, 'utf8')) : null;
          };
          const songsDoc = readJson('sisic-songs.json');
          const playlistsDoc = readJson('sisic-playlists.json');
          const playbackDoc = readJson('sisic-playback-log.json');
          // Prefer the v4 fusion pack (fusion/build_fusion_pack.py output) when it has been built.
          const vectorsDoc = readJson('fusion-v4/vectors-v4.json') || readJson('embeddinggemma2/vectors-v3.json');
          const mergedHistoryDoc = readJson('sisic-merged-history.json');

          const coversPath = path.resolve(__dirname, '../analysis/covers/covers.jsonl');
          const covers = fs.existsSync(coversPath)
            ? Object.fromEntries(fs.readFileSync(coversPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.cover).map(row => [row.id, row.cover]))
            : null;

          const soundPath = path.resolve(__dirname, '../analysis/sound/sisic-sound.json');
          const sounds = fs.existsSync(soundPath) ? JSON.parse(fs.readFileSync(soundPath, 'utf8')).songs : null;

          const stylesPath = path.resolve(__dirname, '../analysis/sound/sisic-styles.json');
          const styles = fs.existsSync(stylesPath) ? JSON.parse(fs.readFileSync(stylesPath, 'utf8')).songs : null;
          // The cached index can be older than the pack; replaced files changed id, so match those by song.
          const livePath = path.resolve(__dirname, '../analysis/library-audit/songs-live.json');
          if (styles && songsDoc?.songs && fs.existsSync(livePath)) {
            const live = JSON.parse(fs.readFileSync(livePath, 'utf8'));
            const idByKey = new Map((live.songs || live).map(song => [song.songKey, song.driveFileId]));
            for (const song of songsDoc.songs) styles[song.driveFileId] ??= styles[idByKey.get(song.songKey)];
          }

          const payload = {
            covers,
            sounds,
            styles,
            available: Boolean(songsDoc?.songs?.length),
            songs: Array.isArray(songsDoc?.songs) ? songsDoc.songs : [],
            playlists: Array.isArray(playlistsDoc?.playlists) ? playlistsDoc.playlists : [],
            playbackEvents: Array.isArray(playbackDoc?.events) ? playbackDoc.events : [],
            vectorsPayload: vectorsDoc?.model && Array.isArray(vectorsDoc?.songs) ? vectorsDoc : null,
            mergedHistoryPack: mergedHistoryDoc?.events?.length ? mergedHistoryDoc : null,
          };
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(payload));
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ available: false, error: err.message }));
        }
      });
    },
  };
}


const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const ASSET_EXTENSION_RE = /\.(?:js|mjs|cjs|css|png|jpe?g|webp|gif|svg|ico|webmanifest|json|map|woff2?|ttf|eot|mp3|m4a|wav|ogg|flac|aac|opus)$/i;
const MISSING_SW_PROBE_RE = /^\/(?:service-worker\.js|registerSW\.js|workbox-[^/]+)$/;

function strictAsset404Plugin() {
  let outDir = 'dist';
  let base = '/';
  return {
    name: 'strict-asset-404',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir || 'dist');
      base = config.base && config.base !== './' ? config.base : '/';
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        const rawPath = (req.url || '/').split('?')[0].split('#')[0];
        const relPath = base !== '/' && rawPath.startsWith(base) ? `/${rawPath.slice(base.length)}` : rawPath;
        if (!ASSET_EXTENSION_RE.test(relPath) && !MISSING_SW_PROBE_RE.test(relPath)) {
          next();
          return;
        }
        const candidate = path.resolve(outDir, relPath.replace(/^\/+/, ''));
        if (!candidate.startsWith(outDir + path.sep) || !fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Not found');
          return;
        }
        next();
      });
    },
  };
}

function maskBrandStrings(code) {
  return code
    .replaceAll('Sisic Music', 'WaveDeck')
    .replaceAll('sisic-music', 'wavedeck')
    .replace(/sisic/gi, match => {
      if (match === 'SISIC') return 'WAVEDECK';
      if (match[0] === 'S') return 'WaveDeck';
      return 'wavedeck';
    });
}

function qaAnonymizePlugin(enabled) {
  if (!enabled) return null;
  let outDir = 'dist';
  return {
    name: 'qa-anonymize',
    configResolved(config) {
      outDir = config.build.outDir || 'dist';
    },
    transformIndexHtml(html) {
      return maskBrandStrings(html);
    },
    transform(code, id) {
      if (id.includes('node_modules')) return null;
      if (!/\.(js|jsx|ts|tsx|css|html|svg)$/.test(id)) return null;
      const masked = maskBrandStrings(code);
      return masked === code ? null : { code: masked, map: null };
    },
    closeBundle() {
      for (const swFile of ['stream-sw.js', 'sw.js', 'manifest.webmanifest', 'offline.html']) {
        const filePath = path.resolve(outDir, swFile);
        if (fs.existsSync(filePath)) {
          const content = fs.readFileSync(filePath, 'utf8');
          fs.writeFileSync(filePath, maskBrandStrings(content), 'utf8');
        }
      }
      // Replace personal unique_songs.json catalogue with QA demo tracks in QA builds.
      const cataloguePath = path.resolve(outDir, 'unique_songs.json');
      if (fs.existsSync(cataloguePath)) {
        const demoCatalogue = [
          { artistName: 'Rex Orange County', trackName: 'Pluto Projector (Live at Rak Studios)', album: 'Live at Rak Studios' },
          { artistName: 'Anirudh Ravichander', trackName: 'Anbenum (From "Leo")', album: 'Leo (Original Motion Picture Soundtrack)' },
          { artistName: 'CLIMA LINDO', trackName: 'CLIMA LINDO', album: 'Single' },
          { artistName: 'Anirudh Ravichander', trackName: 'Hukum (Thalaivar Alappara)', album: 'Jailer' },
          { artistName: 'Bappi Lahiri', trackName: 'Raga of Madness', album: 'Disco & Psych' },
          { artistName: 'BL Studio', trackName: 'MATRIX (Studio Loop)', album: 'Studio Loops' },
          { artistName: 'Radhan', trackName: 'Emitemitemito', album: 'Arjun Reddy' },
          { artistName: 'Vishal-Shekhar', trackName: 'Meherbaan', album: 'Bang Bang' },
        ];
        fs.writeFileSync(cataloguePath, JSON.stringify(demoCatalogue), 'utf8');
      }
      // Copy local QA audio tracks into dist/qa-audio/ if present.
      const qaAudioSrc = path.resolve('qa-audio');
      const qaAudioDest = path.resolve(outDir, 'qa-audio');
      if (fs.existsSync(qaAudioSrc)) {
        fs.mkdirSync(qaAudioDest, { recursive: true });
        for (const file of fs.readdirSync(qaAudioSrc)) {
          if (/\.(mp3|m4a|wav|ogg|flac)$/i.test(file)) {
            fs.copyFileSync(path.join(qaAudioSrc, file), path.join(qaAudioDest, file));
          }
        }
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ command, mode, isPreview }) => {
  const isQa = mode === 'qa' || process.env.VITE_QA_ANONYMIZE === 'true';
  const env = command === 'serve' && !isPreview ? loadEnv(mode, process.cwd(), 'VITE_AGENT_TEST_TOKEN') : {};
  const rawAgentToken = (env.VITE_AGENT_TEST_TOKEN || '').trim();
  const explicitTokenHash = (env.VITE_AGENT_TEST_TOKEN_SHA256 || '').trim().toLowerCase();
  const agentTokenHash = explicitTokenHash || (rawAgentToken
    ? crypto.createHash('sha256').update(rawAgentToken).digest('hex')
    : '');

  return {
    cacheDir: 'node_modules/.vite/sisic-music',
    base: './', // Using relative paths to make it easier for GitHub Pages sub-directories
    define: {
      'import.meta.env.VITE_AGENT_TEST_TOKEN': JSON.stringify(''),
      'import.meta.env.VITE_AGENT_TEST_TOKEN_SHA256': JSON.stringify(agentTokenHash),
    },
    build: {
      sourcemap: isQa ? false : undefined,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('/node_modules/react-dom/') || id.includes('/node_modules/react/')) {
              return 'vendor-react';
            }
            if (id.includes('/node_modules/dexie')) {
              return 'vendor-dexie';
            }
            if (id.includes('/node_modules/lucide-react/')) {
              return 'vendor-lucide';
            }
            if (/\/src\/services\/(contextualRecommendationService|behaviourLearning|flowPath|mixEngine|exploreService|tasteEmbeddingService|galaxyService|djSetPlanner|devilMixClient|infiniteRadio|gemmaVectors)/.test(id)) {
              return 'recs-engine';
            }
          },
        },
      },
    },
    server: {
      headers: SECURITY_HEADERS,
    },
    preview: {
      allowedHosts: isQa ? true : undefined,
      headers: SECURITY_HEADERS,
    },
    worker: {
      plugins: () => [qaAnonymizePlugin(isQa)].filter(Boolean),
    },
    plugins: [react(), sisicDevCachePlugin(), strictAsset404Plugin(), qaAnonymizePlugin(isQa)].filter(Boolean),
  };
});
