// Plans the build MPLAB X makes of an XC16 project (nbproject/configurations.xml) without MPLAB X: the same
// compile, link and bin2hex command lines its generated Makefile-<conf>.mk runs for a debug image, into the same
// places (build/<conf>/debug/…, dist/<conf>/debug/<name>.X.debug.elf/.hex), so the importer finds the result.

export interface MplabxSourceConf {
  name: string;
  device: string;
  toolchain: string;
  platformTool: string;
  /** <C30>, <C30-LD>, <C30-AS>, <C30Global> properties. */
  props: Record<string, Record<string, string>>;
}

export interface MplabxSources {
  sources: string[];
  linkerScripts: string[];
  confs: MplabxSourceConf[];
}

const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const xmlText = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Project files from the logical folders (not the "Important Files" folder) and every configuration. */
export function parseMplabxConfigurations(xml: string): MplabxSources {
  const sources: string[] = [];
  const linkerScripts: string[] = [];
  // walk the logicalFolder tree; items under a folder with projectFiles="false" are not built
  const stack: boolean[] = [];
  const token = /<logicalFolder\b[^>]*?(\/?)>|<\/logicalFolder>|<itemPath>([^<]*)<\/itemPath>/g;
  const confsAt = xml.indexOf('<confs>');
  const tree = confsAt >= 0 ? xml.slice(0, confsAt) : xml;
  for (let m = token.exec(tree); m; m = token.exec(tree)) {
    if (m[0].startsWith('</')) stack.pop();
    else if (m[0].startsWith('<logicalFolder')) {
      if (m[1] !== '/') stack.push(attr(m[0], 'projectFiles') !== 'false' && (stack.length === 0 || stack[stack.length - 1]));
    } else if (stack.length === 0 || stack[stack.length - 1]) {
      const file = xmlText(m[2].trim());
      if (/\.(c|s|S|sx|as)$/.test(file)) sources.push(file);
      else if (/\.gld$/i.test(file)) linkerScripts.push(file);
    }
  }
  const confs: MplabxSourceConf[] = [];
  const confRe = /<conf\b([^>]*)>([\s\S]*?)<\/conf>/g;
  for (let m = confRe.exec(xml); m; m = confRe.exec(xml)) {
    const body = m[2];
    const tag = (name: string) => xmlText(new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1]?.trim() ?? '');
    const props: Record<string, Record<string, string>> = {};
    const groupRe = /<(C30(?:-LD|-AS|-AR|Global)?|C32(?:-LD|-AS|Global)?|HI-TECH-COMP|HI-TECH-LINK)>([\s\S]*?)<\/\1>/g;
    for (let g = groupRe.exec(body); g; g = groupRe.exec(body)) {
      const values: Record<string, string> = {};
      for (const p of g[2].matchAll(/<property\s+key="([^"]*)"\s+value="([^"]*)"\s*\/>/g)) values[p[1]] = xmlText(p[2]);
      props[g[1]] = values;
    }
    confs.push({ name: attr(m[1], 'name') ?? 'default', device: tag('targetDevice'), toolchain: tag('languageToolchain'), platformTool: tag('platformTool'), props });
  }
  return { sources, linkerScripts, confs };
}

/** The __MPLAB_DEBUGGER_<x> name MPLAB X defines for a debug build with this tool ('' for the simulator or unknown). */
export function mplabDebuggerMacro(platformTool: string): string {
  const table: [RegExp, string][] = [
    [/pickit\s*5|PK5/i, 'PK5'], [/pickit\s*4|PK4/i, 'PK4'], [/pickit\s*3|PK3/i, 'PK3'], [/PKOB4|pkob4/i, 'PKOB4'], [/PKOB|pkob/i, 'PKOB'],
    [/ICD\s*5/i, 'ICD5'], [/ICD\s*4/i, 'ICD4'], [/ICD\s*3/i, 'ICD3'], [/ICE\s*4/i, 'ICE4'], [/REAL\s*ICE|RICE/i, 'REAL_ICE'], [/snap/i, 'SNAP']
  ];
  return table.find(([re]) => re.test(platformTool))?.[1] ?? '';
}

/** xc16-gcc -mcpu name: dsPIC33FJ128MC802 -> 33FJ128MC802, PIC24FJ64GA002 -> 24FJ64GA002. */
export function xc16Cpu(device: string): string {
  return device.toUpperCase().replace(/^DSPIC|^PIC/, '');
}

export interface MplabxBuildStep { label: string; args: string[] }
export interface MplabxBuildPlan {
  ok: boolean;
  config: string;
  /** Folder the commands run in (the .X folder: MPLAB X uses paths relative to it). */
  cwd: string;
  outFile: string;
  hexFile: string;
  compile: MplabxBuildStep[];
  link?: MplabxBuildStep;
  hex?: MplabxBuildStep;
  warnings: string[];
  error?: string;
}

const split = (value: string | undefined) => (value ?? '').split(';').map(s => s.trim()).filter(Boolean);
const isAsm = (file: string) => /\.(s|S|sx|as)$/.test(file);

export function planMplabxBuild(input: {
  /** The .X folder. */
  projectDir: string;
  configurationsXml: string;
  /** Folder with xc16-gcc ('' when not found). */
  xc16Bin: string;
  config?: string;
  exe?: (name: string) => string;
}): MplabxBuildPlan {
  const exe = input.exe ?? ((name: string) => name);
  const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');
  const xdir = input.projectDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? 'project.X';
  const parsed = parseMplabxConfigurations(input.configurationsXml);
  const conf = parsed.confs.find(c => c.name === input.config) ?? parsed.confs[0];
  const config = conf?.name ?? input.config ?? 'default';
  const outFile = join(input.projectDir, 'dist', config, 'debug', `${xdir}.debug.elf`);
  const base: MplabxBuildPlan = { ok: false, config, cwd: input.projectDir, outFile, hexFile: outFile.replace(/\.elf$/, '.hex'), compile: [], warnings: [] };
  if (!conf) return { ...base, error: 'nbproject/configurations.xml has no <conf>' };
  if (!conf.device) return { ...base, error: `configuration ${config} names no targetDevice` };
  if (!/XC16|C30/i.test(conf.toolchain || 'XC16')) return { ...base, error: `${conf.toolchain} projects are not built here yet (XC16 only); build it in MPLAB X, then import again` };
  if (!input.xc16Bin) return { ...base, error: 'xc16-gcc was not found: install MPLAB XC16 or set XC16_BIN (or XC16_PATH) to its bin folder' };
  if (!parsed.sources.length) return { ...base, error: 'the project lists no source files' };

  const tool = (name: string) => join(input.xc16Bin, exe(name));
  const cpu = xc16Cpu(conf.device);
  const c30 = conf.props.C30 ?? {};
  const ld = conf.props['C30-LD'] ?? {};
  const asm = conf.props['C30-AS'] ?? {};
  const global = conf.props.C30Global ?? {};
  const probe = mplabDebuggerMacro(conf.platformTool);
  const omf = global.omf || 'elf';
  const common = [`-mcpu=${cpu}`, `-omf=${omf}`, `-DXPRJ_${config}=${config}`];
  const debugDefs = ['-g', '-D__DEBUG', ...(probe ? [`-D__MPLAB_DEBUGGER_${probe}=1`] : [])];
  const cflags = [
    ...common, ...debugDefs,
    ...(c30['optimization-level'] ? [`-O${c30['optimization-level']}`] : []),
    ...split(c30['extra-include-directories']).map(dir => `-I${dir}`),
    ...split(c30['preprocessor-macros']).map(def => `-D${def}`),
    ...(c30['code-model'] && c30['code-model'] !== 'default' ? [`-mlarge-code`] : []),
    ...(c30['data-model'] === 'large-data' ? ['-mlarge-data'] : []),
    '-msmart-io=1', '-Wall', '-msfr-warn=off'
  ];
  const objDir = join('build', config, 'debug');
  const objs: string[] = [];
  const seen = new Set<string>();
  const compile: MplabxBuildStep[] = parsed.sources.map(src => {
    let obj = join(objDir, src.replace(/^(\.\.\/)+/, '_ext/').replace(/\.[^.]+$/, '.o'));
    for (let n = 2; seen.has(obj); n++) obj = obj.replace(/(?:-\d+)?\.o$/, `-${n}.o`);
    seen.add(obj);
    objs.push(obj);
    const args = isAsm(src)
      ? [tool('xc16-gcc'), ...common, ...debugDefs, '-c', src, '-o', obj, `-Wa,-g,--defsym=__DEBUG=1${split(asm['assembler-symbols']).map(s => `,--defsym=${s}`).join('')}`, ...(/\.S$|\.sx$/.test(src) ? ['-x', 'assembler-with-cpp'] : [])]
      : [tool('xc16-gcc'), src, '-o', obj, '-c', ...cflags, '-MP', '-MMD', '-MF', `${obj}.d`];
    return { label: `compile ${src}`, args };
  });
  const script = parsed.linkerScripts[0] ?? `p${cpu}.gld`;
  const wl = [
    '--defsym=__MPLAB_BUILD=1', '--defsym=__MPLAB_DEBUG=1', '--defsym=__DEBUG=1',
    ...(probe ? [`--defsym=__MPLAB_DEBUGGER_${probe}=1`] : []),
    `--script=${script}`,
    ...(ld['heap-size'] ? [`--heap=${ld['heap-size']}`] : []),
    ...(ld['stack-size'] ? [`--stack=${ld['stack-size']}`] : []),
    '--check-sections', '--data-init', '--pack-data', '--handles', '--isr', '--no-gc-sections', '--fill-upper=0',
    '--stackguard=16', '--no-force-link', '--smart-io',
    `-Map=${outFile.replace(/\.elf$/, '.map')}`,
    ...(ld['report-memory-usage'] === 'true' ? ['--report-mem'] : [])
  ];
  const link: MplabxBuildStep = { label: `link ${xdir}.debug.elf`, args: [tool('xc16-gcc'), '-o', outFile, ...objs, ...common, '-D__DEBUG=__DEBUG', `-Wl,${wl.join(',')}`] };
  const hex: MplabxBuildStep = { label: `hex ${xdir}.debug.hex`, args: [tool('xc16-bin2hex'), outFile, '-a', `-omf=${omf}`] };
  const warnings = probe ? [] : [`platform tool "${conf.platformTool || 'none'}" is not a hardware debugger: the image reserves no debug executive RAM`];
  return { ...base, ok: true, compile, link, hex, warnings };
}
