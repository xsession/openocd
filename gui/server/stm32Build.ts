// Runs the build shared/stm32Build.ts plans for an STM32CubeIDE project: finds arm-none-eabi-gcc, then compiles
// and links like CubeIDE's managed build, into <project>/<configuration>/<name>.elf.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCubeIdeConfigs, planStm32Build, stm32CoreFlags, type Stm32BuildPlan } from '../shared/stm32Build';

export interface Stm32BuildResult {
  ok: boolean;
  config: string;
  outFile?: string;
  log: string;
  error?: string;
}

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);
const hasGcc = (dir: string) => existsSync(path.join(dir, exe('arm-none-eabi-gcc')));

function children(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name)); } catch { return []; }
}

/**
 * Bin folders of Arm GNU toolchains, best first: ARM_GCC_PATH / ARM_GCC_BIN (embeddyn's names), PATH, the toolchain
 * STM32CubeIDE bundles (its plugins folder, the gnu-tools-for-stm32 plugin, tools/bin), xPack and Arm installs.
 * '' when none.
 */
export function armGccBins(): string[] {
  const found: string[] = [];
  for (const name of ['ARM_GCC_PATH', 'ARM_GCC_BIN', 'ARM_TOOLCHAIN_BIN']) {
    const value = process.env[name];
    if (!value) continue;
    for (const dir of [value, path.join(value, 'bin')]) if (hasGcc(dir)) found.push(dir);
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir && hasGcc(dir)) found.push(dir);
  const roots = process.platform === 'win32'
    ? ['C:\\ST', 'C:\\Program Files (x86)\\Arm GNU Toolchain arm-none-eabi', 'C:\\Program Files\\Arm GNU Toolchain arm-none-eabi', path.join(os.homedir(), 'AppData', 'Roaming', 'xPacks')]
    : ['/opt/st', '/opt', path.join(os.homedir(), 'st'), path.join(os.homedir(), '.local', 'xPacks'), '/Applications'];
  const candidates: string[] = [];
  for (const root of roots) {
    for (const dir of children(root)) {
      if (/stm32cubeide/i.test(dir)) {
        // <install>/plugins/com.st.stm32cube.ide.mcu.externaltools.gnu-tools-for-stm32.*/tools/bin (also inside .app bundles)
        for (const plugins of [path.join(dir, 'plugins'), path.join(dir, 'STM32CubeIDE.app', 'Contents', 'Eclipse', 'plugins'), path.join(dir, 'Contents', 'Eclipse', 'plugins')]) {
          for (const plugin of children(plugins).filter(p => /gnu-tools-for-stm32/i.test(p))) candidates.push(path.join(plugin, 'tools', 'bin'));
        }
      }
      if (/arm-none-eabi|arm-gnu-toolchain|gcc-arm/i.test(dir)) {
        candidates.push(path.join(dir, 'bin'));
        for (const version of children(dir)) candidates.push(path.join(version, 'bin'));
      }
    }
  }
  found.push(...candidates.sort().reverse().filter(hasGcc));
  return [...new Set(found.map(dir => path.resolve(dir)))];
}

/** gcc finds this file for these flags (an absolute path back means it has it; a bare name, that it does not). */
function gccHas(bin: string, flags: string[], file: string): boolean {
  try {
    const out = execFileSync(path.join(bin, exe('arm-none-eabi-gcc')), [...flags, `-print-file-name=${file}`], { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim();
    return out !== file && existsSync(out);
  } catch { return false; }
}

/**
 * The first toolchain that has a C library for the core (`-mcpu`/FPU flags): a gcc without newlib, or with
 * newlib for other cores only (a trimmed xPack), cannot link. `nano` says whether it has newlib-nano.
 */
export function findArmGccFor(core: string[]): { bin: string; nano: boolean; skipped: string[] } {
  const skipped: string[] = [];
  for (const bin of armGccBins()) {
    if (gccHas(bin, core, 'libc.a')) return { bin, nano: gccHas(bin, core, 'nano.specs') && gccHas(bin, core, 'libc_nano.a'), skipped };
    skipped.push(bin);
  }
  return { bin: '', nano: false, skipped };
}

async function listFiles(dir: string, base = dir, depth = 0): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (depth < 6 && !entry.name.startsWith('.') && entry.name !== 'node_modules') out.push(...await listFiles(full, base, depth + 1)); }
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function run(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise(resolve => {
    const child = spawn(args[0], args.slice(1), { cwd, windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', error => resolve({ code: -1, output: `${output}${error.message}\n` }));
    child.on('close', code => resolve({ code: code ?? -1, output }));
  });
}

export async function planStm32ForProject(projectDir: string, config?: string): Promise<Stm32BuildPlan> {
  const [projectXml, cprojectXml] = await Promise.all([
    fs.readFile(path.join(projectDir, '.project'), 'utf8').catch(() => ''),
    fs.readFile(path.join(projectDir, '.cproject'), 'utf8').catch(() => '')
  ]);
  if (!cprojectXml) return { ok: false, config: config ?? '', outDir: '', outFile: '', compile: [], warnings: [], error: 'no .cproject in the project folder (an STM32CubeIDE project is needed; CubeMX can generate one)' };
  const configs = parseCubeIdeConfigs(cprojectXml);
  const chosen = configs.find(c => c.name === (config ?? 'Debug')) ?? configs[0];
  const chain = chosen?.tools.find(t => t.kind === 'toolchain')?.values ?? {};
  const core = chosen?.mcu ? stm32CoreFlags(chosen.mcu, chain.fpu, chain.floatabi) : [];
  const gcc = findArmGccFor(core);
  const plan = planStm32Build({ projectDir, projectXml, cprojectXml, files: await listFiles(projectDir), gccBin: gcc.bin, config, exe, nano: gcc.nano });
  if (gcc.skipped.length) {
    const note = `arm-none-eabi-gcc in ${gcc.skipped.join(', ')} has no C library for ${core.join(' ')} (newlib not installed for this core); ${gcc.bin ? `used ${gcc.bin}` : 'install a full Arm GNU toolchain or set ARM_GCC_PATH'}`;
    if (plan.ok) plan.warnings.push(note); else if (!gcc.bin) plan.error = note; else plan.error = `${plan.error}; ${note}`;
  }
  return plan;
}

/** Build an STM32CubeIDE project; `onLine` gets the log as it is written. Up to 4 compiles run at a time. */
export async function buildStm32Project(projectDir: string, config?: string, onLine?: (text: string) => void): Promise<Stm32BuildResult> {
  let log = '';
  const say = (text: string) => { log += text; onLine?.(text); };
  const plan = await planStm32ForProject(projectDir, config);
  if (!plan.ok) { say(`cannot build: ${plan.error}\n`); return { ok: false, config: plan.config, log, error: plan.error }; }
  for (const warning of plan.warnings) say(`warning: ${warning}\n`);
  await fs.mkdir(path.join(plan.outDir, 'obj'), { recursive: true });
  say(`compiler ${plan.compile[0].args[0]}\nconfiguration ${plan.config} -> ${plan.outDir}\n`);
  const started = Date.now();
  const queue = [...plan.compile];
  let failed: string | undefined;
  const worker = async () => {
    for (let step = queue.shift(); step && !failed; step = queue.shift()) {
      const result = await run(step.args, plan.outDir);
      say(`${step.label}\n`);
      if (result.output.trim()) say(result.output.replace(/\r/g, '').replace(/\n?$/, '\n'));
      if (result.code !== 0) failed ??= `${step.label} failed (exit ${result.code})`;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, Math.max(1, os.cpus().length - 1)) }, worker));
  if (failed) { say(`${failed}\n`); return { ok: false, config: plan.config, log, error: failed }; }
  for (const step of [plan.link!, plan.size!]) {
    say(`${step.label}\n`);
    const result = await run(step.args, plan.outDir);
    if (result.output.trim()) say(result.output.replace(/\r/g, '').replace(/\n?$/, '\n'));
    if (result.code !== 0 && step === plan.link) {
      const error = `${step.label} failed (exit ${result.code})`;
      say(`${error}\n`);
      return { ok: false, config: plan.config, log, error };
    }
  }
  say(`built ${plan.outFile} in ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
  return { ok: true, config: plan.config, outFile: plan.outFile, log };
}
