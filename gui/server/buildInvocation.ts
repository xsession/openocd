// How a generated VS Code task starts server/buildCli.ts on this computer (shared/buildTask.ts).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildInvocation } from '../shared/buildTask';

const slash = (p: string) => p.split(path.sep).join('/');

export function resolveBuildInvocation(): BuildInvocation | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // node, or the Electron binary acting as node
  const node = process.execPath;
  const env = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;
  const bundled = path.join(here, 'build.mjs');                  // dist-electron/server.mjs → dist-electron/build.mjs
  if (existsSync(bundled)) return { command: slash(node), args: [slash(bundled)], ...(env ? { env } : {}) };
  const root = path.basename(here) === 'server' ? path.dirname(here) : here;
  const source = path.join(root, 'server', 'buildCli.ts');      // a checkout run with tsx
  const tsx = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  if (existsSync(source) && existsSync(tsx)) return { command: slash(tsx), args: [slash(source)] };
  return undefined;
}
