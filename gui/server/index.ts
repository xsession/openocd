import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BridgeStatus, ClientMessage, ConfigCatalog, ConfigItem, ServerMessage } from '../shared/protocol';
import { scanConnectedAdapters } from './adapters';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const guiRoot = path.resolve(serverDir, '..');
const repositoryRoot = process.env.OPENOCD_GUI_REPO_ROOT
  ? path.resolve(process.env.OPENOCD_GUI_REPO_ROOT)
  : path.resolve(guiRoot, '..');
const defaultConfigRoot = process.env.OPENOCD_GUI_TCL_ROOT
  ? path.resolve(process.env.OPENOCD_GUI_TCL_ROOT)
  : path.join(repositoryRoot, 'tcl');
const bridgePort = Number(process.env.OPENOCD_GUI_PORT ?? 4500);
const maxFileBytes = 8 * 1024 * 1024;

let status: BridgeStatus = {
  connected: false,
  host: '127.0.0.1',
  port: 6666,
  process: { running: false }
};
let child: ChildProcessWithoutNullStreams | undefined;
const clients = new Set<WebSocket>();

function send(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function broadcast(message: ServerMessage): void {
  for (const ws of clients) send(ws, message);
}

function broadcastStatus(): void {
  broadcast({ type: 'status', status });
}

class TclClient {
  private socket?: net.Socket;
  private buffer = '';
  private queue: Array<{
    command: string;
    resolve: (value: string) => void;
    reject: (error: Error) => void;
  }> = [];

  async connect(host: string, port: number): Promise<void> {
    await this.disconnect();
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      this.socket = socket;
      const onError = (error: Error) => {
        socket.off('connect', onConnect);
        reject(error);
      };
      const onConnect = () => {
        socket.off('error', onError);
        socket.setNoDelay(true);
        resolve();
      };
      socket.once('error', onError);
      socket.once('connect', onConnect);
      socket.on('data', data => this.handleData(data));
      socket.on('error', error => {
        broadcast({ type: 'serverEvent', event: 'tcl-socket-error', data: error.message });
      });
      socket.on('close', () => {
        const error = new Error('OpenOCD Tcl connection closed');
        for (const pending of this.queue.splice(0)) pending.reject(error);
        if (status.connected) {
          status = { ...status, connected: false };
          broadcastStatus();
        }
      });
    });
    status = { ...status, connected: true, host, port };
    broadcastStatus();
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.removeAllListeners('data');
      socket.end();
      socket.destroy();
    }
    for (const pending of this.queue.splice(0)) pending.reject(new Error('Disconnected'));
    if (status.connected) {
      status = { ...status, connected: false };
      broadcastStatus();
    }
  }

  command(command: string): Promise<string> {
    if (!this.socket || !status.connected) return Promise.reject(new Error('Not connected to OpenOCD'));
    return new Promise((resolve, reject) => {
      this.queue.push({ command, resolve, reject });
      this.socket?.write(`${command}\x1a`, error => {
        if (error) {
          this.queue = this.queue.filter(item => item.resolve !== resolve);
          reject(error);
        }
      });
    });
  }

  private handleData(data: Buffer): void {
    this.buffer += data.toString('utf8');
    for (;;) {
      const end = this.buffer.indexOf('\x1a');
      if (end < 0) return;
      const output = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      const pending = this.queue.shift();
      if (pending) pending.resolve(output);
      else if (output.trim()) broadcast({ type: 'serverEvent', event: 'openocd-event', data: output });
    }
  }
}

const tclClient = new TclClient();

function stopChild(force = false, target = child): void {
  if (!target || target.killed) return;
  target.kill(force ? 'SIGKILL' : 'SIGTERM');
}

async function scanCategory(root: string, category: string): Promise<ConfigItem[]> {
  const base = path.join(root, category);
  const results: ConfigItem[] = [];
  const maxItems = 4000;

  async function walk(dir: string, depth: number): Promise<void> {
    if (results.length >= maxItems || depth > 8) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxItems) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.cfg')) {
        const relative = path.relative(base, fullPath).split(path.sep).join('/');
        let description: string | undefined;
        try {
          const text = await fs.readFile(fullPath, 'utf8');
          const comments = text
            .split(/\r?\n/)
            .slice(0, 12)
            .filter(line => line.trim().startsWith('#'))
            .map(line => line.trim().replace(/^#+\s?/, ''))
            .filter(line => line && !line.startsWith('SPDX') && !line.startsWith('Copyright'))
            .slice(0, 2);
          description = comments.join(' ') || undefined;
        } catch {
          description = undefined;
        }
        results.push({ path: relative, name: entry.name.replace(/\.cfg$/i, ''), description });
      }
    }
  }

  await walk(base, 0);
  return results;
}

async function scanConfigs(root = defaultConfigRoot): Promise<ConfigCatalog> {
  const [interfaces, targets, boards] = await Promise.all([
    scanCategory(root, 'interface'),
    scanCategory(root, 'target'),
    scanCategory(root, 'board')
  ]);
  return { root, interfaces, targets, boards };
}

function detectVersion(text: string): void {
  const match = text.match(/Open On-Chip Debugger\s+([^\s(]+)/i);
  if (match && status.openOcdVersion !== match[1]) {
    status = { ...status, openOcdVersion: match[1] };
    broadcastStatus();
  }
}

function streamProcessOutput(spawned: ChildProcessWithoutNullStreams): void {
  spawned.stdout.on('data', data => {
    const text = data.toString('utf8');
    detectVersion(text);
    broadcast({ type: 'processOutput', stream: 'stdout', data: text });
  });
  spawned.stderr.on('data', data => {
    const text = data.toString('utf8');
    detectVersion(text);
    broadcast({ type: 'processOutput', stream: 'stderr', data: text });
  });
}

function launchProcess(executableInput: string, args: string[], cwdInput?: string, restart = false): void {
  if (child && !child.killed) {
    if (!restart) throw new Error('An OpenOCD process is already running');
    const previous = child;
    broadcast({ type: 'serverEvent', event: 'process-restart', data: `stopping pid ${previous.pid ?? 'unknown'}` });
    previous.once('exit', () => {
      try {
        launchProcess(executableInput, args, cwdInput, false);
      } catch (error) {
        broadcast({ type: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    });
    stopChild(false, previous);
    setTimeout(() => stopChild(true, previous), 1200).unref();
    return;
  }

  const executable = executableInput.trim().replace(/^['"]|['"]$/g, '') || 'openocd';
  const cwd = cwdInput ? path.resolve(repositoryRoot, cwdInput) : repositoryRoot;
  const commandLine = [executable, ...args].join(' ');
  const spawned = spawn(executable, args, {
    cwd,
    env: process.env,
    shell: false,
    windowsHide: true
  });
  child = spawned;
  status = {
    ...status,
    process: {
      running: true,
      pid: spawned.pid,
      commandLine
    }
  };
  broadcastStatus();
  streamProcessOutput(spawned);

  let processFinished = false;
  const finishProcess = (exitCode: number | null, signal: NodeJS.Signals | null, startupError?: Error) => {
    if (processFinished) return;
    processFinished = true;
    if (child === spawned) child = undefined;
    status = {
      ...status,
      process: {
        running: false,
        pid: spawned.pid,
        commandLine,
        exitCode
      }
    };
    if (startupError) {
      broadcast({ type: 'error', message: `Failed to start OpenOCD: ${startupError.message}` });
    } else {
      broadcast({ type: 'serverEvent', event: 'process-exit', data: signal ? `signal ${signal}` : `code ${exitCode ?? 'unknown'}` });
    }
    broadcastStatus();
  };

  spawned.on('error', error => finishProcess(null, null, error));
  spawned.on('exit', (code, signal) => finishProcess(code, signal));
  spawned.on('close', (code, signal) => finishProcess(code, signal));
}

async function handleCommand(ws: WebSocket, id: string, command: string): Promise<void> {
  try {
    const output = await tclClient.command(command);
    send(ws, { type: 'response', id, command, output, ok: true });
  } catch (error) {
    send(ws, {
      type: 'response',
      id,
      command,
      output: error instanceof Error ? error.message : String(error),
      ok: false
    });
  }
}

async function handleFileRead(ws: WebSocket, id: string, requestedPath: string): Promise<void> {
  try {
    const requested = path.resolve(requestedPath);
    const stat = await fs.stat(requested);
    if (stat.size > maxFileBytes) throw new Error(`File is larger than ${maxFileBytes} bytes`);
    const content = await fs.readFile(requested, 'utf8');
    send(ws, { type: 'file', id, path: requested, content });
  } catch (error) {
    send(ws, { type: 'file', id, path: requestedPath, error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleMessage(ws: WebSocket, raw: string): Promise<void> {
  let message: ClientMessage;
  try {
    message = JSON.parse(raw) as ClientMessage;
  } catch {
    send(ws, { type: 'error', message: 'Malformed JSON message' });
    return;
  }

  try {
    switch (message.type) {
      case 'connect':
        await tclClient.connect(message.host, message.port);
        break;
      case 'disconnect':
        await tclClient.disconnect();
        break;
      case 'command':
        await handleCommand(ws, message.id, message.command);
        break;
      case 'launch':
        launchProcess(message.executable, message.args, message.cwd, Boolean(message.restart));
        break;
      case 'stopProcess': {
        const current = child;
        stopChild(false, current);
        setTimeout(() => stopChild(true, current), 1800).unref();
        break;
      }
      case 'scanConfigs': {
        try {
          const catalog = await scanConfigs(message.root);
          send(ws, { type: 'configs', id: message.id, catalog });
        } catch (error) {
          send(ws, { type: 'configs', id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case 'scanAdapters': {
        try {
          const adapters = await scanConnectedAdapters();
          send(ws, { type: 'adapters', id: message.id, adapters });
        } catch (error) {
          send(ws, { type: 'adapters', id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case 'readFile':
        await handleFileRead(ws, message.id, message.path);
        break;
    }
  } catch (error) {
    send(ws, { type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

const wss = new WebSocketServer({ host: '127.0.0.1', port: bridgePort });

wss.on('connection', (ws, request) => {
  const origin = request.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
    ws.close(4403, 'Only loopback browser origins are allowed');
    return;
  }
  clients.add(ws);
  send(ws, { type: 'status', status });
  ws.on('message', data => {
    void handleMessage(ws, data.toString('utf8'));
  });
  ws.on('close', () => clients.delete(ws));
});

wss.on('listening', () => {
  console.log(`OpenOCD Studio bridge listening on ws://127.0.0.1:${bridgePort}`);
});

process.on('SIGINT', () => {
  stopChild(true);
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopChild(true);
  process.exit(0);
});
