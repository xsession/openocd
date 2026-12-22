// "Open in VS Code" with a cortex-debug readiness check. Finds `code`, lists
// what the target VS Code has installed, finds the local sources and .vsix
// builds of our cortex-debug fork and its four dependencies, builds them
// offline when everything for that is on disk (never downloads: npm runs with
// --offline), installs them in dependency order and opens the project.
//
//   OPENOCD_STUDIO_CODE                    the `code` command (default: PATH, then the usual install paths)
//   OPENOCD_STUDIO_VSCODE_ARGS             extra arguments for every `code` call, e.g.
//                                          "--user-data-dir /tmp/u --extensions-dir /tmp/e" (isolated profile)
//   OPENOCD_STUDIO_VSCODE_USER_DATA_DIR    the same as --user-data-dir in the arguments
//   OPENOCD_STUDIO_VSCODE_EXTENSIONS_DIR   the same as --extensions-dir in the arguments
//   OPENOCD_STUDIO_VSCODE_AUTO_INSTALL     0 = "Open in VS Code" does not install by default (the page can still)
//   OPENOCD_STUDIO_VSIX_DIR                where builds go (default <repo>/build/vscode-extensions)
//   OPENOCD_STUDIO_EXTENSIONS_SRC          folder holding the extension sources (default <repo>/externals)
//   OPENOCD_STUDIO_VSCE                    @vscode/vsce's `vsce` script (default: the extension's
//                                          node_modules, this GUI's node_modules, PATH, the npx cache)

import { spawn } from 'node:child_process';
import { existsSync, promises as fs, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  FORK_EXTENSIONS,
  classifyExtension,
  compareVersions,
  needsInstall,
  parseListExtensions,
  parseVsixFileName,
  vsixFileName,
  type ExtensionStatus,
  type ForkExtension,
  type InstalledExtension,
  type LocalBuild,
  type VscodeOpenResult,
  type VscodeStatus
} from '../shared/vscodeExtensions';
import { guiRoot, repositoryRoot } from './mplabx';

type Log = (line: string) => void;

/* ---------------- command line ---------------- */

/** Split a command-line string: spaces separate, "double" and 'single' quotes group. */
export function splitArgs(text: string | undefined): string[] {
  const out: string[] = [];
  if (!text) return out;
  let current = '';
  let quote = '';
  let has = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = ''; else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch; has = true;
    } else if (/\s/.test(ch)) {
      if (has || current) out.push(current);
      current = ''; has = false;
    } else {
      current += ch; has = true;
    }
  }
  if (has || current) out.push(current);
  return out;
}

export function vscodeArgs(): string[] {
  const args = splitArgs(process.env.OPENOCD_STUDIO_VSCODE_ARGS);
  const has = (flag: string) => args.some(a => a === flag || a.startsWith(`${flag}=`));
  if (process.env.OPENOCD_STUDIO_VSCODE_USER_DATA_DIR && !has('--user-data-dir')) args.push('--user-data-dir', process.env.OPENOCD_STUDIO_VSCODE_USER_DATA_DIR);
  if (process.env.OPENOCD_STUDIO_VSCODE_EXTENSIONS_DIR && !has('--extensions-dir')) args.push('--extensions-dir', process.env.OPENOCD_STUDIO_VSCODE_EXTENSIONS_DIR);
  return args;
}

function argValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

function onPath(names: string[]): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try { if (statSync(full).isFile()) return full; } catch { /* next */ }
    }
  }
  return undefined;
}

export function findCode(): string {
  const win = process.platform === 'win32';
  const given = process.env.OPENOCD_STUDIO_CODE;
  // a bare name (code.cmd) is resolved here: launched by name, cmd's %~dp0 in the shim points at the wrong folder
  if (given) return path.isAbsolute(given) || /[\\/]/.test(given) ? given : onPath(win && !/\.(cmd|bat|exe)$/i.test(given) ? [`${given}.cmd`, `${given}.exe`, given] : [given]) ?? given;
  const names = win ? ['code.cmd', 'code-insiders.cmd', 'codium.cmd'] : ['code', 'code-insiders', 'codium'];
  const found = onPath(names);
  if (found) return found;
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const candidates = win
    ? [path.join(local, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'), path.join(programFiles, 'Microsoft VS Code', 'bin', 'code.cmd'),
      path.join(local, 'Programs', 'Microsoft VS Code Insiders', 'bin', 'code-insiders.cmd'), path.join(local, 'Programs', 'VSCodium', 'bin', 'codium.cmd')]
    : process.platform === 'darwin'
      ? ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', path.join(home, 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code'),
        '/Applications/VSCodium.app/Contents/Resources/app/bin/codium', '/usr/local/bin/code', '/opt/homebrew/bin/code']
      : ['/usr/bin/code', '/usr/share/code/bin/code', '/snap/bin/code', '/var/lib/flatpak/exports/bin/com.visualstudio.code',
        path.join(home, '.local', 'bin', 'code'), '/usr/bin/codium', '/opt/visual-studio-code/bin/code'];
  return candidates.find(c => existsSync(c)) ?? '';
}

export function extensionsDir(code: string, args: string[]): string {
  const fromArgs = argValue(args, '--extensions-dir');
  if (fromArgs) return path.resolve(fromArgs);
  if (process.env.VSCODE_EXTENSIONS) return process.env.VSCODE_EXTENSIONS;
  const base = path.basename(code).toLowerCase();
  const folder = base.startsWith('code-insiders') ? '.vscode-insiders' : base.startsWith('codium') ? '.vscode-oss' : '.vscode';
  return path.join(os.homedir(), folder, 'extensions');
}

/** Run a command, collect its output, optionally stream lines to the log. */
function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; log?: Log } = {}): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    // A bare .cmd/.bat name launched through a shell reaches cmd with its quotes kept in %0, so
    // shims like npm.cmd expand %~dp0 to the working directory instead of their own folder and no
    // longer find their node_modules ("Cannot find module ...\<cwd>\node_modules\npm\bin\...").
    // Resolve bare names to their absolute path first; that keeps %~dp0 correct.
    let exe = command;
    if (process.platform === 'win32' && !path.isAbsolute(exe) && /\.(cmd|bat)$/i.test(exe)) exe = onPath([exe]) ?? exe;
    const windowsScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    const child = spawn(windowsScript ? `"${exe}"` : exe, windowsScript ? args.map(a => `"${a}"`) : args, {
      cwd: options.cwd, env: options.env ?? process.env, shell: windowsScript, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    let pending = '';
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output += text;
      if (!options.log) return;
      pending += text;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) options.log(stripVTControlCharacters(line));   // webpack colours its output
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 120000);
    child.on('error', error => { clearTimeout(timer); resolve({ code: -1, output: `${output}${error.message}` }); });
    child.on('close', code => {
      clearTimeout(timer);
      if (options.log && pending.trim()) options.log(stripVTControlCharacters(pending));
      resolve({ code, output });
    });
  });
}

/* ---------------- sources, builds, installed ---------------- */

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; }
}

/** HEAD commit of a checkout or submodule, read from the files (no git process, no safe.directory issues). */
export function gitHead(dir: string): string | undefined {
  try {
    let gitDir = path.join(dir, '.git');
    if (statSync(gitDir).isFile()) {
      const pointer = /gitdir:\s*(.+)/.exec(readFileSync(gitDir, 'utf8'))?.[1]?.trim();
      if (!pointer) return undefined;
      gitDir = path.resolve(dir, pointer);
    }
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
    if (!ref) return undefined;
    const loose = path.join(gitDir, ref);
    if (existsSync(loose)) return readFileSync(loose, 'utf8').trim();
    const commonDir = existsSync(path.join(gitDir, 'commondir')) ? path.resolve(gitDir, readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()) : gitDir;
    for (const base of [gitDir, commonDir]) {
      const packed = path.join(base, 'packed-refs');
      if (!existsSync(packed)) continue;
      const line = readFileSync(packed, 'utf8').split('\n').find(l => l.endsWith(` ${ref}`));
      if (line) return line.split(' ')[0];
    }
  } catch { /* not a checkout */ }
  return undefined;
}

export function vsixDir(): string {
  return process.env.OPENOCD_STUDIO_VSIX_DIR ? path.resolve(process.env.OPENOCD_STUDIO_VSIX_DIR) : path.join(repositoryRoot, 'build', 'vscode-extensions');
}

function sourcesRoot(): string {
  return process.env.OPENOCD_STUDIO_EXTENSIONS_SRC ? path.resolve(process.env.OPENOCD_STUDIO_EXTENSIONS_SRC) : path.join(repositoryRoot, 'externals');
}

interface SourceInfo { dir: string; id?: string; name?: string; version?: string; commit?: string; deps: string[]; usesYarn: boolean }

function sourceInfo(ext: ForkExtension): SourceInfo {
  const dir = path.join(sourcesRoot(), ext.folder);
  const pkg = readJson<{ publisher?: string; name?: string; version?: string; extensionDependencies?: string[] }>(path.join(dir, 'package.json'));
  if (!pkg) return { dir: '', deps: [], usesYarn: false };
  return {
    dir,
    id: pkg.publisher && pkg.name ? `${pkg.publisher}.${pkg.name}`.toLowerCase() : undefined,
    name: pkg.name,
    version: pkg.version,
    commit: gitHead(dir),
    deps: pkg.extensionDependencies ?? [],
    usesYarn: existsSync(path.join(dir, 'yarn.lock')) && !existsSync(path.join(dir, 'package-lock.json'))
  };
}

/** Newest local .vsix of an extension: our build folder, then the source folder and its dist/. */
function localBuild(id: string, name: string | undefined, source: SourceInfo): LocalBuild | undefined {
  const dirs = [vsixDir(), source.dir, source.dir && path.join(source.dir, 'dist')].filter(Boolean) as string[];
  const found: LocalBuild[] = [];
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir).filter(n => n.toLowerCase().endsWith('.vsix')); } catch { continue; }
    for (const file of names) {
      const full = path.join(dir, file);
      const parsed = parseVsixFileName(file);
      const sidecar = readJson<{ id?: string; version?: string; commit?: string }>(`${full}.json`);
      const fileId = sidecar?.id ?? parsed?.id;
      if (fileId ? fileId.toLowerCase() !== id : parsed?.name !== name) continue;
      const version = sidecar?.version ?? parsed?.version;
      if (!version) continue;
      found.push({ file: full, version, commit: sidecar?.commit ?? parsed?.commit, mtimeMs: statSync(full).mtimeMs });
    }
  }
  found.sort((a, b) => compareVersions(b.version, a.version) || b.mtimeMs - a.mtimeMs);
  return found[0];
}

/** What `code --list-extensions` says, merged with the extensions folder (which also gives the folder). */
async function installedExtensions(code: string, args: string[], dir: string): Promise<{ list: InstalledExtension[]; codeVersion?: string; note?: string }> {
  const byId = new Map<string, InstalledExtension>();
  let note: string | undefined;
  let codeVersion: string | undefined;
  if (code) {
    const listed = await run(code, [...args, '--list-extensions', '--show-versions'], { timeoutMs: 60000 });
    if (listed.code === 0) for (const e of parseListExtensions(listed.output)) byId.set(e.id, e);
    else note = `\`code --list-extensions\` failed (${listed.code}): ${listed.output.trim().split('\n').slice(-1)[0] ?? ''}`;
    const version = await run(code, [...args, '--version'], { timeoutMs: 30000 });
    if (version.code === 0) codeVersion = version.output.trim().split(/\r?\n/)[0];
  }
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { /* none yet */ }
  for (const entry of entries) {
    const pkg = readJson<{ publisher?: string; name?: string; version?: string }>(path.join(dir, entry, 'package.json'));
    if (!pkg?.publisher || !pkg.name || !pkg.version) continue;
    const id = `${pkg.publisher}.${pkg.name}`.toLowerCase();
    const existing = byId.get(id);
    // VS Code keeps old folders until restart; the listed version wins, the newest folder otherwise.
    if (!existing) byId.set(id, { id, version: pkg.version, dir: path.join(dir, entry) });
    else if (existing.version === pkg.version) existing.dir = path.join(dir, entry);
  }
  return { list: [...byId.values()], codeVersion, note };
}

interface InstallRecord { version: string; commit?: string; file: string; at: string }
function recordsFile(): string { return path.join(vsixDir(), 'installed.json'); }
function readRecords(extDir: string): Record<string, InstallRecord> {
  return readJson<Record<string, Record<string, InstallRecord>>>(recordsFile())?.[extDir] ?? {};
}
async function writeRecord(extDir: string, id: string, record: InstallRecord): Promise<void> {
  const all = readJson<Record<string, Record<string, InstallRecord>>>(recordsFile()) ?? {};
  (all[extDir] ??= {})[id] = record;
  await fs.mkdir(vsixDir(), { recursive: true });
  await fs.writeFile(recordsFile(), `${JSON.stringify(all, null, 2)}\n`, 'utf8');
}

/** npm's cache folder (npx keeps its downloads under _npx there): ~/.npm, %LocalAppData%\npm-cache on Windows. */
function npmCacheDir(): string {
  if (process.env.npm_config_cache) return process.env.npm_config_cache;
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'npm-cache');
  return path.join(os.homedir(), '.npm');
}

/** yarn 1 for the yarn-built fork (peripheral-viewer): PATH first, then a copy npx already fetched. */
export function findYarn(): string | undefined {
  const pathHit = onPath(process.platform === 'win32' ? ['yarn.cmd'] : ['yarn']);
  if (pathHit) return pathHit;
  const npxCache = path.join(npmCacheDir(), '_npx');
  try {
    for (const entry of readdirSync(npxCache)) {
      const candidate = path.join(npxCache, entry, 'node_modules', '.bin', process.platform === 'win32' ? 'yarn.cmd' : 'yarn');
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* no npx cache */ }
  return undefined;
}

export function findVsce(sourceDir?: string): string | undefined {
  const script = (base: string) => path.join(base, 'node_modules', '@vscode', 'vsce', 'vsce');
  const candidates = [
    process.env.OPENOCD_STUDIO_VSCE,
    sourceDir && script(sourceDir),
    script(guiRoot)
  ].filter(Boolean) as string[];
  const hit = candidates.find(c => existsSync(c));
  if (hit) return hit;
  const pathHit = onPath(process.platform === 'win32' ? ['vsce.cmd'] : ['vsce']);
  if (pathHit) return pathHit;
  const npxCache = path.join(npmCacheDir(), '_npx');
  try {
    for (const entry of readdirSync(npxCache)) {
      const candidate = script(path.join(npxCache, entry));
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* no npx cache */ }
  return undefined;
}

function buildPlan(source: SourceInfo, ext: ForkExtension): { missing: string[]; command: string; vsce?: string; out: string } {
  const missing: string[] = [];
  const out = path.join(vsixDir(), vsixFileName(source.id ?? ext.id, source.version ?? '0.0.0', source.commit));
  if (!source.dir) {
    missing.push(`the source (git submodule update --init externals/${ext.folder})`);
    return { missing, command: '', out };
  }
  const vsce = findVsce(source.dir);
  // Missing build dependencies and vsce are fetched by the build itself (npm ci / yarn, npx @vscode/vsce).
  if (!onPath(process.platform === 'win32' ? ['npm.cmd'] : ['npm'])) missing.push('npm (install Node.js)');
  const install = source.usesYarn ? 'yarn install --frozen-lockfile' : 'npm ci';
  const command = `cd "${source.dir}" && ${install} && npx @vscode/vsce package${source.usesYarn ? ' --yarn' : ''} --out "${out}"`;
  return { missing, command, vsce, out };
}

export async function vscodeStatus(): Promise<VscodeStatus> {
  const code = findCode();
  const args = vscodeArgs();
  const dir = extensionsDir(code, args);
  const notes: string[] = [];
  const installed = await installedExtensions(code, args, dir);
  if (!code) notes.push('VS Code (`code`) not found on PATH or in the usual install folders; set OPENOCD_STUDIO_CODE');
  if (installed.note) notes.push(installed.note);
  const records = readRecords(dir);
  const extensions: ExtensionStatus[] = FORK_EXTENSIONS.map(ext => {
    const source = sourceInfo(ext);
    // Only our fork (publisher xsession) counts as installed; upstream builds are reported, never taken for it.
    const id = ext.id;
    if (source.id && source.id !== ext.id) notes.push(`${ext.folder}/package.json publishes ${source.id}, expected the fork's ${ext.id}`);
    const build = localBuild(id, source.name ?? ext.id.split('.')[1], source);
    const own = installed.list.find(e => e.id === id);
    const record = own ? records[id] : undefined;
    const installedWithCommit = own ? { ...own, commit: record && record.version === own.version ? record.commit : undefined } : undefined;
    const { state, message } = classifyExtension({ id, sourceVersion: source.version, sourceCommit: source.commit, build, installed: installedWithCommit });
    const plan = buildPlan(source, ext);
    const buildStale = Boolean(build && source.version && (compareVersions(source.version, build.version) > 0 || (source.commit && build.commit && !source.commit.startsWith(build.commit))));
    return {
      id,
      folder: ext.folder,
      sourceDir: source.dir,
      sourceVersion: source.version,
      sourceCommit: source.commit,
      extensionDependencies: source.deps,
      build,
      buildStale,
      installed: installedWithCommit,
      upstreamInstalled: installed.list.filter(e => ext.upstream.includes(e.id)),
      state,
      buildMissing: plan.missing,
      buildCommand: plan.command,
      message
    };
  });
  // Without a local build the source version is what "older" is measured against; installing then needs a build.
  const fixable = (e: ExtensionStatus) => Boolean(e.build) || e.buildMissing.length === 0;
  const anyNeeds = extensions.some(e => needsInstall(e.state));
  return {
    code,
    codeVersion: installed.codeVersion,
    args,
    extensionsDir: dir,
    isolated: Boolean(argValue(args, '--extensions-dir') || argValue(args, '--user-data-dir')),
    vsce: findVsce(),
    vsixDir: vsixDir(),
    extensions,
    ready: extensions.every(e => e.state === 'same' || e.state === 'newer-installed'),
    needsInstall: anyNeeds,
    canInstall: Boolean(code) && extensions.every(fixable),
    autoInstallDefault: process.env.OPENOCD_STUDIO_VSCODE_AUTO_INSTALL !== '0',
    notes
  };
}

/* ---------------- build, install, open ---------------- */

/**
 * The forks take the shared debug-tracker-vscode library as a local `file:../debug-tracker-vscode/lib` dependency
 * (webpack bundles it). vsce's dependency listing follows that link out of the extension folder and refuses the
 * package ("invalid relative path: extension/../debug-tracker-vscode/lib/..."), and a copy in its place makes
 * `npm list` fail instead (the lock file expects a link). Every fork's .vscodeignore drops node_modules anyway, so
 * the library never belongs in the .vsix: for the packaging only, each `file:` dependency is built when its main
 * file is missing, taken out of package.json and its node_modules entry set aside. The returned function puts both
 * back; the .vsix content is the same as without the dependency entry.
 */
/** Build each `file:` dependency whose main file is missing (debug-tracker-vscode/lib), before anything needs it. */
async function ensureLocalDependenciesBuilt(source: SourceInfo, extId: string, log: Log): Promise<boolean> {
  const pkg = readJson<{ dependencies?: Record<string, string> }>(path.join(source.dir, 'package.json'));
  const local = Object.entries(pkg?.dependencies ?? {}).filter(([, spec]) => spec.startsWith('file:'));
  for (const [name, spec] of local) {
    const target = path.resolve(source.dir, spec.slice('file:'.length));
    const targetPkg = readJson<{ main?: string }>(path.join(target, 'package.json'));
    if (!targetPkg) {
      log(`${extId}: local dependency ${name} (${spec}) not found`);
      return false;
    }
    if (targetPkg.main && !existsSync(path.join(target, targetPkg.main))) {
      log(`${extId}: building the local dependency ${name} in ${target}`);
      const sibling = path.dirname(target);      // debug-tracker-vscode/lib is built from ../src (see lib/build.sh)
      if (existsSync(path.join(sibling, 'src'))) {
        await fs.rm(path.join(target, 'src'), { recursive: true, force: true });
        await fs.cp(path.join(sibling, 'src'), path.join(target, 'src'), { recursive: true });
      }
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      for (const step of [['install', '--no-audit', '--no-fund'], ['run', 'compile']]) {
        const result = await run(npm, step, { cwd: target, timeoutMs: 15 * 60000, log: line => log(`  ${line}`) });
        if (result.code !== 0) {
          log(`${extId}: npm ${step.join(' ')} in ${target} failed (exit ${result.code})`);
          return false;
        }
      }
    }
  }
  return true;
}

async function setLocalDependenciesAside(source: SourceInfo, extId: string, log: Log): Promise<(() => Promise<void>) | undefined> {
  const pkgPath = path.join(source.dir, 'package.json');
  const pkgText = await fs.readFile(pkgPath, 'utf8');
  const pkg = JSON.parse(pkgText) as { dependencies?: Record<string, string> };
  const local = Object.entries(pkg.dependencies ?? {}).filter(([, spec]) => spec.startsWith('file:'));
  if (!local.length) return async () => {};
  if (!(await ensureLocalDependenciesBuilt(source, extId, log))) return undefined;
  const aside: Array<[string, string]> = [];
  for (const [name] of local) {
    const entry = path.join(source.dir, 'node_modules', ...name.split('/'));
    const parked = path.join(source.dir, 'node_modules', `.${name.replace(/\//g, '+')}.packaging-aside`);
    await fs.rm(parked, { recursive: true, force: true });
    try { await fs.rename(entry, parked); aside.push([parked, entry]); } catch { /* not installed: nothing to park */ }
    delete pkg.dependencies![name];
  }
  // The compile step already ran with the dependency in place (see buildOne); vsce must not run it without it.
  const scripts = (pkg as { scripts?: Record<string, string> }).scripts;
  if (scripts) delete scripts['vscode:prepublish'];
  await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 4)}\n`, 'utf8');
  log(`${extId}: packaging without the local dependencies ${local.map(([n]) => n).join(', ')} (bundled by webpack)`);
  return async () => {
    await fs.writeFile(pkgPath, pkgText, 'utf8');
    for (const [parked, entry] of aside) await fs.rename(parked, entry).catch(() => {});
  };
}

async function buildOne(ext: ExtensionStatus, log: Log): Promise<string | undefined> {
  const forkExt = FORK_EXTENSIONS.find(f => f.folder === ext.folder)!;
  const source = sourceInfo(forkExt);
  const plan = buildPlan(source, forkExt);
  if (plan.missing.length) {
    log(`${ext.id}: cannot build, missing ${plan.missing.join('; ')}`);
    log(`${ext.id}: to build: ${plan.command}`);
    return undefined;
  }
  await fs.mkdir(path.dirname(plan.out), { recursive: true });
  const offlineEnv: NodeJS.ProcessEnv = { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false' };
  const yarnBin = findYarn();
  if (yarnBin) offlineEnv.PATH = `${path.dirname(yarnBin)}${path.delimiter}${offlineEnv.PATH ?? ''}`;
  // cortex-debug's webpack.config.js runs `git status`; on a drive owned by another user (NTFS, a mount) git
  // refuses the repository as "dubious ownership". Trust this source folder for the build only, via git's env.
  const gitConfigCount = Number(offlineEnv.GIT_CONFIG_COUNT ?? '0') || 0;
  offlineEnv.GIT_CONFIG_COUNT = String(gitConfigCount + 1);
  offlineEnv[`GIT_CONFIG_KEY_${gitConfigCount}`] = 'safe.directory';
  offlineEnv[`GIT_CONFIG_VALUE_${gitConfigCount}`] = source.dir;
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  // The shared debug-tracker library first: the forks' installs (yarn's prepare builds) need it built.
  if (!(await ensureLocalDependenciesBuilt(source, ext.id, log))) {
    log(`${ext.id}: build failed (local dependency)`);
    return undefined;
  }
  // npm and yarn write their marker last: without it node_modules is missing or half-installed (an install that
  // broke off), and is installed again rather than left to fail the build on a missing module.
  const installedMarker = path.join(source.dir, 'node_modules', source.usesYarn ? '.yarn-integrity' : '.package-lock.json');
  if (!existsSync(installedMarker)) {
    if (existsSync(path.join(source.dir, 'node_modules'))) log(`${ext.id}: its node_modules is incomplete (no ${path.basename(installedMarker)}): installing again`);
    const [command, args] = !source.usesYarn
      ? [npm, ['ci', '--no-audit', '--no-fund']]
      : yarnBin ? [yarnBin, ['install', '--frozen-lockfile', '--non-interactive']]
        : [npx, ['--yes', 'yarn@1.22.22', 'install', '--frozen-lockfile', '--non-interactive']];
    log(`${ext.id}: downloading its build dependencies (${path.basename(command)} ${args.join(' ')})`);
    const installed = await run(command, args, { cwd: source.dir, env: offlineEnv, timeoutMs: 30 * 60000, log: line => log(`  ${line}`) });
    if (installed.code !== 0) {
      log(`${ext.id}: installing the build dependencies failed (exit ${installed.code})`);
      return undefined;
    }
  }
  const prepublish = readJson<{ scripts?: Record<string, string> }>(path.join(source.dir, 'package.json'))?.scripts?.['vscode:prepublish'];
  if (prepublish) {
    log(`${ext.id}: running its vscode:prepublish (${prepublish})`);
    const pre = await run(npm, ['run', 'vscode:prepublish'], { cwd: source.dir, env: offlineEnv, timeoutMs: 20 * 60000, log: line => log(`  ${line}`) });
    if (pre.code !== 0) {
      log(`${ext.id}: vscode:prepublish failed (exit ${pre.code})`);
      return undefined;
    }
  }
  const restore = await setLocalDependenciesAside(source, ext.id, log);
  if (!restore) {
    log(`${ext.id}: build failed (local dependency)`);
    return undefined;
  }
  const vsce = findVsce(source.dir) ?? plan.vsce;
  log(`${ext.id}: building ${source.version} (${source.commit?.slice(0, 7) ?? 'no commit'}) with ${vsce ?? 'npx @vscode/vsce'}`);
  // vsce --yarn lists dependencies with `yarn list`; without yarn on PATH, npm reads yarn's node_modules as well.
  const useYarn = source.usesYarn && Boolean(yarnBin);
  const vsceArgs = ['package', '--out', plan.out, ...(useYarn ? ['--yarn'] : [])];
  // The vsce bin is a Node script (also when reached through a PATH symlink); .cmd/.exe wrappers run as they are.
  const isScript = Boolean(vsce) && !/\.(cmd|exe)$/i.test(vsce!);
  let result: { code: number | null; output: string };
  try {
    const [command, args] = !vsce ? [npx, ['--yes', '@vscode/vsce', ...vsceArgs]] : isScript ? [process.execPath, [vsce, ...vsceArgs]] : [vsce, vsceArgs];
    result = await run(command, args, {
      cwd: source.dir,
      env: offlineEnv,
      timeoutMs: 15 * 60000,
      log: line => log(`  ${line}`)
    });
  } finally {
    await restore();
  }
  if (result.code !== 0 || !existsSync(plan.out)) {
    log(`${ext.id}: build failed (exit ${result.code})`);
    return undefined;
  }
  await fs.writeFile(`${plan.out}.json`, `${JSON.stringify({ id: ext.id, version: source.version, commit: source.commit, builtAt: new Date().toISOString() }, null, 2)}\n`);
  log(`${ext.id}: built ${path.basename(plan.out)}`);
  return plan.out;
}

/**
 * Bring all five extensions to the local builds: (re)build what is stale or missing and buildable, then install
 * every one in dependency order with `code --install-extension <vsix> --force`. Each replacement is logged as
 * "old -> new". Returns what was installed.
 */
export async function installExtensions(log: Log, options: { build?: boolean } = {}): Promise<Array<{ id: string; from?: string; to: string }>> {
  const status = await vscodeStatus();
  if (!status.code) {
    log('VS Code (`code`) not found; nothing installed');
    return [];
  }
  log(`VS Code: ${status.code}${status.codeVersion ? ` ${status.codeVersion}` : ''}, extensions in ${status.extensionsDir}${status.isolated ? ' (isolated profile)' : ''}`);
  const files: Array<{ ext: ExtensionStatus; file: string; version: string; commit?: string }> = [];
  for (const ext of status.extensions) {
    let file = ext.build?.file;
    let version = ext.build?.version;
    let commit = ext.build?.commit;
    if (options.build !== false && (!ext.build || ext.buildStale)) {
      if (ext.buildStale) log(`${ext.id}: local build ${ext.build!.version} (${ext.build!.commit?.slice(0, 7) ?? '?'}) is older than the source ${ext.sourceVersion} (${ext.sourceCommit?.slice(0, 7) ?? '?'})`);
      const built = await buildOne(ext, log);
      if (built) { file = built; version = ext.sourceVersion; commit = ext.sourceCommit; }
    }
    if (!file || !version) {
      log(`${ext.id}: no .vsix to install`);
      continue;
    }
    files.push({ ext, file, version, commit });
  }
  const installed: Array<{ id: string; from?: string; to: string }> = [];
  for (const { ext, file, version, commit } of files) {
    for (const upstream of ext.upstreamInstalled) {
      log(`${upstream.id} ${upstream.version} (upstream) is installed; installing ${ext.id} alongside it: the fork's dependencies are xsession.* ids, not mcu-debug.*` +
        (ext.folder === 'cortex-debug' ? '. Both register the "cortex-debug" debug type: disable the upstream one in this profile.' : ''));
    }
    const to = `${version}${commit ? ` (${commit.slice(0, 7)})` : ''}`;
    const from = ext.installed ? `${ext.installed.version}${ext.installed.commit ? ` (${ext.installed.commit.slice(0, 7)})` : ''}` : undefined;
    log(`${ext.id}: installing ${from ? `${from} -> ${to}` : to} from ${path.basename(file)}`);
    const result = await run(status.code, [...status.args, '--install-extension', file, '--force'], { timeoutMs: 180000, log: line => log(`  ${line}`) });
    if (result.code !== 0) {
      log(`${ext.id}: install failed (exit ${result.code})`);
      continue;
    }
    await writeRecord(status.extensionsDir, ext.id, { version, commit, file, at: new Date().toISOString() });
    installed.push({ id: ext.id, from, to });
    log(`${ext.id}: installed ${from ? `${from} -> ${to}` : to}`);
  }
  return installed;
}

/** One click: check, install all five when one is missing or older (unless switched off), re-check, open. */
export async function openInVscode(root: string, options: { autoInstall?: boolean; build?: boolean }, log: Log): Promise<VscodeOpenResult> {
  const folder = path.resolve(root);
  const stat = await fs.stat(folder).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${folder}`);
  const lines: string[] = [];
  const say: Log = line => { lines.push(line); log(line); };
  let status = await vscodeStatus();
  if (!status.code) throw new Error('VS Code (`code`) not found on PATH or in the usual install folders; set OPENOCD_STUDIO_CODE');
  let installed: Array<{ id: string; from?: string; to: string }> = [];
  const autoInstall = options.autoInstall ?? status.autoInstallDefault;
  for (const ext of status.extensions) say(`check ${ext.message}`);
  if (status.needsInstall && autoInstall) {
    say('some cortex-debug extensions are missing or older than the local builds: building and installing all five');
    installed = await installExtensions(say, { build: options.build });
    status = await vscodeStatus();
    for (const ext of status.extensions) say(`re-check ${ext.message}`);
  } else if (status.needsInstall) {
    say('automatic install is off: opening without updating the extensions');
  }
  for (const ext of status.extensions.filter(e => needsInstall(e.state) && e.buildMissing.length && !e.build)) {
    say(`${ext.id}: cannot be built offline here, missing ${ext.buildMissing.join('; ')}`);
  }
  const args = [...status.args, folder];
  const windowsScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(status.code);
  const child = spawn(windowsScript ? `"${status.code}"` : status.code, windowsScript ? args.map(a => `"${a}"`) : args, {
    detached: true, stdio: 'ignore', shell: windowsScript, windowsHide: false
  });
  child.on('error', error => say(`could not start VS Code: ${error.message}`));
  child.unref();
  const commandLine = [status.code, ...args].join(' ');
  say(`opened: ${commandLine}`);
  return { commandLine, status, installed, log: lines };
}
