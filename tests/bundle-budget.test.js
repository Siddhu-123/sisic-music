import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/bundle-budget.mjs', import.meta.url));

test('budget distinguishes entry, preloaded and lazy chunks and enforces limits', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sisic-budget-'));
  try {
    await mkdir(path.join(dir, 'dist/assets'), { recursive: true });
    await writeFile(path.join(dir, 'dist/index.html'), '<script type="module" src="./assets/app.js"></script><link rel="modulepreload" href="./assets/vendor.js">');
    const asset = (name, data) => writeFile(path.join(dir, 'dist/assets', name), data);
    await Promise.all([asset('app.js', 'entry'), asset('vendor.js', randomBytes(230 * 1024)), asset('lazy.js', 'lazy'), asset('style.css', 'body{}')]);
    const run = () => spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /vendor\.js\s+initial/);
    assert.match(result.stdout, /style\.css\s+css/);
    await asset('lazy.js', randomBytes(181 * 1024));
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /lazy\.js\s+lazy.*OVER/);
    await asset('lazy.js', 'lazy');
    await asset('app.js', randomBytes(221 * 1024));
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /app\.js\s+entry.*OVER/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
