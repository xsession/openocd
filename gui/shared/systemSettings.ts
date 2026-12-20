// System settings of a firmware project, carried into the pin_configurator project (tabs.system) and back.
//
// What pin_configurator's pin model cannot hold: the clock (oscillator, PLL, dividers), the watchdog, the
// configuration bits / fuses, debug and power settings, and the memory layout of the linker files. Each
// setting keeps where it was found (the .ioc key, or the file, line and line text), so a value edited in
// pin_configurator is written back in place, in the project's own file, and nothing else in it changes.
//
//   STM32 (.ioc)       RCC.*, IWDG.*, WWDG.*, SYS.*, PWR.*, NVIC.PriorityGroup     + .ld MEMORY regions
//   PIC / dsPIC        #pragma config, _FOSC(...) macros, FCY/_XTAL_FREQ defines,
//                      PLLFBD / CLKDIV / OSCTUN / RCON writes, __builtin_write_OSCCON* + .gld MEMORY regions
//   TI C2000 (no SysConfig)  DSP28_PLLCR / DSP28_DIVSEL / CPU_RATE / DEVICE_* defines, SysCtrlRegs / ClkCfgRegs /
//                      WdRegs writes, DisableDog / SysCtl_* calls (shown, not edited)        + .cmd MEMORY regions

export type SysGroup = 'clock' | 'watchdog' | 'config' | 'debug' | 'power' | 'memory' | 'ramfunc' | 'other';
export type SysFamily = 'stm32' | 'dspic33' | 'dspic30' | 'pic24' | 'pic' | 'c2000' | 'other';

export interface SysSource {
  /** ioc: key=value line; pragma: #pragma config K = V; macro: _FOSC(args); define: #define K V;
   *  assign: register write; call: a function call (read only); linker: MEMORY region origin/length;
   *  ramfunc: a function and its RAM marker; section: the load/run region of a RAM function section. */
  kind: 'ioc' | 'pragma' | 'macro' | 'define' | 'assign' | 'call' | 'linker' | 'ramfunc' | 'section';
  /** Project-relative path, forward slashes. */
  file: string;
  line: number;
  /** The line as it was read: found again by its text when lines moved since. */
  text: string;
  /** What is searched on the line before the value: the key, register or region name. */
  key: string;
  /** ramfunc: the text that puts it in RAM (its own line, or a token on the definition line). */
  marker?: string;
  /** ramfunc: the definition line (`void f(void) {`), where a new marker goes before. */
  def?: string;
  /** ramfunc: the marker a move into RAM writes (the project's own kind). */
  newMarker?: string;
}

export interface SysItem {
  id: string;
  group: SysGroup;
  name: string;
  value: string;
  /** The value in the project when it was read; write-back changes only items whose value differs. */
  original: string;
  readOnly?: boolean;
  options?: string[];
  help?: string;
  /**
   * Added in pin_configurator (its clock tree editor): the project does not set it yet. `original` is ''.
   * ioc: the key is appended to the .ioc; pragma: `#pragma config KEY = VALUE` goes in after the source line
   * (an existing #pragma config of the same file).
   */
  added?: boolean;
  source: SysSource;
}

export interface SystemSettings {
  version: 1;
  family: SysFamily;
  device?: string;
  items: SysItem[];
  /** Worked out from the values when read: { 'SYSCLK': '80 MHz', 'watchdog': 'off', 'FLASH': '128 KiB @ 0x8000000' }. */
  derived: Record<string, string>;
  notes: string[];
}

export interface TextFile { path: string; text: string }

import { applyRamItem, scanRamFunctions } from './ramFunctions';

export function familyOf(kind: 'stm32' | 'mplabx' | 'ccs', device?: string): SysFamily {
  const d = (device ?? '').toUpperCase();
  if (kind === 'stm32') return 'stm32';
  if (kind === 'ccs') return /^(TMS320)?F?28|C28/.test(d) || !d ? 'c2000' : 'other';
  if (/^DSPIC33/.test(d)) return 'dspic33';
  if (/^DSPIC30/.test(d)) return 'dspic30';
  if (/^PIC24/.test(d)) return 'pic24';
  return 'pic';
}

/* ---------------- helpers ---------------- */

const blankComments = (text: string) => text
  .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
  .replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length));

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;
const lineText = (text: string, line: number) => (text.split('\n')[line - 1] ?? '').replace(/\r$/, '');

function groupOf(name: string): SysGroup {
  if (/IWDG|WWDG|WDT|WDOG|WDCR|WDPS|WDTPS|FWDT|WINDIS|FWPSA|SWDTEN|Dog\b|Watchdog/i.test(name)) return 'watchdog';
  if (/^SYS\.|ICS|JTAG|DEBUG|BKBUG|DBG|SWD/i.test(name)) return 'debug';
  if (/^PWR\.|BOR|POR\b|PWRT|LPMCR|VREG|LPOL/i.test(name)) return 'power';
  if (/GCP|GWRP|GSS|BWRP|BSS|SWRP|SSS|RBS|\bCP\b|CPD|SECURITY|CSM|FLASH\.|IOL1WAY|ALTI2C|PWMPIN|HPOL|PWMLOCK/i.test(name)) return 'config';
  if (/RCC\.|CLK|OSC|PLL|FNOSC|POSCMD|FCKSM|IESO|FPR|HSE|HSI|LSE|LSI|MSI|SYSCLK|AHB|APB|FCY|FOSC|XTAL|DIVSEL|SPCP|CPU_RATE|FREQ|PRESC|DOZE|FRCDIV|XCLK|PCLKCR|SCSR|SYSCTL/i.test(name)) return 'clock';
  return 'other';
}

function parseNumber(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const t = text.trim().replace(/\(|\)/g, '').replace(/(?<=\d)(UL|ULL|LL|L|U)$/i, '');
  const unit = /^(0x[0-9a-f]+|\d+(?:\.\d+)?(?:e\d+)?)\s*([KMG])?$/i.exec(t);
  if (!unit) return undefined;
  const base = unit[1].toLowerCase().startsWith('0x') ? parseInt(unit[1], 16) : Number(unit[1]);
  const scale = { K: 1024, M: 1024 * 1024, G: 1024 ** 3 }[(unit[2] ?? '').toUpperCase() as 'K' | 'M' | 'G'] ?? 1;
  return Number.isFinite(base) ? base * scale : undefined;
}

const hz = (value: number) => value >= 1e6 ? `${+(value / 1e6).toFixed(4)} MHz` : value >= 1e3 ? `${+(value / 1e3).toFixed(3)} kHz` : `${value} Hz`;
const bytes = (value: number) => value % 1024 === 0 && value >= 1024 ? `${value / 1024} KiB` : `${value} B`;

/* ---------------- STM32 .ioc ---------------- */

const IOC_KEY = /^(RCC|IWDG|WWDG|SYS|PWR|FLASH|NVIC\.PriorityGroup|NVIC\.ForceEnableDMAVector)\b/;

export function scanIocSystem(text: string, file: string): SysItem[] {
  const items: SysItem[] = [];
  text.replace(/\r/g, '').split('\n').forEach((raw, index) => {
    const at = raw.indexOf('=');
    if (raw.startsWith('#') || at < 0) return;
    const key = raw.slice(0, at);
    if (!IOC_KEY.test(key)) return;
    const value = raw.slice(at + 1);
    // CubeMX works these out itself or keeps them as bookkeeping: shown, not edited
    const readOnly = /IPParameters|Freq_Value|FREQ_VALUE|_VALUE$|Value$|\.Mode$|Signal$|PinState/.test(key) && !/^RCC\.(HSE|HSI|LSE|LSI|MSI)_VALUE$/.test(key);
    items.push({
      id: `ioc:${key}`, group: groupOf(key), name: key, value, original: value, readOnly: readOnly || undefined,
      source: { kind: 'ioc', file, line: index + 1, text: raw, key }
    });
  });
  return items;
}

/* ---------------- C sources ---------------- */

const DEFINE_NAMES = /^(FCY|FOSC|FOSC_HZ|FCY_HZ|_XTAL_FREQ|XTFREQ|XTAL_FREQ|SYS_FREQ|SYSCLK|SYSCLK_FREQ|F_CPU|CPU_RATE|DSP28_PLLCR|DSP28_DIVSEL|DSP28_CLKINDIV|CPU_FRQ_\w+|DEVICE_OSCSRC_FREQ|DEVICE_SETCLOCK_CFG|DEVICE_SYSCLK_FREQ|DEVICE_LSPCLK_FREQ|DEVICE_LSPCLK_DIV|DEVICE_AUXSETCLOCK_CFG|LSPCLK_FREQ|WDT_\w+)$/;
const MCHP_REGS = 'PLLFBD|CLKDIV|OSCTUN|PLLDIV|ACLKCON|REFOCON|WDTCON|RCON|OSCCON';
const C2000_REG_OWNERS = 'SysCtrlRegs|ClkCfgRegs|WdRegs|CpuSysRegs';
const C2000_REGS = /^(PLLCR|PLLSTS|WDCR|SCSR|LOSPCP|HISPCP|CLKCTL|XCLK|LPMCR0|PCLKCR\d|SYSPLLCTL\d|SYSPLLMULT|SYSCLKDIVSEL|CLKSRCCTL\d|AUXPLLCTL\d|AUXPLLMULT|LOSPCP|XCLKOUTDIVSEL|PERCLKDIVSEL)$/;
const CALLS = /\b(DisableDog|ServiceDog|EnableDog|InitSysCtrl|InitPll|InitPeripheralClocks|IntOsc1Sel|IntOsc2Sel|XtalOscSel|ExtOscSel|SysCtl_disableWatchdog|SysCtl_enableWatchdog|SysCtl_setClock|SysCtl_setLowSpeedClock|SysCtl_setWatchdogPrescaler|SysCtl_setWatchdogPredivider|Device_init|SYSTEM_Initialize|CLOCK_Initialize|WATCHDOG_Initialize)\s*\(((?:[^;(){}]|\([^;(){}]*\))*)\)\s*;/g;

/** Settings in the project's C sources. `family` picks the register names that are read. */
export function scanSourceSystem(files: TextFile[], family: SysFamily): SysItem[] {
  const items: SysItem[] = [];
  const seen = new Map<string, number>();
  const add = (base: Omit<SysItem, 'id' | 'original' | 'group'> & { group?: SysGroup }) => {
    const idBase = `${base.source.kind}:${base.name}`;
    const count = (seen.get(idBase) ?? 0) + 1;
    seen.set(idBase, count);
    items.push({ ...base, group: base.group ?? groupOf(base.name), id: count > 1 ? `${idBase}#${count}` : idBase, original: base.value });
  };
  const microchip = family === 'dspic33' || family === 'dspic30' || family === 'pic24' || family === 'pic';
  for (const file of files) {
    if (!/\.(c|h)$/i.test(file.path)) continue;
    const text = blankComments(file.text);
    const where = (index: number) => { const line = lineAt(text, index); return { line, text: lineText(file.text, line) }; };
    if (microchip) {
      for (const m of text.matchAll(/#pragma\s+config\s+([^\n]+)/g)) {
        const at = where(m.index ?? 0);
        for (const pair of m[1].split(',')) {
          const kv = /^\s*(\w+)\s*=\s*(\w+)\s*$/.exec(pair);
          if (kv) add({ name: kv[1], value: kv[2], source: { kind: 'pragma', file: file.path, ...at, key: kv[1] } });
        }
      }
      for (const m of text.matchAll(/^[ \t]*(_F[A-Z]+[A-Z0-9]*)\s*\(([^)]*)\)\s*;/gm)) {
        add({ name: m[1], value: m[2].replace(/\s+/g, ' ').trim(), source: { kind: 'macro', file: file.path, ...where(m.index ?? 0), key: m[1] } });
      }
      for (const m of text.matchAll(new RegExp(`\\b(${MCHP_REGS})\\s*=\\s*([^;=]+);`, 'g'))) {
        add({ name: m[1], value: m[2].trim(), source: { kind: 'assign', file: file.path, ...where(m.index ?? 0), key: m[1] } });
      }
      for (const m of text.matchAll(new RegExp(`\\b((?:${MCHP_REGS})bits\\.\\w+)\\s*=\\s*([^;=]+);`, 'g'))) {
        add({ name: m[1], value: m[2].trim(), source: { kind: 'assign', file: file.path, ...where(m.index ?? 0), key: m[1] } });
      }
      for (const m of text.matchAll(/\b(__builtin_write_OSCCON[HL])\s*\(((?:[^;(){}]|\([^;(){}]*\))*)\)\s*;/g)) {
        add({ name: m[1], value: m[2].trim(), group: 'clock', source: { kind: 'call', file: file.path, ...where(m.index ?? 0), key: m[1] } });
      }
    }
    if (family === 'c2000') {
      for (const m of text.matchAll(new RegExp(`\\b(?:${C2000_REG_OWNERS})\\.(\\w+)((?:\\.all|\\.bit\\.\\w+)?)\\s*=\\s*([^;=]+);`, 'g'))) {
        if (!C2000_REGS.test(m[1])) continue;
        const name = `${m[1]}${m[2]}`;
        add({ name, value: m[3].trim(), source: { kind: 'assign', file: file.path, ...where(m.index ?? 0), key: `${m[1]}${m[2]}` } });
      }
    }
    for (const m of text.matchAll(/^[ \t]*#define[ \t]+(\w+)[ \t]+([^\n]+)$/gm)) {
      if (!DEFINE_NAMES.test(m[1])) continue;
      add({ name: m[1], value: m[2].trim(), source: { kind: 'define', file: file.path, ...where(m.index ?? 0), key: m[1] } });
    }
    for (const m of text.matchAll(CALLS)) {
      if (/^\s*(void|static|extern|interrupt)\b/.test(where(m.index ?? 0).text)) continue; // a definition or prototype
      const name = m[1];
      add({ name: `${name}()`, value: m[2].trim() || '(called)', readOnly: true, group: /Dog|Watchdog|WATCHDOG/i.test(name) ? 'watchdog' : 'clock',
        help: 'a call in the project; change it in the source', source: { kind: 'call', file: file.path, ...where(m.index ?? 0), key: name } });
    }
  }
  return items;
}

/* ---------------- linker files (memory layout) ---------------- */

/**
 * MEMORY regions of GNU ld scripts (.ld, XC16 .gld) and TI linker command files (.cmd):
 * `RAM (xrw) : ORIGIN = 0x20000000, LENGTH = 36K` / `RAMM0 : origin = 0x000050, length = 0x0003B0` (under PAGE n).
 */
export function scanLinkerSystem(files: TextFile[]): SysItem[] {
  const items: SysItem[] = [];
  for (const file of files) {
    if (!/\.(ld|gld|cmd|lds)$/i.test(file.path)) continue;
    const text = blankComments(file.text);
    const block = /\bMEMORY\s*\{/i.exec(text);
    if (!block) continue;
    let depth = 1; let end = block.index + block[0].length;
    while (end < text.length && depth) { if (text[end] === '{') depth++; else if (text[end] === '}') depth--; end++; }
    const body = text.slice(block.index + block[0].length, end - 1);
    const offset = block.index + block[0].length;
    let page = '';
    const re = /\bPAGE\s+(\d+)\s*:|(\w+)\s*(?:\([^)]*\))?\s*:\s*(?:ORIGIN|org|o)\s*=\s*([^,\s]+)\s*,\s*(?:LENGTH|len|l)\s*=\s*([^\s,}]+)/gi;
    for (const m of body.matchAll(re)) {
      if (m[1] !== undefined) { page = `PAGE${m[1]}.`; continue; }
      const index = offset + (m.index ?? 0);
      const line = lineAt(text, index);
      const region = `${page}${m[2]}`;
      const raw = lineText(file.text, line);
      const short = file.path.split('/').pop();
      items.push({ id: `linker:${file.path}:${region}.origin`, group: 'memory', name: `${short} ${region} origin`, value: m[3], original: m[3],
        source: { kind: 'linker', file: file.path, line, text: raw, key: m[2] } });
      items.push({ id: `linker:${file.path}:${region}.length`, group: 'memory', name: `${short} ${region} length`, value: m[4], original: m[4],
        source: { kind: 'linker', file: file.path, line, text: raw, key: m[2] } });
    }
  }
  return items;
}

/* ---------------- derived values ---------------- */

const find = (items: SysItem[], name: string | RegExp) =>
  items.find(i => (typeof name === 'string' ? i.name === name : name.test(i.name)));
const num = (items: SysItem[], name: string | RegExp) => parseNumber(find(items, name)?.value);

/** Clock, watchdog and memory figures worked out from the settings (best effort; unknown parts are left out). */
export function deriveSystem(settings: Pick<SystemSettings, 'family' | 'device' | 'items'>): Record<string, string> {
  const { family, items } = settings;
  const out: Record<string, string> = {};
  if (family === 'stm32') {
    for (const key of ['RCC.SYSCLKFreq_VALUE', 'RCC.HCLKFreq_Value', 'RCC.APBFreq_Value', 'RCC.APB1Freq_Value', 'RCC.APB2Freq_Value']) {
      const v = num(items, key);
      if (v) out[key.replace(/^RCC\.|_V(alue|ALUE)$/g, '')] = `${hz(v)} (CubeMX's figure)`;
    }
    const iwdgPre = find(items, 'IWDG.Prescaler')?.value;
    const iwdgReload = num(items, 'IWDG.Reload');
    if (iwdgPre || iwdgReload !== undefined) {
      const div = Number(/(\d+)$/.exec(iwdgPre ?? '')?.[1] ?? 4);
      out.watchdog = `IWDG on, timeout ≈ ${(((iwdgReload ?? 4095) + 1) * div / 32000 * 1000).toFixed(1)} ms (LSI 32 kHz)`;
    }
  }
  if (family === 'dspic33' || family === 'pic24') {
    const fnosc = find(items, 'FNOSC')?.value ?? '';
    const pll = /PLL/.test(fnosc);
    const frc = 7_370_000;
    const crystal = num(items, /^(XTFREQ|_XTAL_FREQ|XTAL_FREQ)$/);
    const fin = /FRC/.test(fnosc) ? frc : crystal;
    if (fin) {
      let fosc = fin;
      if (pll) {
        const m = (num(items, 'PLLFBD') ?? num(items, 'PLLFBDbits.PLLDIV') ?? 0x30) + 2;
        const n1 = (num(items, 'CLKDIVbits.PLLPRE') ?? 0) + 2;
        const n2 = 2 * ((num(items, 'CLKDIVbits.PLLPOST') ?? 1) + 1);
        fosc = fin * m / (n1 * n2);
      } else if (/FRCDIV/.test(fnosc)) fosc = fin / 2 ** (num(items, 'CLKDIVbits.FRCDIV') ?? 0);
      out.FOSC = `${hz(fosc)} (${fnosc || 'FNOSC?'})`;
      out.FCY = hz(fosc / 2);
    }
    const fwdten = find(items, 'FWDTEN')?.value;
    if (fwdten) out.watchdog = /OFF/i.test(fwdten) ? 'off (FWDTEN = OFF; RCONbits.SWDTEN can still start it)' : `on (FWDTEN = ${fwdten}, WDTPOST ${find(items, 'WDTPOST')?.value ?? '?'}, WDTPRE ${find(items, 'WDTPRE')?.value ?? '?'})`;
  }
  if (family === 'dspic30') {
    const fpr = find(items, 'FPR')?.value ?? find(items, '_FOSC')?.value ?? '';
    const mult = Number(/PLL(\d+)/.exec(fpr)?.[1] ?? 1);
    const fin = /FRC/.test(fpr) ? 7_370_000 : num(items, /^(XTFREQ|_XTAL_FREQ|XTAL_FREQ)$/);
    if (fin) { out.FOSC = `${hz(fin * mult)} (${fpr})`; out.FCY = hz(fin * mult / 4); }
    const wdt = find(items, 'FWDTEN')?.value ?? find(items, '_FWDT')?.value;
    if (wdt) out.watchdog = /OFF/i.test(wdt) ? 'off' : `on (${wdt})`;
  }
  if (family === 'c2000') {
    const div = num(items, 'DSP28_PLLCR') ?? num(items, /^PLLCR\.bit\.DIV$/);
    const divsel = num(items, 'DSP28_DIVSEL') ?? num(items, /^PLLSTS\.bit\.DIVSEL$/);
    const dev = (settings.device ?? '').toUpperCase();
    const osc = /2833|2823|2834/.test(dev) ? 30e6 : 10e6;
    if (div !== undefined) {
      const sel = divsel === 3 ? 1 : divsel === 2 ? 2 : 4;
      out.SYSCLK = `${hz(osc * (div || 1) / sel)} (OSCCLK ${hz(osc)} × ${div || 1} / ${sel}; OSCCLK assumed: ${/2833|2823|2834/.test(dev) ? '30 MHz crystal' : '10 MHz INTOSC1'})`;
    }
    const rate = num(items, 'CPU_RATE');
    if (rate) out['CPU_RATE says'] = hz(1e9 / rate);
    const sysclk = num(items, 'DEVICE_SYSCLK_FREQ');
    if (sysclk) out.SYSCLK = hz(sysclk);
    const wdcr = items.filter(i => /^WDCR/.test(i.name)).map(i => parseNumber(i.value)).filter((v): v is number => v !== undefined);
    const disables = items.some(i => /^(DisableDog|SysCtl_disableWatchdog)\(\)$/.test(i.name));
    if (wdcr.length || disables) {
      const last = wdcr.at(-1);
      out.watchdog = last !== undefined ? ((last & 0x40) ? `off (WDCR = 0x${last.toString(16)}, WDDIS set)` : `on (WDCR = 0x${last.toString(16)})`) : 'off (DisableDog / SysCtl_disableWatchdog called)';
    }
  }
  const regions = new Map<string, { origin?: number; length?: number }>();
  for (const item of items.filter(i => i.source.kind === 'linker')) {
    const region = item.id.replace(/^linker:/, '').replace(/\.(origin|length)$/, '').split(':').pop() ?? '';
    const entry = regions.get(region) ?? {};
    if (item.id.endsWith('.origin')) entry.origin = parseNumber(item.value); else entry.length = parseNumber(item.value);
    regions.set(region, entry);
  }
  for (const [region, { origin, length }] of regions) {
    // Real memory only: vectors and the 2-byte configuration-word slots of a .gld stay out of the summary.
    if (length !== undefined && length >= 1024) out[`memory ${region}`] = `${bytes(length)}${origin !== undefined ? ` @ 0x${origin.toString(16)}` : ''}`;
  }
  return out;
}

/** Read the settings of a project. `ioc` for STM32; `sources` the C files; `linkers` the .ld/.gld/.cmd files. */
export function scanSystem(kind: 'stm32' | 'mplabx' | 'ccs', input: { device?: string; ioc?: TextFile; sources?: TextFile[]; linkers?: TextFile[]; syscfg?: boolean }): SystemSettings {
  const family = familyOf(kind, input.device);
  const notes: string[] = [];
  const items: SysItem[] = [];
  if (input.ioc) items.push(...scanIocSystem(input.ioc.text, input.ioc.path));
  if (kind !== 'stm32' && !input.syscfg && input.sources) items.push(...scanSourceSystem(input.sources, family));
  // A register written from a variable or an expression (PLLCR.bit.DIV = val;) is the code's logic, not a setting.
  for (const item of items) {
    if (item.source.kind === 'assign' && !item.readOnly && parseNumber(item.value) === undefined) {
      item.readOnly = true;
      item.help = `set from "${item.value}" in the code; change it there`;
    }
  }
  if (input.syscfg) notes.push('SysConfig owns the clock and watchdog setup (.syscfg): change them in SysConfig; only the linker files are carried here');
  if (input.linkers?.length) items.push(...scanLinkerSystem(input.linkers));
  if (!input.syscfg || kind === 'ccs') {
    const ram = scanRamFunctions(family, input.sources ?? [], input.linkers ?? []);
    items.push(...ram.items);
    notes.push(...ram.notes);
  }
  else notes.push(kind === 'mplabx'
    ? 'no .gld in the project: it links with XC16\'s default p<device>.gld; add a copy to the project to change the memory layout'
    : 'no linker file with a MEMORY block in the project');
  if (kind === 'stm32') notes.push('after a write-back, open the .ioc in CubeMX (or CubeIDE) and generate code: it recomputes the clock figures and writes the init code');
  const settings: SystemSettings = { version: 1, family, device: input.device, items, derived: {}, notes };
  settings.derived = deriveSystem(settings);
  return settings;
}

/* ---------------- writing back ---------------- */

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The line of `item` in `lines`: at its line number when the text still matches there, else the one line with that text. */
function locate(lines: string[], source: SysSource): number {
  const strip = (s: string) => s.replace(/\r$/, '').trim();
  source = { ...source, text: source.text.trim() };
  if (strip(lines[source.line - 1] ?? '') === source.text) return source.line - 1;
  const hits = lines.map((l, i) => (strip(l) === source.text ? i : -1)).filter(i => i >= 0);
  return hits.length === 1 ? hits[0] : -1;
}

/** Put `item.value` in place of `item.original` on its line. Undefined when the line no longer has it. */
function replaceOnLine(line: string, item: SysItem): string | undefined {
  const { kind, key } = item.source;
  if (kind === 'linker') {
    const field = item.id.endsWith('.origin') ? '(?:ORIGIN|org|o)' : '(?:LENGTH|len|l)';
    const re = new RegExp(`(\\b${escape(key)}\\b[^:]*:[^\\n]*?\\b${field}\\s*=\\s*)${escape(item.original)}`, 'i');
    return re.test(line) ? line.replace(re, `$1${item.value}`) : undefined;
  }
  const at = line.indexOf(key);
  if (at < 0) return undefined;
  const after = line.indexOf(item.original, at + key.length);
  if (after < 0) return undefined;
  return line.slice(0, after) + item.value + line.slice(after + item.original.length);
}

export interface SystemEditResult {
  /** New text per project-relative file that changed. */
  files: Map<string, string>;
  applied: string[];
  warnings: string[];
  /** Items now in their file with the edited value, and where: the .zpinproj takes these as the new originals. */
  written: Array<{ id: string; line: number; text: string; marker?: string }>;
}

/** Check one edited value: no line breaks, no statement ends, nothing that breaks the line it goes into. */
export function badValue(item: SysItem): string | undefined {
  if (!item.value.trim()) return 'empty';
  if (/[\r\n]/.test(item.value)) return 'a line break';
  if (item.source.kind !== 'ioc' && /[;{}]|\/\*|\/\//.test(item.value)) return 'a ; { } or comment';
  if (item.source.kind === 'pragma' && !/^\w+$/.test(item.value)) return 'not a single setting name';
  if (item.source.kind === 'linker' && parseNumber(item.value) === undefined) return 'not a number (0x..., decimal, or with K/M)';
  if (item.source.kind === 'section' && !/^\w+$/.test(item.value)) return 'not a region name';
  if (item.source.kind === 'ramfunc' && item.value !== 'RAM' && item.value !== 'flash') return 'not RAM or flash';
  return undefined;
}

/** Apply the edited settings (value differs from original) to the project's files; `read` gives a file's text. */
/** After writing, `markSystemWritten` makes the written values the settings' new originals. */
export function applySystemEdits(settings: SystemSettings | undefined, read: (file: string) => string | undefined): SystemEditResult {
  const result: SystemEditResult = { files: new Map(), applied: [], warnings: [], written: [] };
  if (!settings?.items?.length) return result;
  for (const item of settings.items) {
    if (item.value === item.original) continue;
    if (item.readOnly) { result.warnings.push(`${item.name}: read only here (${item.help ?? 'change it in its tool'}), not written`); continue; }
    const bad = badValue(item);
    if (bad) { result.warnings.push(`${item.name}: value "${item.value}" has ${bad}; not written`); continue; }
    const file = item.source.file;
    const text = result.files.get(file) ?? read(file);
    if (text === undefined) { result.warnings.push(`${item.name}: ${file} is gone; not written`); continue; }
    const lines = text.split('\n');
    if (item.added) {
      const eolCr = lines.some(l => l.endsWith('\r')) ? '\r' : '';
      if (item.source.kind === 'ioc') {
        if (lines.some(l => l.replace(/\r$/, '').startsWith(`${item.source.key}=`))) { result.warnings.push(`${item.name}: already in ${file}; not added`); continue; }
        let end = lines.length;
        while (end > 0 && lines[end - 1].trim() === '') end--;
        lines.splice(end, 0, `${item.source.key}=${item.value}${eolCr}`);
        result.written.push({ id: item.id, line: end + 1, text: `${item.source.key}=${item.value}` });
      } else if (item.source.kind === 'pragma') {
        const anchor = locate(lines, item.source);
        if (anchor < 0) { result.warnings.push(`${item.name}: the #pragma config line it goes after (${file}:${item.source.line}) changed; not added`); continue; }
        const line = `#pragma config ${item.source.key} = ${item.value}`;
        lines.splice(anchor + 1, 0, line + eolCr);
        result.written.push({ id: item.id, line: anchor + 2, text: line });
      } else { result.warnings.push(`${item.name}: only .ioc keys and #pragma config can be added; not written`); continue; }
      result.files.set(file, lines.join('\n'));
      result.applied.push(`${item.name}: added ${item.value} (${file})`);
      continue;
    }
    if (item.source.kind === 'ramfunc' || item.source.kind === 'section') {
      const cr = lines.some(l => l.endsWith('\r')) ? '\r' : '';
      const plain = lines.map(l => l.replace(/\r$/, ''));
      const done = applyRamItem(plain, item, locate);
      if (typeof done === 'string') { result.warnings.push(`${item.name}: ${done}; not written`); continue; }
      result.files.set(file, plain.join(`${cr}\n`));
      result.written.push({ id: item.id, line: done.line, text: done.text, marker: done.marker });
      result.applied.push(`${item.name}: ${item.original} -> ${item.value} (${file}:${done.line})`);
      continue;
    }
    if (item.source.kind === 'ioc') {
      const index = lines.findIndex(l => l.replace(/\r$/, '').startsWith(`${item.source.key}=`));
      if (index < 0) { result.warnings.push(`${item.name}: no longer in ${file}; not written`); continue; }
      const cr = lines[index].endsWith('\r') ? '\r' : '';
      lines[index] = `${item.source.key}=${item.value}${cr}`;
      result.written.push({ id: item.id, line: index + 1, text: `${item.source.key}=${item.value}` });
    } else {
      const index = locate(lines, item.source);
      const cr = index >= 0 && lines[index].endsWith('\r') ? '\r' : '';
      const changed = index >= 0 ? replaceOnLine(lines[index].replace(/\r$/, ''), item) : undefined;
      if (changed === undefined) {
        // Written by an earlier write-back whose .zpinproj was not updated: the file already has the new line.
        const expected = replaceOnLine(item.source.text, item);
        const done = expected === undefined ? -1 : lines.findIndex(l => l.replace(/\r$/, '').trim() === expected.trim());
        if (done >= 0) {
          result.written.push({ id: item.id, line: done + 1, text: lines[done].replace(/\r$/, '').trim() });
          result.applied.push(`${item.name}: ${item.value} (already in ${file})`);
          continue;
        }
        result.warnings.push(`${item.name}: line ${item.source.line} of ${file} changed since the import; not written (import the pins again)`);
        continue;
      }
      lines[index] = changed + cr;
      result.written.push({ id: item.id, line: index + 1, text: changed.trim() });
    }
    result.files.set(file, lines.join('\n'));
    result.applied.push(`${item.name}: ${item.original} -> ${item.value} (${file})`);
  }
  return result;
}

/** The ioc keys of the settings, for a new .ioc made from pins: every setting CubeMX reads, as edited. */
export function iocSystemLines(settings: SystemSettings | undefined): string[] {
  return (settings?.items ?? []).filter(i => i.source.kind === 'ioc').map(i => `${i.source.key}=${i.value}`);
}

/** #pragma config settings for a new MPLAB X project: replace values in its config_bits.c, add the missing ones. */
export function mergePragmas(configBits: string, settings: SystemSettings | undefined): { text: string; applied: string[] } {
  const pragmas = (settings?.items ?? []).filter(i => i.source.kind === 'pragma');
  let text = configBits;
  const applied: string[] = [];
  const missing: string[] = [];
  for (const item of pragmas) {
    const re = new RegExp(`(#pragma\\s+config\\s+(?:[^\\n]*?,\\s*)?${escape(item.source.key)}\\s*=\\s*)(\\w+)`);
    const m = re.exec(text);
    if (m) {
      if (m[2] !== item.value) { text = text.replace(re, `$1${item.value}`); applied.push(`${item.source.key} = ${item.value}`); }
    } else missing.push(`#pragma config ${item.source.key} = ${item.value}`);
  }
  if (missing.length) {
    text = `${text.replace(/\s*$/, '')}\n\n/* from the original project (via pin_configurator) */\n${missing.join('\n')}\n`;
    applied.push(...missing.map(m => m.replace('#pragma config ', '')));
  }
  return { text, applied };
}

/** The written values become the originals (and their lines the sources), so the next write-back starts from the files as they are. */
export function markSystemWritten(settings: SystemSettings, written: SystemEditResult['written']): number {
  let count = 0;
  for (const w of written) {
    const item = settings.items.find(i => i.id === w.id);
    if (!item) continue;
    item.original = item.value;
    item.source = { ...item.source, line: w.line, text: w.text };
    if (item.source.kind === 'ramfunc') {
      // the def line is where the marker goes; after a move into RAM the marker is the line written
      if (item.value === 'RAM') item.source.marker = w.marker ?? item.source.marker;
      else { item.source.def = w.text; delete item.source.marker; }
    }
    delete item.added;
    count++;
  }
  return count;
}
