import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// The rules that keep every screen looking and reading the same. A new screen that breaks one fails here.
const root = new URL('./', import.meta.url);
const files = readdirSync(root, { recursive: true }).filter(name => !/\.test\.js$/.test(name));
const read = pattern => files.filter(name => pattern.test(name)).map(name => [name, readFileSync(new URL(name, root), 'utf8')]);
const code = read(/\.jsx?$/), styles = read(/\.css$/);
const offenders = (sources, pattern, allowed = () => false) => sources.flatMap(([name, text]) => text.split('\n')
  .flatMap((line, index) => (pattern.test(line) && !allowed(line, name) ? [`${name}:${index + 1} ${line.trim().slice(0, 120)}`] : [])));

test('the same action has the same words', () => {
  assert.deepEqual(offenders(code, />\s*(Retry|Load more|See more|View all|Add to playlist)\s*</), []);
  assert.deepEqual(offenders(code, /“\$\{|\\?"\$\{[^}]*\}\\?"[^=]*(toast|Error)/, (line, name) => name.endsWith('utils/format.js')), []);
});

test('dialogs share one header, one close button and one spinner', () => {
  assert.deepEqual(offenders(code, /<X size=\{(?!20\})\d+\}/, line => /icon-btn|dialog/.test(line) === false), []);
  assert.deepEqual(offenders(code, /className="[^"]*\bspin\b/), []);
  assert.deepEqual(offenders(code, /modal-header|panel-header|modal-overlay/), []);
});

test('text sizes and weights come from the shared scale', () => {
  // Drawn things measure themselves: the deck and sleeves in the player, the song tile, and iOS needs 16px in a field.
  const drawn = (line, name) => /player\.css$|song-tiles\.css$/.test(name) || /textarea \{ font-size: 16px/.test(line) || /--fs-/.test(line);
  assert.deepEqual(offenders(styles, /font-size:/, drawn), []);
  assert.deepEqual(offenders(styles, /font-weight:(?! *(?:[4-9]00|inherit|normal)\b)/), []);
});
