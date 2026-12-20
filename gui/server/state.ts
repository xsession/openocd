// Small settings the GUI keeps between runs (the last imported project folder, ...). The page's own storage does
// not survive a restart: the Lab starts the GUI on a new port each time, and browser storage is per origin.
// File: $OPENOCD_GUI_STATE, else <config dir>/openocd-studio/state.json (%APPDATA% on Windows, $XDG_CONFIG_HOME or ~/.config).

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function stateFile(): string {
  if (process.env.OPENOCD_GUI_STATE) return path.resolve(process.env.OPENOCD_GUI_STATE);
  const base = process.platform === 'win32'
    ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'openocd-studio', 'state.json');
}

export async function readState(): Promise<Record<string, unknown>> {
  try { return JSON.parse(await fs.readFile(stateFile(), 'utf8')) as Record<string, unknown>; } catch { return {}; }
}

let writing: Promise<unknown> = Promise.resolve();

/** Set one key (undefined removes it) and write the file; writes run one after another, so two keys set at once both stay. */
export function writeState(key: string, value: unknown): Promise<Record<string, unknown>> {
  const next = writing.then(() => writeStateNow(key, value));
  writing = next.catch(() => undefined);
  return next;
}

async function writeStateNow(key: string, value: unknown): Promise<Record<string, unknown>> {
  const state = await readState();
  if (value === undefined) delete state[key]; else state[key] = value;
  await fs.mkdir(path.dirname(stateFile()), { recursive: true });
  await fs.writeFile(stateFile(), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}
