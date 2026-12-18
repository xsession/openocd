// "Make pin configurator project": scan an imported project's pin setup
// (STM32 .ioc, MPLAB X MCC/init code, CCS SysConfig/C2000 GPIO code), match the
// device to a pin_configurator board package and write <project>/pin_config.zpinproj.
// pin_configurator's board data comes from its own Python modules through
// server/pinconfig_bridge.py; nothing in pin_configurator is changed.
//
//   PIN_CONFIGURATOR_HOME    pin_configurator checkout (default: the embeddyn sibling ../pin_configurator,
//                            then externals/pin_configurator of this repository)
//   PIN_CONFIGURATOR_PYTHON  Python for it (default: its .venv, then python3/python)

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPinConfigProject,
  matchBoard,
  scanC2000Gpio,
  scanIoc,
  scanMicrochipSources,
  scanSyscfg,
  type PcBoard,
  type PcCatalogEntry,
  type PinConfigReport,
  type PinConfigRequest,
  type PinScan,
  type SourceFile
} from '../shared/pinconfig';
import { repositoryRoot } from './mplabx';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const bridgeScript = path.join(serverDir, 'pinconfig_bridge.py');
export const PIN_CONFIG_FILE = 'pin_config.zpinproj';
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_FILES = 600;

export function pinConfiguratorHome(): string | undefined {
  const candidates = [
    process.env.PIN_CONFIGURATOR_HOME,
    path.resolve(repositoryRoot, '..', 'pin_configurator'),
    path.join(repositoryRoot, 'externals', 'pin_configurator')
  ].filter(Boolean) as string[];
  return candidates.find(dir => existsSync(path.join(dir, 'boards', '__init__.py')) && existsSync(path.join(dir, 'src', 'project_model.py')));
}

export function pinConfiguratorPython(home: string | undefined): string {
  if (process.env.PIN_CONFIGURATOR_PYTHON) return process.env.PIN_CONFIGURATOR_PYTHON;
  if (home) {
    for (const rel of ['.venv/bin/python', '.venv/Scripts/python.exe']) {
      const candidate = path.join(home, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function runBridge(home: string, args: string[], timeoutMs = 60000): Promise<unknown> {
  const python = pinConfiguratorPython(home);
  return new Promise((resolve, reject) => {
    execFile(python, [bridgeScript, home, ...args], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`pin_configurator (${python}) failed: ${(stderr || stdout || error.message).toString().trim().split('\n').slice(-3).join(' ')}`));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`pin_configurator helper printed no JSON: ${stdout.slice(0, 200)}`)); }
    });
  });
}

let catalogCache: { home: string; entries: PcCatalogEntry[] } | undefined;
export async function pinConfiguratorCatalog(home: string): Promise<PcCatalogEntry[]> {
  if (catalogCache?.home !== home) catalogCache = { home, entries: await runBridge(home, ['catalog']) as PcCatalogEntry[] };
  return catalogCache.entries;
}

export async function pinConfiguratorBoard(home: string, boardId: string): Promise<PcBoard> {
  return await runBridge(home, ['board', boardId]) as PcBoard;
}

/** Load a written .zpinproj the way pin_configurator does (see pinconfig_bridge.py `check`). */
export async function checkPinConfigFile(home: string, file: string): Promise<Record<string, unknown>> {
  return await runBridge(home, ['check', file], 120000) as Record<string, unknown>;
}

/* ---------------- source gathering ---------------- */

const SKIP = new Set(['.git', 'node_modules', 'build', 'dist', 'Debug', 'Release', '.vscode', '.settings', 'CMakeFiles', '.metadata', 'targetConfigs']);

async function collect(dir: string, test: (name: string, rel: string) => boolean, maxDepth: number, skip = SKIP): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth || out.length >= MAX_SOURCE_FILES) return;
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (!skip.has(entry.name) && !entry.name.startsWith('.')) await walk(full, depth + 1);
      } else if (entry.isFile() && test(entry.name, rel)) {
        try {
          const stat = await fs.stat(full);
          if (stat.size <= MAX_SOURCE_BYTES) out.push({ path: rel, text: await fs.readFile(full, 'utf8') });
        } catch { /* unreadable */ }
      }
    }
  }
  await walk(dir, 0);
  return out;
}

/** MPLAB X: the .X folder and the files configurations.xml lists outside it (../src/main.c). */
async function mplabxSources(projectDir: string): Promise<SourceFile[]> {
  const files = await collect(projectDir, name => /\.(c|h|mc3)$/i.test(name), 6, new Set([...SKIP, 'nbproject']));
  const conf = await fs.readFile(path.join(projectDir, 'nbproject', 'configurations.xml'), 'utf8').catch(() => '');
  const seen = new Set(files.map(f => f.path));
  for (const m of conf.matchAll(/<itemPath>([^<]+\.(?:c|h))<\/itemPath>/gi)) {
    const full = path.resolve(projectDir, m[1].replace(/\\/g, '/'));
    const rel = path.relative(projectDir, full).split(path.sep).join('/');
    if (seen.has(rel) || files.length >= MAX_SOURCE_FILES) continue;
    try {
      const stat = await fs.stat(full);
      if (stat.size <= MAX_SOURCE_BYTES) { files.push({ path: rel, text: await fs.readFile(full, 'utf8') }); seen.add(rel); }
    } catch { /* listed but missing */ }
  }
  return files;
}

export async function scanProjectPins(request: PinConfigRequest): Promise<PinScan> {
  const dir = path.resolve(request.projectDir);
  if (request.kind === 'stm32') {
    let iocs = await collect(dir, name => name.toLowerCase().endsWith('.ioc'), 0);
    if (!iocs.length) iocs = await collect(path.dirname(dir), name => name.toLowerCase().endsWith('.ioc'), 0); // multi-core: .ioc one level up
    if (!iocs.length) {
      return { kind: 'stm32', format: 'none', vendor: 'st', device: request.device, sources: [], pins: [], peripherals: [], clock: {}, configBits: {}, notes: ['no .ioc in the project: STM32CubeIDE projects without CubeMX keep the pin setup only in C code, which is not read'] };
    }
    const scan = scanIoc(iocs[0].text, iocs[0].path);
    if (iocs.length > 1) scan.notes.push(`${iocs.length} .ioc files; used ${iocs[0].path}`);
    return scan;
  }
  if (request.kind === 'mplabx') return scanMicrochipSources(await mplabxSources(dir), request.device);
  // CCS: SysConfig first, else C2000 GPIO code.
  const syscfgs = await collect(dir, name => name.toLowerCase().endsWith('.syscfg'), 3);
  if (syscfgs.length) {
    const scan = scanSyscfg(syscfgs[0].text, syscfgs[0].path);
    if (!scan.device) scan.device = request.device;
    if (syscfgs.length > 1) scan.notes.push(`${syscfgs.length} .syscfg files; used ${syscfgs[0].path}`);
    return scan;
  }
  const scan = scanC2000Gpio(await collect(dir, name => /\.(c|h)$/i.test(name), 5), request.device);
  if (!/^(TMS320)?F28|^TMS320C28/i.test(request.device ?? '')) {
    scan.notes.unshift('no .syscfg in the project; only C2000 GPIO code (GpioCtrlRegs / GPIO_setPinConfig) is read without SysConfig');
  }
  return scan;
}

/** Scan, match, build and (when asked) write the pin_configurator project. */
export async function makePinConfigProject(request: PinConfigRequest): Promise<PinConfigReport> {
  const projectDir = path.resolve(request.projectDir);
  const stat = await fs.stat(projectDir).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${projectDir}`);
  const scan = await scanProjectPins(request);
  // A device known from the import (ccxml, MPLAB X targetDevice) fills a gap the scan left.
  if (!scan.device && request.device) scan.device = request.device;
  const home = pinConfiguratorHome();
  const python = pinConfiguratorPython(home);
  const { pins, ...scanInfo } = scan;
  const report: PinConfigReport = {
    projectDir,
    scan: { ...scanInfo, pinCount: pins.length },
    match: { candidates: [], message: '' },
    rows: [],
    counts: { exact: 0, approximate: 0, unmatched: 0 },
    enabledPeripherals: [],
    written: false,
    pinConfigurator: { home, python },
    notes: [...scan.notes]
  };
  if (!home) {
    report.pinConfigurator.error = 'pin_configurator not found: set PIN_CONFIGURATOR_HOME to its checkout (the folder with boards/ and src/)';
    report.match = { candidates: [], message: report.pinConfigurator.error };
    return report;
  }
  let catalog: PcCatalogEntry[];
  try {
    catalog = await pinConfiguratorCatalog(home);
  } catch (error) {
    report.pinConfigurator.error = error instanceof Error ? error.message : String(error);
    report.match = { candidates: [], message: report.pinConfigurator.error };
    return report;
  }
  const chosen = request.boardId ? catalog.find(e => e.id === request.boardId) : undefined;
  report.match = chosen
    ? { boardId: chosen.id, entry: chosen, candidates: [chosen], message: `board ${chosen.id} chosen by hand` }
    : matchBoard(scan, catalog);
  if (!pins.length) {
    report.notes.push('no pin setup found in this project');
    return report;
  }
  if (!report.match.boardId) return report;

  const board = await pinConfiguratorBoard(home, report.match.boardId);
  const built = buildPinConfigProject(scan, board, report.match.boardId, { projectName: path.basename(projectDir), projectDir });
  Object.assign(report, { rows: built.rows, counts: built.counts, enabledPeripherals: built.enabledPeripherals, notes: built.notes });
  const file = path.join(projectDir, PIN_CONFIG_FILE);
  report.file = file;
  if (request.write) {
    // Keep the sources relative: no absolute machine paths inside the project file.
    await fs.writeFile(file, `${JSON.stringify(built.document, null, 2)}\n`, 'utf8');
    report.written = true;
  }
  return report;
}

/* ---------------- starting pin_configurator ---------------- */

let configurator: { process: ChildProcess; url: string; home: string } | undefined;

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

/**
 * Start pin_configurator's web server (run.py) on a free loopback port, or reuse the one started before.
 * PIN_CONFIGURATOR_URL points at one that already runs (e.g. the embeddyn Lab's Pins workspace).
 */
export async function startPinConfigurator(): Promise<{ url: string; started: boolean; pid?: number }> {
  if (process.env.PIN_CONFIGURATOR_URL) return { url: process.env.PIN_CONFIGURATOR_URL, started: false };
  if (configurator && configurator.process.exitCode === null) return { url: configurator.url, started: false, pid: configurator.process.pid };
  const home = pinConfiguratorHome();
  if (!home) throw new Error('pin_configurator not found: set PIN_CONFIGURATOR_HOME');
  const python = pinConfiguratorPython(home);
  const port = await freePort();
  const child = spawn(python, ['run.py', '--host', '127.0.0.1', '--port', String(port)], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const url = `http://127.0.0.1:${port}`;
  let output = '';
  child.stdout?.on('data', chunk => { output += String(chunk); });
  child.stderr?.on('data', chunk => { output += String(chunk); });
  const deadline = Date.now() + 30000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`pin_configurator stopped (${python} run.py): ${output.trim().split('\n').slice(-3).join(' ') || `exit ${child.exitCode}`}`);
    const ok = await fetch(`${url}/api/health`).then(r => r.ok).catch(() => false);
    if (ok) break;
    if (Date.now() > deadline) { child.kill(); throw new Error('pin_configurator did not answer within 30 s'); }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  configurator = { process: child, url, home };
  return { url, started: true, pid: child.pid };
}

export function stopPinConfigurator(): void {
  if (configurator && configurator.process.exitCode === null) configurator.process.kill();
  configurator = undefined;
}
