// Code Composer Studio project importer and VS Code/OpenOCD setup generator
// for the bridge. Scans a folder for Eclipse-style CCS projects (.cproject +
// .ccsproject + .ccxml target configs — classic CCS and Theia layouts), maps
// each device to an OpenOCD target/interface cfg, resolves the toolchain GDB
// and TI SVDs, and writes cortex-debug launch.json/tasks.json plus generated
// OpenOCD target configs under <projectRoot>/.vscode/.

import { promises as fs, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  artifactKind,
  ccsArtifactBase,
  chooseCcsArtifacts,
  classifyCcsDevice,
  connectionToInterface,
  isSkippedDir,
  parseCcsProjectXml,
  parseCprojectXml,
  parseCcxmlXml,
  type CcsArtifact,
  type CcsBuildConfig,
  type CcsDeviceMapping,
  type CcsImportResult,
  type CcsProject,
  type CcsTargetConfig
} from '../shared/ccs';
import {
  ccsDebugPreparation,
  ccsFlashTask,
  ccsGdbElfTask,
  ccsHexTask,
  ccsLaunchConfigurations,
  targetConfigContent,
  type CcsGenerateRequest,
  type CcsSetupReport,
  type CcsSetupOptions,
  type CcsTargetReport,
  type CcsTargetSpec
} from '../shared/ccsSetup';
import { mergeLaunchJson, mergeTasksJson, type GeneratedFile, type VscodeFileReport } from '../shared/vscodeSetup';
import { buildRenodeFileSet } from '../shared/renodeSetup';
import { prepareRenodeSpecs, resolveRenode, type RenodeTargetInput } from './renode';
import { resolveGenericBinDir, resolveGdbBinDir, resolveOpenOcd, resolveScriptRoot } from './mplabx';
import { c2000CgtCandidates } from './ccsBuild';
import { resolveBuildInvocation } from './buildInvocation';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// the Lab (and a release) pass the OpenOCD checkout; bundled into dist-electron, __dirname/../.. is not it
const repositoryRoot = process.env.OPENOCD_GUI_REPO_ROOT ? path.resolve(process.env.OPENOCD_GUI_REPO_ROOT) : path.resolve(__dirname, '..', '..');

const MAX_PROJECTS = 50;
const ARTIFACT_KINDS = new Set(['out', 'hex', 'elf', 'bin', 'srec', 'mot', 'map']);

async function readIfExists(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, 'utf8'); } catch { return undefined; }
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Collect *.ccxml files under a project dir (root + targetConfigs/, depth ≤ 3). */
async function findCcxmlFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 3 || found.length > 20) return;
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.ccxml')) {
        found.push(full);
      } else if (entry.isDirectory() && !isSkippedDir(entry.name) && entry.name !== 'Debug' && entry.name !== 'Release') {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(dir, 0);
  return found.sort((a, b) => a.localeCompare(b));
}

/** Scan one build-config output dir (depth 1) for program/debug artifacts. */
async function scanConfigDir(dir: string, configName: string, out: CcsArtifact[]): Promise<void> {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const kind = artifactKind(entry.name);
    if (kind && ARTIFACT_KINDS.has(kind)) {
      out.push({ path: path.join(dir, entry.name), kind, configName });
    }
  }
}

/** Fallback: find stray artifacts anywhere in the project (depth ≤ 4). */
async function scanProjectArtifacts(dir: string, out: CcsArtifact[], configNames?: Set<string>): Promise<void> {
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 4 || out.length > 300) return;
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isFile()) {
        const kind = artifactKind(entry.name);
        if (kind && ARTIFACT_KINDS.has(kind) && kind !== 'map') {
          // Nearest ancestor (below the project dir) that is a build config dir.
          const rel = path.relative(dir, current).split(path.sep);
          const configName = rel.find(seg => configNames?.has(seg));
          out.push({ path: full, kind, configName });
        }
      } else if (entry.isDirectory() && !isSkippedDir(entry.name)) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(dir, 0);
}

/** Import a single CCS project directory (must contain .cproject). */
export async function importOneCcsProject(dir: string): Promise<CcsProject> {
  const warnings: string[] = [];
  const name = path.basename(dir);

  const ccsProjectText = await readIfExists(path.join(dir, '.ccsproject'));
  const ccsProject = ccsProjectText ? parseCcsProjectXml(ccsProjectText) : {};
  const cprojectText = await readIfExists(path.join(dir, '.cproject'));
  const buildConfigs: CcsBuildConfig[] = cprojectText ? parseCprojectXml(cprojectText) : [];
  if (!cprojectText) warnings.push(`${name}: no .cproject — build configurations unknown`);
  if (buildConfigs.length === 0) warnings.push(`${name}: no build configurations parsed from .cproject`);

  // Target configs (.ccxml)
  const targetConfigs: CcsTargetConfig[] = [];
  for (const file of await findCcxmlFiles(dir)) {
    const text = await readIfExists(file);
    if (text) targetConfigs.push(parseCcxmlXml(text, path.basename(file), file));
  }
  if (targetConfigs.length === 0) warnings.push(`${name}: no .ccxml target configuration found`);

  // Artifacts per build config, plus a bounded fallback scan; dedupe by path.
  const raw: CcsArtifact[] = [];
  for (const config of buildConfigs) {
    await scanConfigDir(path.join(dir, config.name), config.name, raw);
  }
  await scanProjectArtifacts(dir, raw, new Set(buildConfigs.map(b => b.name)));
  const artifacts: CcsArtifact[] = [];
  const seenPaths = new Set<string>();
  for (const artifact of raw) {
    const key = artifact.path.toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    artifacts.push(artifact);
  }
  const chosen = chooseCcsArtifacts(artifacts);

  // Classification from the active (or first) target config + .ccsproject family.
  const activeRel = ccsProject.activeTargetConfig?.replace(/\\/g, '/');
  const active = targetConfigs.find(tc =>
    activeRel && tc.path.replace(/\\/g, '/').endsWith(activeRel)) ?? targetConfigs[0];
  const device = active?.device ?? buildConfigs.find(b => b.device)?.device;
  const mapping = classifyCcsDevice(device, ccsProject.deviceFamily);
  if (mapping.notes) warnings.push(`${name}: ${mapping.notes}`);
  if (mapping.family === 'msp430') warnings.push(`${name}: MSP430 targets are not supported by this OpenOCD tree`);
  if (mapping.family === 'other') warnings.push(`${name}: unrecognized device family — generated cfg needs manual target/interface paths`);

  return {
    name,
    dir,
    deviceFamily: ccsProject.deviceFamily,
    ccsVariant: ccsProject.ccsVariant,
    activeTargetConfig: ccsProject.activeTargetConfig,
    connection: ccsProject.connection,
    targetConfigs,
    buildConfigs,
    artifacts,
    programImage: chosen.programImage,
    debugImage: chosen.debugImage,
    family: mapping.family,
    deviceMapping: mapping,
    warnings
  };
}

/** Walk root for directories containing .cproject (classic + Theia CCS layouts). */
export async function importCcsProject(root: string): Promise<CcsImportResult> {
  const result: CcsImportResult = { root, projects: [], warnings: [] };
  const projectDirs: string[] = [];

  async function walk(current: string, depth: number): Promise<void> {
    if (projectDirs.length >= MAX_PROJECTS || depth > 5) return;
    if (existsSync(path.join(current, '.cproject'))) {
      projectDirs.push(current);
      // Do not descend into a project — nested projects are not a CCS layout.
      return;
    }
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && !isSkippedDir(entry.name)) {
        await walk(path.join(current, entry.name), depth + 1);
      }
    }
  }
  await walk(path.resolve(root), 0);

  if (projectDirs.length === 0) {
    result.warnings.push(`no CCS projects (.cproject) found under ${root}`);
    return result;
  }

  for (const dir of projectDirs) {
    try {
      const project = await importOneCcsProject(dir);
      result.projects.push(project);
      result.warnings.push(...project.warnings);
    } catch (error) {
      result.warnings.push(`${dir}: import failed — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

/* ---------------- generation ---------------- */

function toExpr(projectRoot: string, absPath: string | undefined): string {
  if (!absPath) return '';
  const rel = path.relative(projectRoot, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return `\${workspaceFolder}/${rel.split(path.sep).join('/')}`;
  }
  return absPath.split(path.sep).join('/');
}

/** Enumerate CCS compiler install roots under C:\ti\ccs*\ccs\tools\compiler (and Theia variants). */
function tiCompilerRoots(): string[] {
  const roots: string[] = [];
  const tiRoots = ['C:\\ti', 'C:\\ti\\ccs', process.env.CCS_INSTALL_DIR, process.env.TI_CGT_INSTALL_DIR].filter(Boolean) as string[];
  const seen = new Set<string>();
  for (const tiRoot of tiRoots) {
    let entries;
    try { entries = readdirSync(tiRoot, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidates = [
        path.join(tiRoot, entry.name, 'ccs', 'tools', 'compiler'),
        path.join(tiRoot, entry.name, 'tools', 'compiler'),
        path.join(tiRoot, entry.name) // tiRoot itself may be a ccs dir
      ];
      for (const candidate of candidates) {
        if (!seen.has(candidate) && existsSync(candidate)) {
          seen.add(candidate);
          roots.push(candidate);
        }
      }
    }
    // tiRoot may directly be .../tools/compiler
    if (existsSync(path.join(tiRoot, 'ti-cgt-arm_20.2.5.LTS')) || /compiler$/i.test(tiRoot)) {
      if (!seen.has(tiRoot)) { seen.add(tiRoot); roots.push(tiRoot); }
    }
  }
  return roots;
}

async function resolveArmGdbBinDir(): Promise<string> {
  const roots = tiCompilerRoots();
  return resolveGenericBinDir('arm-none-eabi-gdb', ['ARM_GDB_BIN', 'GDB_PATH'], [
    'C:\\arm-none-eabi',
    'C:\\Program Files (x86)\\Arm GNU Toolchain arm-none-eabi',
    'C:\\Program Files\\Arm GNU Toolchain arm-none-eabi',
    'C:\\ti\\arm',
    ...roots
  ]);
}

async function resolveC2000GdbBinDir(): Promise<string> {
  return resolveGdbBinDir(undefined, 'c28x-elf-gdb', ['C28X_GDB_BIN', 'GDB_MCU_BIN']);
}

async function resolveMsp430GdbBinDir(): Promise<string> {
  return resolveGenericBinDir('msp430-elf-gdb', ['MSP430_GDB_BIN'], [
    'C:\\ti\\msp430\\gcc',
    ...tiCompilerRoots()
  ]);
}

/** Locate hex2000.exe inside TI CGT C2000 installs (CCS compiler dirs and standalone C:\ti\c2000). */
async function resolveHex2000(): Promise<string> {
  const exe = process.platform === 'win32' ? 'hex2000.exe' : 'hex2000';
  const env = process.env.HEX2000_PATH;
  if (env) {
    const candidate = /hex2000(\.exe)?$/i.test(env) ? env : path.join(env, exe);
    if (existsSync(candidate)) return candidate;
  }
  for (const cgt of c2000CgtCandidates()) {
    const candidate = path.join(cgt, 'bin', exe);
    if (existsSync(candidate)) return candidate;
  }
  const roots = [...tiCompilerRoots(), 'C:\\ti\\c2000'];
  for (const root of roots) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // CCS layout: <root>/ti-cgt-c2000_<ver>/bin/hex2000.exe
      // Standalone CGT: <root>/_<ver>/bin/hex2000.exe
      if (!/^ti-cgt-c2000/i.test(entry.name) && !entry.name.startsWith('_')) continue;
      const candidate = path.join(root, entry.name, 'bin', exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return '';
}

/** contrib/.../c28x_coff_to_elf.py and the TI tools it needs, next to the resolved hex2000. */
function resolveC28xElfConverter(hex2000Path: string): { python: string; script: string; ofd2000: string; nm2000: string } | undefined {
  const script = path.join(repositoryRoot, 'contrib', 'c28x_c2prog_interop', 'scripts', 'c28x_coff_to_elf.py');
  if (!hex2000Path || !existsSync(script)) return undefined;
  const exe = process.platform === 'win32' ? '.exe' : '';
  const bin = path.dirname(hex2000Path);
  const ofd2000 = path.join(bin, `ofd2000${exe}`);
  const nm2000 = path.join(bin, `nm2000${exe}`);
  if (!existsSync(ofd2000) || !existsSync(nm2000)) return undefined;
  const python = process.env.C28X_ELF_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const slash = (p: string) => p.split(path.sep).join('/');
  return { python, script: slash(script), ofd2000: slash(ofd2000), nm2000: slash(nm2000) };
}

/** TI COFF (version 2 magic 0xC2 0x00), the default of older C2000 projects; GDB needs ELF. */
async function isTiCoff(file: string | undefined): Promise<boolean> {
  if (!file) return false;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const head = Buffer.alloc(2);
      await handle.read(head, 0, 2, 0);
      return head[0] === 0xc2 && head[1] === 0x00;
    } finally { await handle.close(); }
  } catch {
    return /\.out$/i.test(file);          // not built yet: a .out is COFF unless the project asks for EABI
  }
}

async function resolveSvdPath(svdDir: string, mapping: CcsDeviceMapping): Promise<string> {
  for (const candidate of mapping.svdCandidates) {
    const full = path.join(svdDir, candidate);
    if (existsSync(full)) return full;
  }
  return '';
}

/** Generate (and optionally write) the VS Code + OpenOCD setup for CCS projects. */
export async function generateCcsVscodeSetup(request: CcsGenerateRequest): Promise<CcsSetupReport> {
  const projectRoot = path.resolve(request.projectRoot);
  const stat = await fs.stat(projectRoot).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${projectRoot}`);

  const warnings: string[] = [];
  const resolved: Record<string, string> = {};
  const targetReports: CcsTargetReport[] = [];

  const openocdPath = request.openocdPath || await resolveOpenOcd();
  const scriptRoot = request.scriptRoot || await resolveScriptRoot();
  const svdDir = request.svdDir || path.join(repositoryRoot, 'svd', 'ti');
  resolved.openocdPath = openocdPath;
  resolved.scriptRoot = scriptRoot;
  resolved.svdDir = svdDir;
  if (openocdPath === 'openocd') warnings.push('OpenOCD executable not found in the repo artifacts; "openocd" will be taken from PATH');

  // Discover selections: explicit list, else every project under projectRoot.
  let selections = request.selections;
  if (!selections || selections.length === 0) {
    const imported = await importCcsProject(projectRoot);
    warnings.push(...imported.warnings);
    selections = imported.projects.map(p => ({ projectDir: p.dir }));
  }

  // Import each selected project and pick its target/build config.
  interface Prepared {
    project: CcsProject;
    selection: NonNullable<CcsGenerateRequest['selections']>[number];
    targetConfig?: CcsTargetConfig;
    buildConfig?: CcsBuildConfig;
    mapping: CcsDeviceMapping;
    device?: string;
  }
  const prepared: Prepared[] = [];
  for (const selection of selections) {
    const projectDir = path.resolve(selection.projectDir);
    let project: CcsProject;
    try {
      project = await importOneCcsProject(projectDir);
    } catch (error) {
      warnings.push(`${projectDir}: import failed — ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    warnings.push(...project.warnings);

    const targetConfig = selection.targetConfig
      ? project.targetConfigs.find(tc => tc.file === selection.targetConfig || path.basename(tc.path) === selection.targetConfig)
      : undefined;
    const chosenTarget = targetConfig ?? project.targetConfigs[0];
    if (project.targetConfigs.length > 1 && !selection.targetConfig) {
      warnings.push(`${project.name}: ${project.targetConfigs.length} target configs found; using '${chosenTarget?.file ?? 'none'}'`);
    }
    const buildConfig = selection.buildConfig
      ? project.buildConfigs.find(b => b.name === selection.buildConfig)
      : project.buildConfigs.find(b => b.isDebug) ?? project.buildConfigs[0];
    const device = chosenTarget?.device ?? buildConfig?.device ?? project.targetConfigs.map(t => t.device).find(Boolean);
    const mapping = classifyCcsDevice(device, project.deviceFamily);
    prepared.push({ project, selection, targetConfig: chosenTarget, buildConfig, mapping, device });
  }

  // Resolve toolchains once per family.
  const gdbDirs = new Map<string, string>();
  const gdbFor = async (family: string, mapping: CcsDeviceMapping): Promise<string> => {
    const key = `${family}:${mapping.gdbExe}`;
    if (!gdbDirs.has(key)) {
      const dir = family === 'arm'
        ? await resolveArmGdbBinDir()
        : family === 'c2000'
          ? await resolveC2000GdbBinDir()
          : await resolveMsp430GdbBinDir();
      gdbDirs.set(key, dir);
      resolved[`gdbBinDir.${family}`] = dir;
      const exe = path.join(dir, process.platform === 'win32' ? `${mapping.gdbExe}.exe` : mapping.gdbExe);
      if (!dir || !existsSync(exe)) {
        warnings.push(`${mapping.gdbExe} not found${dir ? ` in ${dir}` : ''}; install the matching toolchain or set the *_GDB_BIN env var`);
      }
    }
    return gdbDirs.get(key)!;
  };
  const hex2000Path = await resolveHex2000();
  if (hex2000Path) resolved.hex2000Path = hex2000Path;

  // Build one CcsTargetSpec per prepared project.
  const specs: Array<{ spec: CcsTargetSpec; options: CcsSetupOptions; report: CcsTargetReport }> = [];
  const renodeInputs: RenodeTargetInput[] = [];
  for (const { project, selection, targetConfig, buildConfig, mapping, device } of prepared) {
    const name = project.name;
    const slug = slugify(name) || 'ccs-target';
    const report: CcsTargetReport = {
      name,
      device,
      family: mapping.family,
      targetConfig: targetConfig?.file,
      buildConfig: buildConfig?.name,
      artifactsFound: false
    };

    if (mapping.family === 'other') {
      warnings.push(`${name}: skipped — unrecognized device family; generate the OpenOCD cfg manually`);
      targetReports.push(report);
      continue;
    }

    // Interface + target cfg paths (relative to the script root).
    const interfaceInfo = connectionToInterface(targetConfig?.connection ?? project.connection);
    let interfacePath = interfaceInfo?.path ?? '';
    if (interfacePath && !existsSync(path.join(scriptRoot, interfacePath))) {
      warnings.push(`${name}: interface cfg ${interfacePath} not found under ${scriptRoot}`);
    }
    let targetPath = '';
    for (const candidate of mapping.targetCandidates) {
      if (existsSync(path.join(scriptRoot, candidate))) { targetPath = candidate; break; }
    }
    report.interfacePath = interfacePath || undefined;
    report.targetPath = targetPath || undefined;
    if (!interfacePath) warnings.push(`${name}: no probe interface mapped for connection '${targetConfig?.connection ?? project.connection ?? 'unknown'}'`);
    if (!targetPath) warnings.push(`${name}: no target cfg found for ${device ?? 'device'} under ${scriptRoot}`);

    // Artifacts: prefer the chosen build config's outputs; explicit overrides win.
    const configArtifacts = buildConfig
      ? project.artifacts.filter(a => a.configName === buildConfig.name)
      : [];
    const pool = configArtifacts.length ? configArtifacts : project.artifacts;
    const chosen = chooseCcsArtifacts(pool);
    const configDir = buildConfig ? path.join(project.dir, buildConfig.name) : project.dir;

    let elfAbs = selection.elfPath || chosen.debugImage
      || (chosen.programImage && /\.(out|elf|exe)$/i.test(chosen.programImage) ? chosen.programImage : undefined);
    if (!elfAbs) elfAbs = selection.expectedElfPath || expectedArtifactPath(project, buildConfig, 'elf');

    let hexAbs = selection.hexPath || chosen.programImage;
    // For C2000 the flash image must be Intel HEX; a .out is COFF.
    if (mapping.family === 'c2000' && hexAbs && !/\.hex$/i.test(hexAbs)) {
      const hexCandidate = path.join(configDir, `${ccsArtifactBase(buildConfig?.artifactName, project.name)}.hex`);
      hexAbs = existsSync(hexCandidate) ? hexCandidate : `${hexAbs.replace(/\.out$/i, '')}.hex`;
    }
    // For ARM an ELF .out is directly programmable; a sibling .hex wins when present.
    if (mapping.family === 'arm') {
      if (hexAbs && !/\.(hex|bin|srec|mot)$/i.test(hexAbs)) {
        const hexCandidate = path.join(configDir, `${ccsArtifactBase(buildConfig?.artifactName, project.name)}.hex`);
        hexAbs = existsSync(hexCandidate) ? hexCandidate : elfAbs;
      } else if (!hexAbs) {
        hexAbs = elfAbs;
      }
    }
    if (!hexAbs) hexAbs = selection.expectedHexPath || expectedArtifactPath(project, buildConfig, 'hex');

    const elfExpr = toExpr(projectRoot, elfAbs);
    const hexExpr = toExpr(projectRoot, hexAbs);
    report.elfRel = elfExpr || undefined;
    report.hexRel = hexExpr || undefined;
    report.artifactsFound = Boolean(
      (elfAbs && existsSync(elfAbs)) || (hexAbs && existsSync(hexAbs))
    );

    const gdbBinDir = await gdbFor(mapping.family, mapping);
    const options: CcsSetupOptions = {
      openocdPath,
      scriptRoot,
      gdbBinDir,
      gdbExeName: mapping.gdbExe,
      targetCore: mapping.targetCore,
      svdPath: await resolveSvdPath(svdDir, mapping),
      hex2000Path: mapping.family === 'c2000' ? hex2000Path : undefined,
      liveWatch: request.liveWatch,
      gdbPort: request.gdbPort,
      build: resolveBuildInvocation()
    };
    let debugElfRel: string | undefined;
    if (mapping.family === 'c2000' && elfAbs && await isTiCoff(elfAbs)) {
      const converter = resolveC28xElfConverter(hex2000Path);
      if (converter) {
        debugElfRel = toExpr(projectRoot, elfAbs.replace(/\.out$/i, '') + '.gdb.elf');
        options.gdbElf = { elfRel: debugElfRel, ...converter };
      } else {
        warnings.push(`${name}: ${path.basename(elfAbs)} is TI COFF, which GDB cannot read, and c28x_coff_to_elf.py or ofd2000/nm2000 was not found; debug sessions get no symbols`);
      }
    }
    if (mapping.svdCandidates.length && !options.svdPath) {
      warnings.push(`${name}: no SVD found for ${device} under ${svdDir}`);
    }

    specs.push({
      spec: {
        name,
        slug,
        device,
        family: mapping.family,
        connection: interfaceInfo?.label ?? targetConfig?.connection,
        interfacePath,
        targetPath,
        transport: targetConfig?.transport,
        speedKHz: targetConfig?.speedKHz ?? (mapping.defaultSpeedKHz || undefined),
        elfRel: elfExpr,
        hexRel: hexExpr,
        artifactsFound: report.artifactsFound,
        build: { name, kind: 'ccs', projectDir: project.dir, config: buildConfig?.name }
      },
      options,
      report
    });
    renodeInputs.push({
      name,
      slug,
      device,
      family: mapping.family === 'arm' ? 'cortex-m' : mapping.family === 'c2000' ? 'c2000' : 'other',
      elfAbs,
      elfRel: elfExpr,
      debugElfRel,
      preLaunchTask: debugElfRel ? `GDB ELF: ${name}` : undefined,
      hexAbs,
      gdbBinDir,
      gdbExeName: mapping.gdbExe,
      svdPath: options.svdPath || undefined
    });
    targetReports.push(report);
  }

  if (specs.length === 0) {
    return { files: [], warnings: [...warnings, 'no usable CCS targets; nothing generated'], resolved, targets: targetReports };
  }

  // Generate cfg files + collect launch configs/tasks (merged once at the end).
  const allFiles = new Map<string, GeneratedFile>();
  const allWarnings = [...warnings];
  const launchConfigs: object[] = [];
  const taskConfigs: object[] = [];
  const renodeBins: { path: string; bytes: Uint8Array }[] = [];
  const cfgDir = path.join(projectRoot, '.vscode', 'openocd');
  const launchPath = path.join(projectRoot, '.vscode', 'launch.json');
  const tasksPath = path.join(projectRoot, '.vscode', 'tasks.json');
  let existingLaunch = '';
  let existingTasks = '';
  try { existingLaunch = await fs.readFile(launchPath, 'utf8'); } catch { /* absent */ }
  try { existingTasks = await fs.readFile(tasksPath, 'utf8'); } catch { /* absent */ }

  for (const { spec, options, report } of specs) {
    const targetCfg = path.join(cfgDir, `${spec.slug}-target.cfg`);
    allFiles.set(targetCfg, { path: targetCfg, kind: 'openocd-cfg', content: targetConfigContent(spec, options) });
    launchConfigs.push(...ccsLaunchConfigurations(spec, options, targetCfg));
    const hex = ccsHexTask(spec, options);
    if (hex) taskConfigs.push(hex);
    const gdbElf = ccsGdbElfTask(spec, options);
    if (gdbElf) taskConfigs.push(gdbElf);
    taskConfigs.push(...ccsDebugPreparation(spec, options).tasks);
    taskConfigs.push(ccsFlashTask(spec, options, targetCfg));

    if (!spec.interfacePath) allWarnings.push(`${spec.name}: no interface cfg resolved; edit ${targetCfg}`);
    if (!spec.targetPath) allWarnings.push(`${spec.name}: no target cfg resolved for ${spec.device ?? 'device'}; edit ${targetCfg}`);
    if (!spec.artifactsFound) allWarnings.push(`${spec.name}: no built image found yet; paths assume the CCS build output under <config>/`);
    if (spec.family === 'msp430') allWarnings.push(`${spec.name}: MSP430 is not supported by this OpenOCD tree; the generated cfg is a stub`);
    if (spec.family === 'c2000' && !options.hex2000Path) {
      allWarnings.push(`${spec.name}: hex2000 not found; flashing needs a .hex — install TI CGT C2000 or convert the .out manually`);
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

  const report: CcsSetupReport = { files: [], warnings: allWarnings, resolved, targets: targetReports };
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

/** Expected (not-yet-built) artifact path under the build config dir. */
function expectedArtifactPath(project: CcsProject, buildConfig: CcsBuildConfig | undefined, kind: 'elf' | 'hex'): string | undefined {
  const ext = kind === 'elf' ? (buildConfig?.artifactExtension || 'out') : 'hex';
  const base = ccsArtifactBase(buildConfig?.artifactName, project.name);
  return path.join(project.dir, buildConfig?.name ?? 'Debug', `${base}.${ext}`);
}
