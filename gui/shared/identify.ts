// Which chip sits behind a debug probe: the OpenOCD script that reads it, the parser of its output, and the decision
// which target configuration fits. No I/O here; server/identify.ts runs the script.
//
// The script is read-only. It attaches a MEM-AP target (OpenOCD's mem_ap: no core control, so nothing halts and
// nothing resets; reset_config none) and reads:
//   1. the SWD DPIDR, the CPUID at 0xE000ED00 and the first ROM table's designer and part (all debug registers);
//   2. only then, for a known designer, that vendor's device-ID register (STM32 DBGMCU_IDCODE, Nordic FICR
//      INFO.PART, TI MSPM0 DEVICEID, TI TM4C DID0/DID1).
// A register of an unknown chip is never read, since some peripheral registers change state when read.

import type { DetectedAdapter } from './protocol';

export interface ChipIdentity {
  adapterId: string;
  /** Interface cfg used (relative to interface/), and the serial that picked the probe. */
  interfaceCfg?: string;
  serial?: string;
  ok: boolean;
  /** One line for people: "STM32L47x/L48x (DEV_ID 0x415, rev 0x1007), Cortex-M4". */
  summary: string;
  device?: string;
  core?: string;
  designer?: string;
  dpidr?: string;
  cpuid?: string;
  deviceId?: string;
  /** Target configurations (relative to target/) that fit, best first; only ones in the catalog when known. */
  targets: string[];
  notes: string[];
  /** OpenOCD's output, for the details view. */
  log: string;
}

export interface ProbePlan {
  kind: 'swd' | 'jtag' | 'unsupported';
  interfaceCfg?: string;
  reason?: string;
}

const SWD_PROBES = /stlink|st-link|jlink|cmsis-dap|xds110|picoprobe|kitprog|nulink|linkdap|esp_usb_jtag/i;

/** How a detected adapter can be asked for its chip. */
export function probePlan(adapter: DetectedAdapter): ProbePlan {
  if (adapter.vendorId === '04d8' || /pickit|icd ?[345]|microchip/i.test(`${adapter.name} ${adapter.description ?? ''}`)) {
    return { kind: 'unsupported', reason: 'PIC/dsPIC: reading the device ID needs ICSP programming mode, which resets the chip, so it is not done automatically' };
  }
  const cfg = adapter.suggestedConfigs[0];
  if (!cfg) return { kind: 'unsupported', reason: 'no OpenOCD interface configuration is known for this adapter' };
  const swd = SWD_PROBES.test(cfg) || /\bswd\b/i.test(adapter.transport ?? '');
  return { kind: swd ? 'swd' : 'jtag', interfaceCfg: cfg };
}

const portsOff = [
  'if {[catch {gdb port disabled}]} { gdb_port disabled }',
  'if {[catch {telnet port disabled}]} { telnet_port disabled }',
  'if {[catch {tcl port disabled}]} { tcl_port disabled }'
];

function header(interfaceCfg: string, serial: string | undefined, transport: string, product?: string): string[] {
  return [
    `source [find interface/${interfaceCfg}]`,
    ...(serial ? [`adapter serial ${serial}`] : []),
    // An interface file may name another product string than this probe reports (FTDI boards): use the real one.
    ...(product ? [`catch {adapter usb product_name {${product.replace(/[{}\\]/g, '')}}}`] : []),
    `transport select ${transport}`,
    'adapter speed 1000',
    'reset_config none',
    ...portsOff
  ];
}

/** Tcl that prints "IDENT <key> <value>" lines; the vendor register is read only for a known designer. */
const READ_IDS = String.raw`
proc ident_rd {a} { if {[catch {set v [read_memory $a 32 1]} e]} { return ERR }; return [format 0x%08x [lindex $v 0]] }
proc ident_say {k v} { echo "IDENT $k $v" }
set dpidr ""
catch { set dpidr [format 0x%08x [chip.dap dpreg 0]]; ident_say dpidr $dpidr }
# DPv2 TARGETID (DP bank 2, 0x4): names the chip vendor where the ROM table is ARM's own (TI MSPM0, RP2040)
set tdesigner ""
if {$dpidr ne "" && (($dpidr >> 12) & 0xf) >= 2} {
  if {![catch {set tid [chip.dap dpreg 0x24]}]} { ident_say targetid [format 0x%08x $tid]; set tdesigner [format %03x [expr {($tid >> 1) & 0x7ff}]] }
}
set cpuid [ident_rd 0xE000ED00]
ident_say cpuid $cpuid
set info ""
catch { set info [chip.dap info 0] }
set designer ""
set part ""
regexp {Designer is 0x([0-9a-fA-F]+)} $info -> designer
regexp {Part is 0x([0-9a-fA-F]+)} $info -> part
ident_say designer $designer
ident_say part $part
set pn 0
if {$cpuid ne "ERR"} { set pn [expr {($cpuid >> 4) & 0xfff}] }
set vendor [string tolower $designer]
if {($vendor eq "" || $vendor eq "23b") && $tdesigner ne "" && $tdesigner ne "000" && $tdesigner ne "7ff"} { set vendor $tdesigner }
ident_say vendor $vendor
switch -- $vendor {
  020 {
    if {$pn == 0xc20 || $pn == 0xc60} { set addrs {0x40015800} } elseif {$pn == 0xd21} { set addrs {0xE0044000 0x44024000} } elseif {$pn == 0xc27} { set addrs {0x5C001000 0xE0042000} } else { set addrs {0xE0042000} }
    foreach a $addrs { set v [ident_rd $a]; ident_say mem:$a $v; if {$v ne "ERR" && $v ne "0x00000000"} break }
  }
  244 { foreach a {0x10000100 0x10000104} { ident_say mem:$a [ident_rd $a] } }
  017 {
    if {$pn == 0xc60} { foreach a {0x41C40004 0x41C40008 0x41C40018} { ident_say mem:$a [ident_rd $a] } } elseif {$pn == 0xc23 || $pn == 0xc24} { foreach a {0x400FE000 0x400FE004} { ident_say mem:$a [ident_rd $a] } }
  }
}
`;

/** The OpenOCD script for an SWD probe (dapdirect on an ST-LINK, as any DAP probe). */
export function swdScript(interfaceCfg: string, serial?: string): string {
  return [
    ...header(interfaceCfg, serial, 'swd'),
    'swd newdap chip cpu -enable',
    'dap create chip.dap -chain-position chip.cpu',
    'target create chip.ap mem_ap -dap chip.dap -ap-num 0',
    'init',
    READ_IDS,
    'shutdown',
    ''
  ].join('\n');
}

/** ST-LINK with firmware that has no DAP mode: HLA. A cortex_m target examines without halting the core. */
export function hlaScript(interfaceCfg: string, serial?: string): string {
  return [
    ...header(interfaceCfg, serial, 'hla_swd'),
    'hla newtap chip cpu -expected-id 0',
    'dap create chip.dap -chain-position chip.cpu',
    'target create chip.ap cortex_m -dap chip.dap',
    'init',
    READ_IDS,
    'shutdown',
    ''
  ].join('\n');
}

/** JTAG probes: no taps declared, so OpenOCD auto-probes the chain and prints each IDCODE. */
export function jtagScript(interfaceCfg: string, serial?: string, product?: string): string {
  return [...header(interfaceCfg, serial, 'jtag', product), 'init', 'shutdown', ''].join('\n');
}

/** An ST-LINK refusing DAP mode: retry with hlaScript. */
export function needsHla(output: string): boolean {
  return /dapdirect|does not support|not supported by|firmware (?:version|too old)|requires.*(?:firmware|V2J2[4-9])/i.test(output) && /stlink|st-link/i.test(output);
}

export interface ParsedIdent {
  values: Record<string, string>;
  taps: Array<{ idcode: string; mfg: string; mfgName?: string; part: string; version: string }>;
  errors: string[];
  voltage?: string;
}

export function parseIdentOutput(output: string): ParsedIdent {
  const values: Record<string, string> = {};
  const taps: ParsedIdent['taps'] = [];
  const errors: string[] = [];
  let voltage: string | undefined;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const ident = /^IDENT (\S+) ?(.*)$/.exec(line);
    if (ident) { values[ident[1]] = ident[2].trim(); continue; }
    const tap = /tap\/device found: 0x([0-9a-f]+) \(mfg: 0x([0-9a-f]+)(?: \(([^)]*)\))?, part: 0x([0-9a-f]+), ver: 0x([0-9a-f]+)\)/i.exec(line);
    if (tap) { taps.push({ idcode: `0x${tap[1]}`, mfg: `0x${tap[2]}`, mfgName: tap[3], part: `0x${tap[4]}`, version: `0x${tap[5]}` }); continue; }
    const volt = /Target voltage: ([\d.]+)/.exec(line);
    if (volt) voltage = volt[1];
    if (/^Error\b/.test(line) && !/Failed to read memory at/.test(line)) errors.push(line.replace(/^Error:\s*/, ''));
  }
  return { values, taps, errors, voltage };
}

const CORES: Record<number, string> = {
  0xc20: 'Cortex-M0', 0xc60: 'Cortex-M0+', 0xc21: 'Cortex-M1', 0xc23: 'Cortex-M3', 0xc24: 'Cortex-M4', 0xc27: 'Cortex-M7',
  0xd20: 'Cortex-M23', 0xd21: 'Cortex-M33', 0xd22: 'Cortex-M55', 0xd23: 'Cortex-M85', 0xd24: 'Cortex-M52', 0xd31: 'Cortex-M35P'
};

export function coreName(cpuid: string | undefined): string | undefined {
  if (!cpuid || !/^0x[0-9a-f]+$/i.test(cpuid)) return undefined;
  const value = parseInt(cpuid, 16);
  if (!value) return undefined;
  const name = CORES[(value >>> 4) & 0xfff];
  return name ? `${name} r${(value >>> 20) & 0xf}p${value & 0xf}` : `CPUID ${cpuid}`;
}

const DESIGNERS: Record<string, string> = {
  '020': 'STMicroelectronics', '244': 'Nordic Semiconductor', '017': 'Texas Instruments', '015': 'NXP', '01f': 'Microchip (Atmel)',
  '23b': 'ARM', '927': 'Raspberry Pi', '00e': 'Freescale (NXP)', '43b': 'Arm China', '751': 'GigaDevice', '041': 'Renesas',
  '0da': 'Nuvoton', '21f': 'Silicon Labs', '0e4': 'Infineon/Cypress', '434': 'Cypress', '03b': 'Ambiq', '6f2': 'Espressif'
};

/** STM32 DBGMCU DEV_ID -> [name, target cfg]. */
const STM32: Record<number, [string, string]> = {};
const stm = (cfg: string, family: string, ids: number[], names: Record<number, string> = {}) =>
  ids.forEach(id => { STM32[id] = [names[id] ?? family, cfg]; });
stm('stm32f0x.cfg', 'STM32F0', [0x440, 0x442, 0x444, 0x445, 0x448]);
stm('stm32f1x.cfg', 'STM32F1', [0x410, 0x412, 0x414, 0x418, 0x420, 0x428, 0x430], { 0x410: 'STM32F1 medium-density', 0x414: 'STM32F1 high-density' });
stm('stm32f2x.cfg', 'STM32F2', [0x411]);
stm('stm32f3x.cfg', 'STM32F3', [0x422, 0x432, 0x438, 0x439, 0x446]);
stm('stm32f4x.cfg', 'STM32F4', [0x413, 0x419, 0x421, 0x423, 0x431, 0x433, 0x434, 0x441, 0x458, 0x463], { 0x413: 'STM32F405/407/415/417', 0x419: 'STM32F42x/F43x', 0x431: 'STM32F411' });
stm('stm32f7x.cfg', 'STM32F7', [0x449, 0x451, 0x452]);
stm('stm32h7x.cfg', 'STM32H7', [0x450, 0x480, 0x483], { 0x450: 'STM32H74x/H75x' });
stm('stm32h7rsx.cfg', 'STM32H7R/S', [0x485]);
stm('stm32h5x.cfg', 'STM32H5', [0x474, 0x478, 0x484]);
stm('stm32l0.cfg', 'STM32L0', [0x417, 0x425, 0x447, 0x457]);
stm('stm32l1.cfg', 'STM32L1', [0x416, 0x427, 0x429, 0x436, 0x437]);
stm('stm32l4x.cfg', 'STM32L4', [0x415, 0x435, 0x461, 0x462, 0x464, 0x470, 0x471], { 0x415: 'STM32L47x/L48x', 0x435: 'STM32L43x/L44x', 0x462: 'STM32L45x/L46x' });
stm('stm32l5x.cfg', 'STM32L5', [0x472]);
stm('stm32g0x.cfg', 'STM32G0', [0x456, 0x460, 0x466, 0x467], { 0x460: 'STM32G07x/G08x', 0x466: 'STM32G03x/G04x' });
stm('stm32g4x.cfg', 'STM32G4', [0x468, 0x469, 0x479], { 0x469: 'STM32G47x/G48x' });
stm('stm32u0x.cfg', 'STM32U0', [0x459, 0x489]);
stm('stm32u5x.cfg', 'STM32U5', [0x455, 0x476, 0x481, 0x482]);
stm('stm32wbx.cfg', 'STM32WB', [0x494, 0x495, 0x496]);
stm('stm32wlx.cfg', 'STM32WL', [0x497]);
stm('stm32c0x.cfg', 'STM32C0', [0x443, 0x453, 0x44c, 0x493, 0x44d]);

/** TI MSPM0 DEVICEID PARTNUM -> family. */
const MSPM0_FAMILIES: Record<number, string> = { 0xbb82: 'MSPM0L', 0xbb9f: 'MSPM0Lx22x', 0xbb88: 'MSPM0G', 0xbba9: 'MSPM0G', 0xbbbc: 'MSPM0G', 0xbba1: 'MSPM0C' };
/** MSPM0C USERID variant -> package (OpenOCD mspm0.c, TI data sheet table "device identification"). */
const MSPM0C_PACKAGES: Record<number, string> = { 0x70: 'MSPS003F4 PW20', 0x71: 'DGS20', 0x73: 'RUK (WQFN-20)', 0x75: 'DYY (SOT-16)', 0x77: 'DDF (SOT-8)', 0x79: 'DSG (WSON-8)' };

/**
 * TI MSPM0 factory region: DEVICEID (0x41C40004: TI's JEP106 code 0x17 in bits 11:1, family in 27:12),
 * USERID (0x41C40008: part 15:0, variant 23:16) and SRAMFLASH (0x41C40018: main flash KB 11:0, SRAM KB 25:16).
 */
export function decodeMspm0(deviceId: number, userId?: number, sramFlash?: number): { name: string; targets: string[]; notes: string[] } | undefined {
  if (!(deviceId & 1) || ((deviceId >>> 1) & 0x7ff) !== 0x17) return undefined;
  const partNum = (deviceId >>> 12) & 0xffff;
  const family = MSPM0_FAMILIES[partNum];
  const flashKb = sramFlash !== undefined ? sramFlash & 0xfff : undefined;
  const sramKb = sramFlash !== undefined ? (sramFlash >>> 16) & 0x3ff : undefined;
  const memory = flashKb ? `${flashKb} KB flash, ${sramKb} KB SRAM` : '';
  const notes: string[] = [];
  let part = family ?? `MSPM0 (part 0x${partNum.toString(16)})`;
  const targets: string[] = [];
  if (family === 'MSPM0C' && flashKb) {
    // C1103 and C1104 share the die ID; the flash the factory region reports tells them apart
    part = flashKb <= 8 ? 'MSPM0C1103' : 'MSPM0C1104';
    targets.push(`ti/${part.toLowerCase()}.cfg`);
    const variant = userId !== undefined ? (userId >>> 16) & 0xff : undefined;
    if (variant !== undefined && MSPM0C_PACKAGES[variant]) part += ` ${MSPM0C_PACKAGES[variant]}`;
  }
  targets.push('ti/mspm0.cfg');
  const user = userId !== undefined ? `, USERID 0x${(userId >>> 0).toString(16)}` : '';
  if (memory) notes.push(`Factory region: ${memory}, silicon version ${deviceId >>> 28}.`);
  return { name: `TI ${part} (DEVICEID 0x${(deviceId >>> 0).toString(16)}${user}${memory ? `; ${memory}` : ''})`, targets, notes };
}

/** Catalog keywords per designer, for chips without an exact table entry. */
const VENDOR_WORDS: Record<string, RegExp> = {
  '020': /^stm32/, '244': /^nordic\//, '017': /^ti\//, '015': /lpc|kinetis|kx|k[0-9]+|imx|nxp/, '01f': /atsam|sam[0-9a-z]|at91|microchip/,
  '927': /rp2040|rp2350/, '751': /gd32/, '041': /renesas|ra[0-9]/, '0da': /numicro|nuvoton|m4|m0/, '21f': /efm32|efr32|silabs/,
  '0e4': /psoc|cy|infineon|xmc/, '434': /psoc|cy/, '03b': /ambiq|apollo/
};

/** Pick the target configurations for a parsed identification. ``catalog`` (paths under target/) filters them. */
export function identifyChip(parsed: ParsedIdent, catalog?: string[]): Omit<ChipIdentity, 'adapterId' | 'interfaceCfg' | 'serial' | 'log'> {
  const have = (cfg: string) => !catalog || catalog.includes(cfg);
  const values = parsed.values;
  const notes: string[] = [];
  const core = coreName(values.cpuid);
  // the vendor the script settled on (TARGETID or a vendor signature) wins over ARM's own ROM table
  const rawDesigner = values.vendor || values.designer || '';
  const designerCode = rawDesigner.toLowerCase().replace(/^0+(?=...)/, '').padStart(3, '0');
  const designer = rawDesigner ? DESIGNERS[designerCode] ?? `JEP106 0x${designerCode}` : undefined;
  const mem = (address: string) => {
    const entry = Object.entries(values).find(([key]) => key.toLowerCase() === `mem:${address.toLowerCase()}`);
    const value = entry?.[1];
    return value && value !== 'ERR' && !/^0x0+$/.test(value) ? parseInt(value, 16) : undefined;
  };

  // JTAG chains: report the taps; their IDCODEs do not name an OpenOCD target by themselves.
  if (parsed.taps.length && !values.cpuid) {
    const taps = parsed.taps.map(t => `${t.idcode} (${t.mfgName ?? `mfg ${t.mfg}`}, part ${t.part})`);
    return { ok: true, summary: `JTAG chain: ${taps.join('; ')}`, targets: [], notes: ['Pick the target from the IDCODE manufacturer and part.'] };
  }
  if (!values.cpuid || values.cpuid === 'ERR') {
    const why = parsed.errors[0] ?? 'no answer from the debug port';
    if (/cannot read IDR|DP.*(?:error|fail)|no device found|connect.*fail|failed to connect/i.test(why)) notes.push('Is a target connected and powered? Check the cable, VTref and that SWD is not disabled by the firmware.');
    if (parsed.voltage && Number(parsed.voltage) < 1.5) notes.push(`Target voltage ${parsed.voltage} V: the target looks unpowered.`);
    return { ok: false, summary: why, targets: [], notes };
  }

  let device: string | undefined;
  let deviceId: string | undefined;
  let targets: string[] = [];

  if (designerCode === '020' || /^stm/i.test(designer ?? '')) {
    const idcode = mem('0xE0042000') ?? mem('0x40015800') ?? mem('0x5C001000') ?? mem('0xE0044000') ?? mem('0x44024000');
    const devId = idcode !== undefined ? idcode & 0xfff : values.part ? parseInt(values.part, 16) : undefined;
    if (devId !== undefined) {
      deviceId = `0x${devId.toString(16)}`;
      const known = STM32[devId];
      const rev = idcode !== undefined ? `, rev 0x${(idcode >>> 16).toString(16)}` : '';
      device = `${known?.[0] ?? 'STM32'} (DEV_ID ${deviceId}${rev})`;
      if (known && have(known[1])) targets = [known[1]];
      if (!known) notes.push(`DEV_ID ${deviceId} is not in the table; pick the STM32 family by hand.`);
    }
  } else if (designerCode === '244') {
    const part = mem('0x10000100');
    if (part !== undefined) {
      const hex = part.toString(16);
      deviceId = `0x${hex}`;
      device = `nRF${hex}`;
      const family = hex.startsWith('51') ? 'nordic/nrf51.cfg' : hex.startsWith('52') ? 'nordic/nrf52.cfg' : undefined;
      if (family && have(family)) targets = [family];
    } else {
      device = 'Nordic nRF (FICR not readable: nRF53/nRF91/nRF54?)';
    }
  } else if (designerCode === '017') {
    const mspm0 = mem('0x41C40004');
    const did1 = mem('0x400FE004');
    const ti = mspm0 !== undefined ? decodeMspm0(mspm0, mem('0x41C40008'), mem('0x41C40018')) : undefined;
    if (ti) {
      deviceId = `0x${(mspm0! >>> 0).toString(16)}`;
      device = ti.name;
      targets = ti.targets.filter(have).slice(0, 1);
      if (!targets.length && have('ti/mspm0.cfg')) targets = ['ti/mspm0.cfg'];
      notes.push(...ti.notes);
    } else if (did1 !== undefined) {
      deviceId = `0x${did1.toString(16)}`;
      device = `TI Stellaris/Tiva C (DID1 ${deviceId})`;
      if (have('ti/stellaris.cfg')) targets = ['ti/stellaris.cfg'];
    }
  }

  if (!targets.length && catalog && VENDOR_WORDS[designerCode]) {
    const words = VENDOR_WORDS[designerCode];
    const candidates = catalog.filter(cfg => words.test(cfg)).slice(0, 8);
    if (candidates.length) {
      targets = candidates;
      notes.push(`No exact match: ${candidates.length} ${designer ?? ''} configuration${candidates.length === 1 ? '' : 's'} to choose from.`);
    }
  }

  const summary = [device ?? designer ?? 'Unknown chip', core].filter(Boolean).join(', ');
  return { ok: true, summary, device, core, designer, dpidr: values.dpidr, cpuid: values.cpuid, deviceId, targets, notes };
}
