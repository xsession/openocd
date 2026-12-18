// Ask each detected probe which chip is connected to it (read-only; see shared/identify.ts for what is read).
// One short OpenOCD run per probe, one after the other: probes of one kind are told apart by `adapter serial`.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DetectedAdapter } from '../shared/protocol';
import {
  hlaScript, identifyChip, jtagScript, needsHla, parseIdentOutput, probePlan, swdScript, type ChipIdentity
} from '../shared/identify';

function runOpenOcd(executable: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise(resolve => {
    let output = '';
    let child;
    try {
      child = spawn(executable, args, { windowsHide: true, shell: false });
    } catch (error) {
      resolve(`Error: cannot start ${executable}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const timer = setTimeout(() => { output += '\nError: no answer within the time limit; stopped'; child.kill(); }, timeoutMs);
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('error', error => { output += `\nError: cannot start ${executable}: ${error.message}`; });
    child.on('close', () => { clearTimeout(timer); resolve(output); });
  });
}

export interface IdentifyOptions {
  executable: string;
  scriptRoot: string;
  /** Target configurations of the catalog (relative to target/), to suggest only ones that exist. */
  catalogTargets?: string[];
  timeoutMs?: number;
}

export async function identifyAdapter(adapter: DetectedAdapter, options: IdentifyOptions): Promise<ChipIdentity> {
  const plan = probePlan(adapter);
  const base = { adapterId: adapter.id, interfaceCfg: plan.interfaceCfg, serial: adapter.serial };
  if (plan.kind === 'unsupported') {
    return { ...base, ok: false, summary: 'not identified', targets: [], notes: [plan.reason ?? ''], log: '' };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'openocd-identify-'));
  const scriptFile = path.join(dir, 'identify.cfg');
  try {
    const attempt = async (script: string) => {
      await fs.writeFile(scriptFile, script, 'utf8');
      return runOpenOcd(options.executable, ['-s', options.scriptRoot, '-f', scriptFile.replace(/\\/g, '/')], options.timeoutMs ?? 20000);
    };
    const cfg = plan.interfaceCfg!;
    let log = await attempt(plan.kind === 'swd' ? swdScript(cfg, adapter.serial) : jtagScript(cfg, adapter.serial, adapter.product));
    if (plan.kind === 'swd' && needsHla(log)) log += `\n--- retry over HLA ---\n${await attempt(hlaScript(cfg, adapter.serial))}`;
    const parsed = parseIdentOutput(log);
    const chip = identifyChip(parsed, options.catalogTargets);
    if (!chip.ok && /LIBUSB_ERROR_BUSY|LIBUSB_ERROR_ACCESS|resource busy|in use by|access denied/i.test(log)) {
      chip.notes.push('The probe is busy: another OpenOCD (or a debugger) has it open. Stop that one and scan again.');
    }
    return { ...base, ...chip, log };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function identifyAdapters(adapters: DetectedAdapter[], options: IdentifyOptions): Promise<ChipIdentity[]> {
  const results: ChipIdentity[] = [];
  for (const adapter of adapters) results.push(await identifyAdapter(adapter, options));
  return results;
}
