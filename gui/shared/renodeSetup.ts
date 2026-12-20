// embeddyn Renode session generator: turns an imported project target into a
// Renode .resc script, a cortex-debug attach configuration and a "Renode: …"
// task, for devices covered by embeddyn's mcu_emu profiles
// (embeddyn/agents/mcu_emu/profiles/*.json).
//
// Pure like the other shared generators: callers supply resolved absolute
// paths; the result is file contents plus launch/task objects to merge.

import type { GeneratedFile } from './vscodeSetup';

/** The subset of an embeddyn mcu_emu profile JSON this generator consumes. */
export interface RenodeProfile {
  name: string;
  description?: string;
  image?: {
    /** Load command template, e.g. 'cpu LoadTIProgram @{elf}' or 'c28 LoadTIProgram @{elf} false'. */
    loader?: string;
    base?: string;
    phantom_lane?: number;
    notes?: string;
  };
  renode?: {
    /** Platform description relative to the Renode root, e.g. 'platforms/cpus/ti/tms320f28069.repl'. */
    platform?: string;
    /** CPU name inside multi-core platforms ('m3', 'c28'). */
    cpu?: string;
    pc_command?: string;
    vector_skip_traps?: number;
    notes?: string;
  };
}

export interface RenodeSessionSpec {
  /** Project name. */
  name: string;
  slug: string;
  device?: string;
  /** 'dspic' | 'c2000' | 'cortex-m' | 'other' — drives targetCore and GDB choice. */
  family: 'dspic' | 'c2000' | 'cortex-m' | 'other';
  /** Matched embeddyn profile (undefined = no Renode support). */
  profile?: RenodeProfile;
  /** Absolute path of the platform .repl inside the Renode installation. */
  platformPath?: string;
  /** Absolute firmware image for the loader (.out/.elf). */
  elfAbs?: string;
  /** cortex-debug executable expression ('${workspaceFolder}/…' or absolute). */
  elfRel?: string;
  /** What GDB reads when it is not the loaded image (C2000: the ELF made from the COFF .out). */
  debugElfRel?: string;
  /** VS Code task to run before attaching (the one that writes debugElfRel). */
  preLaunchTask?: string;
  /** GDB port this session's stub listens on. */
  gdbPort: number;
  /** Machine name inside Renode. */
  machineName: string;
  /** Directory holding this target's GDB. */
  gdbBinDir?: string;
  /** GDB executable name inside gdbBinDir. */
  gdbExeName?: string;
  /** Absolute SVD path for peripheral/register view. */
  svdPath?: string;
  /** Absolute Intel HEX image (used for phantom-lane layouts like dsPIC). */
  hexAbs?: string;
  /**
   * Precomputed load commands (e.g. sysbus LoadBinary lines for a HEX-derived
   * image). When set they replace the profile loader/LoadELF fallback.
   */
  loadCommands?: string[];
  /** HEX-derived image regions (phantom-lane profiles); bins are emitted by buildRenodeFileSet. */
  imageRegions?: { offset: number; bytes: Uint8Array }[];
  /** Bus base the image regions are loaded at (profile image.base). */
  imageBase?: number;
  /** Stem used to name the generated .bin files (the HEX file name without extension). */
  imageStem?: string;
}

export interface RenodeSetupOptions {
  /** Absolute path of renode.exe (headless embeddyn build). */
  renodeExe: string;
  /** Root that contains platforms/ (the embeddyn-renode output dir). */
  renodeRoot: string;
  /** Renode source checkout root (contains tools/); used for helper-script hints. */
  repoRoot?: string;
}

function renodePath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Monitor command that loads the firmware image, honouring the profile's loader template. */
export function renodeLoadCommands(spec: RenodeSessionSpec): string[] {
  if (spec.loadCommands?.length) return spec.loadCommands;
  if (!spec.elfAbs && !spec.hexAbs) return [];
  const loader = spec.profile?.image?.loader;
  if (loader && spec.elfAbs) {
    const elf = renodePath(spec.elfAbs);
    // Loader templates may be ';'-separated for multi-core parts.
    return loader.split(';').map(c => c.trim()
      // the template's '@' is Renode's file prefix: keep it in front of the path
      .replace(/@\{(elf|ELF|image)\}/g, `@${elf}`)).filter(Boolean);
  }
  // Phantom-lane layouts (dsPIC) can't take an ELF — they need HEX-derived
  // LoadBinary images (spec.loadCommands / spec.imageRegions).
  if (spec.elfAbs && spec.profile?.image?.phantom_lane === undefined) {
    return [`sysbus LoadELF @${renodePath(spec.elfAbs)}`];
  }
  return [];
}

export interface HexImageRegion {
  /** Byte offset inside the HEX address space (before the bus base is added). */
  offset: number;
  bytes: Uint8Array;
}

/**
 * Parse an Intel HEX file into contiguous load regions, mirroring embeddyn's
 * hex2prog.py / mcu_emu hex_images: records are merged, regions split on gaps
 * > 0x1000, aligned to 4 bytes; the phantom lane byte is padded with 0 and all
 * other padding with 0xFF (dsPIC program words are 24-bit + phantom byte).
 */
export function intelHexRegions(hexText: string, phantomLane?: number, gap = 0x1000): HexImageRegion[] {
  const mem = new Map<number, number>();
  let upper = 0;
  for (const line of hexText.split(/\r?\n/)) {
    if (!line.startsWith(':') || line.length < 11) continue;
    const count = parseInt(line.slice(1, 3), 16);
    const addr = parseInt(line.slice(3, 7), 16);
    const kind = parseInt(line.slice(7, 9), 16);
    if (!Number.isFinite(count) || !Number.isFinite(addr) || !Number.isFinite(kind)) continue;
    const data = line.slice(9, 9 + count * 2);
    if (data.length < count * 2) continue;
    if (kind === 4) upper = parseInt(data.slice(0, 8), 16) << 16;
    else if (kind === 2) upper = parseInt(data.slice(0, 4), 16) << 4;
    else if (kind === 0) {
      for (let i = 0; i < count; i++) {
        mem.set(upper + addr + i, parseInt(data.slice(i * 2, i * 2 + 2), 16));
      }
    }
  }
  if (mem.size === 0) return [];
  const addrs = [...mem.keys()].sort((a, b) => a - b);
  const spans: Array<[number, number]> = [];
  let start = addrs[0];
  let prev = addrs[0];
  for (const a of addrs.slice(1)) {
    if (a - prev > gap) { spans.push([start, prev + 1]); start = a; }
    prev = a;
  }
  spans.push([start, prev + 1]);

  return spans.map(([lo, hi]) => {
    const offset = lo - (lo % 4);
    const alignedEnd = hi + ((4 - (hi % 4)) % 4);
    const bytes = new Uint8Array(alignedEnd - offset);
    for (let a = offset; a < alignedEnd; a++) {
      const v = mem.get(a);
      bytes[a - offset] = v !== undefined ? v : (phantomLane !== undefined && a % 4 === phantomLane ? 0 : 0xff);
    }
    return { offset, bytes };
  });
}

/** .resc script: machine + platform + firmware + GDB server. */
export function renodeRescContent(spec: RenodeSessionSpec, options: RenodeSetupOptions): string {
  const lines = [
    `# Generated by OpenOCD Studio — embeddyn Renode session for ${spec.name}` +
      `${spec.device ? ` (${spec.device})` : ''}.`,
    `# Profile: ${spec.profile?.name ?? '(none)'} — ${spec.profile?.description ?? ''}`,
    `# Start with: "${options.renodeExe}" "${spec.machineName}.resc"  (or the VS Code task),`,
    `# then attach cortex-debug to localhost:${spec.gdbPort}.`
  ];
  if (spec.profile?.image?.notes) lines.push(`# image: ${spec.profile.image.notes}`);
  if (spec.profile?.renode?.notes) lines.push(`# platform: ${spec.profile.renode.notes}`);
  lines.push(
    '',
    `mach create "${spec.machineName}"`,
    spec.platformPath
      ? `machine LoadPlatformDescription @${renodePath(spec.platformPath)}`
      : `# TODO: no Renode platform resolved for ${spec.device ?? 'device'} — set machine LoadPlatformDescription here`,
    ''
  );
  const loads = renodeLoadCommands(spec);
  if (loads.length) {
    lines.push(...loads);
  } else if (spec.profile?.image?.phantom_lane !== undefined) {
    lines.push(
      '# Firmware image not converted yet: this device needs HEX->bus images',
      '# (program word at ISA address a sits at image.base + 2a with a phantom byte).',
      '# Re-run the generator after building, or convert manually:',
      `#   python "${options.repoRoot ? renodePath(options.repoRoot) : '<renode-repo>'}/tools/dspic30/hex2prog.py" <app.hex> <outdir>`,
      '# then load the printed sysbus LoadBinary lines here.'
    );
  } else {
    lines.push(`# TODO: no firmware image — set the load command (sysbus LoadELF / cpu LoadTIProgram / sysbus LoadBinary)`);
  }
  lines.push(
    '',
    `machine StartGdbServer ${spec.gdbPort}`,
    `echo "Renode GDB server on localhost:${spec.gdbPort} — attach with cortex-debug"`,
    ''
  );
  return `${lines.join('\n')}\n`;
}

/** cortex-debug attach configuration for the Renode GDB stub (servertype external). */
export function renodeLaunchConfiguration(spec: RenodeSessionSpec, options: RenodeSetupOptions): object | undefined {
  if (!spec.profile || !spec.platformPath) return undefined;
  const gdbBinDir = spec.gdbBinDir ?? '';
  const gdbExeName = spec.gdbExeName ?? 'gdb';
  const gdbBin = gdbBinDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const looksWindows = /^[A-Za-z]:\//.test(gdbBin) || gdbBin.startsWith('//');
  const gdbExe = gdbBin ? `${gdbBin}/${gdbExeName}${looksWindows ? '.exe' : ''}` : gdbExeName;
  const cfg: Record<string, unknown> = {
    name: `${spec.name}: ${spec.device ?? 'device'} (Renode)`,
    type: 'cortex-debug',
    request: 'attach',
    servertype: 'external',
    cwd: '${workspaceFolder}',
    executable: spec.debugElfRel ?? spec.elfRel ?? '',
    ...(spec.preLaunchTask ? { preLaunchTask: spec.preLaunchTask } : {}),
    gdbTarget: `localhost:${spec.gdbPort}`,
    gdbPath: gdbExe,
    overrideAttachCommands: [`target-select extended-remote localhost:${spec.gdbPort}`],
    overrideRestartCommands: [],
    overrideResetCommands: [],
    showDevDebugOutput: 'raw'
  };
  if (spec.family === 'c2000') {
    cfg.targetCore = 'c2000';
    cfg.memoryAddressUnitBytes = 2;
  } else if (spec.family === 'dspic') {
    cfg.targetCore = 'dspic';
    cfg.memoryAddressUnitBytes = 1;
  } else if (spec.family === 'cortex-m') {
    cfg.targetCore = 'cortex-m';
    cfg.memoryAddressUnitBytes = 1;
    if (gdbBinDir) {
      cfg.armToolchainPath = gdbBinDir;
      cfg.toolchainPrefix = gdbExeName.replace(/-gdb$/, '');
    }
  } else {
    cfg.targetCore = 'cortex-m';
  }
  if (spec.svdPath) cfg.svdFile = spec.svdPath;
  return cfg;
}

/** Task that starts headless Renode with the generated .resc (GDB stub stays up). */
export function renodeRunTask(spec: RenodeSessionSpec, options: RenodeSetupOptions, rescPath: string): object {
  return {
    label: `Renode: ${spec.name}`,
    type: 'shell',
    command: options.renodeExe,
    args: [rescPath],
    group: 'build',
    presentation: { reveal: 'always', panel: 'dedicated', clear: true },
    problemMatcher: []
  };
}

export interface RenodeFileSetInput {
  projectRoot: string;
  specs: RenodeSessionSpec[];
  options: RenodeSetupOptions;
}

export interface RenodeBinFile {
  path: string;
  bytes: Uint8Array;
}

export interface RenodeFileSetOutput {
  files: GeneratedFile[];
  /** Binary image payloads (.bin) for phantom-lane profiles; written verbatim. */
  bins: RenodeBinFile[];
  launchConfigs: object[];
  tasks: object[];
  warnings: string[];
}

/** Emit .vscode/renode/*.resc files plus launch configs, tasks and image bins. */
export function buildRenodeFileSet(input: RenodeFileSetInput): RenodeFileSetOutput {
  const { projectRoot, specs, options } = input;
  const root = projectRoot.replace(/\\/g, '/');
  const warnings: string[] = [];
  const files: GeneratedFile[] = [];
  const bins: RenodeBinFile[] = [];
  const launchConfigs: object[] = [];
  const tasks: object[] = [];

  for (const spec of specs) {
    if (!spec.profile) {
      warnings.push(`${spec.name}: no embeddyn mcu_emu profile for ${spec.device ?? 'device'} — no Renode session generated`);
      continue;
    }
    if (!spec.platformPath || !spec.elfAbs) {
      warnings.push(`${spec.name}: Renode session incomplete (platform=${spec.platformPath ? 'ok' : 'missing'}, image=${spec.elfAbs ? 'ok' : 'missing'})`);
    }

    // Phantom-lane layouts (dsPIC): turn the parsed HEX regions into .bin
    // payloads plus sysbus LoadBinary commands, mirroring hex2prog.py naming.
    let effective = spec;
    if (spec.imageRegions?.length && spec.imageBase !== undefined) {
      const imgDir = `${root}/.vscode/renode/${spec.slug}-img`;
      const stem = (spec.imageStem || spec.slug).replace(/[^A-Za-z0-9_.-]+/g, '_');
      const commands: string[] = [];
      spec.imageRegions.forEach((region) => {
        const name = `${stem}_${(region.offset / 2).toString(16).padStart(6, '0')}.bin`;
        const binPath = `${imgDir}/${name}`;
        bins.push({ path: binPath, bytes: region.bytes });
        commands.push(`sysbus LoadBinary @${binPath} 0x${(spec.imageBase! + region.offset).toString(16)}`);
      });
      effective = { ...spec, loadCommands: commands };
    }

    const rescPath = `${root}/.vscode/renode/${spec.slug}.resc`;
    files.push({ path: rescPath, kind: 'script', content: renodeRescContent(effective, options) });
    const launch = renodeLaunchConfiguration(spec, options);
    if (launch) launchConfigs.push(launch);
    tasks.push(renodeRunTask(spec, options, rescPath));
    if (spec.family === 'other') {
      warnings.push(`${spec.name}: Renode profile '${spec.profile.name}' matched but the device family is unmapped — check the generated .resc and launch config`);
    }
  }
  return { files, bins, launchConfigs, tasks, warnings };
}
