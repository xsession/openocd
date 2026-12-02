import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

await import('./build-electron.mjs');

function waitForPort(port, timeoutMs = 20000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    function attempt() {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error(`Timed out waiting for port ${port}`));
        else setTimeout(attempt, 250);
      });
    }
    attempt();
  });
}

const vite = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5173'], {
  cwd: root,
  stdio: 'inherit'
});

let electron;
let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of [electron, vite]) {
    if (child && !child.killed) child.kill();
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
vite.on('exit', code => {
  if (!shuttingDown && code && code !== 0) shutdown();
});

await waitForPort(5173);
const electronBinary = require('electron');
electron = spawn(electronBinary, [root], {
  cwd: root,
  stdio: 'inherit',
  env: (() => {
    const env = {
      ...process.env,
      OPENOCD_STUDIO_DEV: '1',
      OPENOCD_STUDIO_DEV_URL: 'http://127.0.0.1:5173'
    };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
  })()
});
electron.on('exit', shutdown);
