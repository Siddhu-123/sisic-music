// Fails the deploy if the agent test token (from .env) appears anywhere in dist/. Never prints the token.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const envFile = '.env';
const secrets = [];
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const match = line.match(/^\s*(VITE_AGENT_TEST_TOKEN(?:_SHA256)?)\s*=\s*"?([^"\n]*)"?\s*$/);
    if (match && match[2].trim().length >= 8) secrets.push([match[1], match[2].trim()]);
  }
}
for (const [name, value] of [...secrets]) {
  if (name === 'VITE_AGENT_TEST_TOKEN') secrets.push([`${name} (sha256)`, createHash('sha256').update(value).digest('hex')]);
}
const walk = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const leaks = [];
for (const file of walk('dist')) {
  const text = readFileSync(file, 'latin1');
  for (const [name, value] of secrets) if (text.includes(value)) leaks.push(`${name} in ${file}`);
}
if (leaks.length) {
  console.error(`Refusing to deploy: test token found (${leaks.join(', ')}).`);
  process.exit(1);
}
console.log(`dist checked: no test token (${secrets.length} secret value(s) checked).`);
