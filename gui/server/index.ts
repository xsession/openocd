import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { listDirectory } from './fileBrowser';
import type { BridgeStatus, ClientMessage, ConfigCatalog, ConfigItem, ServerMessage } from '../shared/protocol';
import type { CcsGenerateRequest } from '../shared/ccsSetup';
import type { VscodeGenerateRequest } from '../shared/vscodeSetup';
import { scanConnectedAdapters } from './adapters';
import { identifyAdapters } from './identify';
import { generateVscodeSetup, importMplabxProject, resolveOpenOcd } from './mplabx';
import { generateCcsVscodeSetup, importCcsProject } from './ccs';
import { buildCcsProject } from './ccsBuild';
import { buildStm32Project } from './stm32Build';
import { buildMplabxProject } from './mplabxBuild';
import { readState, writeState } from './state';
import { generateStm32VscodeSetup, importStm32Project } from './stm32';
import type { Stm32GenerateRequest } from '../shared/stm32Setup';
import { makePinConfigProject, startPinConfigurator, stopPinConfigurator } from './pinconfig';
import { exportPinConfigProject } from './pinconfigExport';
import { installExtensions, openInVscode, vscodeStatus } from './vscodeExtensions';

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
// The built page (vite build). When it is there, the bridge port also serves it over HTTP, so one process and one
// address are enough to run the studio in a browser tab or inside another local application's frame.
const publicDir = process.env.OPENOCD_GUI_PUBLIC ? path.resolve(process.env.OPENOCD_GUI_PUBLIC) : path.join(guiRoot, 'dist');
// Origins that may show the page in a frame (space separated). Without it the page refuses to be framed.
const embedOrigins = (process.env.OPENOCD_GUI_EMBED_ORIGINS ?? '').split(/\s+/).filter(origin => /^https?:\/\/[\w.\-\[\]:]+$/.test(origin));
const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json'
};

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

/**
 * Stop a started tool with everything it started: launchers like `renode` are shell scripts around another
 * process (dotnet), and killing only the script leaves the emulator running.
 */
function stopChild(force = false, target = child): void {
  if (!target || target.killed || target.exitCode !== null) return;
  if (process.platform === 'win32' && target.pid) {
    spawn('taskkill', ['/pid', String(target.pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true }).on('error', () => target.kill());
    return;
  }
  try {
    if (target.pid) process.kill(-target.pid, force ? 'SIGKILL' : 'SIGTERM');   // its own process group (detached below)
    else target.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    target.kill(force ? 'SIGKILL' : 'SIGTERM');
  }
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
  const [interfaces, targets, boards, cpld, fpga] = await Promise.all([
    scanCategory(root, 'interface'),
    scanCategory(root, 'target'),
    scanCategory(root, 'board'),
    scanCategory(root, 'cpld'),
    scanCategory(root, 'fpga')
  ]);
  // FPGA and CPLD JTAG configurations are targets too; their path keeps its folder (see buildOpenOcdArgs).
  const devices = [...cpld.map(item => ({ ...item, path: `cpld/${item.path}` })), ...fpga.map(item => ({ ...item, path: `fpga/${item.path}` }))]
    .map(item => ({ ...item, description: `FPGA/CPLD${item.description ? `: ${item.description}` : ''}` }));
  return { root, interfaces, targets: [...targets, ...devices], boards };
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

// The bare default executable name resolves to $OPENOCD_BIN, the prebuilt binary in the repository's artifacts,
// then the path - in that order, cached for the server's lifetime.
let detectedOpenOcd: string | undefined;
async function defaultOpenOcd(): Promise<string> {
  if (!detectedOpenOcd) detectedOpenOcd = await resolveOpenOcd().catch(() => 'openocd');
  return detectedOpenOcd;
}

async function launchProcess(executableInput: string, args: string[], cwdInput?: string, restart = false): Promise<void> {
  if (child && !child.killed) {
    if (!restart) throw new Error('An OpenOCD process is already running');
    const previous = child;
    broadcast({ type: 'serverEvent', event: 'process-restart', data: `stopping pid ${previous.pid ?? 'unknown'}` });
    previous.once('exit', () => {
      launchProcess(executableInput, args, cwdInput, false).catch(error => {
        broadcast({ type: 'error', message: error instanceof Error ? error.message : String(error) });
      });
    });
    stopChild(false, previous);
    setTimeout(() => stopChild(true, previous), 1200).unref();
    return;
  }

  const input = executableInput.trim().replace(/^['"]|['"]$/g, '');
  const executable = !input || /^openocd(\.exe)?$/i.test(input) ? await defaultOpenOcd() : input;
  const cwd = cwdInput ? path.resolve(repositoryRoot, cwdInput) : repositoryRoot;
  const commandLine = [executable, ...args].join(' ');
  const spawned = spawn(executable, args, {
    cwd,
    env: process.env,
    shell: false,
    windowsHide: true,
    // a process group of its own, so Stop reaches the processes it starts (see stopChild)
    detached: process.platform !== 'win32'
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
        await launchProcess(message.executable, message.args, message.cwd, Boolean(message.restart));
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
      case 'identifyTargets': {
        try {
          const input = (message.executable ?? '').trim().replace(/^['"]|['"]$/g, '');
          const executable = !input || /^openocd(\.exe)?$/i.test(input) ? await defaultOpenOcd() : input;
          const catalog = await scanConfigs().catch(() => undefined);
          const results = await identifyAdapters(message.adapters, {
            executable,
            scriptRoot: defaultConfigRoot,
            catalogTargets: catalog?.targets.map(item => item.path)
          });
          send(ws, { type: 'targetsIdentified', id: message.id, results });
        } catch (error) {
          send(ws, { type: 'targetsIdentified', id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case 'readFile':
        await handleFileRead(ws, message.id, message.path);
        break;
      case 'listDir':
        try {
          send(ws, { type: 'listing', id: message.id, listing: listDirectory({ ...message.request, base: path.resolve(repositoryRoot, message.request?.base || '.') }) });
        } catch (error) {
          send(ws, { type: 'listing', id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      case 'importProject': {
        try {
          const result = message.kind === 'ccs'
            ? await importCcsProject(message.root)
            : message.kind === 'stm32'
              ? await importStm32Project(message.root)
              : await importMplabxProject(message.root);
          send(ws, { type: 'projectImport', id: message.id, kind: message.kind, result });
        } catch (error) {
          send(ws, { type: 'projectImport', id: message.id, kind: message.kind, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case 'getState':
        send(ws, { type: 'state', id: message.id, state: await readState() });
        break;
      case 'setState':
        try {
          send(ws, { type: 'state', id: message.id, state: await writeState(message.key, message.value) });
        } catch {
          send(ws, { type: 'state', id: message.id, state: await readState() });
        }
        break;
      case 'buildCcsProject': {
        try {
          const jobId = message.jobId;
          const build = message.kind === 'stm32' ? buildStm32Project : message.kind === 'mplabx' ? buildMplabxProject : buildCcsProject;
          const result = await build(path.resolve(message.projectDir), message.config,
            jobId ? line => send(ws, { type: 'vscodeLog', jobId, line }) : undefined);
          send(ws, { type: 'ccsProjectBuilt', id: message.id, result });
        } catch (error) {
          send(ws, { type: 'ccsProjectBuilt', id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case 'generateVscode': {
        try {
          const report = message.kind === 'ccs'
            ? await generateCcsVscodeSetup(message.request as CcsGenerateRequest)
            : message.kind === 'stm32'
              ? await generateStm32VscodeSetup(message.request as Stm32GenerateRequest)
              : await generateVscodeSetup(message.request as VscodeGenerateRequest);
          send(ws, { type: 'vscodeSetup', id: message.id, report });
        } catch (error) {
          send(ws, { type: 'vscodeSetup', id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case 'makePinConfig':
        try {
          send(ws, { type: 'pinConfig', id: message.id, report: await makePinConfigProject(message.request) });
        } catch (error) {
          send(ws, { type: 'pinConfig', id: message.id, error: errorText(error) });
        }
        break;
      case 'exportPinConfig':
        try {
          send(ws, { type: 'pinConfigExported', id: message.id, report: await exportPinConfigProject(message.request) });
        } catch (error) {
          send(ws, { type: 'pinConfigExported', id: message.id, error: errorText(error) });
        }
        break;
      case 'startPinConfigurator':
        try {
          send(ws, { type: 'pinConfigurator', id: message.id, ...(await startPinConfigurator()) });
        } catch (error) {
          send(ws, { type: 'pinConfigurator', id: message.id, error: errorText(error) });
        }
        break;
      case 'vscodeStatus':
        try {
          send(ws, { type: 'vscodeStatus', id: message.id, status: await vscodeStatus() });
        } catch (error) {
          send(ws, { type: 'vscodeStatus', id: message.id, error: errorText(error) });
        }
        break;
      case 'vscodeInstall': {
        const log = (line: string) => send(ws, { type: 'vscodeLog', jobId: message.jobId, line });
        try {
          const installed = await installExtensions(log, { build: message.build });
          send(ws, { type: 'vscodeInstalled', id: message.id, installed, status: await vscodeStatus() });
        } catch (error) {
          send(ws, { type: 'vscodeInstalled', id: message.id, error: errorText(error) });
        }
        break;
      }
      case 'openVscode': {
        const log = (line: string) => send(ws, { type: 'vscodeLog', jobId: message.jobId, line });
        try {
          send(ws, { type: 'vscodeOpened', id: message.id, result: await openInVscode(message.root, { autoInstall: message.autoInstall }, log) });
        } catch (error) {
          send(ws, { type: 'vscodeOpened', id: message.id, error: errorText(error) });
        }
        break;
      }
    }
  } catch (error) {
    send(ws, { type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function serveHttp(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; ` +
    `connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; base-uri 'self'; ` +
    `frame-ancestors ${embedOrigins.length ? embedOrigins.join(' ') : "'none'"}`);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405).end();
    return;
  }
  if (url.pathname === '/api/health') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true, name: 'openocd-studio', tclRoot: defaultConfigRoot, process: status.process.running, connected: status.connected }));
    return;
  }
  const relative = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\]|\.\.)+/, '');
  let file = path.join(publicDir, relative || 'index.html');
  if (!file.startsWith(publicDir)) {
    response.writeHead(403).end();
    return;
  }
  try {
    if ((await fs.stat(file)).isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(publicDir, 'index.html');          // the page routes by itself
  }
  try {
    const body = await fs.readFile(file);
    response.writeHead(200, { 'Content-Type': mimeTypes[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('OpenOCD Studio: the page is not built here (run `npm run build` in gui/). The WebSocket bridge is running.');
  }
}

const httpServer = http.createServer((request, response) => {
  void serveHttp(request, response).catch(() => {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});
const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(bridgePort, '127.0.0.1');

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

httpServer.on('listening', () => {
  console.log(`OpenOCD Studio bridge listening on ws://127.0.0.1:${bridgePort} (page: http://127.0.0.1:${bridgePort}/)`);
});
httpServer.on('error', error => {
  console.error(`OpenOCD Studio bridge could not listen on 127.0.0.1:${bridgePort}: ${error.message}`);
  process.exit(1);
});

process.on('SIGINT', () => {
  stopChild(true);
  stopPinConfigurator();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopChild(true);
  stopPinConfigurator();
  process.exit(0);
});
