// Code Composer Studio project model and the pure parsers the importer uses.
// Filesystem-free like shared/mplabx.ts: the server gathers .ccsproject,
// .ccxml, .cproject, .project contents and build artifacts; these functions
// normalize them into projects, target configs and OpenOCD device mappings.

export type CcsFamily = 'c2000' | 'arm' | 'msp430' | 'other';

export interface CcsTargetConfig {
  /** File name, e.g. 'MSPM0C1103.ccxml'. */
  file: string;
  /** Absolute path. */
  path: string;
  /** TI connection/probe name, e.g. 'XDS110', 'XDS100v2', 'MSP-FET', 'CMSIS-DAP'. */
  connection?: string;
  /** Device name from the ccxml platform instance, e.g. 'MSPM0C1103', 'TMS320F28069'. */
  device?: string;
  /** 'jtag' | 'swd' | 'cJTAG' when the config says so. */
  transport?: string;
  /** Adapter speed in kHz when declared (e.g. "1MHz" -> 1000). */
  speedKHz?: number;
}

export interface CcsBuildConfig {
  /** 'Debug' | 'Release' | custom. */
  name: string;
  /** Build-definition family, e.g. 'C2000', 'TMS470'. */
  family?: string;
  /** Artifact base name (artifactName), e.g. 'Example_2806xI2C_eeprom'. */
  artifactName?: string;
  /** artifactExtension, e.g. 'out', 'hex', 'elf'. */
  artifactExtension?: string;
  /** DEVICE_CONFIGURATION_ID value, e.g. 'TMS320C28XX.TMS320F28069' or 'Cortex M.MSPM0C1103'. */
  deviceConfigurationId?: string;
  /** Device name recovered from deviceConfigurationId or OPT_TAGS. */
  device?: string;
  /** Whether the config defines _DEBUG (debug build). */
  isDebug?: boolean;
}

export interface CcsArtifact {
  path: string;
  /** 'out' | 'hex' | 'elf' | 'bin' | 'map' | 'srec' | 'other' */
  kind: string;
  /** Build configuration directory it was found under, when known. */
  configName?: string;
}

export interface CcsProject {
  name: string;
  /** Absolute path of the project root (.project/.cproject live here). */
  dir: string;
  /** deviceFamily from .ccsproject: 'C2000', 'TMS470', 'MSP430', ... */
  deviceFamily?: string;
  /** CCS variant, e.g. 'Theia-based'. */
  ccsVariant?: string;
  /** Active target configuration relative path from .ccsproject, when set. */
  activeTargetConfig?: string;
  /** Connection path/id from Theia .ccsproject <connection value=...>, when set. */
  connection?: string;
  targetConfigs: CcsTargetConfig[];
  buildConfigs: CcsBuildConfig[];
  /** Every program/loadable artifact found (.out/.hex/.elf/.bin/.srec) plus .map for reference. */
  artifacts: CcsArtifact[];
  /** Best program image guess per family (see chooseCcsArtifacts). */
  programImage?: string;
  /** Best ELF/Debug image for GDB symbols (.out preferred; hex never carries symbols). */
  debugImage?: string;
  family?: CcsFamily;
  /** Device classification for the active (or first) target config. */
  deviceMapping?: CcsDeviceMapping;
  warnings: string[];
}

export interface CcsImportResult {
  root: string;
  projects: CcsProject[];
  warnings: string[];
}

/* ---------------- .ccsproject ---------------- */

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`${name}\\s*=\\s*"([^"]*)"`).exec(tag);
  return match?.[1];
}

/** Parse .ccsproject <projectOptions> into family/variant/active-ccxml fields. */
export function parseCcsProjectXml(text: string): { deviceFamily?: string; ccsVariant?: string; activeTargetConfig?: string; connection?: string } {
  const result: { deviceFamily?: string; ccsVariant?: string; activeTargetConfig?: string; connection?: string } = {};
  for (const match of text.matchAll(/<([\w]+)\s+([^>]*\/?)>/g)) {
    const [, tag, attrs] = match;
    if (tag === 'deviceFamily') result.deviceFamily = attr(attrs, 'value');
    else if (tag === 'ccsVariant') result.ccsVariant = attr(attrs, 'value');
    else if (tag === 'activeTargetConfiguration') result.activeTargetConfig = attr(attrs, 'value');
    else if (tag === 'connection') result.connection = attr(attrs, 'value');
  }
  return result;
}

/* ---------------- .ccxml ---------------- */

const CONNECTION_RE = /href="connections\/([^"]+?)_Connection\.xml"|<connection[^>]*id="([^"]+)"/;
const PLATFORM_INSTANCE_RE = /<platform[^>]*>[\s\S]*?<instance[^>]*?(?:desc="([^"]+)"[^>]*href="devices\/([^"]+)"|href="devices\/([^"]+)"[^>]*desc="([^"]+)")[^>]*\/>/;
const SPEED_RE = /<property[^>]*Value="([\d.]+)\s*(MHz|kHz|Hz)"[^>]*\/>/i;

function parseSpeedKHz(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /([\d.]+)\s*(MHz|kHz|Hz)/i.exec(raw);
  if (!match) return undefined;
  const value = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'mhz') return Math.round(value * 1000);
  if (unit === 'khz') return Math.round(value);
  return Math.max(1, Math.round(value / 1000));
}

/** Map a CCS connection file/driver name to an OpenOCD interface config path (relative to the script root). */
export function connectionToInterface(connection: string | undefined): { path: string; label: string } | undefined {
  if (!connection) return undefined;
  const c = connection.toLowerCase().replace(/_connection\.xml$|\.xml$/g, '');
  const table: Array<[RegExp, string, string]> = [
    [/xds110/, 'interface/ti/xds110.cfg', 'TI XDS110'],
    [/xds100v3/, 'interface/ti/xds100v3.cfg', 'TI XDS100v3'],
    [/xds100v2.*swd|xds100v2swd/, 'interface/ti/xds100v2-swd.cfg', 'TI XDS100v2 (SWD)'],
    [/xds100v2/, 'interface/ti/xds100v2.cfg', 'TI XDS100v2'],
    [/xds100v1|xds100(?!v)/, 'interface/ti/xds100.cfg', 'TI XDS100'],
    [/xds200/, 'interface/ti/xds200.cfg', 'TI XDS200'],
    [/xds560/, 'interface/ti/xds560.cfg', 'TI XDS560'],
    [/msp-?fet/, 'interface/ti/msp-fet.cfg', 'TI MSP-FET'],
    [/cmsis-?dap/, 'interface/cmsis-dap.cfg', 'CMSIS-DAP'],
    [/icdi/, 'interface/ti-icdi.cfg', 'TI ICDI'],
    [/st-?link/, 'interface/stlink.cfg', 'ST-LINK'],
    [/j-?link/, 'interface/jlink.cfg', 'SEGGER J-Link']
  ];
  for (const [re, path, label] of table) {
    if (re.test(c)) return { path, label };
  }
  return undefined;
}

/** Parse one .ccxml file into a target config description. */
export function parseCcxmlXml(text: string, file: string, path: string): CcsTargetConfig {
  const config: CcsTargetConfig = { file, path };
  const connMatch = CONNECTION_RE.exec(text);
  // Prefer the human-readable connection id over the href filename.
  const connectionName = connMatch?.[2] ?? connMatch?.[1];
  config.connection = connectionName?.replace(/_Connection\.xml$/i, '').trim();

  // Device: <instance desc="MSPM0C1103" href="devices/MSPM0C1103.xml" .../>
  const platform = PLATFORM_INSTANCE_RE.exec(text);
  const deviceDesc = platform?.[1] ?? platform?.[4];
  const deviceFile = platform?.[2] ?? platform?.[3];
  config.device = (deviceDesc ?? deviceFile ?? '')
    .replace(/_\d+$/, '') // "TMS320F28069_0" -> "TMS320F28069"
    .replace(/\.xml$/i, '')
    .trim() || undefined;

  if (/SWD Mode|swd\b/i.test(text) && /SWD/.test(text)) config.transport = 'swd';
  else if (/cJTAG|cjtag/i.test(text)) config.transport = 'cJTAG';
  else if (/JTAG/.test(text)) config.transport = 'jtag';

  const speed = SPEED_RE.exec(text);
  config.speedKHz = parseSpeedKHz(speed?.[1] ? `${speed[1]}${speed[2]}` : undefined);
  return config;
}

/* ---------------- .cproject ---------------- */

const CONF_BLOCK_RE = /<cconfiguration\s+id="([^"]+)"[^>]*>[\s\S]*?<\/cconfiguration>/g;
const CONF_TAG_RE = /<configuration\s[^>]*>/;
const CONF_NAME_RE = /\bname="([^"]+)"/;
const DEVICE_CONF_RE = /DEVICE_CONFIGURATION_ID=([^&"<]+)/;
const DEFINED_RE = /<listOptionValue[^>]*value="&quot;?_DEBUG&quot;?"/;

/** Extract per-configuration build info from .cproject. */
export function parseCprojectXml(text: string): CcsBuildConfig[] {
  const configs: CcsBuildConfig[] = [];
  for (const blockMatch of text.matchAll(CONF_BLOCK_RE)) {
    const block = blockMatch[0];
    const confTag = CONF_TAG_RE.exec(block)?.[0] ?? '';
    const name = CONF_NAME_RE.exec(confTag)?.[1];
    if (!name) continue;
    const artifactName = attr(confTag, 'artifactName');
    const artifactExtension = attr(confTag, 'artifactExtension');
    const deviceConf = DEVICE_CONF_RE.exec(block)?.[1];
    // "TMS320C28XX.TMS320F28069" or "Cortex M.MSPM0C1103" -> trailing device token
    const device = deviceConf?.split('.').pop()?.trim();
    configs.push({
      name,
      family: /C2000/.test(blockMatch[1]) ? 'C2000' : /TMS470|ARM|TICLANG/i.test(blockMatch[1]) ? 'ARM' : undefined,
      artifactName: artifactName || undefined,
      artifactExtension: artifactExtension || undefined,
      deviceConfigurationId: deviceConf,
      device: device || undefined,
      isDebug: DEFINED_RE.test(block) || /Debug/i.test(name)
    });
  }
  return configs;
}

/* ---------------- device -> OpenOCD mapping ---------------- */

export interface CcsDeviceMapping {
  family: CcsFamily;
  /** Candidate target cfg path relative to the OpenOCD script root, in preference order. */
  targetCandidates: string[];
  /** Default transport when the ccxml does not say. */
  defaultTransport: 'jtag' | 'swd';
  /** cortex-debug targetCore value. */
  targetCore?: 'cortex-m' | 'c2000';
  /** GDB executable name to resolve. */
  gdbExe: string;
  /** Extra env vars that may point at the toolchain bin dir. */
  gdbEnvVars: string[];
  /** Default adapter speed kHz (0 = leave OpenOCD default). */
  defaultSpeedKHz: number;
  /** SVD file name candidates under svd/ti/, first existing wins. */
  svdCandidates: string[];
  notes?: string;
}

const ARM_TARGETS: Array<[RegExp, string]> = [
  [/^MSPM0C1103$/i, 'target/ti/mspm0c1103.cfg'],
  [/^MSPM0C1104$/i, 'target/ti/mspm0c1104.cfg'],
  [/^MSPM0G/i, 'target/ti/mspm0.cfg'],
  [/^MSPM0/i, 'target/ti/mspm0.cfg'],
  [/^MSPM33/i, 'target/ti/mspm33.cfg'],
  [/^MSPM432|^MSPM0L/i, 'target/ti/msp432.cfg'],
  [/^TMS570LS3137/i, 'target/ti/tms570ls3137.cfg'],
  [/^TMS570LS/i, 'target/ti/tms570ls20xxx.cfg'],
  [/^TMS570LC/i, 'target/ti/tms570lc43xx.cfg'],
  [/^TMS570/i, 'target/ti/tms570.cfg'],
  [/^AM335/i, 'target/ti/am335x.cfg'],
  [/^AM437/i, 'target/ti/am437x.cfg'],
  [/^AM263|^AM273/i, 'target/ti/tms320/generated/am273x.cfg'],
  [/^AM243|^AM64/i, 'target/ti/tms320/generated/am64x.cfg'],
  [/^LM3S|^LM4F|^TM4C|^TM3/i, 'target/ti/stellaris.cfg'],
  [/^CC13/i, 'target/ti/cc13x2.cfg'],
  [/^CC26/i, 'target/ti/cc26x2.cfg'],
  [/^CC3220/i, 'target/ti/cc3220sf.cfg'],
  [/^CC32/i, 'target/ti/cc32xx.cfg'],
  [/^CC35/i, 'target/ti/cc35x1e.cfg'],
  [/^AFE|^AFE43/i, 'target/ti/cc26x2.cfg']
];

const C2000_TARGETS: Array<[RegExp, string]> = [
  [/^TMS320F28M35/i, 'target/ti/tms320f28m35x.cfg'],
  [/^TMS320F28M35.*DUAL|^F28M35.*DUAL/i, 'target/ti/tms320f28m35x-dual-core.cfg'],
  [/^TMS320F28/i, ''], // resolved dynamically: tms320<lower>.cfg
  [/^TMS320C28/i, 'target/ti/tms320-generic-scan.cfg'],
  [/^F28M/i, 'target/ti/tms320f28m35x.cfg'],
  [/^F280/i, '']
];

function c2000TargetCandidates(device: string): string[] {
  const lower = device.toLowerCase().replace(/^tms320/, '');
  return [...new Set([
    `target/ti/tms320${lower}.cfg`,
    `target/ti/tms320/generated/${lower}.cfg`,
    `target/ti/tms320/generated/tms320${lower}.cfg`
  ])];
}

function svdCandidatesFor(device: string | undefined): string[] {
  if (!device) return [];
  const lower = device.toLowerCase();
  const stripped = lower.replace(/^tms320/, '');
  const candidates = [`${lower}.svd`, `${stripped}.svd`];
  if (/^tms320/.test(lower)) candidates.unshift(`tms320${stripped}.svd`);
  return [...new Set(candidates)];
}

/** CCS linker variable ${ProjName}/${ProjectName} resolves to the project name. */
export function ccsArtifactBase(artifactName: string | undefined, projectName: string): string {
  return (artifactName || projectName).replace(/\$\{(projname|projectname|project_name)\}/gi, projectName);
}

/** Classify a CCS device/ccsproject into an OpenOCD target family and cfg candidates. */
export function classifyCcsDevice(device: string | undefined, deviceFamily: string | undefined): CcsDeviceMapping {
  const familyRaw = (deviceFamily ?? '').toLowerCase();
  const dev = device ?? '';

  if (/msp430/.test(familyRaw) || /^MSP430/i.test(dev)) {
    return {
      family: 'msp430',
      targetCandidates: [],
      defaultTransport: 'jtag',
      gdbExe: 'msp430-elf-gdb',
      gdbEnvVars: ['MSP430_GDB_BIN'],
      defaultSpeedKHz: 0,
      svdCandidates: [],
      notes: 'This OpenOCD tree ships no MSP430 target configuration; debug via CCS/C2Prog or EnergyTrace instead.'
    };
  }

  if (/c2000|c28x/.test(familyRaw) || /^TMS320[FC]28/i.test(dev) || /^F28/i.test(dev)) {
    const tableHits = C2000_TARGETS.filter(([re]) => re.test(dev)).map(([, p]) => p).filter(Boolean) as string[];
    return {
      family: 'c2000',
      targetCandidates: [...tableHits, ...c2000TargetCandidates(dev), 'target/ti/tms320-generic-scan.cfg'],
      defaultTransport: 'jtag',
      targetCore: 'c2000',
      gdbExe: 'c28x-elf-gdb',
      gdbEnvVars: ['C28X_GDB_BIN', 'GDB_MCU_BIN'],
      defaultSpeedKHz: 6000,
      svdCandidates: [
        ...(/f28m35/i.test(dev) ? ['tms320f28m35x_c28x.svd', 'tms320f28m35x_m3.svd'] : []),
        ...svdCandidatesFor(dev)
      ],
      notes: 'C28x core debug opcodes are disabled in the stock target cfgs until `c28x ir` values are supplied for the board; verify halt/breakpoint behavior on hardware. Flash via a hex2000-generated .hex or C2Prog.'
    };
  }

  const looksArm = /tms470|arm|simplelink|mspm|stellaris|k4|sitara|omap|davinci|am\d|lm\d|tm4|cc\d/i.test(familyRaw)
    || ARM_TARGETS.some(([re]) => re.test(dev))
    || /^(MSPM|MSP4|AM\d|TMS570|LM\d|TM4|CC\d|AFE|66AK|K3)/i.test(dev);
  if (looksArm) {
    const target = ARM_TARGETS.find(([re]) => re.test(dev));
    // Sitara/Keystone names often map to a generated cfg by lowercased device name.
    const dynamic = /^AM\d|^66AK|^K3/i.test(dev)
      ? [`target/ti/tms320/generated/${dev.toLowerCase().replace(/[^a-z0-9]+/g, '')}.cfg`]
      : [];
    const targetCandidates = [...(target ? [target[1]] : []), ...dynamic, 'target/ti/mspm0.cfg'];
    return {
      family: 'arm',
      targetCandidates,
      defaultTransport: 'swd',
      targetCore: 'cortex-m',
      gdbExe: 'arm-none-eabi-gdb',
      gdbEnvVars: ['ARM_GDB_BIN', 'GDB_PATH'],
      defaultSpeedKHz: 1000,
      svdCandidates: svdCandidatesFor(dev),
      notes: target ? undefined : `No known target cfg for '${dev || 'this device'}'; fell back to target/ti/mspm0.cfg — adjust the generated cfg if wrong.`
    };
  }

  return {
    family: 'other',
    targetCandidates: [],
    defaultTransport: 'jtag',
    gdbExe: 'arm-none-eabi-gdb',
    gdbEnvVars: ['ARM_GDB_BIN'],
    defaultSpeedKHz: 0,
    svdCandidates: [],
    notes: `Unrecognized device family${deviceFamily ? ` '${deviceFamily}'` : ''}${dev ? ` / device '${dev}'` : ''}; generate a cfg manually.`
  };
}

/* ---------------- artifact selection ---------------- */

const ARTIFACT_KIND: Array<[RegExp, string]> = [
  [/\.out$/i, 'out'],
  [/\.hex$/i, 'hex'],
  [/\.elf$/i, 'elf'],
  [/\.bin$/i, 'bin'],
  [/\.srec$/i, 'srec'],
  [/\.mot$/i, 'mot'],
  [/\.map$/i, 'map'],
  [/\.d$/i, 'dep']
];

export function artifactKind(name: string): string | undefined {
  // <image>.gdb.elf is the debugger's copy of a C2000 COFF image (ccsGdbElfTask), not a build output
  if (/\.gdb\.elf$/i.test(name)) return undefined;
  for (const [re, kind] of ARTIFACT_KIND) if (re.test(name)) return kind;
  return undefined;
}

/** Pick the debug image (.out/.elf with debug config preferred) and the flash image (.hex/.out/.bin). */
export function chooseCcsArtifacts(artifacts: CcsArtifact[]): { debugImage?: string; programImage?: string } {
  const rank = (a: CcsArtifact) => {
    const cfg = (a.configName ?? '').toLowerCase();
    return cfg.includes('debug') ? 0 : cfg.includes('release') ? 2 : 1;
  };
  const sorted = [...artifacts].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  const debugImage = sorted.find(a => a.kind === 'out' || a.kind === 'elf')?.path;
  const programImage = sorted.find(a => a.kind === 'hex')?.path
    ?? sorted.find(a => a.kind === 'out' || a.kind === 'elf')?.path
    ?? sorted.find(a => a.kind === 'bin' || a.kind === 'srec' || a.kind === 'mot')?.path;
  return { debugImage, programImage };
}

/** True for directories never worth descending into during project scans. */
export function isSkippedDir(name: string): boolean {
  return name === '.git' || name === 'node_modules' || name === '.vs' || name === '.metadata'
    || name === '.theia' || name === '.pio' || name === 'CMakeFiles';
}
