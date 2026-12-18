// "Open in VS Code" readiness: our cortex-debug fork and the four extensions it
// depends on (extensionDependencies), their local sources and builds (.vsix),
// and what the VS Code about to be opened has installed. Pure helpers here;
// server/vscodeExtensions.ts does the file system, `code` and vsce work.

export interface ForkExtension {
  /** Folder under the openocd repository's externals/. */
  folder: string;
  /** Extension id the fork publishes, publisher.name. */
  id: string;
  /** Upstream ids of the same extension (installed side by side, never ours). */
  upstream: string[];
}

/** Install order: the dependencies first, cortex-debug last. */
export const FORK_EXTENSIONS: ForkExtension[] = [
  { folder: 'debug-tracker-vscode', id: 'xsession.debug-tracker-vscode', upstream: ['mcu-debug.debug-tracker-vscode'] },
  { folder: 'memview', id: 'xsession.memory-view', upstream: ['mcu-debug.memory-view'] },
  { folder: 'rtos-views', id: 'xsession.rtos-views', upstream: ['mcu-debug.rtos-views'] },
  { folder: 'peripheral-viewer', id: 'xsession.peripheral-viewer', upstream: ['mcu-debug.peripheral-viewer', 'eclipse-cdt.peripheral-inspector'] },
  { folder: 'cortex-debug', id: 'xsession.cortex-debug', upstream: ['marus25.cortex-debug'] }
];

export interface InstalledExtension {
  /** publisher.name, lower case. */
  id: string;
  version: string;
  /** Folder in the extensions dir, when known. */
  dir?: string;
}

/** `code --list-extensions --show-versions` lines: publisher.name@1.2.3. */
export function parseListExtensions(text: string): InstalledExtension[] {
  const out: InstalledExtension[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([\w-]+\.[\w.-]+?)@(\S+)\s*$/.exec(line);
    if (m) out.push({ id: m[1].toLowerCase(), version: m[2] });
  }
  return out;
}

/**
 * Compare semver-like versions: 1.13.0-pre11 < 1.13.0-pre12 < 1.13.0; numeric parts compare as numbers.
 * Returns <0, 0 or >0.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, ...pre] = v.trim().replace(/^v/i, '').split('+')[0].split('-');
    return { core: core.split('.').map(n => parseInt(n, 10) || 0), pre: pre.join('-') };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;          // a release is newer than its pre-releases
  if (!y.pre) return -1;
  const tokens = (s: string) => s.split(/(\d+)/).filter(Boolean);
  const tx = tokens(x.pre);
  const ty = tokens(y.pre);
  for (let i = 0; i < Math.max(tx.length, ty.length); i++) {
    if (tx[i] === undefined) return -1;
    if (ty[i] === undefined) return 1;
    const nx = /^\d+$/.test(tx[i]) ? Number(tx[i]) : NaN;
    const ny = /^\d+$/.test(ty[i]) ? Number(ty[i]) : NaN;
    const d = !Number.isNaN(nx) && !Number.isNaN(ny) ? nx - ny : tx[i].localeCompare(ty[i]);
    if (d) return d;
  }
  return 0;
}

/** Name of a local build: xsession.cortex-debug-1.13.0-pre11-<commit7>.vsix (commit also in the .json sidecar). */
export function vsixFileName(id: string, version: string, commit?: string): string {
  return `${id}-${version}${commit ? `-${commit.slice(0, 7)}` : ''}.vsix`;
}

/** Parse our vsix names and vsce's default `<name>-<version>.vsix`. */
export function parseVsixFileName(file: string): { id?: string; name: string; version: string; commit?: string } | undefined {
  const base = file.split(/[\\/]/).pop() ?? file;
  const ours = /^([\w-]+\.[\w-]+?)-(\d+\.\d+\.\d+(?:-[\w.]+?)?)(?:-([0-9a-f]{7,40}))?\.vsix$/i.exec(base);
  if (ours) return { id: ours[1].toLowerCase(), name: ours[1].split('.').slice(1).join('.'), version: ours[2], commit: ours[3] };
  const plain = /^([\w-]+?)-(\d+\.\d+\.\d+(?:-[\w.]+)?)\.vsix$/i.exec(base);
  if (plain) return { name: plain[1], version: plain[2] };
  return undefined;
}

export interface LocalBuild {
  file: string;
  version: string;
  commit?: string;
  mtimeMs: number;
}

/** What one extension looks like: its source, its newest local build, and what is installed. */
export interface ExtensionStatus {
  id: string;
  folder: string;
  /** Source folder, '' when the submodule is not checked out. */
  sourceDir: string;
  sourceVersion?: string;
  sourceCommit?: string;
  extensionDependencies: string[];
  build?: LocalBuild;
  /** The build is older than the checked-out source (version or commit). */
  buildStale: boolean;
  installed?: InstalledExtension & { commit?: string };
  /** Upstream ids installed in the same VS Code (marus25.cortex-debug, mcu-debug.*). */
  upstreamInstalled: InstalledExtension[];
  state: ExtensionState;
  /** What can be done offline to (re)build: missing pieces are listed. */
  buildMissing: string[];
  buildCommand: string;
  message: string;
}

export type ExtensionState =
  | 'missing'          // not installed
  | 'older'            // installed version older than the local build (or source)
  | 'other-build'      // same version, different commit than the local build
  | 'same'             // installed = local build
  | 'newer-installed'  // installed newer than anything local
  | 'no-local-build';  // installed, nothing local to compare with

export function classifyExtension(input: {
  id: string;
  sourceVersion?: string;
  sourceCommit?: string;
  build?: LocalBuild;
  installed?: InstalledExtension & { commit?: string };
}): { state: ExtensionState; message: string } {
  const { installed, build } = input;
  const reference = build ? { version: build.version, commit: build.commit } : input.sourceVersion ? { version: input.sourceVersion, commit: input.sourceCommit } : undefined;
  if (!installed) return { state: 'missing', message: `${input.id} is not installed` };
  if (!reference) return { state: 'no-local-build', message: `${input.id} ${installed.version} installed; no local source or build to compare with` };
  const d = compareVersions(installed.version, reference.version);
  const what = `${reference.version}${reference.commit ? ` (${reference.commit.slice(0, 7)})` : ''}`;
  if (d < 0) return { state: 'older', message: `${input.id} ${installed.version} installed, local ${build ? 'build' : 'source'} is ${what}` };
  if (d > 0) return { state: 'newer-installed', message: `${input.id} ${installed.version} installed is newer than the local ${what}` };
  if (build && installed.commit && build.commit && installed.commit.slice(0, 7) !== build.commit.slice(0, 7)) {
    return { state: 'other-build', message: `${input.id} ${installed.version} installed from commit ${installed.commit.slice(0, 7)}, local build is ${build.commit.slice(0, 7)}` };
  }
  return { state: 'same', message: `${input.id} ${installed.version} installed${installed.commit ? ` (${installed.commit.slice(0, 7)})` : ''}, same as the local ${build ? 'build' : 'source'}` };
}

/** States that the automatic install fixes (when a local build exists or can be made). */
export function needsInstall(state: ExtensionState): boolean {
  return state === 'missing' || state === 'older' || state === 'other-build';
}

export interface VscodeStatus {
  /** The `code` command, '' when not found. */
  code: string;
  codeVersion?: string;
  /** Extra arguments every `code` call gets (OPENOCD_STUDIO_VSCODE_ARGS ...). */
  args: string[];
  extensionsDir: string;
  /** True when a separate --extensions-dir/--user-data-dir is in use (tests, sandboxes). */
  isolated: boolean;
  vsce?: string;
  vsixDir: string;
  extensions: ExtensionStatus[];
  /** All five installed as ours and not older than the local builds. */
  ready: boolean;
  /** Any extension the automatic install would replace or add. */
  needsInstall: boolean;
  /** Any build that can run offline right now. */
  canInstall: boolean;
  autoInstallDefault: boolean;
  notes: string[];
}

export interface VscodeOpenResult {
  commandLine: string;
  status: VscodeStatus;
  installed: Array<{ id: string; from?: string; to: string }>;
  log: string[];
}
