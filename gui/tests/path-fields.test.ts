// Path fields keep their Browse button, and the bridge lists folders for it.
//   npm test   (tsx --test tests/*.test.ts)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { listDirectory } from '../server/fileBrowser';

const gui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const components = path.join(gui, 'src', 'components');

function scratch(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'ocd-browse-'));
  mkdirSync(path.join(root, 'build'));
  mkdirSync(path.join(root, '.hidden'));
  writeFileSync(path.join(root, 'app.bin'), 'x');
  writeFileSync(path.join(root, 'notes.txt'), 'y');
  writeFileSync(path.join(root, '.secret.bin'), 'z');
  return root;
}

test('a folder lists folders first, filters by ending and hides dot-files', () => {
  const root = scratch();
  try {
    const all = listDirectory({ path: root });
    assert.deepEqual(all.entries.map(e => e.name), ['build', 'app.bin', 'notes.txt']);
    assert.deepEqual(listDirectory({ path: root, extensions: ['bin'] }).entries.map(e => e.name), ['build', 'app.bin']);
    assert.deepEqual(listDirectory({ path: root, kind: 'dir' }).entries.map(e => e.name), ['build']);
    assert.ok(listDirectory({ path: root, hidden: true }).entries.some(e => e.name === '.secret.bin'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a file selects itself, a missing folder falls back, a relative path starts at the working directory', () => {
  const root = scratch();
  try {
    const file = listDirectory({ path: path.join(root, 'app.bin') });
    assert.equal(file.path, root);
    assert.equal(file.selected, 'app.bin');
    const missing = listDirectory({ path: path.join(root, 'gone', 'deeper') });
    assert.equal(missing.path, root);
    assert.match(missing.error, /No folder/);
    assert.equal(listDirectory({ path: 'build', base: root }).path, path.join(root, 'build'));
    const unborn = listDirectory({ path: path.join(root, 'firmware.elf') });
    assert.equal(unborn.path, root);
    assert.equal(unborn.error, '', 'a file that is not there yet, in a folder that is, is no problem');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every path field has a Browse button (PathInput, not a bare input)', () => {
  const bare: string[] = [];
  let browsing = 0;
  for (const file of readdirSync(components).filter(name => name.endsWith('.tsx') && name !== 'PathInput.tsx')) {
    const source = readFileSync(path.join(components, file), 'utf8');
    browsing += (source.match(/<PathInput\b/g) ?? []).length;
    for (const match of source.matchAll(/<Field\s+label="([^"]+)"[^>]*>([\s\S]*?)<\/Field>/g)) {
      const [, label, body] = match;
      if (!/\b(file|folder|directory|executable|path)\b/i.test(label)) continue;
      const input = body.match(/<input\b[^>]*>/);
      if (input && !/type="(checkbox|file|radio|number)"/.test(input[0]) && !/<PathInput\b/.test(body)) bare.push(`${file}: ${label}`);
    }
  }
  assert.deepEqual(bare, [], `path fields without Browse: ${bare.join(', ')}`);
  assert.ok(browsing >= 11, `only ${browsing} PathInput fields found: did the scan stop seeing them?`);
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

test('the bridge answers listDir, and only loopback pages may ask', async () => {
  const root = scratch();
  const port = await freePort();
  const server = spawn(process.execPath, ['--import', 'tsx', path.join(gui, 'server', 'index.ts')], {
    cwd: gui, env: { ...process.env, OPENOCD_GUI_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the bridge did not start')), 20000);
      server.stdout.on('data', chunk => { if (String(chunk).includes('listening')) { clearTimeout(timer); resolve(); } });
      server.on('exit', code => reject(new Error(`the bridge stopped: ${code}`)));
    });
    const ask = (origin: string) => new Promise<{ listing?: { path: string; entries: { name: string }[] }; closed?: number }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: origin } });
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('no answer')); }, 10000);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'listDir', id: 'x1', request: { path: root, extensions: ['.bin'] } })));
      ws.on('message', data => {
        const message = JSON.parse(String(data));
        if (message.type === 'listing') { clearTimeout(timer); ws.close(); resolve(message); }
      });
      ws.on('close', code => { clearTimeout(timer); resolve({ closed: code }); });
      ws.on('error', () => { /* the close event says why */ });
    });
    const mine = await ask(`http://127.0.0.1:${port}`);
    assert.equal(mine.listing?.path, root);
    assert.deepEqual(mine.listing?.entries.map(e => e.name), ['build', 'app.bin']);
    assert.equal((await ask('https://evil.example')).closed, 4403);
  } finally {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  }
});
