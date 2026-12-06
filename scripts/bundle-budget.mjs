import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = path.resolve('dist');
const assets = path.join(dist, 'assets');
const html = await readFile(path.join(dist, 'index.html'), 'utf8');
const tags = html.match(/<(?:script|link)\b[^>]*>/gi) ?? [];
const attribute = (tag, name) => tag.match(new RegExp(`\\b${name}=["']([^"']+)["']`, 'i'))?.[1];
const entryTags = tags.filter(tag => /^<script\b/i.test(tag) && attribute(tag, 'type') === 'module' && attribute(tag, 'src'));
if (entryTags.length !== 1) throw new Error(`Expected one module entry in dist/index.html, found ${entryTags.length}`);
const assetName = url => path.basename(new URL(url, 'https://example.invalid/').pathname);
const entry = assetName(attribute(entryTags[0], 'src'));
const initial = new Set(tags.filter(tag => /^<link\b/i.test(tag) && attribute(tag, 'rel') === 'modulepreload' && attribute(tag, 'href')).map(tag => assetName(attribute(tag, 'href'))));
const files = (await readdir(assets)).filter(file => /\.(js|css)$/.test(file)).sort();
if (!files.includes(entry)) throw new Error(`Entry ${entry} not found in dist/assets`);
let failed = false;
console.log('Asset\tType\tGzip KB\tLimit KB');
for (const file of files) {
  const type = file === entry ? 'entry' : file.endsWith('.css') ? 'css' : initial.has(file) ? 'initial' : 'lazy';
  const limit = type === 'entry' ? 220 : type === 'lazy' ? 180 : null;
  const bytes = gzipSync(await readFile(path.join(assets, file))).length;
  if (limit !== null && bytes > limit * 1024) failed = true;
  console.log(`${file}\t${type}\t${(bytes / 1024).toFixed(2)}\t${limit ?? '—'}${limit !== null && bytes > limit * 1024 ? ' OVER' : ''}`);
}
if (failed) process.exitCode = 1;
