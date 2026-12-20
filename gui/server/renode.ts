// embeddyn Renode session support for the project importers: resolves the
// embeddyn Renode build (externals/renode/output/embeddyn-renode), matches
// imported devices to embeddyn's mcu_emu profiles
// (embeddyn/agents/mcu_emu/profiles/*.json) and prepares RenodeSessionSpecs
// for shared/renodeSetup.ts.

import { promises as fs, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { intelHexRegions, type RenodeProfile, type RenodeSessionSpec } from '../shared/renodeSetup';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// gui/server -> gui -> openocd -> externals -> embeddyn
// the OpenOCD checkout and the embeddyn tree around it: from the Lab's environment when it starts the GUI
// (a built or bundled GUI is not inside either), else gui/server -> gui -> openocd -> externals -> embeddyn
const repositoryRoot = process.env.OPENOCD_GUI_REPO_ROOT ? path.resolve(process.env.OPENOCD_GUI_REPO_ROOT) : path.resolve(__dirname, '..', '..');
const embeddynRoot = process.env.EMBEDDYN_ROOT ? path.resolve(process.env.EMBEDDYN_ROOT) : path.resolve(repositoryRoot, '..', '..');

export interface RenodeResolution {
  /** Absolute path of the headless renode executable. */
  exe: string;
  /** Directory containing platforms/ (the embeddyn-renode output dir). */
  root: string;
  /** Renode source checkout (externals/renode) — parent of output/. */
  repoRoot: string;
  /** embeddyn/agents/mcu_emu/profiles directory. */
  profilesDir: string;
}

const RENODE_EXE_CANDIDATES = (root: string): string[] => [
  path.join(root, 'externals', 'renode', 'output', 'embeddyn-renode', 'renode.exe'),
  path.join(root, 'externals', 'renode', 'output', 'embeddyn-renode', 'renode'),
  path.join(root, 'externals', 'renode', 'output', 'embeddyn-renode', 'Renode.exe')
];

/** Locate the embeddyn Renode build: env override first, then the standard output dir. */
export async function resolveRenode(): Promise<RenodeResolution> {
  const envExe = process.env.EMBEDDYN_RENODE ?? process.env.RENODE_BIN;
  const candidates = [
    ...(envExe ? [envExe] : []),
    ...RENODE_EXE_CANDIDATES(embeddynRoot)
  ];
  // Portable fallback builds (stock cores only — custom cores need the embeddyn build).
  const portableRoot = path.join(embeddynRoot, 'build');
  try {
    for (const entry of readdirSync(portableRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('renode')) continue;
      for (const sub of readdirSync(path.join(portableRoot, entry.name), { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        candidates.push(path.join(portableRoot, entry.name, sub.name, 'renode.exe'));
        candidates.push(path.join(portableRoot, entry.name, sub.name, 'renode'));
      }
    }
  } catch { /* no build dir */ }

  let exe = '';
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) { exe = candidate; break; }
  }
  const root = exe ? path.dirname(exe) : path.join(embeddynRoot, 'externals', 'renode', 'output', 'embeddyn-renode');
  return {
    exe: exe || 'renode',
    root,
    repoRoot: path.join(embeddynRoot, 'externals', 'renode'),
    profilesDir: path.join(embeddynRoot, 'embeddyn', 'agents', 'mcu_emu', 'profiles')
  };
}

let profileCache: Map<string, RenodeProfile> | undefined;

async function loadProfiles(profilesDir: string): Promise<Map<string, RenodeProfile>> {
  if (profileCache) return profileCache;
  const profiles = new Map<string, RenodeProfile>();
  let entries: string[] = [];
  try { entries = await fs.readdir(profilesDir); } catch { /* absent */ }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    try {
      const text = await fs.readFile(path.join(profilesDir, entry), 'utf8');
      const profile = JSON.parse(text) as RenodeProfile;
      if (profile?.name) profiles.set(profile.name, profile);
    } catch { /* skip malformed */ }
  }
  profileCache = profiles;
  return profiles;
}

function normName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export type RenodeFamily = 'dspic' | 'c2000' | 'cortex-m' | 'other';

/**
 * Match a device name to an embeddyn mcu_emu profile. Exact name matches win;
 * otherwise prefix matches in both directions (e.g. 'f28m35h52c' ->
 * 'f28m35h52c1_c28'/'_m3'). Family suffixes break ties for dual-core parts.
 */
export function matchRenodeProfile(device: string | undefined, family: RenodeFamily, profiles: Map<string, RenodeProfile>): RenodeProfile | undefined {
  if (!device) return undefined;
  const deviceNorm = normName(device);
  const deviceAlt = deviceNorm.replace(/^tms320/, '');
  let best: { profile: RenodeProfile; score: number } | undefined;
  for (const profile of profiles.values()) {
    const nameNorm = normName(profile.name);
    const baseNorm = normName(profile.name.split('_')[0]);
    let score = 0;
    if (nameNorm === deviceNorm || nameNorm === deviceAlt || baseNorm === deviceNorm || baseNorm === deviceAlt) {
      score = 3;
    } else if (deviceAlt.startsWith(baseNorm) || baseNorm.startsWith(deviceAlt)
      || deviceNorm.startsWith(baseNorm) || baseNorm.startsWith(deviceNorm)) {
      score = 2;
    }
    if (!score) continue;
    const suffix = profile.name.split('_').pop() ?? '';
    const familyBonus = family === 'c2000' && /c28/i.test(suffix) ? 1
      : (family === 'cortex-m' || family === 'dspic') && /m3|arm/i.test(suffix) ? 1 : 0;
    const total = score * 10 + familyBonus;
    if (!best || total > best.score) best = { profile, score: total };
  }
  return best?.profile;
}

/** Absolute platform .repl path when it exists under the Renode root. */
export function renodePlatformPath(resolution: RenodeResolution, profile: RenodeProfile | undefined): string | undefined {
  const rel = profile?.renode?.platform;
  if (!rel) return undefined;
  const abs = path.join(resolution.root, ...rel.split('/'));
  return existsSync(abs) ? abs : undefined;
}

export interface RenodeTargetInput {
  name: string;
  slug: string;
  device?: string;
  family: RenodeFamily;
  /** Absolute firmware image for the loader (.out/.elf preferred). */
  elfAbs?: string;
  /** '${workspaceFolder}/…' or absolute expression for the launch config. */
  elfRel?: string;
  /** What GDB reads instead of elfRel (C2000: ELF converted from the COFF .out), and the task that writes it. */
  debugElfRel?: string;
  preLaunchTask?: string;
  /** Absolute Intel HEX image — required by phantom-lane profiles (dsPIC). */
  hexAbs?: string;
  gdbBinDir?: string;
  gdbExeName?: string;
  svdPath?: string;
  /** Explicit GDB port; otherwise allocated from the base. */
  gdbPort?: number;
}

export interface PreparedRenode {
  specs: RenodeSessionSpec[];
  warnings: string[];
  matched: number;
}

/** Match inputs to embeddyn profiles and build RenodeSessionSpecs (ports from gdbPortBase). */
export async function prepareRenodeSpecs(
  inputs: RenodeTargetInput[],
  resolution: RenodeResolution,
  gdbPortBase = 3333
): Promise<PreparedRenode> {
  const warnings: string[] = [];
  const specs: RenodeSessionSpec[] = [];
  const profiles = await loadProfiles(resolution.profilesDir);
  if (profiles.size === 0) {
    warnings.push(`no embeddyn mcu_emu profiles found under ${resolution.profilesDir}`);
  }
  let nextPort = gdbPortBase;
  for (const input of inputs) {
    const profile = matchRenodeProfile(input.device, input.family, profiles);
    if (!profile) {
      warnings.push(`${input.name}: no embeddyn Renode profile for ${input.device ?? 'device'} — no Renode session generated`);
      continue;
    }
    const platformPath = renodePlatformPath(resolution, profile);
    if (!platformPath) {
      warnings.push(`${input.name}: Renode platform '${profile.renode?.platform}' not found under ${resolution.root}`);
    }
    if (!input.elfAbs) {
      warnings.push(`${input.name}: no firmware image for the Renode session (build the project first)`);
    }

    // Phantom-lane layouts (dsPIC): the ELF can't be loaded directly — parse
    // the built Intel HEX into bus image regions; buildRenodeFileSet turns
    // them into .bin payloads + sysbus LoadBinary commands.
    let imageRegions: RenodeSessionSpec['imageRegions'];
    let imageBase: number | undefined;
    let imageStem: string | undefined;
    const phantomLane = profile.image?.phantom_lane;
    if (phantomLane !== undefined) {
      const hexPath = input.hexAbs;
      if (hexPath && existsSync(hexPath)) {
        try {
          const text = await fs.readFile(hexPath, 'utf8');
          imageRegions = intelHexRegions(text, phantomLane);
          imageBase = profile.image?.base ? Number(profile.image.base) : 0;
          imageStem = path.basename(hexPath).replace(/\.[^.]+$/, '');
          if (!imageRegions.length) {
            warnings.push(`${input.name}: HEX ${hexPath} contained no data records`);
            imageRegions = undefined;
          }
        } catch (error) {
          warnings.push(`${input.name}: could not parse HEX ${hexPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        warnings.push(`${input.name}: dsPIC Renode sessions load HEX-derived bus images, not the ELF — build the project so the .hex exists`);
      }
    }

    specs.push({
      name: input.name,
      slug: input.slug,
      device: input.device,
      family: input.family,
      profile,
      platformPath,
      elfAbs: input.elfAbs,
      elfRel: input.elfRel,
      debugElfRel: input.debugElfRel,
      preLaunchTask: input.preLaunchTask,
      hexAbs: input.hexAbs,
      gdbPort: input.gdbPort ?? nextPort++,
      machineName: input.slug,
      gdbBinDir: input.gdbBinDir,
      gdbExeName: input.gdbExeName,
      svdPath: input.svdPath,
      imageRegions,
      imageBase,
      imageStem
    });
  }
  return { specs, warnings, matched: specs.length };
}
