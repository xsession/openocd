// Build an STM32CubeIDE "managed build" project without STM32CubeIDE: the arm-none-eabi-gcc commands CubeIDE
// would run, read from .cproject (target MCU, FPU, defines, include paths, optimisation, debug level, linker
// script) and .project (linked sources such as the HAL/LL drivers). Filesystem-free like shared/ccsBuild.ts:
// the server lists the folder, reads the two files and runs what this returns.

import { expandCcsPath, parseCcsProjectFile } from './ccsBuild';

export interface CubeIdeTool {
  /** c.compiler, cpp.compiler, assembler, c.linker, cpp.linker, ... (the part after "managedbuild.tool.") */
  kind: string;
  /** option key → scalar value (the last ".value.x" part for enumerations) */
  values: Record<string, string>;
  /** option key → list values */
  lists: Record<string, string[]>;
}

export interface CubeIdeConfig {
  name: string;
  artifactName: string;
  artifactExtension: string;
  /** STM32G071RBTx */
  mcu?: string;
  tools: CubeIdeTool[];
  /** project-relative paths left out of this configuration */
  excluded: string[];
}

const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
const decode = (text: string) => text.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const unquote = (text: string) => text.trim().replace(/^"(.*)"$/, '$1');

/** Build configurations of a CubeIDE .cproject (Debug, Release, ...). */
export function parseCubeIdeConfigs(cproject: string): CubeIdeConfig[] {
  const configs: CubeIdeConfig[] = [];
  for (const block of cproject.matchAll(/<configuration\b[^>]*\bartifactName=[^>]*>[\s\S]*?<\/configuration>/g)) {
    const text = block[0];
    const head = text.slice(0, text.indexOf('>') + 1);
    const tools: CubeIdeTool[] = [];
    let mcu: string | undefined;
    // the <toolChain> holds its own options and then the <tool>s: read its head part, then each tool
    const chainMatch = /<toolChain\b([^>]*)>([\s\S]*?)(?=<tool\b|<\/toolChain>)/.exec(text);
    const blocks: Array<{ kind: string; body: string }> = chainMatch ? [{ kind: 'toolchain', body: chainMatch[2] }] : [];
    for (const tool of text.matchAll(/<tool\b([^>]*)>([\s\S]*?)<\/tool>/g)) {
      const kind = /managedbuild\.tool\.([a-z]+(?:\.[a-z]+)?)$/.exec(attr(tool[1], 'superClass') ?? '')?.[1];
      if (kind) blocks.push({ kind, body: tool[2] });
    }
    for (const { kind, body } of blocks) {
      const values: Record<string, string> = {};
      const lists: Record<string, string[]> = {};
      for (const option of body.matchAll(/<option\b([^>]*?)(\/>|>([\s\S]*?)<\/option>)/g)) {
        const optionClass = attr(option[1], 'superClass') ?? '';
        const key = optionClass.replace(/^.*?\.option\./, '');
        const raw = attr(option[1], 'value');
        if (raw !== undefined) values[key] = /\.value\./.test(raw) ? raw.replace(/^.*\.value\./, '') : unquote(decode(raw));
        const list = [...(option[3] ?? '').matchAll(/<listOptionValue\b[^>]*value="([^"]*)"/g)].map(m => unquote(decode(m[1])));
        if (list.length) lists[key] = list;
        if (key === 'target_mcu' && raw) mcu = raw;
      }
      tools.push({ kind, values, lists });
    }
    const excluded: string[] = [];
    for (const entry of text.matchAll(/<entry\b[^>]*excluding="([^"]*)"[^>]*>/g)) excluded.push(...entry[1].split('|').filter(Boolean));
    configs.push({
      name: attr(head, 'name') ?? 'Debug',
      artifactName: attr(head, 'artifactName') ?? '${ProjName}',
      artifactExtension: attr(head, 'artifactExtension') ?? 'elf',
      mcu,
      tools,
      excluded
    });
  }
  return configs.filter((c, i, all) => all.findIndex(o => o.name === c.name) === i);
}

/** -mcpu / FPU flags for an STM32 part (CubeIDE derives them from the MCU; the .cproject may override the FPU). */
export function stm32CoreFlags(mcu: string, fpu?: string, floatAbi?: string): string[] {
  const family = /^STM32(MP\d|[A-Z]{1,2}\d)/i.exec(mcu)?.[1]?.toUpperCase() ?? '';
  const table: Array<[RegExp, string, string | undefined]> = [
    [/^(F0)$/, 'cortex-m0', undefined],
    [/^(G0|L0|C0|U0)$/, 'cortex-m0plus', undefined],
    [/^(F1|F2|L1)$/, 'cortex-m3', undefined],
    [/^(F3|F4|G4|L4|WB|WL|MP1)$/, 'cortex-m4', 'fpv4-sp-d16'],
    [/^(F7|H7)$/, 'cortex-m7', 'fpv5-d16'],
    [/^(L5|U5|H5|WB(A)?|N6)$/, 'cortex-m33', 'fpv5-sp-d16']
  ];
  const hit = table.find(([re]) => re.test(family)) ?? table.find(([re]) => re.test(family.slice(0, 2)));
  const cpu = hit?.[1] ?? 'cortex-m4';
  const defaultFpu = hit?.[2];
  const flags = [`-mcpu=${cpu}`, '-mthumb'];
  const unit = fpu && !/^none$/i.test(fpu) ? fpu : fpu ? undefined : defaultFpu;
  const abi = floatAbi ?? (unit ? 'hard' : 'soft');
  if (unit && abi !== 'soft') flags.push(`-mfpu=${unit}`);
  flags.push(`-mfloat-abi=${unit ? abi : 'soft'}`);
  return flags;
}

export interface Stm32BuildStep { label: string; args: string[] }
export interface Stm32BuildPlan {
  ok: boolean;
  config: string;
  outDir: string;
  outFile: string;
  compile: Stm32BuildStep[];
  link?: Stm32BuildStep;
  /** arm-none-eabi-size on the result, when the toolchain has it */
  size?: Stm32BuildStep;
  warnings: string[];
  error?: string;
}

const SOURCE = /\.(c|cpp|cc|cxx|s|S|sx)$/;
const SKIP_DIRS = /^(\.|Debug$|Release$|\.vscode$|\.settings$)/;

function joinPath(...parts: string[]): string {
  const windows = parts.some(p => /^[A-Za-z]:[\\/]/.test(p));
  const joined = parts.filter(Boolean).join('/').replace(/[\\/]+/g, '/');
  const out: string[] = [];
  for (const piece of joined.split('/')) {
    if (!piece || piece === '.') continue;
    if (piece === '..' && out.length && out[out.length - 1] !== '..') out.pop();
    else out.push(piece);
  }
  const text = (joined.startsWith('/') ? '/' : '') + out.join('/');
  return windows ? text.replace(/\//g, '\\') : text;
}

/**
 * The gcc commands for one configuration (Debug when none is named, as CubeIDE's default).
 * `files` lists the project folder (relative, `/` separated); `gccBin` is the folder with arm-none-eabi-gcc,
 * '' when none was found.
 */
export function planStm32Build(input: {
  projectDir: string;
  projectXml: string;
  cprojectXml: string;
  files: string[];
  gccBin: string;
  config?: string;
  /** file name of the compiler (arm-none-eabi-gcc or arm-none-eabi-gcc.exe) */
  exe?: (name: string) => string;
  /** the toolchain has newlib-nano (nano.specs); CubeIDE links with it by default */
  nano?: boolean;
}): Stm32BuildPlan {
  const configs = parseCubeIdeConfigs(input.cprojectXml);
  const wanted = input.config ?? 'Debug';
  const config = configs.find(c => c.name === wanted) ?? configs.find(c => /debug/i.test(c.name)) ?? configs[0];
  const fail = (error: string, name = wanted): Stm32BuildPlan => ({ ok: false, config: name, outDir: '', outFile: '', compile: [], warnings: [], error });
  if (!config) return fail('no STM32CubeIDE build configuration in .cproject');
  if (!config.mcu) return fail('the .cproject names no target MCU (not an STM32CubeIDE project?)', config.name);
  if (!input.gccBin) return fail('arm-none-eabi-gcc was not found: install the Arm GNU toolchain (or STM32CubeIDE) and put it on PATH, or set ARM_GCC_PATH to its bin folder', config.name);
  const exe = input.exe ?? ((name: string) => name);
  const project = parseCcsProjectFile(input.projectXml);
  const projName = project.name || input.projectDir.replace(/[\\/]+$/, '').replace(/^.*[\\/]/, '');
  const warnings: string[] = [];
  const outDir = joinPath(input.projectDir, config.name);
  /** a path from the .cproject: relative ones are relative to the build folder (CubeIDE compiles in Debug/) */
  const expand = (value: string, base = outDir) => {
    let text = value.replace(/\$\{ProjName\}/g, projName);
    // ${workspace_loc:/<project>/rest} is the project folder in a CubeIDE workspace
    text = text.replace(/\$\{workspace_loc:\/[^/}]+\/?([^}]*)\}/g, (_, rest: string) => joinPath(input.projectDir, rest));
    const expanded = expandCcsPath(text, input.projectDir, project.variables);
    return /^(\/|[A-Za-z]:[\\/])/.test(expanded) ? expanded : joinPath(base, expanded);
  };

  const tool = (kind: string) => config.tools.find(t => t.kind === kind);
  const cc = tool('c.compiler');
  const asm = tool('assembler');
  const ld = tool('c.linker') ?? tool('cpp.linker');
  const chain = tool('toolchain');
  const fpu = chain?.values.fpu ?? Object.entries(chain?.values ?? {}).find(([k]) => /\bfpu$/.test(k))?.[1];
  const floatAbi = chain?.values.floatabi ?? Object.entries(chain?.values ?? {}).find(([k]) => /floatabi$/.test(k))?.[1];
  const core = stm32CoreFlags(config.mcu, fpu, floatAbi);

  const level = (values: Record<string, string> | undefined, key: string) => {
    const raw = Object.entries(values ?? {}).find(([k]) => k === key || k.endsWith(`.${key}`))?.[1];
    return raw?.replace(/^.*\./, '');
  };
  const list = (t: CubeIdeTool | undefined, key: string) =>
    Object.entries(t?.lists ?? {}).filter(([k]) => k === key || k.endsWith(`.${key}`)).flatMap(([, v]) => v);
  const optimisation = (values: Record<string, string> | undefined) => {
    const o = level(values, 'optimization.level');
    return o ? `-${o.replace(/^o/i, 'O')}` : '-O0';
  };
  const debugFlag = (values: Record<string, string> | undefined) => {
    const g = level(values, 'debuglevel');
    return g && g !== 'g0' ? [`-${g}`] : [];
  };

  const nanoSpecs = input.nano === false ? [] : ['--specs=nano.specs'];
  const defines = list(cc, 'definedsymbols').map(d => `-D${d}`);
  const includes = list(cc, 'includepaths').map(p => `-I${expand(p)}`);
  const cFlags = [...core, '-std=gnu11', ...debugFlag(cc?.values), optimisation(cc?.values), ...defines, ...includes,
    '-ffunction-sections', '-fdata-sections', '-Wall', '-fstack-usage', ...nanoSpecs];
  const asmFlags = [...core, ...debugFlag(asm?.values ?? cc?.values), '-x', 'assembler-with-cpp',
    ...list(asm, 'definedsymbols').map(d => `-D${d}`), ...list(asm, 'includepaths').map(p => `-I${expand(p)}`), ...nanoSpecs];

  const excluded = (rel: string) => config.excluded.some(x => rel === x || rel.startsWith(`${x}/`));
  const sources: string[] = [];
  for (const rel of input.files) {
    if (rel.split('/').slice(0, -1).some(part => SKIP_DIRS.test(part)) || excluded(rel)) continue;
    if (SOURCE.test(rel)) sources.push(joinPath(input.projectDir, rel));
  }
  for (const link of project.links) {
    if (link.folder || excluded(link.name)) continue;
    const abs = expand(link.location, input.projectDir);
    if (/\$\{|^[A-Z_]+\//.test(abs)) { warnings.push(`linked file ${link.name}: ${link.location} could not be resolved`); continue; }
    if (SOURCE.test(link.name)) sources.push(abs);
  }
  if (!sources.length) return fail('no source files found in the project', config.name);

  const script = Object.entries(ld?.values ?? {}).find(([k]) => k === 'script' || k.endsWith('.script'))?.[1];
  if (!script) warnings.push('no linker script in the configuration; gcc links with its default memory map');
  const gcc = joinPath(input.gccBin, exe('arm-none-eabi-gcc'));
  const artifact = config.artifactName.replace(/\$\{ProjName\}/g, projName);
  const outFile = joinPath(outDir, `${artifact}.${config.artifactExtension || 'elf'}`);
  const objName = (source: string) => {
    // CubeIDE puts objects in Debug/<virtual folder>/; a flat folder with unique names is enough here
    const base = source.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
    return joinPath(outDir, 'obj', `${base}.o`);
  };
  const seen = new Map<string, number>();
  const objects: string[] = [];
  const compile = sources.map(source => {
    let obj = objName(source);
    const count = seen.get(obj) ?? 0;
    seen.set(obj, count + 1);
    if (count) obj = obj.replace(/\.o$/, `_${count}.o`);
    objects.push(obj);
    const isAsm = /\.(s|S|sx)$/.test(source);
    return { label: `compile ${source.replace(/^.*[\\/]/, '')}`, args: [gcc, ...(isAsm ? asmFlags : cFlags), '-c', source, '-o', obj] };
  });
  const map = outFile.replace(/\.[^.\\/]+$/, '.map');
  const link: Stm32BuildStep = {
    label: `link ${outFile.replace(/^.*[\\/]/, '')}`,
    args: [gcc, ...core, ...(script ? [`-T${expand(script)}`] : []), '--specs=nosys.specs', ...nanoSpecs,
      `-Wl,-Map=${map}`, '-Wl,--gc-sections', '-static', '-Wl,--start-group', '-lc', '-lm', '-Wl,--end-group', '-o', outFile, ...objects]
  };
  const size: Stm32BuildStep = { label: 'size', args: [joinPath(input.gccBin, exe('arm-none-eabi-size')), outFile] };
  return { ok: true, config: config.name, outDir, outFile, compile, link, size, warnings };
}
