// STM32CubeMX (.ioc) and STM32CubeIDE (.project/.cproject) project model and
// the pure parsers the importer uses. Filesystem-free like shared/mplabx.ts:
// the server gathers file contents, these functions normalize them.

export interface IocPin {
  /** Port pin, e.g. 'PA5'; for a virtual pin (VP_...) the key itself. */
  pin: string;
  /** The raw .ioc key, e.g. 'PC14-OSC32_IN (PC14)'. */
  key: string;
  /** PA5.Signal, e.g. 'GPIO_Output', 'USART2_TX', 'S_TIM2_CH1', 'SharedAnalog_PA0'. */
  signal?: string;
  /** For shared/timer signals: the resolved signal from SH.<signal>.0, e.g. 'ADC1_IN5'. */
  resolvedSignal?: string;
  /** PA5.Mode, e.g. 'Asynchronous'. */
  mode?: string;
  label?: string;
  /** GPIO_PULLUP / GPIO_PULLDOWN / GPIO_NOPULL (GPIO_PuPd or GPIO_Pu). */
  pull?: string;
  /** GPIO_SPEED_FREQ_LOW ... VERY_HIGH. */
  speed?: string;
  /** GPIO_MODE_OUTPUT_PP / _OD / GPIO_MODE_AF_OD / GPIO_MODE_IT_FALLING ... */
  gpioMode?: string;
  /** GPIO_PIN_SET / GPIO_PIN_RESET. */
  pinState?: string;
  locked?: boolean;
  virtual: boolean;
  /** Every <key>.<param> value, unescaped. */
  params: Record<string, string>;
}

export interface IocModel {
  /** Mcu.Name, e.g. 'STM32L476R(C-E-G)Tx'. */
  mcuName?: string;
  /** Mcu.UserName, e.g. 'STM32L476RGTx'. */
  userName?: string;
  /** Mcu.CPN, e.g. 'STM32L476RGT6'. */
  cpn?: string;
  /** Mcu.Package, e.g. 'LQFP64'. */
  package?: string;
  /** Mcu.Family, e.g. 'STM32L4'. */
  family?: string;
  /** Board name when the project was started from a board (board=NUCLEO-L476RG). */
  board?: string;
  /** Mcu.IP0..n, e.g. ['NVIC','RCC','SYS','USART2']. */
  ips: string[];
  pins: IocPin[];
  /** Every RCC.* key without the prefix. */
  rcc: Record<string, string>;
  /** Parameters of the IPs (USART2.BaudRate ...), keyed 'USART2' -> { BaudRate: '115200' }. */
  ipParams: Record<string, Record<string, string>>;
  projectName?: string;
  /** ProjectManager.TargetToolchain, e.g. 'STM32CubeIDE', 'Makefile', 'CMake'. */
  toolchain?: string;
  /** All key/value pairs, unescaped. */
  raw: Record<string, string>;
}

/** Undo the Java-properties escapes the .ioc uses (`\ `, `\:`, `\=`, `\\`, \uXXXX). */
function unescapeProperty(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})|\\(.)/g, (_, hex: string | undefined, ch: string | undefined) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : ch === 'n' ? '\n' : ch === 't' ? '\t' : (ch ?? ''));
}

/** Split an .ioc (Java properties) file into unescaped key/value pairs. */
export function parseProperties(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    // The first '=' or ':' that is not escaped separates key and value.
    let split = -1;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] === '=' || line[i] === ':') { split = i; break; }
    }
    if (split < 0) continue;
    result[unescapeProperty(line.slice(0, split).trim())] = unescapeProperty(line.slice(split + 1).trim());
  }
  return result;
}

const PORT_PIN_RE = /^(P[A-K]\d{1,2})(?![0-9])/;

/** 'PC14-OSC32_IN (PC14)' -> 'PC14'; 'VP_SYS_VS_Systick' -> undefined. */
export function iocPortPin(key: string): string | undefined {
  return PORT_PIN_RE.exec(key)?.[1];
}

/** Parse a CubeMX .ioc into MCU, pins, IPs and RCC settings. */
export function parseIoc(text: string): IocModel {
  const raw = parseProperties(text);
  const model: IocModel = {
    mcuName: raw['Mcu.Name'],
    userName: raw['Mcu.UserName'],
    cpn: raw['Mcu.CPN'],
    package: raw['Mcu.Package'],
    family: raw['Mcu.Family'],
    board: raw.board && raw.board !== 'custom' ? raw.board : undefined,
    ips: [],
    pins: [],
    rcc: {},
    ipParams: {},
    projectName: raw['ProjectManager.ProjectName'],
    toolchain: raw['ProjectManager.TargetToolchain'],
    raw
  };

  const ipEntries = Object.entries(raw)
    .filter(([key]) => /^Mcu\.IP\d+$/.test(key))
    .sort((a, b) => Number(a[0].slice(6)) - Number(b[0].slice(6)));
  model.ips = ipEntries.map(([, value]) => value);

  const pinKeys = Object.entries(raw)
    .filter(([key]) => /^Mcu\.Pin\d+$/.test(key))
    .sort((a, b) => Number(a[0].slice(7)) - Number(b[0].slice(7)))
    .map(([, value]) => value);
  // Pins that only appear as <key>.Signal (older files without Mcu.Pin*) count as well.
  for (const key of Object.keys(raw)) {
    const match = /^(.+)\.Signal$/.exec(key);
    if (match && !pinKeys.includes(match[1]) && (iocPortPin(match[1]) || match[1].startsWith('VP_'))) pinKeys.push(match[1]);
  }

  for (const key of pinKeys) {
    const params: Record<string, string> = {};
    const prefix = `${key}.`;
    for (const [k, v] of Object.entries(raw)) if (k.startsWith(prefix)) params[k.slice(prefix.length)] = v;
    const port = iocPortPin(key);
    const signal = params.Signal;
    let resolvedSignal: string | undefined;
    if (signal && (signal.startsWith('SharedAnalog_') || signal.startsWith('S_'))) {
      // SH.<signal>.0=ADC1_IN5 or SH.S_TIM2_CH1.0=TIM2_CH1,PWM Generation1 CH1
      resolvedSignal = raw[`SH.${signal}.0`]?.split(',')[0]?.trim() || (signal.startsWith('S_') ? signal.slice(2) : undefined);
    }
    model.pins.push({
      pin: port ?? key,
      key,
      signal,
      resolvedSignal,
      mode: params.Mode,
      label: params.GPIO_Label || undefined,
      pull: params.GPIO_PuPd ?? params.GPIO_Pu,
      speed: params.GPIO_Speed,
      gpioMode: params.GPIO_ModeDefaultOutputPP ?? params.GPIO_ModeDefaultEXTI ?? params.GPIO_Mode ?? params.GPIO_ModeDefaultPP,
      pinState: params.PinState,
      locked: params.Locked === 'true',
      virtual: !port,
      params
    });
  }

  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith('RCC.')) model.rcc[key.slice(4)] = value;
    const ipMatch = /^([A-Z][A-Z0-9_]*)\.([A-Za-z_][\w-]*)$/.exec(key);
    if (ipMatch && model.ips.includes(ipMatch[1]) && ipMatch[1] !== 'RCC') {
      (model.ipParams[ipMatch[1]] ??= {})[ipMatch[2]] = value;
    }
  }
  return model;
}

/** The orderable part number without package/temperature suffix: 'STM32L476RGTx' -> 'STM32L476RG'. */
export function stm32DeviceName(userName: string | undefined): string | undefined {
  if (!userName) return undefined;
  // Drop the package letter + 'x' (Mcu.UserName) or + temperature digit (CPN): STM32L476RGTx / STM32L476RGT6.
  return userName.trim().replace(/[A-Z](x|X|\d)$/, '').toUpperCase();
}

/** The SoC line used by board packages: 'STM32L476RGTx' -> 'STM32L476'. */
export function stm32Line(device: string | undefined): string | undefined {
  // STM32 + series letter(s) + 2-3 digits: STM32L476, STM32F411, STM32WB55, STM32G071.
  const match = /^(STM32(?:MP\d|WBA|WB|WL|[A-Z])\d{2,3})/i.exec(device ?? '');
  return match?.[1].toUpperCase();
}

/* ---------------- STM32CubeIDE .cproject ---------------- */

export interface Stm32BuildConfig {
  name: string;
  artifactName?: string;
  artifactExtension?: string;
}

export interface CubeIdeCproject {
  /** target_mcu, e.g. 'STM32L476RGTx'. */
  targetMcu?: string;
  /** target_board, e.g. 'NUCLEO-L476RG'. */
  targetBoard?: string;
  configs: Stm32BuildConfig[];
  /** True when the .cproject comes from STM32CubeIDE (com.st.stm32cube toolchain). */
  isCubeIde: boolean;
}

export function parseCubeIdeCproject(text: string): CubeIdeCproject {
  const option = (suffix: string): string | undefined => {
    const re = new RegExp(`superClass="com\\.st\\.stm32cube\\.ide\\.mcu\\.gnu\\.managedbuild\\.option\\.${suffix}"[^>]*?value="([^"]*)"`);
    const reversed = new RegExp(`value="([^"]*)"[^>]*?superClass="com\\.st\\.stm32cube\\.ide\\.mcu\\.gnu\\.managedbuild\\.option\\.${suffix}"`);
    return (re.exec(text)?.[1] ?? reversed.exec(text)?.[1])?.trim() || undefined;
  };
  const configs: Stm32BuildConfig[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/<configuration\s[^>]*>/g)) {
    const tag = match[0];
    const name = /\bname="([^"]+)"/.exec(tag)?.[1];
    if (!name || !/buildArtefactType|artifactName/.test(tag) || seen.has(name)) continue;
    seen.add(name);
    configs.push({
      name,
      artifactName: /artifactName="([^"]*)"/.exec(tag)?.[1] || undefined,
      artifactExtension: /artifactExtension="([^"]*)"/.exec(tag)?.[1] || undefined
    });
  }
  return {
    targetMcu: option('target_mcu'),
    targetBoard: option('target_board'),
    configs,
    isCubeIde: /com\.st\.stm32cube/.test(text)
  };
}

/* ---------------- device -> OpenOCD mapping ---------------- */

export interface Stm32DeviceMapping {
  /** Series, e.g. 'L4', 'G0', 'WB', 'MP15'. */
  series?: string;
  /** Target cfg candidates relative to the OpenOCD script root, in preference order. */
  targetCandidates: string[];
  /** SVD file name candidates (ST device pack / CubeIDE names). */
  svdCandidates: string[];
  notes?: string;
}

export function classifyStm32Device(device: string | undefined): Stm32DeviceMapping {
  const dev = (device ?? '').toUpperCase();
  const match = /^STM32(MP\d|WBA|WB|WL|H7R|H7S|[A-Z])(\d)/.exec(dev);
  if (!match) {
    return { targetCandidates: [], svdCandidates: [], notes: `'${device ?? ''}' is not an STM32 part number; pick the target cfg by hand.` };
  }
  const [, letters, digit] = match;
  const lower = letters.toLowerCase();
  const candidates: string[] = [];
  if (letters === 'MP1' || letters === 'MP2') {
    const sub = /^STM32MP(\d\d)/.exec(dev)?.[1] ?? '';
    candidates.push(`target/st/stm32mp${sub}x.cfg`, `target/stm32mp${sub}x.cfg`);
  } else if (letters === 'H7R' || letters === 'H7S') {
    candidates.push('target/stm32h7rsx.cfg');
  } else if (letters === 'WBA') {
    candidates.push(`target/stm32wba${digit}x.cfg`);
  } else if (letters === 'WB' || letters === 'WL') {
    candidates.push(`target/stm32${lower}x.cfg`);
  } else {
    const series = `${lower}${digit}`;
    // stm32l0/l1 have no trailing 'x'; most others do.
    candidates.push(`target/stm32${series}x.cfg`, `target/stm32${series}.cfg`);
  }
  // SVD names in ST packs: STM32L476.svd / STM32L4x6.svd / STM32F411.svd.
  const line = stm32Line(dev);
  const svdCandidates = line ? [`${line}.svd`, `${line.slice(0, -1)}x.svd`, `${line.slice(0, -2)}x${line.slice(-1)}.svd`] : [];
  return { series: `${letters}${digit}`, targetCandidates: candidates, svdCandidates };
}

/* ---------------- project and import result ---------------- */

export interface Stm32Artifact {
  path: string;
  kind: 'elf' | 'hex' | 'bin';
  configName?: string;
}

export interface Stm32Project {
  /** .project <name>, else the .ioc ProjectName, else the folder name. */
  name: string;
  dir: string;
  iocPath?: string;
  cprojectPath?: string;
  /** Part number without package suffix, e.g. 'STM32L476RG'. */
  device?: string;
  /** Where the device came from: 'ioc' | 'cproject' | 'startup'. */
  deviceSource?: string;
  /** Mcu.UserName / target_mcu as written, e.g. 'STM32L476RGTx'. */
  userName?: string;
  package?: string;
  board?: string;
  toolchain?: string;
  buildConfigs: Stm32BuildConfig[];
  startupFiles: string[];
  linkerScripts: string[];
  artifacts: Stm32Artifact[];
  debugElf?: string;
  programImage?: string;
  mapping: Stm32DeviceMapping;
  /** .ioc summary for the table. */
  iocPins?: number;
  iocIps?: string[];
  sysclkHz?: number;
  warnings: string[];
}

export interface Stm32ImportResult {
  root: string;
  projects: Stm32Project[];
  warnings: string[];
}

/** 'startup_stm32l476rgtx.s' -> 'STM32L476RG'. */
export function deviceFromStartup(fileName: string): string | undefined {
  const match = /startup_(stm32[a-z0-9]+)\.s$/i.exec(fileName);
  if (!match) return undefined;
  return stm32DeviceName(match[1].toUpperCase());
}

/** Debug image: an .elf of a 'Debug' config first; program image: .hex, else the ELF. */
export function chooseStm32Artifacts(artifacts: Stm32Artifact[]): { debugElf?: string; programImage?: string } {
  const rank = (a: Stm32Artifact) => /debug/i.test(a.configName ?? a.path) ? 0 : /release/i.test(a.configName ?? a.path) ? 2 : 1;
  const sorted = [...artifacts].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  const debugElf = sorted.find(a => a.kind === 'elf')?.path;
  return { debugElf, programImage: debugElf ?? sorted.find(a => a.kind === 'hex')?.path ?? sorted.find(a => a.kind === 'bin')?.path };
}
