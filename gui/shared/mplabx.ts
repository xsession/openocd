// MPLAB X project model and the pure parsers the importer uses. Everything
// here is filesystem-free: the server gathers file contents, these functions
// turn them into a normalized project description.

export interface MplabxConfiguration {
  /** Configuration name, e.g. 'default'. */
  name: string;
  /** <targetDevice> from nbproject/configurations.xml. */
  targetDevice?: string;
  /** Device family pack, e.g. 'dsPIC33F-GP-MC_DFP'. */
  devicePack?: string;
}

export interface MplabxArtifact {
  /** Absolute path. */
  path: string;
  /** 'debug' | 'production' | 'other', from the dist/<conf>/<imageType> segment. */
  imageType: string;
  kind: 'elf' | 'hex';
}

export interface MplabxProject {
  /** Project name from nbproject/project.xml (<name>), falling back to the .X dir name. */
  name: string;
  /** Absolute path of the .X project directory. */
  dir: string;
  /** Path of the .project/<board-config> directory that contains this .X, when known. */
  boardConfigDir?: string;
  configurations: MplabxConfiguration[];
  /** targetDevice of the first configuration that declares one. */
  device?: string;
  /** Every .elf/.hex found under the project's dist/ tree. */
  artifacts: MplabxArtifact[];
  /** Best artifact guesses for cortex-debug (debug ELF preferred, debug HEX else production HEX). */
  debugElf?: string;
  programHex?: string;
  /** True when nbproject/Makefile-default.mk shows a debug (-g -D__DEBUG -omf=elf) image type. */
  hasDebugImage?: boolean;
  /** True when the link step reserves the debug executive RAM (__ICD2RAM/__MPLAB_DEBUG). */
  reservesDebugRam?: boolean;
  warnings: string[];
}

export interface MplabxImportResult {
  /** The folder that was imported. */
  root: string;
  /** MPLAB X workspace file (.mbworkspace) found at the root, if any. */
  workspaceFile?: string;
  projects: MplabxProject[];
  /** Loose .elf/.hex outside any .X project, if any were seen. */
  looseArtifacts: string[];
  warnings: string[];
}

const CONF_RE = /<conf\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/conf>/g;
const DEVICE_RE = /<targetDevice>([^<]+)<\/targetDevice>/;
const PACK_RE = /<pack\s+name="([^"]+)"/;
const MK_ARTIFACT_RE = /^CND_ARTIFACT_(DIR|NAME|PATH)_([^=\s]+)=(.*)$/gm;
const IMAGE_DEBUG_RE = /IMAGE_TYPE=debug/;
const DEBUG_FLAGS_RE = /-g\b|__DEBUG|__MPLAB_DEBUG|__ICD2RAM|omf=elf/;

/** Parse nbproject/configurations.xml into per-configuration device info. */
export function parseConfigurationsXml(text: string): MplabxConfiguration[] {
  const configurations: MplabxConfiguration[] = [];
  for (const match of text.matchAll(CONF_RE)) {
    const body = match[2];
    configurations.push({
      name: match[1],
      targetDevice: DEVICE_RE.exec(body)?.[1]?.trim(),
      devicePack: PACK_RE.exec(body)?.[1]?.trim()
    });
  }
  return configurations;
}

/** Project display name from nbproject/project.xml (<name> inside the NetBeans project element). */
export function parseProjectNameXml(text: string): string | undefined {
  const match = /<name>([^<]+)<\/name>/.exec(text);
  return match?.[1]?.trim() || undefined;
}

/** CND_ARTIFACT_* variables from nbproject/Makefile-variables.mk, keyed by configuration. */
export function parseMakefileVariables(text: string): Map<string, { dir?: string; name?: string; path?: string }> {
  const result = new Map<string, { dir?: string; name?: string; path?: string }>();
  for (const match of text.matchAll(MK_ARTIFACT_RE)) {
    const [, kind, conf, value] = match;
    const entry = result.get(conf) ?? {};
    if (kind === 'DIR') entry.dir = value.trim();
    else if (kind === 'NAME') entry.name = value.trim();
    else entry.path = value.trim();
    result.set(conf, entry);
  }
  return result;
}

/** Whether the default makefile builds a debug (-g/-D__DEBUG/-omf=elf) image and reserves debug RAM. */
export function analyzeMakefileDefault(text: string): { hasDebugImage: boolean; reservesDebugRam: boolean } {
  return {
    hasDebugImage: IMAGE_DEBUG_RE.test(text) && DEBUG_FLAGS_RE.test(text),
    reservesDebugRam: /__ICD2RAM|__MPLAB_DEBUG/.test(text)
  };
}

/** Expected artifact locations (relative to the .X dir) for a configuration that has not been built yet. */
export function expectedArtifactPaths(xdirName: string, conf: string): { elf: string; hex: string } {
  return {
    elf: `dist/${conf}/debug/${xdirName}.debug.elf`,
    hex: `dist/${conf}/debug/${xdirName}.debug.hex`
  };
}

function classifyArtifact(filePath: string): { imageType: string; kind: 'elf' | 'hex' } | undefined {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const kind = normalized.endsWith('.elf') ? 'elf' : normalized.endsWith('.hex') ? 'hex' : undefined;
  if (!kind) return undefined;
  const segments = normalized.split('/');
  const distIndex = segments.lastIndexOf('dist');
  // dist/<conf>/<imageType>/<file>
  const imageType = distIndex >= 0 && segments.length > distIndex + 2 ? segments[distIndex + 2] : 'other';
  return { imageType, kind };
}

/** Pick the debug ELF and the best program HEX from discovered artifacts. */
export function chooseArtifacts(artifacts: MplabxArtifact[]): { debugElf?: string; programHex?: string } {
  const rank = (a: MplabxArtifact) => (a.imageType === 'debug' ? 0 : a.imageType === 'production' ? 1 : 2);
  const sorted = [...artifacts].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  const debugElf = sorted.find(a => a.kind === 'elf' && a.imageType === 'debug')?.path
    ?? sorted.find(a => a.kind === 'elf')?.path;
  const programHex = sorted.find(a => a.kind === 'hex' && a.imageType === 'debug')?.path
    ?? sorted.find(a => a.kind === 'hex')?.path;
  return { debugElf, programHex };
}

/** True for directories that are never worth descending into. */
export function isSkippedDir(name: string): boolean {
  return name === '.git' || name === 'node_modules' || name === '.vs' || name === '.metadata' || name === '.pio' || name === 'CMakeFiles';
}
