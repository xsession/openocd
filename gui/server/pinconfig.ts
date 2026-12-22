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
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSystem, type SystemSettings } from '../shared/systemSettings';
import { ccsConfigNames, expandCcsPath, parseCcsBuildSettings, parseCcsProjectFile } from '../shared/ccsBuild';
import {
  buildPinConfigProject,
  matchBoard,
  scanC2000Gpio,
  scanIoc,
  scanMicrochipSources,
  scanSyscfg,
  type PcBoard,
  type PcCatalogEntry,
  type DatasheetFetch,
  type PinConfigReport,
  type PinConfigRequest,
  type PinScan,
  type SourceFile
} from '../shared/pinconfig';
import { repositoryRoot } from './mplabx';
import { stateFile } from './state';
import { stm32Line } from '../shared/stm32';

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

/**
 * Boards generated here from data sheets (bridge `fetch`): a folder of their own, loaded on top of pin_configurator's
 * catalog, so its checkout is never written to. OPENOCD_GUI_PIN_BOARDS, else pin-boards beside the state file.
 */
export function userBoardsDir(): string {
  return process.env.OPENOCD_GUI_PIN_BOARDS ? path.resolve(process.env.OPENOCD_GUI_PIN_BOARDS) : path.join(path.dirname(stateFile()), 'pin-boards');
}

/** Environment for pin_configurator: the generated boards once there are any. */
function pinConfiguratorEnv(): NodeJS.ProcessEnv {
  const dir = userBoardsDir();
  return existsSync(path.join(dir, '__init__.py')) ? { ...process.env, PIN_CONFIGURATOR_BOARDS_DIR: dir } : process.env;
}

function runBridge(home: string, args: string[], timeoutMs = 60000): Promise<unknown> {
  const python = pinConfiguratorPython(home);
  return new Promise((resolve, reject) => {
    execFile(python, [bridgeScript, home, ...args], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, windowsHide: true, env: pinConfiguratorEnv() }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`pin_configurator (${python}) failed: ${(stderr || stdout || error.message).toString().trim().split('\n').slice(-3).join(' ')}`));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`pin_configurator helper printed no JSON: ${stdout.slice(0, 200)}`)); }
    });
  });
}

let catalogCache: { home: string; stamp: string; entries: PcCatalogEntry[] } | undefined;
export async function pinConfiguratorCatalog(home: string): Promise<PcCatalogEntry[]> {
  // the user boards folder can change behind our back (a board made elsewhere, or deleted): its index stamps the cache
  const stamp = await fs.stat(path.join(userBoardsDir(), '__init__.py')).then(s => `${s.mtimeMs}:${s.size}`, () => '');
  if (catalogCache?.home !== home || catalogCache.stamp !== stamp) {
    catalogCache = { home, stamp, entries: await runBridge(home, ['catalog']) as PcCatalogEntry[] };
  }
  return catalogCache.entries;
}

/** Download (or take) the part's data sheet, parse it with pin_configurator and generate its boards. */
/** `soc` is the chip name the boards get (what matchBoard compares), when it differs from the part downloaded. */
export async function fetchDatasheetBoards(home: string, part: string, pdf?: string, soc?: string): Promise<DatasheetFetch> {
  const args = ['fetch', part, userBoardsDir(), ...(pdf ? ['--pdf', pdf] : []), ...(soc && soc !== part ? ['--soc', soc] : [])];
  const result = await runBridge(home, args, 15 * 60000) as DatasheetFetch;
  catalogCache = undefined;
  return result;
}

/** MPLAB X files from pin assignments, by pin_configurator's own generator (src/mplab_codegen.py). */
export async function mplabFromAssignments(home: string, assignments: unknown[], part: string, name: string, scope: 'init' | 'project'): Promise<{ files: Record<string, string>; warnings: string[]; sdk: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pinexport-'));
  try {
    const file = path.join(dir, 'assignments.json');
    await fs.writeFile(file, JSON.stringify(assignments));
    const result = await runBridge(home, ['mplab', file, part, name, scope], 120000) as { files?: Record<string, string>; warnings?: string[]; sdk?: string; error?: string };
    if (result.error || !result.files) throw new Error(result.error ?? 'pin_configurator wrote no MPLAB files');
    return { files: result.files, warnings: result.warnings ?? [], sdk: result.sdk ?? '' };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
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
  const scan = await scanPinsOnly(request);
  const dir = path.resolve(request.projectDir);
  try {
    scan.system = await scanProjectSystem(request.kind, dir, scan.device ?? request.device, scan.format === 'syscfg');
  } catch (error) {
    scan.notes.push(`system settings not read: ${error instanceof Error ? error.message : String(error)}`);
  }
  return scan;
}

/** Linker files (.ld/.gld/.cmd with a MEMORY block) of a project; MPLAB X adds the ones configurations.xml lists outside the .X. */
async function linkerFiles(kind: PinConfigRequest['kind'], dir: string): Promise<SourceFile[]> {
  const isLinker = kind === 'stm32' ? /\.(ld|lds)$/i : kind === 'mplabx' ? /\.gld$/i : /\.(cmd|ld|lds)$/i;
  const files = await collect(dir, name => isLinker.test(name), 4);
  if (kind === 'mplabx') {
    const conf = await fs.readFile(path.join(dir, 'nbproject', 'configurations.xml'), 'utf8').catch(() => '');
    for (const m of conf.matchAll(/<itemPath>([^<]+\.gld)<\/itemPath>/gi)) {
      const rel = path.relative(dir, path.resolve(dir, m[1].replace(/\\/g, '/'))).split(path.sep).join('/');
      if (files.some(f => f.path === rel)) continue;
      const text = await fs.readFile(path.join(dir, rel), 'utf8').catch(() => undefined);
      if (text !== undefined) files.push({ path: rel, text });
    }
  }
  return files.filter(f => /\bMEMORY\s*\{/i.test(f.text));
}

/**
 * The files a CCS project builds from that live outside its folder: linked resources of .project (C2000Ware
 * examples link common/source/*.c and the .cmd files) and the headers its sources include through the
 * configuration's include paths (DSP28_PLLCR, CPU_RATE are in F2806x_Examples.h). Paths are relative to `dir`.
 */
async function ccsOutsideFiles(dir: string, local: SourceFile[]): Promise<{ sources: SourceFile[]; linkers: SourceFile[] }> {
  const projectText = await fs.readFile(path.join(dir, '.project'), 'utf8').catch(() => '');
  const cproject = await fs.readFile(path.join(dir, '.cproject'), 'utf8').catch(() => '');
  const { links, variables } = parseCcsProjectFile(projectText);
  const rel = (full: string) => path.relative(dir, full).split(path.sep).join('/');
  const read = async (full: string) => fs.readFile(full, 'utf8').catch(() => undefined);
  const sources: SourceFile[] = [];
  const linkers: SourceFile[] = [];
  for (const link of links) {
    if (link.folder) continue;
    const full = expandCcsPath(link.location, dir, variables);
    if (!path.isAbsolute(full)) continue;           // a variable this machine does not define
    const text = /\.(c|h|cmd)$/i.test(full) ? await read(full) : undefined;
    if (text === undefined) continue;
    (/\.cmd$/i.test(full) ? linkers : sources).push({ path: rel(full), text });
  }
  const config = ccsConfigNames(cproject)[0];
  const settings = config ? parseCcsBuildSettings(cproject, config) : undefined;
  const includeDirs = (settings?.options ?? [])
    .filter(o => o.tool === 'compiler' && o.key === 'INCLUDE_PATH')
    .flatMap(o => o.list)
    .map(p => expandCcsPath(p, dir, variables))
    .filter(p => path.isAbsolute(p));
  const seen = new Set([...local, ...sources].map(f => f.path));
  let frontier = [...local, ...sources].filter(f => /\.(c|h)$/i.test(f.path));
  for (let depth = 0; depth < 2 && frontier.length; depth++) {
    const next: SourceFile[] = [];
    for (const file of frontier) {
      for (const m of file.text.matchAll(/^\s*#\s*include\s+"([^"]+\.h)"/gm)) {
        for (const base of [path.dirname(path.resolve(dir, file.path)), ...includeDirs]) {
          const full = path.resolve(base, m[1]);
          const key = rel(full);
          if (seen.has(key)) break;
          const text = await read(full);
          if (text === undefined) continue;
          seen.add(key);
          const header = { path: key, text };
          sources.push(header);
          next.push(header);
          break;
        }
      }
    }
    frontier = next;
  }
  return { sources, linkers: linkers.filter(f => /\bMEMORY\s*\{/i.test(f.text)) };
}

/**
 * The linker files of a bootloader kept beside the project (bl/firmware/boot.ld next to app/): the memory view shows
 * both images in one flash. Folders named like a bootloader, next to the project or to a parent of it, up to the
 * repository's top folder (.git or .gitignore); nothing when there is no such folder.
 */
async function bootloaderLinkers(dir: string): Promise<SourceFile[]> {
  const parents: string[] = [];
  let top = path.resolve(dir);
  const isTop = (folder: string) => existsSync(path.join(folder, '.git')) || existsSync(path.join(folder, '.gitignore'));
  while (!isTop(top)) {
    top = path.dirname(top);
    parents.push(top);
    if (parents.length > 6 || top === os.homedir() || top === path.dirname(top)) return [];
  }
  const out: SourceFile[] = [];
  for (const parent of parents) {
    const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^(bl|boot.*|.*loader)$/i.test(entry.name)) continue;
      const folder = path.join(parent, entry.name);
      for (const f of await collect(folder, name => /\.(cmd|ld|lds|gld)$/i.test(name), 3)) {
        if (/\bMEMORY\s*\{/i.test(f.text)) out.push({ path: path.relative(dir, path.join(folder, f.path)).split(path.sep).join('/'), text: f.text });
      }
    }
  }
  return out;
}

/** Clock, watchdog, configuration bits and memory layout of the project (paths relative to `dir`). */
export async function scanProjectSystem(kind: PinConfigRequest['kind'], dir: string, device: string | undefined, syscfg: boolean): Promise<SystemSettings> {
  const linkers = await linkerFiles(kind, dir);
  for (const l of await bootloaderLinkers(dir)) if (!linkers.some(x => x.path === l.path)) linkers.push(l);
  if (kind === 'stm32') {
    let iocs = await collect(dir, name => name.toLowerCase().endsWith('.ioc'), 0);
    if (!iocs.length) iocs = (await collect(path.dirname(dir), name => name.toLowerCase().endsWith('.ioc'), 0)).map(f => ({ ...f, path: `../${f.path}` }));
    // C sources only for the RAM functions (the clock lives in the .ioc); vendor drivers are skipped
    const sources = await collect(dir, (name, rel) => /\.c$/i.test(name) && !/(^|\/)(Drivers|Middlewares)\//.test(rel), 5);
    return scanSystem('stm32', { device, ioc: iocs[0], linkers, sources });
  }
  const sources = kind === 'mplabx' ? await mplabxSources(dir) : await collect(dir, name => /\.(c|h)$/i.test(name), 5);
  if (kind === 'ccs') {
    const outside = await ccsOutsideFiles(dir, sources);
    sources.push(...outside.sources);
    for (const l of outside.linkers) if (!linkers.some(x => x.path === l.path)) linkers.push(l);
  }
  const settings = scanSystem(kind, { device, sources, linkers, syscfg });
  const shared = new Set(settings.items.filter(i => i.source.file.startsWith('../') && i.source.kind !== 'ioc' && !i.readOnly).map(i => i.source.file));
  if (shared.size) {
    settings.notes.push(`${shared.size} file(s) with settings are outside the project folder (${[...shared].map(f => path.basename(f)).join(', ')}): other projects that link them change too when they are written back`);
  }
  return settings;
}

/**
 * .syscfg files of the CCS project's linked resource folders, relative to `dir`: board-support
 * projects keep the SysConfig outside the project (a 'bsp' link to PARENT-n-PROJECT_LOC/bsp),
 * where a scan of the project folder alone never finds it.
 */
async function ccsLinkedSyscfgs(dir: string): Promise<SourceFile[]> {
  const projectText = await fs.readFile(path.join(dir, '.project'), 'utf8').catch(() => '');
  if (!projectText) return [];
  const { links, variables } = parseCcsProjectFile(projectText);
  const out: SourceFile[] = [];
  for (const link of links) {
    const full = expandCcsPath(link.location, dir, variables);
    if (!path.isAbsolute(full)) continue;           // a variable this machine does not define
    if (!link.folder) {                              // a single linked file: the .syscfg itself
      if (!full.toLowerCase().endsWith('.syscfg')) continue;
      const text = await fs.readFile(full, 'utf8').catch(() => '');
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (text && !out.some(f => f.path === rel)) out.push({ path: rel, text });
      continue;
    }
    const found = await collect(full, name => name.toLowerCase().endsWith('.syscfg'), 4);
    for (const file of found) {
      const rel = path.relative(dir, path.join(full, file.path)).split(path.sep).join('/');
      if (!out.some(f => f.path === rel)) out.push({ path: rel, text: file.text });
    }
  }
  return out;
}

async function scanPinsOnly(request: PinConfigRequest): Promise<PinScan> {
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
  // CCS: SysConfig first, else C2000 GPIO code. Board-support projects keep the .syscfg
  // outside the project folder, in a linked resource (bsp/), so those folders are scanned too.
  let syscfgs = await collect(dir, name => name.toLowerCase().endsWith('.syscfg'), 3);
  if (!syscfgs.length) syscfgs = await ccsLinkedSyscfgs(dir);
  if (syscfgs.length > 1) {                          // the one named after the project first (sensor_board.syscfg)
    const own = path.basename(dir).toLowerCase(), named = (f: SourceFile) => path.posix.basename(f.path, '.syscfg').toLowerCase() === own;
    syscfgs = [...syscfgs.filter(named), ...syscfgs.filter(f => !named(f))];
  }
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
  // Not in pin_configurator at all: its data sheet becomes the board (pin_configurator's own fetcher and parser).
  // Only worth the download when the scan actually found pins to place on the generated board.
  if (pins.length && !report.match.boardId && !report.match.candidates.length && scan.device && request.fetchDatasheet !== false) {
    try {
      // ST: the data sheet is found by the ordering code, the boards are matched by the line (STM32G071)
      const soc = scan.vendor === 'st' ? stm32Line(scan.device) : undefined;
      report.datasheet = await fetchDatasheetBoards(home, scan.device, request.datasheetPdf, soc);
    } catch (error) {
      let text = error instanceof Error ? error.message : String(error);
      if (/No module named/.test(text)) {
        text += ` — this Python lacks pin_configurator's modules: set PIN_CONFIGURATOR_PYTHON to one that has them (pip install -r ${path.join(home, 'requirements.txt')})`;
      }
      report.datasheet = { part: scan.device, error: text };
    }
    const fetched = report.datasheet;
    if (fetched.error) {
      report.notes.push(`data sheet: ${fetched.error}`);
    } else {
      report.notes.push(`data sheet ${fetched.pdf}: ${fetched.parsed?.packages.map(p => `${p.name} (${p.pins} pins)`).join(', ')}; boards ${fetched.boards?.map(b => b.id).join(', ')} in ${fetched.folder}`);
      catalog = await pinConfiguratorCatalog(home);
      report.match = matchBoard(scan, catalog);
      if (report.match.boardId) report.match.message += ' (made from the data sheet)';
    }
  }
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
  const child = spawn(python, ['run.py', '--host', '127.0.0.1', '--port', String(port)], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: pinConfiguratorEnv() });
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
