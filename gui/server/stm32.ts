// STM32CubeMX / STM32CubeIDE project importer and VS Code/OpenOCD (ST-LINK)
// setup generator for the bridge. A project is a folder with a .ioc and/or an
// STM32CubeIDE .cproject; the device comes from the .ioc (Mcu.UserName), the
// .cproject (target_mcu) or the startup file name.

import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import {
  chooseStm32Artifacts,
  classifyStm32Device,
  deviceFromStartup,
  parseCubeIdeCproject,
  parseIoc,
  stm32DeviceName,
  type Stm32Artifact,
  type Stm32ImportResult,
  type Stm32Project
} from '../shared/stm32';
import {
  stm32DebugPreparation,
  stm32FlashTask,
  stm32LaunchConfigurations,
  stm32TargetConfigContent,
  type Stm32GenerateRequest,
  type Stm32SetupOptions,
  type Stm32SetupReport,
  type Stm32TargetReport,
  type Stm32TargetSpec
} from '../shared/stm32Setup';
import { mergeLaunchJson, mergeTasksJson, type GeneratedFile, type VscodeFileReport } from '../shared/vscodeSetup';
import { resolveGenericBinDir, resolveOpenOcd, resolveScriptRoot } from './mplabx';
import { resolveBuildInvocation } from './buildInvocation';
import { buildRenodeFileSet } from '../shared/renodeSetup';
import { prepareRenodeSpecs, resolveRenode, type RenodeTargetInput } from './renode';

const MAX_PROJECTS = 50;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.vs', '.metadata', '.settings', 'CMakeFiles', '.vscode', 'Drivers', 'Middlewares']);

async function readIfExists(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, 'utf8'); } catch { return undefined; }
}

async function entriesOf(dir: string) {
  try { return await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Files under dir (bounded depth) whose name passes the test. */
async function findFiles(dir: string, test: (name: string) => boolean, maxDepth: number, cap = 200): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth || found.length >= cap) return;
    for (const entry of await entriesOf(current)) {
      const full = path.join(current, entry.name);
      if (entry.isFile() && test(entry.name)) found.push(full);
      else if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) await walk(full, depth + 1);
    }
  }
  await walk(dir, 0);
  return found;
}

/** A folder is an STM32 project when it holds a .ioc or a CubeIDE .cproject. */
async function projectMarkers(dir: string): Promise<{ ioc?: string; cproject?: string }> {
  const entries = await entriesOf(dir);
  const ioc = entries.find(e => e.isFile() && e.name.toLowerCase().endsWith('.ioc'));
  const cprojectPath = path.join(dir, '.cproject');
  let cproject: string | undefined;
  if (entries.some(e => e.isFile() && e.name === '.cproject')) {
    const text = await readIfExists(cprojectPath);
    if (text && /com\.st\.stm32cube/.test(text)) cproject = cprojectPath;
  }
  return { ioc: ioc ? path.join(dir, ioc.name) : undefined, cproject };
}

export async function importOneStm32Project(dir: string, inheritedIoc?: string): Promise<Stm32Project> {
  const warnings: string[] = [];
  const markers = await projectMarkers(dir);
  const iocPath = markers.ioc ?? inheritedIoc;
  const iocText = iocPath ? await readIfExists(iocPath) : undefined;
  const ioc = iocText ? parseIoc(iocText) : undefined;
  const cprojectText = markers.cproject ? await readIfExists(markers.cproject) : undefined;
  const cproject = cprojectText ? parseCubeIdeCproject(cprojectText) : undefined;
  const projectXml = await readIfExists(path.join(dir, '.project'));
  const projectName = projectXml ? /<name>([^<]+)<\/name>/.exec(projectXml)?.[1]?.trim() : undefined;
  const name = projectName || ioc?.projectName || path.basename(dir);

  const startupFiles = await findFiles(dir, n => /^startup_stm32.*\.s$/i.test(n), 4, 10);
  const linkerScripts = (await findFiles(dir, n => n.toLowerCase().endsWith('.ld'), 2, 20))
    .sort((a, b) => Number(/_FLASH\.ld$/i.test(b)) - Number(/_FLASH\.ld$/i.test(a)));

  let userName = ioc?.userName;
  let deviceSource: string | undefined = userName ? 'ioc' : undefined;
  if (!userName && cproject?.targetMcu) { userName = cproject.targetMcu; deviceSource = 'cproject'; }
  let device = stm32DeviceName(userName);
  if (!device) {
    const fromStartup = startupFiles.map(f => deviceFromStartup(path.basename(f))).find(Boolean);
    if (fromStartup) { device = fromStartup; deviceSource = 'startup'; }
  }
  if (ioc && cproject?.targetMcu && stm32DeviceName(cproject.targetMcu) !== stm32DeviceName(ioc.userName)) {
    warnings.push(`${name}: the .ioc says ${ioc.userName} but the .cproject builds for ${cproject.targetMcu}`);
  }
  if (!device) warnings.push(`${name}: no STM32 device found (.ioc Mcu.UserName, .cproject target_mcu or startup_*.s)`);

  // Build outputs: CubeIDE <config>/<name>.elf, Makefile build/<name>.elf, CMake build/<preset>/<name>.elf.
  const configNames = new Set((cproject?.configs ?? []).map(c => c.name));
  const artifacts: Stm32Artifact[] = [];
  const outDirs = [...configNames, 'Debug', 'Release', 'build'].filter((v, i, a) => a.indexOf(v) === i);
  for (const outDir of outDirs) {
    const base = path.join(dir, outDir);
    if (!existsSync(base)) continue;
    for (const file of await findFiles(base, n => /\.(elf|hex|bin)$/i.test(n), 3, 50)) {
      const ext = path.extname(file).slice(1).toLowerCase() as 'elf' | 'hex' | 'bin';
      const rel = path.relative(dir, file).split(path.sep);
      artifacts.push({ path: file, kind: ext, configName: rel.find(seg => configNames.has(seg) || /^(debug|release)$/i.test(seg)) ?? rel[0] });
    }
  }
  const chosen = chooseStm32Artifacts(artifacts);
  const mapping = classifyStm32Device(device);
  if (mapping.notes && device) warnings.push(`${name}: ${mapping.notes}`);
  const sysclk = Number(ioc?.rcc.SYSCLKFreq_VALUE ?? ioc?.rcc.SYSCLKFreq_Value);

  return {
    name,
    dir,
    iocPath,
    cprojectPath: markers.cproject,
    device,
    deviceSource,
    userName,
    package: ioc?.package,
    board: ioc?.board ?? cproject?.targetBoard,
    toolchain: ioc?.toolchain ?? (cproject ? 'STM32CubeIDE' : undefined),
    buildConfigs: cproject?.configs ?? [],
    startupFiles,
    linkerScripts,
    artifacts,
    debugElf: chosen.debugElf,
    programImage: chosen.programImage,
    mapping,
    iocPins: ioc?.pins.filter(p => !p.virtual).length,
    iocIps: ioc?.ips,
    sysclkHz: Number.isFinite(sysclk) && sysclk > 0 ? sysclk : undefined,
    warnings
  };
}

/** Walk root for STM32 projects. A .ioc above CubeIDE sub-projects (multi-core) is shared with them. */
export async function importStm32Project(root: string): Promise<Stm32ImportResult> {
  const resolvedRoot = path.resolve(root);
  const stat = await fs.stat(resolvedRoot).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${resolvedRoot}`);
  const result: Stm32ImportResult = { root: resolvedRoot, projects: [], warnings: [] };
  const found: Array<{ dir: string; inheritedIoc?: string }> = [];

  async function walk(current: string, depth: number, parentIoc?: string): Promise<void> {
    if (found.length >= MAX_PROJECTS || depth > 5) return;
    const markers = await projectMarkers(current);
    if (markers.cproject || (markers.ioc && !(await hasCubeIdeChildren(current)))) {
      found.push({ dir: current, inheritedIoc: markers.ioc ? undefined : parentIoc });
      return;
    }
    for (const entry of await entriesOf(current)) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        await walk(path.join(current, entry.name), depth + 1, markers.ioc ?? parentIoc);
      }
    }
  }
  async function hasCubeIdeChildren(dir: string): Promise<boolean> {
    for (const entry of await entriesOf(dir)) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && (await projectMarkers(path.join(dir, entry.name))).cproject) return true;
    }
    return false;
  }
  await walk(resolvedRoot, 0);

  if (!found.length) {
    result.warnings.push(`no STM32CubeMX (.ioc) or STM32CubeIDE (.cproject) projects found under ${resolvedRoot}`);
    return result;
  }
  for (const { dir, inheritedIoc } of found) {
    try {
      const project = await importOneStm32Project(dir, inheritedIoc);
      result.projects.push(project);
      result.warnings.push(...project.warnings);
    } catch (error) {
      result.warnings.push(`${dir}: import failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

/* ---------------- generation ---------------- */

function toExpr(projectRoot: string, absPath: string | undefined): string {
  if (!absPath) return '';
  const rel = path.relative(projectRoot, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return `\${workspaceFolder}/${rel.split(path.sep).join('/')}`;
  return absPath.split(path.sep).join('/');
}

async function resolveArmGdb(): Promise<string> {
  const fromEnv = await resolveGenericBinDir('arm-none-eabi-gdb', ['ARM_GDB_BIN', 'ARM_GCC_BIN', 'GDB_PATH'], [
    'C:\\Program Files (x86)\\Arm GNU Toolchain arm-none-eabi',
    'C:\\Program Files\\Arm GNU Toolchain arm-none-eabi',
    '/opt/arm-gnu-toolchain', '/Applications/ArmGNUToolchain'
  ]);
  if (fromEnv) return fromEnv;
  const exe = process.platform === 'win32' ? 'arm-none-eabi-gdb.exe' : 'arm-none-eabi-gdb';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, exe))) return dir;
  }
  return '';
}

async function resolveSvd(svdDir: string | undefined, candidates: string[]): Promise<string> {
  const dirs = [svdDir, process.env.STM32_SVD_DIR].filter(Boolean) as string[];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      for (const name of [candidate, candidate.toLowerCase()]) {
        const full = path.join(dir, name);
        if (existsSync(full)) return full;
      }
    }
  }
  return '';
}

export async function generateStm32VscodeSetup(request: Stm32GenerateRequest): Promise<Stm32SetupReport> {
  const projectRoot = path.resolve(request.projectRoot);
  const stat = await fs.stat(projectRoot).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${projectRoot}`);
  const warnings: string[] = [];
  const resolved: Record<string, string> = {};
  const targets: Stm32TargetReport[] = [];

  const openocdPath = request.openocdPath || await resolveOpenOcd();
  const scriptRoot = request.scriptRoot || await resolveScriptRoot();
  const gdbBinDir = await resolveArmGdb();
  Object.assign(resolved, { openocdPath, scriptRoot, gdbBinDir: gdbBinDir || '(PATH)' });
  if (openocdPath === 'openocd') warnings.push('OpenOCD executable not found in the repo artifacts; "openocd" will be taken from PATH');
  if (!gdbBinDir) warnings.push('arm-none-eabi-gdb not found (ARM_GDB_BIN, ARM_GCC_BIN or PATH); cortex-debug will look on PATH');
  if (request.stlinkSerial) resolved.stlinkSerial = request.stlinkSerial;

  let selections = request.selections;
  if (!selections?.length) {
    const imported = await importStm32Project(projectRoot);
    warnings.push(...imported.warnings);
    selections = imported.projects.map(p => ({ projectDir: p.dir }));
  }

  const files = new Map<string, GeneratedFile>();
  const launchConfigs: object[] = [];
  const tasks: object[] = [];
  const cfgDir = path.join(projectRoot, '.vscode', 'openocd');
  const renodeInputs: RenodeTargetInput[] = [];
  const buildInvocation = resolveBuildInvocation();
  for (const selection of selections) {
    let project: Stm32Project;
    try {
      // A .ioc in the imported root is shared with CubeIDE sub-projects (multi-core layouts).
      const rootIoc = (await projectMarkers(projectRoot)).ioc;
      project = await importOneStm32Project(path.resolve(selection.projectDir), rootIoc);
    } catch (error) {
      warnings.push(`${selection.projectDir}: import failed: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    warnings.push(...project.warnings);
    const slug = slugify(project.name) || 'stm32-target';
    const targetPath = project.mapping.targetCandidates.find(c => existsSync(path.join(scriptRoot, c))) ?? '';
    if (!targetPath) warnings.push(`${project.name}: no target cfg under ${scriptRoot} for ${project.device ?? 'the device'} (tried ${project.mapping.targetCandidates.join(', ') || 'nothing'})`);
    const config = project.buildConfigs.find(c => /debug/i.test(c.name)) ?? project.buildConfigs[0];
    const expectedElf = path.join(project.dir, config?.name ?? 'Debug', `${(config?.artifactName ?? project.name).replace(/\$\{ProjName\}/gi, project.name)}.${config?.artifactExtension || 'elf'}`);
    const elfAbs = selection.elfPath || project.debugElf || expectedElf;
    const imageAbs = selection.imagePath || elfAbs;
    const elfRel = toExpr(projectRoot, elfAbs);
    const spec: Stm32TargetSpec = {
      name: project.name, slug, device: project.device, targetPath, elfRel, imageRel: toExpr(projectRoot, imageAbs),
      build: { name: project.name, kind: 'stm32', projectDir: project.dir, config: config?.name }
    };
    const svdPath = await resolveSvd(request.svdDir, project.mapping.svdCandidates);
    if (!svdPath) warnings.push(`${project.name}: no SVD (${project.mapping.svdCandidates[0] ?? 'STM32xxx.svd'}); set STM32_SVD_DIR to ST's SVD folder for the peripheral view`);
    const options: Stm32SetupOptions = {
      openocdPath, scriptRoot, gdbBinDir, svdPath,
      stlinkSerial: request.stlinkSerial?.trim() || undefined,
      liveWatch: request.liveWatch, gdbPort: request.gdbPort, speedKHz: request.speedKHz,
      build: buildInvocation
    };
    const cfgPath = path.join(cfgDir, `${slug}-target.cfg`);
    files.set(cfgPath, { path: cfgPath, kind: 'openocd-cfg', content: stm32TargetConfigContent(spec, options) });
    launchConfigs.push(...stm32LaunchConfigurations(spec, options, cfgPath.split(path.sep).join('/')));
    tasks.push(stm32FlashTask(spec, options, cfgPath.split(path.sep).join('/')));
    tasks.push(...stm32DebugPreparation(spec, options).tasks);
    const artifactsFound = existsSync(elfAbs);
    if (!artifactsFound) warnings.push(`${project.name}: ${path.relative(projectRoot, elfAbs) || elfAbs} is not built yet`);
    renodeInputs.push({
      name: project.name, slug, device: project.device, family: 'cortex-m',
      elfAbs: artifactsFound ? elfAbs : undefined, elfRel,
      gdbBinDir, gdbExeName: 'arm-none-eabi-gdb', svdPath: svdPath || undefined
    });
    targets.push({
      name: project.name, device: project.device, family: 'arm', buildConfig: config?.name,
      interfacePath: 'interface/stlink.cfg', targetPath: targetPath || undefined,
      elfRel, hexRel: spec.imageRel, artifactsFound
    });
  }
  if (!targets.length) return { files: [], warnings: [...warnings, 'no STM32 projects; nothing generated'], resolved, targets };
  if (!request.stlinkSerial) warnings.push('no ST-LINK serial set: OpenOCD takes the first ST-LINK; with several probes set STLINK_SERIAL (Settings field or env)');

  // Optional embeddyn Renode sessions (no board needed): .resc + cortex-debug attach config + "Renode: …" task
  const renodeBins: { path: string; bytes: Uint8Array }[] = [];
  if (request.renode) {
    const renode = await resolveRenode();
    resolved.renodeExe = renode.exe;
    const prepared = await prepareRenodeSpecs(renodeInputs, renode, (request.gdbPort ?? 3333) + 1);
    warnings.push(...prepared.warnings);
    if (prepared.matched > 0) {
      const renodeSet = buildRenodeFileSet({
        projectRoot,
        specs: prepared.specs,
        options: { renodeExe: renode.exe, renodeRoot: renode.root, repoRoot: renode.repoRoot }
      });
      warnings.push(...renodeSet.warnings);
      for (const file of renodeSet.files) files.set(file.path, file);
      launchConfigs.push(...renodeSet.launchConfigs);
      tasks.push(...renodeSet.tasks);
      renodeBins.push(...renodeSet.bins);
    }
  }

  const launchPath = path.join(projectRoot, '.vscode', 'launch.json');
  const tasksPath = path.join(projectRoot, '.vscode', 'tasks.json');
  const launchMerge = mergeLaunchJson(await readIfExists(launchPath) ?? '', launchConfigs);
  if (launchMerge.parseError) warnings.push(launchMerge.parseError);
  else files.set(launchPath, { path: launchPath, kind: 'launch', content: launchMerge.text });
  const tasksMerge = mergeTasksJson(await readIfExists(tasksPath) ?? '', tasks);
  if (tasksMerge.parseError) warnings.push(tasksMerge.parseError);
  else files.set(tasksPath, { path: tasksPath, kind: 'tasks', content: tasksMerge.text });

  const write = request.write !== false;
  const report: Stm32SetupReport = { files: [], warnings, resolved, targets };
  for (const file of files.values()) {
    const entry: VscodeFileReport = {
      path: file.path, kind: file.kind, action: write ? 'written' : 'preview',
      bytes: Buffer.byteLength(file.content, 'utf8'), content: write ? undefined : file.content
    };
    if (write) {
      try {
        await fs.mkdir(path.dirname(file.path), { recursive: true });
        await fs.writeFile(file.path, file.content, 'utf8');
        entry.action = file.kind === 'openocd-cfg' || file.kind === 'script' ? 'written' : 'merged';
      } catch (error) {
        entry.action = 'unchanged';
        warnings.push(`failed to write ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    report.files.push(entry);
  }
  for (const bin of renodeBins) {
    if (write) {
      try {
        await fs.mkdir(path.dirname(bin.path), { recursive: true });
        await fs.writeFile(bin.path, bin.bytes);
      } catch (error) {
        warnings.push(`failed to write ${bin.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    report.files.push({ path: bin.path, kind: 'script', action: write ? 'written' : 'preview', bytes: bin.bytes.byteLength });
  }
  return report;
}
