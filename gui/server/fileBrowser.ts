import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DirListing, DirListingRequest } from '../shared/protocol';

/** Entries listed per folder; the rest are only counted. */
export const LISTING_LIMIT = 5000;

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** Filesystem roots: drive letters on Windows, `/` elsewhere. */
export function filesystemRoots(): string[] {
  if (process.platform !== 'win32') return ['/'];
  const roots: string[] = [];
  for (let code = 65; code <= 90; code += 1) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (existsSync(drive)) roots.push(drive);
  }
  return roots;
}

/**
 * One folder for the Browse buttons beside path fields. `path` may name a file: its folder is listed and the file is
 * `selected`. A missing folder lists its nearest existing parent and says so in `error`. `kind: 'dir'` lists folders
 * only; `extensions` keeps files with those endings (folders always show). Dot-files are hidden unless `hidden`.
 * A relative path is taken from `base` (the working directory OpenOCD is started in), else from the home folder.
 */
export function listDirectory({ path = '', kind = 'file', extensions = [], hidden = false, base = '' }: DirListingRequest = {}): DirListing {
  const home = homedir();
  const from = base && isDirectory(base) ? resolve(base) : home;
  let target = String(path || '').trim();
  if (target.startsWith('~')) target = join(home, target.slice(1));
  target = target ? resolve(isAbsolute(target) ? target : join(from, target)) : from;
  let selected = '';
  let error = '';
  if (existsSync(target) && !isDirectory(target)) {
    selected = target.slice(dirname(target).length).replace(/^[/\\]/u, '');
    target = dirname(target);
  }
  if (!isDirectory(target) && isDirectory(dirname(target)) && /\.[^./\\]+$/u.test(target)) {
    target = dirname(target);                     // a file that does not exist yet, in a folder that does
  }
  if (!isDirectory(target)) {
    error = `No folder ${target}`;
    let parent = dirname(target);
    while (!isDirectory(parent) && dirname(parent) !== parent) parent = dirname(parent);
    target = isDirectory(parent) ? parent : home;
  }
  const endings = extensions.map(ending => String(ending).trim().toLowerCase()).filter(Boolean)
    .map(ending => (ending.startsWith('.') ? ending : `.${ending}`));
  const entries: DirListing['entries'] = [];
  let more = 0;
  try {
    for (const item of readdirSync(target, { withFileTypes: true })) {
      if (!hidden && item.name.startsWith('.')) continue;
      const full = join(target, item.name);
      const folder = item.isDirectory() || (item.isSymbolicLink() && isDirectory(full));
      if (!folder && (kind === 'dir' || (endings.length && !endings.some(ending => item.name.toLowerCase().endsWith(ending))))) continue;
      if (entries.length >= LISTING_LIMIT) { more += 1; continue; }
      let size = 0;
      if (!folder) { try { size = statSync(full).size; } catch { /* unreadable: size unknown */ } }
      entries.push({ name: item.name, dir: folder, size });
    }
  } catch (problem) {
    error = `${target}: ${problem instanceof Error ? problem.message : String(problem)}`;
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.dir ? -1 : 1));
  const parent = dirname(target);
  return { path: target, parent: parent === target ? '' : parent, home, sep: process.platform === 'win32' ? '\\' : '/', roots: filesystemRoots(), entries, more, selected, error };
}
