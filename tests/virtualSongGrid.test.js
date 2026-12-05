import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calculateColumnCount,
  calculateTotalHeight,
  computeVirtualSlice,
} from '../src/components/virtualGridMath.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function computeCssRowHeight(containerWidth, columns, gap = 20, fallbackRowHeight = 282) {
  if (!containerWidth || containerWidth <= 0) return fallbackRowHeight;
  const safeCols = Math.max(1, columns);
  const safeGap = Math.max(0, gap);
  const trackWidth = (containerWidth - Math.max(0, safeCols - 1) * safeGap) / safeCols;
  const cardWidth = Math.min(300, Math.max(0, trackWidth));
  if (cardWidth <= 0) return fallbackRowHeight;
  return Math.round(cardWidth * (336 / 300));
}

test('CSS-derived row height matches .song-card--group25 aspect-ratio 300/336 and keeps slice math identical', () => {
  // Initial render before ResizeObserver measures width uses CSS fallback height
  assert.equal(computeCssRowHeight(0, 1, 20, 282), 282);

  // Desktop 1328px container: 6 cols, 204.67px wide -> 229px tall
  const desktopCols = calculateColumnCount(1328, 180, 20);
  assert.equal(desktopCols, 6);
  const desktopRowHeight = computeCssRowHeight(1328, desktopCols, 20, 282);
  assert.equal(desktopRowHeight, 229);

  const slice = computeVirtualSlice({
    totalItems: 3800,
    columns: desktopCols,
    rowHeight: desktopRowHeight,
    gap: 20,
    scrollTop: 0,
    viewportHeight: 960,
    overscanRows: 2,
  });
  assert.equal(slice.startIndex, 0);
  assert.equal(slice.totalRows, Math.ceil(3800 / 6));
  assert.equal(slice.totalHeight, calculateTotalHeight(3800, 6, 229, 20));
  assert.ok(slice.endIndex > 0 && slice.endIndex <= 60);

  // Narrow 1-column container caps card width at max-width 300px -> height 336px
  assert.equal(computeCssRowHeight(360, 1, 20, 282), 336);
});

test('VirtualSongGrid removes synchronous mount layout reads and DOM row-height re-renders', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'src/components/VirtualSongGrid.jsx'), 'utf8');
  assert.equal(source.includes('measuredRowHeight'), false);
  assert.equal(source.includes('setMeasuredRowHeight'), false);
  assert.equal(source.includes('measureFirstChild'), false);
  assert.equal(/\n\s*readMetrics\(\);/.test(source), false);
  assert.ok(source.includes('entries[entries.length - 1]'));
  assert.ok(source.includes('336 / 300'));
});

test('SongCard uses React.memo with a custom comparator over render-relevant props', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'src/components/SongCard.jsx'), 'utf8');
  assert.ok(source.includes('function areSongCardPropsEqual(prev, next)'));
  assert.ok(source.includes('}, areSongCardPropsEqual);'));
  for (const prop of [
    'isLiked',
    'isReadyLoose',
    'isCurrentSong',
    'isPlaying',
    'isDownloading',
    'activePlaylistName',
    'onPlay',
    'onToggleLike',
    'onAddToPlaylist',
    'onRemoveFromPlaylist',
  ]) {
    assert.ok(source.includes(`next.${prop}`), `comparator should check ${prop}`);
  }
});
