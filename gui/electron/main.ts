import { app, BrowserWindow, shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const moduleDir = __dirname;
const appRoot = path.resolve(moduleDir, '..');
const repositoryRoot = path.resolve(appRoot, '..');
const isDev = process.env.OPENOCD_STUDIO_DEV === '1' && !app.isPackaged;
const devServerUrl = process.env.OPENOCD_STUDIO_DEV_URL ?? 'http://127.0.0.1:5173';

let mainWindow: BrowserWindow | undefined;
let bridgeProcess: ChildProcess | undefined;

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a loopback TCP port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function startBridge(port: number): void {
  const serverPath = path.join(moduleDir, 'server.mjs');
  const resourcesRoot = app.isPackaged ? process.resourcesPath : repositoryRoot;
  bridgeProcess = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      OPENOCD_GUI_PORT: String(port),
      OPENOCD_GUI_REPO_ROOT: resourcesRoot,
      OPENOCD_GUI_TCL_ROOT: path.join(resourcesRoot, 'tcl')
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  bridgeProcess.stdout?.on('data', data => console.log(`[bridge] ${String(data).trimEnd()}`));
  bridgeProcess.stderr?.on('data', data => console.error(`[bridge] ${String(data).trimEnd()}`));
  bridgeProcess.on('error', error => console.error(`[bridge] ${error.message}`));
  bridgeProcess.on('exit', (code, signal) => {
    console.log(`[bridge] exited (${signal ?? code ?? 'unknown'})`);
    bridgeProcess = undefined;
  });
}

function stopBridge(): void {
  if (bridgeProcess && !bridgeProcess.killed) bridgeProcess.kill();
  bridgeProcess = undefined;
}

function rendererUrl(wsUrl: string): string {
  if (isDev) {
    const url = new URL(devServerUrl);
    url.searchParams.set('ws', wsUrl);
    return url.toString();
  }
  const url = pathToFileURL(path.join(appRoot, 'dist', 'index.html'));
  url.searchParams.set('ws', wsUrl);
  return url.toString();
}

async function createWindow(): Promise<void> {
  const port = await allocatePort();
  startBridge(port);
  const wsUrl = `ws://127.0.0.1:${port}`;

  mainWindow = new BrowserWindow({
    width: 1540,
    height: 940,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: 'OpenOCD Studio',
    backgroundColor: '#070a0d',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = undefined;
  });
  mainWindow.webContents.setWindowOpenHandler(details => {
    void shell.openExternal(details.url);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(rendererUrl(wsUrl));
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) {
      void createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    void createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', stopBridge);
  app.on('quit', stopBridge);
}
