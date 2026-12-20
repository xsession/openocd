// Runs the build shared/ccsBuild.ts plans for a CCS project: finds the TI C2000 compiler, then compiles and
// links like CCS's managed build, into <project>/<configuration>/.

import { spawn } from 'node:child_process';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planCcsBuild, parseCcsBuildSettings, type CcsBuildPlan } from '../shared/ccsBuild';

export interface CcsBuildResult {
  ok: boolean;
  config: string;
  outFile?: string;
  log: string;
  error?: string;
}

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/** Folders that may hold ti-cgt-c2000_* compilers: env, CCS installs (classic and Theia), ~/ti, /opt/ti, C:\ti. */
export function c2000CgtCandidates(): string[] {
  const direct = [process.env.C2000_CGT, process.env.TI_CGT_C2000].filter(Boolean) as string[];
  const parents = new Set<string>();
  const tiRoots = [process.env.CCS_INSTALL_DIR, process.env.TI_CGT_INSTALL_DIR, path.join(os.homedir(), 'ti'), '/opt/ti', 'C:\\ti']
    .filter(Boolean) as string[];
  for (const tiRoot of tiRoots) {
    parents.add(tiRoot);
    let entries;
    try { entries = readdirSync(tiRoot, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      for (const sub of [path.join(tiRoot, entry.name), path.join(tiRoot, entry.name, 'ccs', 'tools', 'compiler'), path.join(tiRoot, entry.name, 'tools', 'compiler')]) parents.add(sub);
    }
  }
  const found = [...direct];
  for (const parent of parents) {
    let entries;
    try { entries = readdirSync(parent, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory() && /^ti-cgt-c2000/i.test(entry.name)) found.push(path.join(parent, entry.name));
    }
  }
  // only compilers that run here (a Windows CCS copied to a Linux disk has cl2000.exe only)
  return [...new Set(found)].filter(root => existsSync(path.join(root, 'bin', exe('cl2000'))));
}

/** The compiler for a project: same major.minor as `version` when there is one, else the newest. */
export function findC2000Cgt(version?: string): string {
  const roots = c2000CgtCandidates();
  const numbers = (root: string) => (/(\d+)\.(\d+)\.(\d+)/.exec(path.basename(root)) ?? []).slice(1).map(Number);
  const wanted = /^(\d+)\.(\d+)/.exec(version ?? '');
  const sorted = roots.sort((a, b) => { const x = numbers(a), y = numbers(b); for (let i = 0; i < 3; i++) if ((y[i] ?? 0) !== (x[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0); return 0; });
  const fromEnv = [process.env.C2000_CGT, process.env.TI_CGT_C2000].filter(Boolean).map(p => path.resolve(p!)).find(p => sorted.includes(p));
  if (fromEnv) return fromEnv;
  return (wanted && sorted.find(root => { const [a, b] = numbers(root); return a === Number(wanted[1]) && b === Number(wanted[2]); })) || sorted[0] || '';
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

export async function planForProject(projectDir: string, config?: string): Promise<CcsBuildPlan> {
  const [projectXml, cprojectXml] = await Promise.all([
    fs.readFile(path.join(projectDir, '.project'), 'utf8').catch(() => ''),
    fs.readFile(path.join(projectDir, '.cproject'), 'utf8').catch(() => '')
  ]);
  if (!cprojectXml) return { ok: false, config: config ?? '', outDir: '', outFile: '', compile: [], warnings: [], error: 'no .cproject in the project folder' };
  const settings = parseCcsBuildSettings(cprojectXml, config);
  const cgtRoot = settings && (!settings.toolchain || /c2000/i.test(settings.toolchain)) ? findC2000Cgt(settings.compilerVersion) : '';
  const extra: Record<string, string> = {};
  for (const name of ['COM_TI_C2000WARE_INSTALL_DIR', 'C2000WARE_ROOT', 'COM_TI_C2000WARE_SOFTWARE_PACKAGE_INSTALL_DIR']) if (process.env[name]) extra[name] = process.env[name]!;
  return planCcsBuild({ projectDir, projectXml, cprojectXml, files: await listFiles(projectDir), cgtRoot, config, extra });
}

/** Build a project; `onLine` gets the log as it is written. */
export async function buildCcsProject(projectDir: string, config?: string, onLine?: (text: string) => void): Promise<CcsBuildResult> {
  let log = '';
  const say = (text: string) => { log += text; onLine?.(text); };
  const plan = await planForProject(projectDir, config);
  if (!plan.ok) { say(`cannot build: ${plan.error}\n`); return { ok: false, config: plan.config, log, error: plan.error }; }
  for (const warning of plan.warnings) say(`warning: ${warning}\n`);
  await fs.mkdir(plan.outDir, { recursive: true });
  say(`compiler ${plan.compile[0].args[0]}\nconfiguration ${plan.config} -> ${plan.outDir}\n`);
  const started = Date.now();
  for (const step of [...plan.compile, plan.link!]) {
    say(`${step.label}\n`);
    const result = await run(step.args, plan.outDir);
    if (result.output.trim()) say(result.output.replace(/\r/g, '').replace(/\n?$/, '\n'));
    if (result.code !== 0) {
      const error = `${step.label} failed (exit ${result.code})`;
      say(`${error}\n`);
      return { ok: false, config: plan.config, log, error };
    }
  }
  say(`built ${plan.outFile} in ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
  return { ok: true, config: plan.config, outFile: plan.outFile, log };
}
