import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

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
export default defineConfig(({ mode }) => {
  const isQa = mode === 'qa' || process.env.VITE_QA_ANONYMIZE === 'true';
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const rawAgentToken = (env.VITE_AGENT_TEST_TOKEN || process.env.VITE_AGENT_TEST_TOKEN || '').trim();
  const explicitTokenHash = (env.VITE_AGENT_TEST_TOKEN_SHA256 || process.env.VITE_AGENT_TEST_TOKEN_SHA256 || '').trim().toLowerCase();
  const agentTokenHash = explicitTokenHash || (rawAgentToken
    ? crypto.createHash('sha256').update(rawAgentToken).digest('hex')
    : '');

  return {
    cacheDir: 'node_modules/.vite/sisic-music',
    base: './', // Using relative paths to make it easier for GitHub Pages sub-directories
    define: {
      // Never embed the raw test token in the client bundle; verify via SHA-256 hash instead.
      'import.meta.env.VITE_AGENT_TEST_TOKEN': JSON.stringify(''),
      'import.meta.env.VITE_AGENT_TEST_TOKEN_SHA256': JSON.stringify(agentTokenHash),
    },
    build: {
      sourcemap: isQa ? false : undefined,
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
    plugins: [react(), strictAsset404Plugin(), qaAnonymizePlugin(isQa)].filter(Boolean),
  };
});
