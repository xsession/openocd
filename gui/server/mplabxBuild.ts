// Runs the build shared/mplabxBuild.ts plans for an MPLAB X XC16 project: finds xc16-gcc, then compiles, links
// and writes the HEX the way MPLAB X's debug build does, into dist/<conf>/debug/<name>.X.debug.elf/.hex.

import { spawn } from 'node:child_process';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planMplabxBuild, type MplabxBuildPlan } from '../shared/mplabxBuild';

export interface MplabxBuildResult {
  ok: boolean;
  config: string;
  outFile?: string;
  log: string;
  error?: string;
}

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);
const hasXc16 = (dir: string) => existsSync(path.join(dir, exe('xc16-gcc')));

function children(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name)); } catch { return []; }
}

/** xc16-gcc folders, best first: XC16_BIN / XC16_PATH / XC16 (bin or install folder), PATH, the usual installs (newest version first). */
export function xc16Bins(): string[] {
  const found: string[] = [];
  for (const name of ['XC16_BIN', 'XC16_PATH', 'XC16', 'XC16_HOME']) {
    const value = process.env[name];
    if (!value) continue;
    for (const dir of [value, path.join(value, 'bin')]) if (hasXc16(dir)) found.push(dir);
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir && hasXc16(dir)) found.push(dir);
  const roots = process.platform === 'win32'
    ? ['C:\\Program Files\\Microchip\\xc16', 'C:\\Program Files (x86)\\Microchip\\xc16']
    : ['/opt/microchip/xc16', '/Applications/microchip/xc16', path.join(os.homedir(), 'microchip', 'xc16')];
  const versions = roots.flatMap(children).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  found.push(...versions.map(v => path.join(v, 'bin')).filter(hasXc16));
  return [...new Set(found.map(dir => path.resolve(dir)))];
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

/** XC16 Free mode prints a licence-manager line on every call; it says nothing about the build. */
const tidy = (output: string) => output.replace(/\r/g, '').split('\n').filter(line => !/XCLM: Failed to elevate privilege|^\s*$/.test(line)).join('\n');

export async function planMplabxForProject(projectDir: string, config?: string): Promise<MplabxBuildPlan> {
  const configurationsXml = await fs.readFile(path.join(projectDir, 'nbproject', 'configurations.xml'), 'utf8').catch(() => '');
  if (!configurationsXml) {
    return { ok: false, config: config ?? 'default', cwd: projectDir, outFile: '', hexFile: '', compile: [], warnings: [], error: 'no nbproject/configurations.xml in the .X folder' };
  }
  return planMplabxBuild({ projectDir: projectDir.split(path.sep).join('/'), configurationsXml, xc16Bin: (xc16Bins()[0] ?? '').split(path.sep).join('/'), config, exe });
}

/** Build an MPLAB X XC16 project (debug image); `onLine` gets the log as it is written. */
export async function buildMplabxProject(projectDir: string, config?: string, onLine?: (text: string) => void): Promise<MplabxBuildResult> {
  let log = '';
  const say = (text: string) => { log += text; onLine?.(text); };
  const plan = await planMplabxForProject(projectDir, config);
  if (!plan.ok) { say(`cannot build: ${plan.error}\n`); return { ok: false, config: plan.config, log, error: plan.error }; }
  for (const warning of plan.warnings) say(`warning: ${warning}\n`);
  say(`compiler ${plan.compile[0].args[0]}\nconfiguration ${plan.config} (debug image) -> ${path.dirname(plan.outFile)}\n`);
  const started = Date.now();
  await fs.mkdir(path.dirname(plan.outFile), { recursive: true });
  for (const step of plan.compile) {
    const obj = step.args[step.args.indexOf('-o') + 1];
    await fs.mkdir(path.dirname(path.resolve(plan.cwd, obj)), { recursive: true });
  }
  const queue = [...plan.compile];
  let failed: string | undefined;
  const worker = async () => {
    for (let step = queue.shift(); step && !failed; step = queue.shift()) {
      const result = await run(step.args, plan.cwd);
      say(`${step.label}\n`);
      const output = tidy(result.output);
      if (output) say(`${output}\n`);
      if (result.code !== 0) failed ??= `${step.label} failed (exit ${result.code})`;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, Math.max(1, os.cpus().length - 1)) }, worker));
  if (failed) { say(`${failed}\n`); return { ok: false, config: plan.config, log, error: failed }; }
  for (const step of [plan.link!, plan.hex!]) {
    say(`${step.label}\n`);
    const result = await run(step.args, plan.cwd);
    const output = tidy(result.output);
    if (output) say(`${output}\n`);
    if (result.code !== 0) {
      const error = `${step.label} failed (exit ${result.code})`;
      say(`${error}\n`);
      return { ok: false, config: plan.config, log, error };
    }
  }
  say(`built ${plan.outFile} in ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
  return { ok: true, config: plan.config, outFile: plan.outFile, log };
}
