// Build a CCS "managed build" project without CCS: the compile and link commands CCS would generate from
// .cproject (the build configuration's tool options) and .project (linked files, path variables).
// Filesystem-free: the server reads the files and the folder listing, then runs the commands this returns.
// Covers the C2000 compiler (cl2000); other TI compilers are reported as not supported yet.

export interface CcsOption {
  tool: 'compiler' | 'linker' | 'hex' | 'other';
  /** Last segment of the option's superClass: LARGE_MEMORY_MODEL, INCLUDE_PATH, STACK_SIZE, ... */
  key: string;
  /** Scalar value; for enumerations the last segment (fpu32, 28, SYMDEBUG__DWARF, ...). */
  value?: string;
  list: string[];
}

export interface CcsBuildSettings {
  config: string;
  artifactName: string;
  /** e.g. "22.6.0.LTS" */
  compilerVersion?: string;
  /** C2000, ARM, MSP430, ... from the tool ids. */
  toolchain: string;
  options: CcsOption[];
  /** Project-relative paths excluded from this configuration. */
  excluded: string[];
}

const unquote = (text: string) => text.trim().replace(/^"(.*)"$/, '$1').replace(/&quot;/g, '"').replace(/^"(.*)"$/, '$1');
const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
const decode = (text: string) => text.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** Configuration names in .cproject, in file order. */
export function ccsConfigNames(cproject: string): string[] {
  return [...cproject.matchAll(/<configuration\b[^>]*>/g)].map(m => attr(m[0], 'name')).filter((n): n is string => Boolean(n))
    .filter((name, index, all) => all.indexOf(name) === index);
}

/** The tool options of one build configuration (the first one when none is named). */
export function parseCcsBuildSettings(cproject: string, wanted?: string): CcsBuildSettings | undefined {
  const blocks = [...cproject.matchAll(/<configuration\b[^>]*\bartifactName=[^>]*>[\s\S]*?<\/configuration>/g)].map(m => m[0]);
  const block = blocks.find(b => attr(b, 'name') === wanted) ?? blocks[0];
  if (!block) return undefined;
  const head = block.slice(0, block.indexOf('>') + 1);
  const options: CcsOption[] = [];
  let toolchain = '';
  for (const tool of block.matchAll(/<tool\b([^>]*)>([\s\S]*?)<\/tool>/g)) {
    const toolId = attr(tool[1], 'superClass') ?? '';
    const kind: CcsOption['tool'] = /\.compiler/i.test(toolId) ? 'compiler' : /\.linker/i.test(toolId) ? 'linker' : /\.hex/i.test(toolId) ? 'hex' : 'other';
    toolchain ||= /buildDefinitions\.([A-Za-z0-9]+?)_\d/.exec(toolId)?.[1] ?? '';
    for (const option of tool[2].matchAll(/<option\b([^>]*?)(\/>|>([\s\S]*?)<\/option>)/g)) {
      const superClass = attr(option[1], 'superClass') ?? '';
      const key = superClass.split('.').pop() ?? '';
      const raw = attr(option[1], 'value');
      const list = [...(option[3] ?? '').matchAll(/<listOptionValue\b[^>]*value="([^"]*)"/g)].map(m => unquote(decode(m[1])));
      const value = raw === undefined ? undefined : /^com\.ti\./.test(raw) ? raw.split('.').pop() : unquote(decode(raw));
      options.push({ tool: kind, key, value, list });
    }
  }
  const versionMatch = /compilerVersion[^>]*value="([^"]+)"|value="(\d+\.\d+\.\d+\.[A-Z]+)"/.exec(block);
  const excluded: string[] = [];
  for (const entry of block.matchAll(/<entry\b[^>]*excluding="([^"]*)"[^>]*>/g)) excluded.push(...entry[1].split('|').filter(Boolean));
  return {
    config: attr(head, 'name') ?? 'Debug',
    artifactName: attr(head, 'artifactName') ?? '',
    compilerVersion: versionMatch?.[1] ?? versionMatch?.[2],
    toolchain,
    options,
    excluded
  };
}

export interface CcsLinkedResource { name: string; location: string; folder: boolean }

/** .project: linked files and folders, and the path variables they use. */
export function parseCcsProjectFile(project: string): { name: string; links: CcsLinkedResource[]; variables: Record<string, string> } {
  const name = /<projectDescription>\s*<name>([^<]*)<\/name>/.exec(project)?.[1] ?? '';
  const links = [...project.matchAll(/<link>([\s\S]*?)<\/link>/g)].map(m => ({
    name: /<name>([^<]*)<\/name>/.exec(m[1])?.[1] ?? '',
    location: decodeURIComponent(/<location(?:URI)?>([^<]*)<\/location(?:URI)?>/.exec(m[1])?.[1] ?? ''),
    folder: /<type>2<\/type>/.test(m[1])
  })).filter(link => link.name && link.location);
  const variables: Record<string, string> = {};
  for (const m of project.matchAll(/<variable>\s*<name>([^<]*)<\/name>\s*<value>([^<]*)<\/value>\s*<\/variable>/g)) variables[m[1]] = decodeURIComponent(m[2]);
  return { name, links, variables };
}

/** Plain path helpers (POSIX and Windows separators; no node:path, this runs in the page too). */
function join(...parts: string[]): string {
  const sep = parts.some(p => /^[A-Za-z]:[\\/]/.test(p) || p.includes('\\')) ? '\\' : '/';
  const joined = parts.filter(Boolean).join('/').replace(/[\\/]+/g, '/');
  const absolute = joined.startsWith('/');
  const out: string[] = [];
  for (const piece of joined.split('/')) {
    if (!piece || piece === '.') continue;
    if (piece === '..' && out.length && out[out.length - 1] !== '..' && !/^[A-Za-z]:$/.test(out[out.length - 1])) out.pop();
    else out.push(piece);
  }
  const text = (absolute ? '/' : '') + out.join('/');
  return sep === '\\' ? text.replace(/\//g, '\\') : text;
}

const parentOf = (dir: string, levels: number) => join(dir, ...Array(levels).fill('..'));

/**
 * Expand Eclipse/CCS path variables: ${PROJECT_LOC}, ${PROJECT_ROOT}, PARENT-n-PROJECT_LOC, ${CG_TOOL_ROOT},
 * the .project variables (which may use the others) and environment-like names given in `extra`.
 * Unknown ${NAME} stay as they are, so the caller can report them.
 */
export function expandCcsPath(value: string, projectDir: string, variables: Record<string, string>, extra: Record<string, string> = {}, depth = 0): string {
  let text = value.replace(/\$%7B/gi, '${').replace(/%7D/gi, '}');
  // an absolute link as a locationURI: file:/C:/work/bsp, file:///C:/work/bsp, file:/home/me/bsp
  const uri = /^file:\/*([A-Za-z]:[\\/].*)$/i.exec(text) ?? /^file:\/*(\/?.*)$/i.exec(text);
  if (uri) text = /^[A-Za-z]:/.test(uri[1]) ? uri[1] : `/${uri[1].replace(/^\/+/, '')}`;
  const lookup = (name: string): string | undefined => {
    if (name === 'PROJECT_LOC' || name === 'PROJECT_ROOT' || name === 'ProjDirPath' || name === 'BuildDirectory') return projectDir;
    const parent = /^PARENT-(\d+)-PROJECT_LOC$/.exec(name);
    if (parent) return parentOf(projectDir, Number(parent[1]));
    if (extra[name] !== undefined) return extra[name];
    if (variables[name] !== undefined && depth < 8) return expandCcsPath(variables[name], projectDir, variables, extra, depth + 1);
    return undefined;
  };
  text = text.replace(/\$\{([A-Za-z0-9_\-]+)\}/g, (whole, name) => lookup(name) ?? whole);
  // locationURI form: VARIABLE/rest, without ${}
  const head = /^([A-Za-z0-9_\-]+)(\/.*)?$/.exec(text);
  if (head && !text.startsWith('/') && (variables[head[1]] !== undefined || /^PARENT-\d+-PROJECT_LOC$/.test(head[1]) || head[1] === 'PROJECT_LOC')) {
    const base = lookup(head[1]);
    if (base) text = base + (head[2] ?? '');
  }
  return /^(\/|[A-Za-z]:[\\/])/.test(text) ? join(text) : text;
}

export interface CcsFlags { compile: string[]; link: string[]; unknown: string[] }

const ENUM_FLAGS: Record<string, (v: string) => string | undefined> = {
  SILICON_VERSION: v => `-v${v}`,
  FLOAT_SUPPORT: v => (v === 'none' ? undefined : `--float_support=${v}`),
  CLA_SUPPORT: v => `--cla_support=${v}`,
  VCU_SUPPORT: v => `--vcu_support=${v}`,
  TMU_SUPPORT: v => `--tmu_support=${v}`,
  FP_MODE: v => `--fp_mode=${v}`,
  ABI: v => `--abi=${v}`,
  OPT_LEVEL: v => (/^(off|none)$/i.test(v) ? undefined : `-O${v}`),
  OPT_FOR_SPEED: v => `--opt_for_speed=${v}`,
  DEBUGGING_MODEL: v => (/NONE/i.test(v) ? undefined : /DWARF|FULL/i.test(v) ? '-g' : '--symdebug:skeletal'),
  GEN_FUNC_SUBSECTIONS: v => `--gen_func_subsections=${v}`,
  C_DIALECT: v => (/C99/i.test(v) ? '--c99' : /C11/i.test(v) ? '--c11' : undefined),
  FLOAT_OPERATIONS_ALLOWED: v => `--float_operations_allowed=${v}`
};
const BOOL_FLAGS: Record<string, string> = {
  LARGE_MEMORY_MODEL: '-ml', UNIFIED_MEMORY: '-mt', DISPLAY_ERROR_NUMBER: '--display_error_number',
  ISSUE_REMARKS: '--issue_remarks', VERBOSE_DIAGNOSTICS: '--verbose_diagnostics', KEEP_ASM: '--keep_asm',
  PRIORITY: '--priority', REREAD_LIBS: '--reread_libs', WARN_SECTIONS: '--warn_sections', RAM_MODEL: '--ram_model',
  ROM_MODEL: '--rom_model'
};
const LIST_FLAGS: Record<string, string> = {
  DEFINE: '--define=', UNDEFINE: '--undefine=', DIAG_WARNING: '--diag_warning=', DIAG_SUPPRESS: '--diag_suppress=',
  DIAG_ERROR: '--diag_error=', DIAG_REMARK: '--diag_remark='
};
/** Options that only change CCS's own output or are handled elsewhere. */
const IGNORED = new Set(['QUIET_LEVEL', 'generatedLinkerCommandFiles', 'INCLUDE_PATH', 'SEARCH_PATH', 'LIBRARY',
  'OUTPUT_FILE', 'MAP_FILE', 'XML_LINK_INFO', 'STACK_SIZE', 'HEAP_SIZE', 'ENTRY_POINT', 'OUTPUT_FORMAT', 'ROMS', 'MEMWIDTH',
  'ROMWIDTH', 'BOOT_LOADER', 'DIAG_WRAP']);

/** Flags for cl2000 from the configuration's compiler and linker options (paths are expanded by `expand`). */
export function c2000Flags(settings: CcsBuildSettings, expand: (p: string) => string): CcsFlags {
  const core: string[] = [];
  const compileOnly: string[] = [];
  const link: string[] = [];
  const unknown: string[] = [];
  for (const option of settings.options) {
    if (option.tool !== 'compiler' && option.tool !== 'linker') continue;
    const target = option.tool === 'compiler' ? core : link;
    const { key, value, list } = option;
    if (option.tool === 'compiler' && key === 'INCLUDE_PATH') { compileOnly.push(...list.map(p => `--include_path=${expand(p)}`)); continue; }
    if (option.tool === 'linker') {
      if (key === 'SEARCH_PATH') { link.push(...list.map(p => `-i${expand(p)}`)); continue; }
      if (key === 'LIBRARY') { continue; }
      if (key === 'STACK_SIZE' && value) { link.push(`--stack_size=${value}`); continue; }
      if (key === 'HEAP_SIZE' && value) { link.push(`--heap_size=${value}`); continue; }
      if (key === 'ENTRY_POINT' && value) { link.push(`--entry_point=${value}`); continue; }
      if (key === 'MAP_FILE' && value) { link.push(`--map_file=${value}`); continue; }
      if (key === 'XML_LINK_INFO' && value) { link.push(`--xml_link_info=${value}`); continue; }
    }
    if (ENUM_FLAGS[key] && value) { const flag = ENUM_FLAGS[key](value); if (flag) target.push(flag); continue; }
    if (BOOL_FLAGS[key]) { if (value === 'true') target.push(BOOL_FLAGS[key]); continue; }
    if (LIST_FLAGS[key]) { if (option.tool === 'compiler') compileOnly.push(...list.map(v => `${LIST_FLAGS[key]}${v}`)); else link.push(...list.map(v => `${LIST_FLAGS[key]}${v}`)); continue; }
    if (IGNORED.has(key) || key === 'OUTPUT_FILE') continue;
    unknown.push(`${option.tool}.${key}${value ? `=${value}` : ''}`);
  }
  if (!link.includes('--ram_model') && !link.includes('--rom_model')) link.push('--rom_model');
  return { compile: [...core, ...compileOnly], link: [...core.filter(f => !f.startsWith('--define')), '-z', ...link], unknown };
}

export interface CcsBuildStep { label: string; args: string[] }
export interface CcsBuildPlan {
  ok: boolean;
  config: string;
  outDir: string;
  outFile: string;
  compile: CcsBuildStep[];
  link?: CcsBuildStep;
  warnings: string[];
  error?: string;
}

const SOURCE = /\.(c|cpp|cc|asm|cla)$/i;
const SKIP_DIRS = /^(\.|Debug$|Release$|CPU1_|CPU2_|targetConfigs$|\.vscode$|\.settings$|\.launches$)/;

/**
 * The commands for one configuration. `files` lists the project folder (relative paths, `/` separated);
 * `cgtRoot` is the compiler folder (bin/cl2000 inside), or '' when none was found.
 */
export function planCcsBuild(input: {
  projectDir: string;
  projectXml: string;
  cprojectXml: string;
  files: string[];
  cgtRoot: string;
  config?: string;
  /** Extra path variables (environment names CCS would supply, e.g. COM_TI_C2000WARE_INSTALL_DIR). */
  extra?: Record<string, string>;
}): CcsBuildPlan {
  const settings = parseCcsBuildSettings(input.cprojectXml, input.config);
  const fail = (error: string): CcsBuildPlan => ({ ok: false, config: input.config ?? '', outDir: '', outFile: '', compile: [], warnings: [], error });
  if (!settings) return fail('no managed-build configuration in .cproject');
  if (settings.toolchain && settings.toolchain.toUpperCase() !== 'C2000') {
    return { ...fail(`the ${settings.toolchain} compiler is not supported by this build yet; build it in CCS`), config: settings.config };
  }
  if (!input.cgtRoot) return { ...fail(`no TI C2000 compiler found${settings.compilerVersion ? ` (the project uses ${settings.compilerVersion})` : ''}: install TI CGT C2000 or set C2000_CGT to its folder`), config: settings.config };
  const project = parseCcsProjectFile(input.projectXml);
  const extra = { CG_TOOL_ROOT: input.cgtRoot, ...input.extra };
  const expand = (p: string) => expandCcsPath(p, input.projectDir, project.variables, extra);
  const warnings: string[] = [];
  const flags = c2000Flags(settings, expand);
  if (flags.unknown.length) warnings.push(`options not passed on (unknown to this build): ${flags.unknown.join(', ')}`);
  for (const flag of [...flags.compile, ...flags.link]) {
    const unresolved = /\$\{([A-Za-z0-9_]+)\}/.exec(flag);
    if (unresolved) warnings.push(`path variable ${unresolved[1]} is not known here (${flag}); set it in the environment`);
  }

  const excluded = (rel: string) => settings.excluded.some(x => rel === x || rel.startsWith(`${x}/`));
  const sources: string[] = [];
  const commandFiles: string[] = [];
  for (const rel of input.files) {
    if (rel.split('/').slice(0, -1).some(part => SKIP_DIRS.test(part)) || excluded(rel)) continue;
    const abs = join(input.projectDir, rel);
    if (SOURCE.test(rel)) sources.push(abs);
    else if (/\.cmd$/i.test(rel)) commandFiles.push(abs);
  }
  for (const link of project.links) {
    if (link.folder || excluded(link.name)) continue;
    const abs = expand(link.location);
    if (/\$\{|^[A-Z_]+\//.test(abs)) { warnings.push(`linked file ${link.name}: ${link.location} could not be resolved`); continue; }
    if (SOURCE.test(link.name)) sources.push(abs);
    else if (/\.cmd$/i.test(link.name)) commandFiles.push(abs);
  }
  if (!sources.length) return { ...fail('no source files found in the project'), config: settings.config };

  const cl = join(input.cgtRoot, 'bin', 'cl2000');
  const outDir = join(input.projectDir, settings.config);
  const stem = (file: string) => file.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  const compile = sources.map(source => ({ label: `compile ${source.replace(/^.*[\\/]/, '')}`, args: [cl, ...flags.compile, '--preproc_with_compile', `--obj_directory=${outDir}`, source] }));
  const outputOption = settings.options.find(o => o.tool === 'linker' && o.key === 'OUTPUT_FILE')?.value;
  const outFile = join(outDir, outputOption || `${settings.artifactName || project.name}.out`);
  const libraries = settings.options.filter(o => o.tool === 'linker' && o.key === 'LIBRARY').flatMap(o => o.list).map(l => `-l${expand(l)}`);
  const objects = sources.map(source => join(outDir, `${stem(source)}.obj`));
  const link: CcsBuildStep = { label: `link ${outFile.replace(/^.*[\\/]/, '')}`, args: [cl, ...flags.link.map(f => /^--(map_file|xml_link_info)=[^\\/]+$/.test(f) ? f.replace(/^(--\w+=)(.*)$/, (_, o, n) => `${o}${join(outDir, n)}`) : f), '-o', outFile, ...objects, ...commandFiles, ...libraries] };
  return { ok: true, config: settings.config, outDir, outFile, compile, link, warnings };
}
