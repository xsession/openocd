// MPLAB X project importer and VS Code/OpenOCD setup generator for the
// bridge. Scans a firmware folder for MPLAB X .X projects (nbproject XML and
// makefiles), resolves the OpenOCD/toolchain paths this machine needs, and
// writes the cortex-debug launch.json/tasks.json plus the generated OpenOCD
// configs under <project>/.vscode/.

import { promises as fs, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeMakefileDefault,
  chooseArtifacts,
  expectedArtifactPaths,
  isSkippedDir,
  parseConfigurationsXml,
  parseProjectNameXml,
  type MplabxArtifact,
  type MplabxImportResult,
  type MplabxProject
} from '../shared/mplabx';
import { DEBUG_TOOLS, deviceProfile, type DebugToolId } from '../shared/microchip';
import {
  debugConfigContent,
  flashTask,
  hexTask,
  launchConfigurations,
  mergeLaunchJson,
  mergeTasksJson,
  programConfigContent,
  type GeneratedFile,
  type VscodeFileReport,
  type VscodeGenerateRequest,
  type VscodeSetupOptions,
  type VscodeSetupReport,
  type VscodeTargetSpec
} from '../shared/vscodeSetup';
import { buildRenodeFileSet } from '../shared/renodeSetup';
import { prepareRenodeSpecs, resolveRenode, type RenodeTargetInput } from './renode';
import { xc16Bins } from './mplabxBuild';
import { resolveBuildInvocation } from './buildInvocation';
import { mplabxProjectFromImage } from '../shared/buildTask';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
export const guiRoot = path.resolve(serverDir, '..');
export const repositoryRoot = process.env.OPENOCD_GUI_REPO_ROOT
  ? path.resolve(process.env.OPENOCD_GUI_REPO_ROOT)
  : path.resolve(guiRoot, '..');

const MAX_WALK_DEPTH = 8;
const MAX_WALK_ENTRIES = 6000;
const MAX_ARTIFACTS_PER_PROJECT = 400;

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

async function listFilesRecursive(dir: string, predicate: (name: string) => boolean, cap: number): Promise<string[]> {
  const found: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (stack.length && found.length < cap) {
    const { dir: current, depth } = stack.pop()!;
    if (depth > 6) continue;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (found.length >= cap) break;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippedDir(entry.name)) stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && predicate(entry.name)) {
        found.push(full);
      }
    }
  }
  return found;
}

function artifactKind(name: string): 'elf' | 'hex' | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.elf')) return 'elf';
  if (lower.endsWith('.hex')) return 'hex';
  return undefined;
}

function toArtifact(file: string): MplabxArtifact | undefined {
  const kind = artifactKind(path.basename(file));
  if (!kind) return undefined;
  const normalized = file.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/');
  const distIndex = segments.lastIndexOf('dist');
  const imageType = distIndex >= 0 && segments.length > distIndex + 2 ? segments[distIndex + 2] : 'other';
  return { path: file, imageType, kind };
}

async function scanProjectArtifacts(xdir: string): Promise<MplabxArtifact[]> {
  const distDir = path.join(xdir, 'dist');
  if (!existsSync(distDir)) return [];
  const files = await listFilesRecursive(distDir, name => Boolean(artifactKind(name)), MAX_ARTIFACTS_PER_PROJECT);
  return files.map(toArtifact).filter((a): a is MplabxArtifact => Boolean(a));
}

async function importOneXProject(xdir: string, boardConfigDir?: string): Promise<MplabxProject> {
  const xdirName = path.basename(xdir);
  const nbproject = path.join(xdir, 'nbproject');
  const warnings: string[] = [];

  const [configXml, projectXml, makeDefault] = await Promise.all([
    readText(path.join(nbproject, 'configurations.xml')),
    readText(path.join(nbproject, 'project.xml')),
    readText(path.join(nbproject, 'Makefile-default.mk'))
  ]);

  const configurations = configXml ? parseConfigurationsXml(configXml) : [];
  if (!configXml) warnings.push('nbproject/configurations.xml not found or unreadable');

  const name = (projectXml ? parseProjectNameXml(projectXml) : undefined) ?? xdirName.replace(/\.X$/i, '');
  const device = configurations.find(c => c.targetDevice)?.targetDevice;
  if (!device) warnings.push('no <targetDevice> in configurations.xml; pick the device manually when generating');

  const artifacts = await scanProjectArtifacts(xdir);
  const { debugElf, programHex } = chooseArtifacts(artifacts);
  const build = makeDefault ? analyzeMakefileDefault(makeDefault) : { hasDebugImage: false, reservesDebugRam: false };

  if (artifacts.length === 0) {
    const conf = configurations[0]?.name ?? 'default';
    const expected = expectedArtifactPaths(xdirName, conf);
    warnings.push(`no build artifacts under dist/ yet; expected ${expected.elf} and ${expected.hex} after an MPLAB X debug build`);
  } else {
    if (!programHex) warnings.push('no Intel HEX under dist/; the Flash task needs one (build production or run xc16-bin2hex on the debug ELF)');
    if (debugElf && !artifacts.some(a => a.kind === 'hex' && a.imageType === 'debug')) {
      warnings.push('only a production HEX was found; flashing it still works but it is not a debug build');
    }
  }
  if (makeDefault && !build.hasDebugImage) warnings.push('Makefile-default.mk shows no debug (-g -D__DEBUG -omf=elf) image type');
  if (makeDefault && !build.reservesDebugRam) {
    warnings.push('link flags do not reserve the debug executive RAM (__ICD2RAM/__MPLAB_DEBUG); the DE may collide with application RAM');
  }

  return {
    name,
    dir: xdir,
    boardConfigDir,
    configurations,
    device,
    artifacts,
    debugElf,
    programHex,
    hasDebugImage: makeDefault ? build.hasDebugImage : undefined,
    reservesDebugRam: makeDefault ? build.reservesDebugRam : undefined,
    warnings
  };
}

/** Import an MPLAB X workspace folder: find .X projects, parse them, inventory artifacts. */
export async function importMplabxProject(rootInput: string): Promise<MplabxImportResult> {
  const root = path.resolve(rootInput);
  const stat = await fs.stat(root).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${root}`);

  const result: MplabxImportResult = { root, projects: [], looseArtifacts: [], warnings: [] };
  const xdirs: string[] = [];
  const loose: string[] = [];
  let workspaceFile: string | undefined;
  let entries = 0;

  // The folder picked may be a project itself (Blink.X, or any folder with nbproject/configurations.xml).
  const isProjectDir = /\.X$/i.test(path.basename(root))
    || Boolean(await fs.stat(path.join(root, 'nbproject', 'configurations.xml')).catch(() => undefined));
  if (isProjectDir) xdirs.push(root);

  // .X dirs are not descended into, so any ELF/HEX seen during the walk is a
  // loose artifact outside a project (dist/ trees are scanned per project).
  const stack: Array<{ dir: string; depth: number }> = isProjectDir ? [] : [{ dir: root, depth: 0 }];
  while (stack.length && entries < MAX_WALK_ENTRIES) {
    const { dir, depth } = stack.pop()!;
    if (depth > MAX_WALK_DEPTH) continue;
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirents) {
      if (++entries > MAX_WALK_ENTRIES) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (isSkippedDir(entry.name)) continue;
        if (/\.X$/i.test(entry.name)) {
          xdirs.push(full);
          continue;
        }
        stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile()) {
        if (!workspaceFile && entry.name.toLowerCase().endsWith('.mbworkspace')) workspaceFile = full;
        if (artifactKind(entry.name) && loose.length < 20) loose.push(full);
      }
    }
  }

  result.workspaceFile = workspaceFile;
  result.looseArtifacts = loose;

  xdirs.sort((a, b) => a.localeCompare(b));
  for (const xdir of xdirs) {
    const parent = path.dirname(xdir);
    const boardConfigDir = path.basename(path.dirname(parent)) === '.project' ? parent : undefined;
    try {
      result.projects.push(await importOneXProject(xdir, boardConfigDir));
    } catch (error) {
      result.warnings.push(`${xdir}: import failed — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (result.projects.length === 0) {
    result.warnings.push('no MPLAB X .X projects found; the folder may not be an MPLAB X workspace');
  }
  return result;
}

/* ---------------- toolchain / pack resolution ---------------- */

function newestVersionDir(base: string): string | undefined {
  try {
    const versions = readdirSync(base, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort((a, b) => {
        const pa = a.split('.').map(n => parseInt(n, 10));
        const pb = b.split('.').map(n => parseInt(n, 10));
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const d = (pa[i] || 0) - (pb[i] || 0);
          if (d) return d;
        }
        return a.localeCompare(b);
      });
    return versions.length ? path.join(base, versions[versions.length - 1]) : undefined;
  } catch {
    return undefined;
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

async function findInDir(dir: string, pattern: string): Promise<string | undefined> {
  try {
    const re = globToRegExp(pattern);
    const entries = await fs.readdir(dir);
    const match = entries.filter(name => re.test(name)).sort((a, b) => a.localeCompare(b));
    return match.length ? path.join(dir, match[match.length - 1]) : undefined;
  } catch {
    return undefined;
  }
}

interface PackFirmware {
  packDir?: string;
  versionDir?: string;
  firmwareDir?: string;
  scriptsXml?: string;
}

/** Locate <pack>/<newest-version>/firmware under ~/.mchp_packs/Microchip. */
export async function findPackFirmware(packName: string): Promise<PackFirmware> {
  const base = path.join(os.homedir(), '.mchp_packs', 'Microchip', packName);
  const versionDir = newestVersionDir(base);
  if (!versionDir) return {};
  const firmwareDir = path.join(versionDir, 'firmware');
  if (!existsSync(firmwareDir)) return { versionDir };
  const scriptsXml = path.join(firmwareDir, 'scripts.xml');
  return {
    packDir: base,
    versionDir,
    firmwareDir,
    scriptsXml: existsSync(scriptsXml) ? scriptsXml : undefined
  };
}

async function findDebugExec(packName: string, dePattern: string): Promise<string | undefined> {
  const base = path.join(os.homedir(), '.mchp_packs', 'Microchip', packName);
  const versionDir = newestVersionDir(base);
  if (!versionDir) return undefined;
  const firmwareDir = path.join(versionDir, 'firmware');
  return findInDir(firmwareDir, dePattern);
}

/* ---------------- VS Code generation ---------------- */

export async function resolveOpenOcd(): Promise<string> {
  const envBin = process.env.OPENOCD_BIN || process.env.OPENOCD;
  if (envBin) return envBin;
  const candidates = [
    path.join(repositoryRoot, 'artifacts', 'windows', 'openocd-windows-x86_64', 'bin', 'openocd.exe'),
    path.join(repositoryRoot, 'artifacts', 'windows', 'openocd-windows-x86_64', 'openocd.exe'),
    path.join(repositoryRoot, 'artifacts', 'linux', 'openocd', 'src', 'openocd'),
    path.join(repositoryRoot, 'build', 'openocd', 'src', 'openocd')
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  // Deeper artifact layouts (e.g. artifacts/<platform>/<pkg>/bin/openocd)
  try {
    const artifacts = path.join(repositoryRoot, 'artifacts');
    const stacks = [artifacts];
    while (stacks.length) {
      const dir = stacks.pop()!;
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && stacks.length < 40) stacks.push(full);
        else if (entry.isFile() && /openocd(\.exe)?$/i.test(entry.name) && full.includes('bin')) return full;
      }
    }
  } catch {
    // fall through
  }
  return 'openocd';
}

export async function resolveScriptRoot(): Promise<string> {
  const envRoot = process.env.OPENOCD_SCRIPTS;
  if (envRoot && existsSync(envRoot)) return envRoot;
  const candidates = [
    path.join(repositoryRoot, 'tcl'),
    path.join(repositoryRoot, 'artifacts', 'windows', 'openocd-windows-x86_64', 'share', 'openocd', 'scripts')
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return path.join(repositoryRoot, 'tcl');
}

export function resolveGdbBinDir(explicit: string | undefined, exeName = 'pic30-elf-gdb', envVars: string[] = ['PIC30_GDB_BIN', 'GDB_MCU_BIN']): string {
  const winExe = `${exeName}.exe`;
  const candidates = [
    explicit,
    ...envVars.map(name => process.env[name]),
    // tools/gdb-mcu/build.sh installs into <work>/inst/bin
    path.join(repositoryRoot, '..', '..', 'tools', 'gdb-mcu', 'inst', 'bin'),
    path.join(repositoryRoot, '..', '..', 'build', 'gdb-mcu', 'inst', 'bin'),
    `C:\\gdb-mcu\\inst\\bin`
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const gdb = path.join(candidate, process.platform === 'win32' ? winExe : exeName);
    if (existsSync(gdb)) return candidate;
  }
  return explicit || envVars.map(name => process.env[name]).find(Boolean) || path.join(repositoryRoot, '..', '..', 'tools', 'gdb-mcu', 'inst', 'bin');
}

/** Resolve a generic toolchain bin dir (e.g. arm-none-eabi) from env vars and common install roots. */
export async function resolveGenericBinDir(exeName: string, envVars: string[], extraRoots: string[] = []): Promise<string> {
  const winExe = `${exeName}.exe`;
  for (const envVar of envVars) {
    const dir = process.env[envVar];
    if (dir && existsSync(path.join(dir, process.platform === 'win32' ? winExe : exeName))) return dir;
  }
  for (const root of extraRoots) {
    try {
      const versions = readdirSync(root, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const binDir = path.join(root, version, 'bin');
        if (existsSync(path.join(binDir, process.platform === 'win32' ? winExe : exeName))) return binDir;
      }
      // Some roots are already the bin dir or hold the exe directly.
      if (existsSync(path.join(root, process.platform === 'win32' ? winExe : exeName))) return root;
      const rootBin = path.join(root, 'bin');
      if (existsSync(path.join(rootBin, process.platform === 'win32' ? winExe : exeName))) return rootBin;
    } catch {
      // root absent
    }
  }
  return '';
}

function versionSortDesc(names: string[]): string[] {
  return [...names].sort((a, b) => {
    const pa = a.split('.').map(n => parseInt(n, 10));
    const pb = b.split('.').map(n => parseInt(n, 10));
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pb[i] || 0) - (pa[i] || 0);
      if (d) return d;
    }
    return b.localeCompare(a);
  });
}

/** Locate xc16-bin2hex: env hints first, then the usual install roots, newest XC16 version wins. */
async function resolveBin2Hex(): Promise<string> {
  const exe = process.platform === 'win32' ? 'xc16-bin2hex.exe' : 'xc16-bin2hex';
  // the build's search first (XC16_BIN, XC16_PATH, PATH, installs), so the HEX and the build use the same XC16
  const envDirs = [process.env.XC16_TOOLCHAIN_PATH, process.env.XC16_BIN_DIR, process.env.XC16_ROOT && path.join(process.env.XC16_ROOT, 'bin'), ...xc16Bins()];
  for (const dir of envDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  const roots = [
    'C:\\Program Files\\Microchip\\xc16',
    'C:\\Microchip\\xc16',
    '/opt/microchip/xc16',
    path.join(os.homedir(), 'microchip', 'xc16')
  ];
  for (const root of roots) {
    try {
      const versions = versionSortDesc(readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name));
      for (const version of versions) {
        const candidate = path.join(root, version, 'bin', exe);
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // root absent
    }
  }
  return '';
}

interface ResolvedDevice {
  profile?: ReturnType<typeof deviceProfile>;
  scriptsPath?: string;
  debugExecPath?: string;
  svdPath?: string;
}

async function resolveDevicePaths(device: string, tool: DebugToolId, request: VscodeGenerateRequest): Promise<ResolvedDevice> {
  const profile = deviceProfile(device);
  const toolDef = DEBUG_TOOLS[tool];
  const result: ResolvedDevice = { profile };

  // Scripts catalog
  if (request.scriptsPath) {
    result.scriptsPath = request.scriptsPath;
  } else if (profile?.scriptsCatalog === 'bundled-802') {
    const bundled = path.join(repositoryRoot, 'tcl', 'dspic33fj128mc802_scripts.yaml.gz');
    result.scriptsPath = existsSync(bundled) ? bundled : undefined;
    if (!result.scriptsPath) {
      const pack = await findPackFirmware(toolDef.packName);
      result.scriptsPath = pack.scriptsXml;
    }
  } else {
    const pack = await findPackFirmware(toolDef.packName);
    result.scriptsPath = pack.scriptsXml;
  }

  // Debug executive
  if (request.debugExecPath) {
    result.debugExecPath = request.debugExecPath;
  } else if (profile) {
    // Prefer the pack matching the selected tool, then the other tool's pack.
    const packs = tool === 'pk4' ? ['PICkit4_TP', 'ICD4_TP'] : ['ICD4_TP', 'PICkit4_TP'];
    for (const packName of packs) {
      const found = await findDebugExec(packName, profile.dePattern);
      if (found) { result.debugExecPath = found; break; }
    }
  }

  // SVD
  const svdDir = request.svdDir || path.join(repositoryRoot, 'svd', 'microchip');
  if (profile?.svdName) {
    const svd = path.join(svdDir, profile.svdName);
    result.svdPath = existsSync(svd) ? svd : undefined;
  }
  return result;
}

function toWorkspaceRel(projectRoot: string, absPath: string | undefined): { rel?: string; absolute?: string } {
  if (!absPath) return {};
  const rel = path.relative(projectRoot, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return { rel: rel.split(path.sep).join('/') };
  }
  return { absolute: absPath.split(path.sep).join('/') };
}

/** Generate (and optionally write) the VS Code + OpenOCD setup for imported targets. */
export async function generateVscodeSetup(request: VscodeGenerateRequest): Promise<VscodeSetupReport> {
  const projectRoot = path.resolve(request.projectRoot);
  const stat = await fs.stat(projectRoot).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${projectRoot}`);

  const tool = DEBUG_TOOLS[request.tool] ?? DEBUG_TOOLS.pk4;
  const warnings: string[] = [];
  const devices: VscodeSetupReport['devices'] = {};
  const resolved: Record<string, string> = {};

  const openocdPath = request.openocdPath || await resolveOpenOcd();
  const scriptRoot = request.scriptRoot || await resolveScriptRoot();
  const gdbBinDir = resolveGdbBinDir(request.gdbBinDir);
  const bin2hexPath = await resolveBin2Hex();
  resolved.openocdPath = openocdPath;
  resolved.scriptRoot = scriptRoot;
  resolved.gdbBinDir = gdbBinDir;
  resolved.bin2hexPath = bin2hexPath;

  if (openocdPath === 'openocd') warnings.push('OpenOCD executable not found in the repo artifacts; "openocd" will be taken from PATH');
  const gdbExe = path.join(gdbBinDir, process.platform === 'win32' ? 'pic30-elf-gdb.exe' : 'pic30-elf-gdb');
  if (!existsSync(gdbExe)) {
    warnings.push(`pic30-elf-gdb not found in ${gdbBinDir}; build it with tools/gdb-mcu/build.sh (TARGETS=pic30-elf) or point gdbBinDir at the install`);
  }
  if (!bin2hexPath) {
    warnings.push('xc16-bin2hex not found; the Flash HEX task needs an XC16 installation (set XC16_BIN to its bin folder or install under Program Files/Microchip/xc16)');
  }

  // Resolve per-device paths once per unique device.
  const deviceNames = [...new Set(request.targets.map(t => t.device))];
  const perDevice = new Map<string, ResolvedDevice>();
  for (const device of deviceNames) {
    const resolvedDevice = await resolveDevicePaths(device, request.tool, request);
    perDevice.set(device, resolvedDevice);
    devices[device] = {
      scriptsPath: resolvedDevice.scriptsPath,
      debugExecPath: resolvedDevice.debugExecPath,
      svdPath: resolvedDevice.svdPath,
      supported: resolvedDevice.profile?.supported,
      note: resolvedDevice.profile?.notes
    };
    if (!resolvedDevice.profile) {
      warnings.push(`${device}: no device profile; only dsPIC30F*/dsPIC33FJ* are supported by the mchp_ri4 layer`);
    } else if (!resolvedDevice.profile.supported) {
      warnings.push(`${device}: ${resolvedDevice.profile.notes ?? 'unverified device profile'}`);
    }
    if (!resolvedDevice.scriptsPath) warnings.push(`${device}: no RI4 scripts catalog found (expected ${tool.packName}/<ver>/firmware/scripts.xml or a request override)`);
    if (!resolvedDevice.debugExecPath) warnings.push(`${device}: no debug executive found (expected ${resolvedDevice.profile?.dePattern ?? 'PK3DE_*/RIDE_*'} in ${tool.packName}/<ver>/firmware/)`);
    if (resolvedDevice.profile?.svdName && !resolvedDevice.svdPath) warnings.push(`${device}: SVD ${resolvedDevice.profile.svdName} not found under svd/microchip/`);
  }

  // Build target specs with workspace-relative artifact paths.
  const specs: VscodeTargetSpec[] = [];
  const renodeInputs: RenodeTargetInput[] = [];
  for (const target of request.targets) {
    const deviceInfo = perDevice.get(target.device);
    const profile = deviceInfo?.profile;
    if (!profile) {
      warnings.push(`${target.name}: skipped — unsupported device ${target.device}`);
      continue;
    }
    const elfAbs = target.elfPath || target.expectedElfPath;
    // 'mchp_ri4 program' flashes Intel HEX. MPLAB X debug builds only emit .elf,
    // so the HEX is derived from the ELF stem (xc16-bin2hex produces <elf>.hex);
    // a found HEX is used only when it belongs to the same image (same stem).
    const elfStem = elfAbs?.replace(/\.elf$/i, '').toLowerCase();
    let hexAbs = target.hexPath;
    if (elfAbs && (!hexAbs || !hexAbs.toLowerCase().startsWith(elfStem!))) {
      hexAbs = `${elfAbs.replace(/\.elf$/i, '')}.hex`;
    }
    if (!hexAbs) hexAbs = target.expectedHexPath;
    const elf = toWorkspaceRel(projectRoot, elfAbs);
    const hex = toWorkspaceRel(projectRoot, hexAbs);
    const elfRel = elf.rel ? `\${workspaceFolder}/${elf.rel}` : elf.absolute ?? '';
    const hexRel = hex.rel ? `\${workspaceFolder}/${hex.rel}` : hex.absolute ?? '';
    if (!elfRel || !hexRel) {
      warnings.push(`${target.name}: no ELF/HEX path available; skipped`);
      continue;
    }
    const artifactsFound = Boolean(
      (target.elfPath && existsSync(target.elfPath)) ||
      (target.hexPath && existsSync(target.hexPath))
    );
    const slug = target.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    // the project to build before debugging: given by the page, else read from MPLAB X's output path
    const fromImage = mplabxProjectFromImage(elfAbs);
    const projectDir = target.projectDir || fromImage?.projectDir;
    specs.push({
      name: target.name,
      slug,
      device: target.device,
      elfRel,
      hexRel,
      artifactsFound,
      ...(projectDir ? { build: { name: target.name, kind: 'mplabx' as const, projectDir, config: target.config || fromImage?.config } } : {})
    });
    if (!projectDir) warnings.push(`${target.name}: project folder unknown; its debug launch does not build first`);
    renodeInputs.push({
      name: target.name,
      slug,
      device: target.device,
      family: 'dspic',
      elfAbs,
      elfRel,
      hexAbs,
      gdbBinDir,
      gdbExeName: 'pic30-elf-gdb',
      svdPath: deviceInfo?.svdPath
    });
  }

  if (specs.length === 0) {
    return { files: [], warnings: [...warnings, 'no usable targets; nothing generated'], resolved, devices };
  }

  const baseOptions: Omit<VscodeSetupOptions, 'profile' | 'scriptsPath' | 'debugExecPath' | 'svdPath'> = {
    tool,
    vdd: request.vdd,
    vpp: request.vpp,
    liveWatch: request.liveWatch,
    gdbBinDir,
    bin2hexPath,
    openocdPath,
    scriptRoot,
    gdbPort: request.gdbPort,
    build: resolveBuildInvocation()
  };

  // Group specs by device so each target gets its own scripts catalog, debug
  // executive and SVD; launch.json/tasks.json are merged once at the end.
  const byDevice = new Map<string, VscodeTargetSpec[]>();
  for (const spec of specs) {
    const list = byDevice.get(spec.device) ?? [];
    list.push(spec);
    byDevice.set(spec.device, list);
  }

  const allFiles = new Map<string, GeneratedFile>();
  const allWarnings = [...warnings];
  const launchConfigs: object[] = [];
  const taskConfigs: object[] = [];
  const renodeBins: { path: string; bytes: Uint8Array }[] = [];
  const launchPath = path.join(projectRoot, '.vscode', 'launch.json');
  const tasksPath = path.join(projectRoot, '.vscode', 'tasks.json');
  let existingLaunch = '';
  let existingTasks = '';
  try { existingLaunch = await fs.readFile(launchPath, 'utf8'); } catch { /* absent */ }
  try { existingTasks = await fs.readFile(tasksPath, 'utf8'); } catch { /* absent */ }

  for (const [device, deviceSpecs] of byDevice) {
    const info = perDevice.get(device)!;
    const deviceOptions: VscodeSetupOptions = {
      ...baseOptions,
      profile: info.profile!,
      scriptsPath: info.scriptsPath ?? '',
      debugExecPath: info.debugExecPath ?? '',
      svdPath: info.svdPath ?? ''
    };
    for (const spec of deviceSpecs) {
      const slug = spec.slug;
      const cfgDir = path.join(projectRoot, '.vscode', 'openocd');
      const debugCfg = path.join(cfgDir, `${slug}-debug.cfg`);
      const programCfg = path.join(cfgDir, `${slug}-program.cfg`);
      allFiles.set(debugCfg, { path: debugCfg, kind: 'openocd-cfg', content: debugConfigContent(spec, deviceOptions) });
      allFiles.set(programCfg, { path: programCfg, kind: 'openocd-cfg', content: programConfigContent(spec, deviceOptions) });
      launchConfigs.push(...launchConfigurations(spec, deviceOptions, { debugCfg }));
      taskConfigs.push(hexTask(spec, deviceOptions));
      taskConfigs.push(flashTask(spec, deviceOptions, programCfg));

      if (!spec.artifactsFound) {
        allWarnings.push(`${spec.name}: no built ELF/HEX found yet; paths assume a debug build under dist/<conf>/debug/`);
      }
      if (!deviceOptions.debugExecPath) {
        allWarnings.push(`${spec.name}: no debug executive hex resolved; debugging will fail until MCHP_RI4_DEBUG_EXEC points at a PK3DE_*/RIDE_* file`);
      }
      if (!deviceOptions.scriptsPath) {
        allWarnings.push(`${spec.name}: no RI4 scripts catalog resolved; set MCHP_RI4_SCRIPTS (PICkit4_TP/ICD4_TP firmware/scripts.xml or the bundled dsPIC33FJ128MC802 extract)`);
      }
    }
  }

  // Optional embeddyn Renode sessions: .resc scripts + cortex-debug attach
  // configs + "Renode: …" tasks, merged into the same launch.json/tasks.json.
  if (request.renode) {
    const renode = await resolveRenode();
    resolved.renodeExe = renode.exe;
    const prepared = await prepareRenodeSpecs(renodeInputs, renode, (request.gdbPort ?? 3333) + 1);
    allWarnings.push(...prepared.warnings);
    if (prepared.matched > 0) {
      const renodeSet = buildRenodeFileSet({
        projectRoot,
        specs: prepared.specs,
        options: { renodeExe: renode.exe, renodeRoot: renode.root, repoRoot: renode.repoRoot }
      });
      allWarnings.push(...renodeSet.warnings);
      for (const file of renodeSet.files) allFiles.set(file.path, file);
      launchConfigs.push(...renodeSet.launchConfigs);
      taskConfigs.push(...renodeSet.tasks);
      renodeBins.push(...renodeSet.bins);
    }
  }

  const launchMerge = mergeLaunchJson(existingLaunch, launchConfigs);
  if (launchMerge.parseError) allWarnings.push(launchMerge.parseError);
  else allFiles.set(launchPath, { path: launchPath, kind: 'launch', content: launchMerge.text });
  const tasksMerge = mergeTasksJson(existingTasks, taskConfigs);
  if (tasksMerge.parseError) allWarnings.push(tasksMerge.parseError);
  else allFiles.set(tasksPath, { path: tasksPath, kind: 'tasks', content: tasksMerge.text });

  // Write or preview.
  const report: VscodeSetupReport = { files: [], warnings: allWarnings, resolved, devices };
  const write = request.write !== false;
  for (const file of allFiles.values()) {
    const entry: VscodeFileReport = {
      path: file.path,
      kind: file.kind,
      action: write ? 'written' : 'preview',
      bytes: Buffer.byteLength(file.content, 'utf8'),
      content: write ? undefined : file.content
    };
    if (write) {
      try {
        await fs.mkdir(path.dirname(file.path), { recursive: true });
        await fs.writeFile(file.path, file.content, 'utf8');
        entry.action = file.kind === 'openocd-cfg' || file.kind === 'script' ? 'written' : 'merged';
      } catch (error) {
        entry.action = 'unchanged';
        report.warnings.push(`failed to write ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    report.files.push(entry);
  }
  for (const bin of renodeBins) {
    const entry: VscodeFileReport = {
      path: bin.path,
      kind: 'script',
      action: write ? 'written' : 'preview',
      bytes: bin.bytes.byteLength
    };
    if (write) {
      try {
        await fs.mkdir(path.dirname(bin.path), { recursive: true });
        await fs.writeFile(bin.path, bin.bytes);
      } catch (error) {
        entry.action = 'unchanged';
        report.warnings.push(`failed to write ${bin.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    report.files.push(entry);
  }
  return report;
}
