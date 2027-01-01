// Pin setup scanners for imported firmware projects and the writer of a
// pin_configurator project (.zpinproj) from them. Filesystem-free: the server
// reads the files and asks pin_configurator (Python) for its board catalog and
// the chosen board's pin data; these functions do the parsing and matching.
//
// Sources:
//   STM32  .ioc (CubeMX)                                       exact
//   MPLAB X MCC/Melody pin_manager / pins + PPS + config bits  exact for PPS and Pin Module pins, approximate otherwise
//           plain TRIS/LAT/ANSEL/ODC/CNPU/PPS init code          approximate
//   CCS    SysConfig .syscfg (MSPM0, C2000)                    exact
//           C2000 GpioCtrlRegs / GPIO_setPinConfig code          exact once the board exists (made from the data sheet)
//
// The project format is pin_configurator's .zpinproj (src/project_model.py): pin_states keyed by package pin number,
// each { af: <alt function of the board pin>, props: { bias_pull_up, bias_pull_down, drive_open_drain, input_enable },
// custom_name }, periph_states { <peripheral>: true }. What the format cannot hold (clock settings, configuration
// bits, GPIO speed/level, pins without a matching function) goes to tabs.project_import, which pin_configurator keeps.

import type { SystemSettings } from './systemSettings';
import { parseIoc, stm32Line, type IocModel } from './stm32';

export type PinMode = 'gpio-out' | 'gpio-in' | 'analog' | 'af' | 'exti';
export type ScanKind = 'mplabx' | 'ccs' | 'stm32';

export interface ScannedPin {
  /** Port pin ('PA5', 'RB5', 'GPIO28'), 'RP5' (PPS pin), 'AN5' (analog channel) or '' with ball set. */
  pin: string;
  /** Package pin number when the source gives one (SysConfig 'ball.33'). */
  ball?: number;
  /** Vendor signal name: 'USART2_TX', 'U1TX', 'UART0.TX', 'SCIRXDA'. */
  signal?: string;
  /** Peripheral instance in pin_configurator's spelling ('usart2', 'uart0', 'spi1'). */
  peripheral?: string;
  /** Signal within the peripheral ('tx', 'pico', 'ch2'). */
  fn?: string;
  label?: string;
  mode: PinMode;
  pull?: 'up' | 'down';
  openDrain?: boolean;
  speed?: string;
  level?: 'high' | 'low';
  locked?: boolean;
  pps?: { kind: 'in' | 'out'; rp?: number; value?: number; func?: string };
  /** Derived from a whole-register write only: dropped quietly when the package has no such pin. */
  implicit?: boolean;
  /** Where it came from: 'file:line' or the .ioc key. */
  source: string;
}

export interface PinScan {
  kind: ScanKind;
  format: 'ioc' | 'mcc' | 'init-code' | 'syscfg' | 'c2000-code' | 'none';
  vendor: 'st' | 'microchip' | 'ti' | 'other';
  device?: string;
  package?: string;
  sources: string[];
  pins: ScannedPin[];
  /** Peripherals in use, lower case ('usart2', 'uart1', 'adc'). */
  peripherals: string[];
  clock: Record<string, string>;
  configBits: Record<string, string>;
  /** Clock, watchdog, configuration bits and linker memory regions with where each was found (tabs.system). */
  system?: SystemSettings;
  notes: string[];
}

export interface SourceFile {
  /** Path relative to the project folder (forward slashes). */
  path: string;
  text: string;
}

/* ---------------- STM32 .ioc ---------------- */

function iocPinMode(signal: string | undefined): PinMode {
  if (!signal) return 'af';
  if (signal === 'GPIO_Output') return 'gpio-out';
  if (signal === 'GPIO_Input') return 'gpio-in';
  if (signal === 'GPIO_Analog' || signal.startsWith('SharedAnalog_') || /^ADC\w*_IN|^COMP\d_IN|^OPAMP\d_V|^DAC\d?_OUT/.test(signal)) return 'analog';
  if (/^GPXTI\d+$|^GPIO_EXTI\d+$/.test(signal)) return 'exti';
  return 'af';
}

/** 'USART2_TX' -> ['usart2', 'tx']; 'SYS_JTMS-SWDIO' -> ['sys', 'jtms-swdio']. */
export function splitSignal(signal: string): [string, string] {
  const index = signal.indexOf('_');
  if (index < 0) return [signal.toLowerCase(), ''];
  return [signal.slice(0, index).toLowerCase(), signal.slice(index + 1).toLowerCase()];
}

export function scanIoc(text: string, sourceName = 'project.ioc'): PinScan {
  const ioc: IocModel = parseIoc(text);
  const pins: ScannedPin[] = [];
  const notes: string[] = [];
  for (const pin of ioc.pins) {
    if (pin.virtual) continue;          // VP_SYS_VS_Systick and friends: no package pin
    const mode = iocPinMode(pin.signal);
    const signal = pin.resolvedSignal ?? pin.signal;
    const scanned: ScannedPin = {
      pin: pin.pin,
      mode,
      label: pin.label,
      locked: pin.locked,
      speed: pin.speed?.replace(/^GPIO_SPEED_FREQ_/, '').toLowerCase(),
      source: `${sourceName}: ${pin.key}`
    };
    if (mode === 'af' || mode === 'analog') {
      scanned.signal = signal;
      if (signal && !/^GPIO_Analog|^SharedAnalog_/.test(signal)) [scanned.peripheral, scanned.fn] = splitSignal(signal);
    } else if (mode === 'exti') {
      scanned.signal = pin.signal;
    }
    if (pin.pull === 'GPIO_PULLUP') scanned.pull = 'up';
    else if (pin.pull === 'GPIO_PULLDOWN') scanned.pull = 'down';
    if (/_OD$/.test(pin.gpioMode ?? '')) scanned.openDrain = true;
    if (mode === 'gpio-out') scanned.level = pin.pinState === 'GPIO_PIN_SET' ? 'high' : 'low';
    pins.push(scanned);
  }
  const clock: Record<string, string> = {};
  for (const [key, value] of Object.entries(ioc.rcc)) {
    if (key === 'IPParameters') continue;
    clock[key] = value;
  }
  if (!ioc.userName) notes.push('the .ioc has no Mcu.UserName');
  return {
    kind: 'stm32',
    format: 'ioc',
    vendor: 'st',
    device: ioc.userName,
    package: ioc.package,
    sources: [sourceName],
    pins,
    peripherals: ioc.ips.filter(ip => !['NVIC', 'RCC', 'SYS', 'GPIO', 'DMA'].includes(ip)).map(ip => ip.toLowerCase()),
    clock,
    configBits: {},
    notes
  };
}

/* ---------------- Microchip MCC / init code ---------------- */

/** A bit mask written as literals and (1u << n) terms joined by |: '(1u << 5) | 0x40' -> 0x60. */
function parseBitMask(expr: string): number | undefined {
  let mask = 0;
  const body = expr.replace(/^\s*\((.*)\)\s*$/s, '$1');
  for (const raw of body.split('|')) {
    const term = raw.trim().replace(/^\((.*)\)$/s, '$1').trim();
    const shift = /^(?:0x)?([0-9a-f]+)[uUlL]*\s*<<\s*(\d+)$/i.exec(term);
    if (shift) { mask |= Number.parseInt(shift[1], /^0x/i.test(term) ? 16 : 10) << Number(shift[2]); continue; }
    const literal = parseLiteral(term);
    if (literal === undefined) return undefined;
    mask |= literal;
  }
  return mask & 0xffff;
}

function parseLiteral(text: string): number | undefined {
  const cleaned = text.trim().replace(/^\(\s*\w+\s*\)\s*/, '').replace(/[uUlL]+$/, '').trim();
  if (/^0x[0-9a-f]+$/i.test(cleaned)) return parseInt(cleaned.slice(2), 16);
  if (/^0b[01]+$/i.test(cleaned)) return parseInt(cleaned.slice(2), 2);
  if (/^\d+$/.test(cleaned)) return parseInt(cleaned, 10);
  return undefined;
}

type RegKind = 'TRIS' | 'LAT' | 'ODC' | 'ANSEL' | 'PU' | 'PD';
const REG_KIND: Record<string, RegKind> = {
  TRIS: 'TRIS', LAT: 'LAT', ODC: 'ODC', ODCON: 'ODC', ANSEL: 'ANSEL', ANS: 'ANSEL', CNPU: 'PU', WPU: 'PU', CNPD: 'PD'
};

interface RegState { value: number; mask: number; full: boolean; source: string }

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Remove // and /* *\/ comments (keeps line numbers) so commented-out code is not read. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, match => ' '.repeat(match.length));
}

const blank = (text: string) => text.replace(/[^\n]/g, ' ');

/**
 * Blank the code the preprocessor drops when that is plain to see: `#if NAME` / `#ifdef` / `#ifndef` / `#else` /
 * `#elif` / `#endif` on a 0/1 literal or a `#define NAME <literal>` from the given sources (TI's examples switch
 * their variants this way). A condition it cannot work out keeps both branches. Line numbers are kept.
 */
export function dropDisabledCode(text: string, defines: Map<string, number | true>): string {
  const lines = text.split('\n');
  type Frame = { parentOn: boolean; taken: boolean; on: boolean; known: boolean };
  const stack: Frame[] = [];
  const active = () => stack.every(f => f.on);
  const evaluate = (expr: string): boolean | undefined => {
    const e = expr.trim();
    let m = /^defined\s*\(?\s*(\w+)\s*\)?$/.exec(e);
    if (m) return defines.has(m[1]) ? true : undefined;
    m = /^!\s*defined\s*\(?\s*(\w+)\s*\)?$/.exec(e);
    if (m) return defines.has(m[1]) ? false : undefined;
    if (/^\d+$/.test(e)) return Number(e) !== 0;
    m = /^(!?)\s*(\w+)$/.exec(e);
    if (m && defines.has(m[2])) {
      const value = defines.get(m[2]);
      const truth = value === true ? true : value !== 0;
      return m[1] ? !truth : truth;
    }
    return undefined;
  };
  return lines.map(line => {
    const d = /^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b(.*)$/.exec(line);
    if (d) {
      const [, kind, rest] = d;
      if (kind === 'if' || kind === 'ifdef' || kind === 'ifndef') {
        const name = rest.trim().split(/\s+/)[0];
        const truth = kind === 'if' ? evaluate(rest) : defines.has(name) ? kind === 'ifdef' : undefined;
        stack.push({ parentOn: active(), taken: truth === true, on: truth !== false, known: truth !== undefined });
      } else if (kind === 'elif' && stack.length) {
        const top = stack[stack.length - 1];
        const truth = evaluate(rest);
        top.on = !(top.known && top.taken) && truth !== false;
        top.known = top.known && truth !== undefined;
        top.taken = top.taken || truth === true;
      } else if (kind === 'else' && stack.length) {
        const top = stack[stack.length - 1];
        top.on = !(top.known && top.taken);
      } else if (kind === 'endif') stack.pop();
      return line;
    }
    return active() ? line : blank(line);
  }).join('\n');
}

/** `#define NAME <integer>` and bare `#define NAME` from sources (comments already stripped). */
function literalDefines(texts: string[]): Map<string, number | true> {
  const defines = new Map<string, number | true>();
  for (const text of texts) {
    for (const m of text.matchAll(/^\s*#\s*define\s+(\w+)(?:[ \t]+(\S[^\n]*))?$/gm)) {
      if (m[2] === undefined) { defines.set(m[1], true); continue; }
      const value = parseLiteral(m[2].trim().replace(/^\((.*)\)$/, '$1'));
      if (value !== undefined) defines.set(m[1], value);
    }
  }
  return defines;
}

/**
 * Blank the bodies of functions no code calls or names (a variant the build does not use, like TI's
 * Gpio_setup2 next to Gpio_setup1). `main`, ISRs and anything named elsewhere (prototype aside) stay;
 * nothing is dropped unless `main` is among the sources.
 */
export function dropUncalledFunctions(texts: string[]): string[] {
  const bodies: Array<{ file: number; name: string; start: number; end: number }> = [];
  texts.forEach((text, file) => {
    // `void name(args) {`, also TI's style with the type and the brace on lines of their own
    for (const m of text.matchAll(/^[ \t]*(?:[A-Za-z_][\w \t*]*?\s+\**)?([A-Za-z_]\w*)[ \t]*\([^;{)]*\)\s*\{/gm)) {
      const name = m[1];
      if (['if', 'for', 'while', 'switch', 'return', 'sizeof'].includes(name)) continue;
      let depth = 0, end = -1;
      for (let i = m.index! + m[0].length - 1; i < text.length; i++) {
        const c = text[i];
        if (c === '{') depth++;
        else if (c === '}' && --depth === 0) { end = i + 1; break; }
      }
      if (end > 0) bodies.push({ file, name, start: m.index!, end });
    }
  });
  const out = [...texts];
  // without main the callers may sit in files not scanned (InitGpio() called from the user's main.c): keep all
  if (!bodies.some(body => body.name === 'main')) return out;
  for (const body of bodies) {
    if (body.name === 'main' || /isr|interrupt|handler/i.test(body.name)) continue;
    const word = new RegExp(`\\b${body.name}\\b`, 'g');
    let used = false;
    texts.forEach((text, file) => {
      for (const m of text.matchAll(word)) {
        if (file === body.file && m.index! >= body.start && m.index! < body.end) continue; // its own definition
        const lineStart = text.lastIndexOf('\n', m.index!) + 1;
        const lineEnd = text.indexOf('\n', m.index!);
        const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
        // a prototype (`void Gpio_setup2(void);`), not a call (`Gpio_setup2();`, `return f();`)
        if (/^\s*(?:extern\s+|static\s+)?[A-Za-z_][\w \t]*?[ \t*]+\**\w+\s*\([^)]*\)\s*;\s*$/.test(line) && !/=|\breturn\b/.test(line)) continue;
        used = true;
        break;
      }
    });
    if (!used) {
      const text = out[body.file];
      out[body.file] = text.slice(0, body.start) + blank(text.slice(body.start, body.end)) + text.slice(body.end);
    }
  }
  return out;
}

const PERIPHERAL_FILE_RE = /^(uart|eusart|usart|spi|i2c|tmr|oc|ic|ccp|sccp|mccp|can|ecan|qei|pwm|mcpwm|adc|cmp|dac)(\d*)\.c$/i;
const PERIPHERAL_REG_RES: Array<[RegExp, string]> = [
  [/\bU(\d)MODE(?:bits)?\b/g, 'uart'],
  [/\bSPI(\d)STAT(?:bits)?\b|\bSPI(\d)CON1?(?:bits)?\b/g, 'spi'],
  [/\bI2C(\d)CONL?(?:bits)?\b/g, 'i2c'],
  [/\bC(\d)CTRL1?(?:bits)?\b/g, 'can'],
  [/\bOC(\d)CON1?(?:bits)?\b/g, 'oc'],
  [/\bIC(\d)CON1?(?:bits)?\b/g, 'ic'],
  [/\bQEI(\d)?CON(?:bits)?\b/g, 'qei'],
  [/\bAD1?CON1(?:bits)?\b|\bADCON0(?:bits)?\b/g, 'adc'],
  [/\bRC(\d?)STA(?:bits)?\b|\bTX(\d?)STA(?:bits)?\b/g, 'uart']
];

function normalizePeripheral(base: string, index: string): string {
  const b = base.toLowerCase();
  if (b === 'adc') return 'adc';
  if (b === 'eusart' || b === 'usart') return `uart${index || '1'}`;
  if (b === 'ecan') return `can${index || '1'}`;
  if (b === 'mcpwm') return `pwm${index || '1'}`;
  return `${b}${index || '1'}`;
}

/**
 * Scan MPLAB X sources: MCC / MCC Melody generated pin code (pin_manager.c/.h, pins.c/.h, system.c), PPS, the
 * configuration bits, the peripheral drivers in use; without MCC, the TRIS/LAT/ANSEL/ODC/CNPU/PPS writes of the
 * project's own init code.
 */
export function scanMicrochipSources(files: SourceFile[], device?: string): PinScan {
  const notes: string[] = [];
  const mccFiles = files.filter(f => /(^|\/)mcc_generated_files\//.test(f.path));
  const hasMcc = mccFiles.length > 0;
  const pinFiles = hasMcc
    ? mccFiles.filter(f => /(pin_manager|pins|system|mcc)\.(c|h)$/i.test(f.path))
    : files.filter(f => /\.(c|h)$/i.test(f.path));
  const regs = new Map<string, RegState>();          // 'TRIS:B'
  const analogChannels = new Map<number, string>();  // ANn -> source (AD1PCFG bit = 0)
  const pps: ScannedPin[] = [];
  const pinModule = new Map<string, { label?: string; source: string; analogCapable?: boolean }>();
  const configBits: Record<string, string> = {};
  const clock: Record<string, string> = {};
  const peripherals = new Set<string>();

  const setBits = (kind: RegKind, port: string, value: number, mask: number, full: boolean, source: string) => {
    const key = `${kind}:${port}`;
    const prev = regs.get(key) ?? { value: 0, mask: 0, full: false, source };
    regs.set(key, { value: (prev.value & ~mask) | (value & mask), mask: prev.mask | mask, full: prev.full || full, source });
  };

  for (const file of pinFiles) {
    const text = stripComments(file.text);
    const at = (index: number) => `${file.path}:${lineOf(file.text, index)}`;
    for (const m of text.matchAll(/\b(TRIS|LAT|ODCON|ODC|ANSEL|ANS|CNPU|CNPD|WPU)([A-K])\s*=\s*([^;=]+);/g)) {
      const value = parseLiteral(m[3]);
      if (value !== undefined) setBits(REG_KIND[m[1]], m[2], value, 0xffff, true, at(m.index!));
    }
    for (const m of text.matchAll(/\b(TRIS|LAT|ODCON|ODC|ANSEL|ANS|CNPU|CNPD|WPU)([A-K])bits\.[A-Z]+?(\d+)\s*=\s*([01])\s*;/g)) {
      setBits(REG_KIND[m[1]], m[2], Number(m[4]) << Number(m[3]), 1 << Number(m[3]), false, at(m.index!));
    }
    for (const m of text.matchAll(/\b_(TRIS|LAT|ODC|ANS|CNPU|CNPD)([A-K])(\d+)\s*=\s*([01])\s*;/g)) {
      setBits(REG_KIND[m[1]], m[2], Number(m[4]) << Number(m[3]), 1 << Number(m[3]), false, at(m.index!));
    }
    // TRISB &= ~(1u << 5);  TRISB |= (1u << 11) | 0x0004;  (what the write-back emits, and common hand-written init)
    for (const m of text.matchAll(/\b(TRIS|LAT|ODCON|ODC|ANSEL|ANS|CNPU|CNPD|WPU)([A-K])\s*(\|=|&=)\s*([^;]+);/g)) {
      const clear = m[3] === '&=';
      const expr = m[4].trim();
      if (clear !== expr.startsWith('~')) continue;
      const mask = parseBitMask(clear ? expr.slice(1) : expr);
      if (mask !== undefined && mask !== 0) setBits(REG_KIND[m[1]], m[2], clear ? 0 : mask, mask, false, at(m.index!));
    }
    // dsPIC30F/33F, PIC24F: ADPCFG / AD1PCFG(L/H): bit n = 0 makes ANn analog.
    for (const m of text.matchAll(/\b(AD1PCFGL|AD1PCFGH|AD1PCFG|ADPCFG|AD2PCFGL)\s*=\s*([^;=]+);/g)) {
      const value = parseLiteral(m[2]);
      if (value === undefined) continue;
      const offset = m[1] === 'AD1PCFGH' ? 16 : 0;
      for (let bit = 0; bit < 16; bit++) {
        if (value & (1 << bit)) analogChannels.delete(bit + offset);
        else analogChannels.set(bit + offset, at(m.index!));
      }
    }
    for (const m of text.matchAll(/\b(?:AD1PCFGL|AD1PCFG|ADPCFG)bits\.PCFG(\d+)\s*=\s*([01])/g)) {
      if (m[2] === '0') analogChannels.set(Number(m[1]), at(m.index!));
      else analogChannels.delete(Number(m[1]));
    }
    // PPS outputs: RPORxbits.RPnR = func / _RPnR = func; 8-bit: RxyPPS = func.
    for (const m of text.matchAll(/\b(?:RPOR\d+bits\.|_)RP(\d+)R\s*=\s*([^;]+);/g)) {
      const value = parseLiteral(m[2]);
      if (value !== undefined && value !== 0) pps.push({ pin: `RP${m[1]}`, mode: 'af', pps: { kind: 'out', rp: Number(m[1]), value }, source: at(m.index!) });
    }
    for (const m of text.matchAll(/\bR([A-K])(\d)PPS\s*=\s*([^;]+);/g)) {
      const value = parseLiteral(m[3]);
      if (value !== undefined && value !== 0) pps.push({ pin: `R${m[1]}${m[2]}`, mode: 'af', pps: { kind: 'out', value }, source: at(m.index!) });
    }
    // PPS inputs: RPINRxbits.U1RXR = rp / _U1RXR = rp; 8-bit: U1RXPPS = (port << 3) | bit.
    for (const m of text.matchAll(/\bRPINR\d+bits\.(\w+?)R\s*=\s*([^;]+);/g)) {
      const value = parseLiteral(m[2]);
      if (value !== undefined) pps.push({ pin: `RP${value}`, mode: 'af', pps: { kind: 'in', rp: value, func: m[1] }, source: at(m.index!) });
    }
    for (const m of text.matchAll(/\b_([A-Z][A-Z0-9]*\d[A-Z0-9]*?)R\s*=\s*([^;]+);/g)) {
      if (/^(RP\d+|TRIS|LAT|ANS|ODC|CNP)/.test(m[1])) continue;
      const value = parseLiteral(m[2]);
      if (value !== undefined) pps.push({ pin: `RP${value}`, mode: 'af', pps: { kind: 'in', rp: value, func: m[1] }, source: at(m.index!) });
    }
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9]*)PPS\s*=\s*([^;]+);/g)) {
      if (/^R[A-K]\d$|^PPSLOCK$|LOCK$/.test(m[1])) continue;
      const value = parseLiteral(m[2]);
      if (value === undefined) continue;
      const port = String.fromCharCode(65 + (value >> 3));
      pps.push({ pin: `R${port}${value & 7}`, mode: 'af', pps: { kind: 'in', func: m[1] }, source: at(m.index!) });
    }
    // Pin Module macros (pin_manager.h / pins.h): <NAME>_SetHigh() / _GetValue() name the pin.
    for (const m of text.matchAll(/#define\s+(\w+?)_(SetHigh|GetValue|SetAnalogMode)\(\)\s*([^\n]*)/g)) {
      const body = m[3];
      const hit = /_LAT([A-K])(\d+)|LAT([A-K])bits\.LAT[A-K](\d+)|_R([A-K])(\d+)|PORT([A-K])bits\.R[A-K](\d+)|_ANS([A-K])(\d+)|ANSEL([A-K])bits\.ANS[A-K](\d+)/.exec(body);
      if (!hit) continue;
      const groups = hit.slice(1).filter(Boolean);
      const pin = `R${groups[0]}${groups[1]}`;
      // MCC's IO_<name>_SetHigh(): the pin's name is <name> (IO_RB5 is no name at all).
      const label = /^IO_R[A-K]\d+$/.test(m[1]) ? undefined : m[1].replace(/^IO_/, '');
      const entry = pinModule.get(pin) ?? { source: at(m.index!) };
      if (label) entry.label ??= label;
      if (m[2] === 'SetAnalogMode') entry.analogCapable = true;
      pinModule.set(pin, entry);
    }
  }

  for (const file of files.filter(f => /\.(c|h)$/i.test(f.path))) {
    const text = stripComments(file.text);
    // Configuration bits: #pragma config X = Y[, Z = W] and the older _FOSC(...) macros.
    for (const m of text.matchAll(/#pragma\s+config\s+([^\n]+)/g)) {
      for (const part of m[1].split(',')) {
        const kv = /^\s*(\w+)\s*=\s*(\w+)/.exec(part);
        if (kv) configBits[kv[1]] = kv[2];
      }
    }
    for (const m of text.matchAll(/^\s*_(F[A-Z]+[A-Z0-9]*)\s*\(([^)]*)\)\s*;/gm)) configBits[`_${m[1]}`] = m[2].replace(/\s+/g, ' ').trim();
    for (const m of text.matchAll(/#define\s+(FCY|FOSC|_XTAL_FREQ|SYS_FREQ|F_CPU|XTFREQ|SYSCLK|FOSC_HZ)\s+\(?\s*([\d.]+(?:[eE]\d+)?)\s*(?:UL|ULL|L|U)?\b/g)) clock[m[1]] = m[2];
    for (const m of text.matchAll(/\b(PLLFBD|CLKDIV|OSCTUN|PLLDIV)\s*=\s*([^;=]+);/g)) clock[m[1]] = m[2].trim();
    for (const m of text.matchAll(/\bCLKDIVbits\.(PLLPRE|PLLPOST|FRCDIV|DOZE)\s*=\s*([^;]+);/g)) clock[`CLKDIV.${m[1]}`] = m[2].trim();
    const base = file.path.split('/').pop() ?? '';
    const fileMatch = PERIPHERAL_FILE_RE.exec(base);
    if (hasMcc && fileMatch && /mcc_generated_files\//.test(file.path)) peripherals.add(normalizePeripheral(fileMatch[1], fileMatch[2]));
    if (!hasMcc) {
      for (const [re, kind] of PERIPHERAL_REG_RES) {
        for (const m of text.matchAll(re)) peripherals.add(normalizePeripheral(kind, m.slice(1).find(Boolean) ?? ''));
      }
    }
  }

  // Per-pin GPIO state from the register picture.
  const bit = (kind: RegKind, port: string, n: number): boolean | undefined => {
    const reg = regs.get(`${kind}:${port}`);
    if (!reg || !(reg.mask & (1 << n))) return undefined;
    return Boolean(reg.value & (1 << n));
  };
  const pins: ScannedPin[] = [];
  const ports = new Set<string>([...regs.keys()].map(k => k.split(':')[1]));
  for (const pin of pinModule.keys()) ports.add(pin[1]);
  const adcInUse = peripherals.has('adc') || [...peripherals].some(p => p.startsWith('adc'));
  for (const port of [...ports].sort()) {
    for (let n = 0; n < 16; n++) {
      const name = `R${port}${n}`;
      const module = pinModule.get(name);
      const tris = bit('TRIS', port, n);
      const analog = bit('ANSEL', port, n);
      const trisReg = regs.get(`TRIS:${port}`);
      const isOutput = tris === false;
      const isAnalog = analog === true && (Boolean(module) || adcInUse);
      if (!module && !isOutput && !isAnalog && bit('PU', port, n) !== true) continue;
      const scanned: ScannedPin = {
        pin: name,
        mode: isAnalog && tris !== false ? 'analog' : isOutput ? 'gpio-out' : 'gpio-in',
        label: module?.label,
        source: module?.source ?? trisReg?.source ?? regs.get(`ANSEL:${port}`)?.source ?? '',
        implicit: !module
      };
      if (bit('PU', port, n)) scanned.pull = 'up';
      else if (bit('PD', port, n)) scanned.pull = 'down';
      if (bit('ODC', port, n)) scanned.openDrain = true;
      if (scanned.mode === 'gpio-out') {
        const lat = bit('LAT', port, n);
        if (lat !== undefined) scanned.level = lat ? 'high' : 'low';
      }
      pins.push(scanned);
    }
  }
  for (const [channel, source] of analogChannels) {
    if (adcInUse) pins.push({ pin: `AN${channel}`, mode: 'analog', signal: `AN${channel}`, source, implicit: true });
  }
  pins.push(...pps);
  const cnpu = files.some(f => /\bCNPU[12]\s*=\s*0x0*[1-9a-f]/i.test(f.text));
  if (cnpu) notes.push('CNPU1/CNPU2 pull-ups are numbered by CN input (CNn); pin_configurator has no CN-to-pin table, so they are not taken over');
  if (!hasMcc) notes.push('no MCC output (mcc_generated_files/): pins read from the project\'s own TRIS/LAT/ANSEL/PPS writes, which is approximate');
  if (files.some(f => f.path.toLowerCase().endsWith('.mc3'))) notes.push('MCC configuration (.mc3) found; its settings are read from the generated code');
  return {
    kind: 'mplabx',
    format: hasMcc ? 'mcc' : 'init-code',
    vendor: 'microchip',
    device,
    sources: (hasMcc ? pinFiles : files.filter(f => /\.(c|h)$/i.test(f.path))).map(f => f.path),
    pins,
    peripherals: [...peripherals].sort(),
    clock,
    configBits,
    notes
  };
}

/* ---------------- TI SysConfig ---------------- */

const SYSCFG_SIGNAL: Record<string, string> = { mosi: 'pico', miso: 'poci', sclk: 'sclk', out: 'out' };

/** Our peripheral name for a SysConfig peripheral assignment: 'UART0' -> 'uart0', 'CANFD0' -> 'can0', 'SCIA' -> 'scia'. */
function tiPeripheral(assigned: string): string {
  const lower = assigned.toLowerCase();
  const canfd = /^canfd(\d+)$/.exec(lower);
  return canfd ? `can${canfd[1]}` : lower;
}

export function scanSyscfg(text: string, sourceName = 'project.syscfg'): PinScan {
  const notes: string[] = [];
  const cli = /@cliArgs\s+([^\n]*)/.exec(text)?.[1] ?? '';
  // Newer SysConfig writes @v2CliArgs with the exact part; @cliArgs often names only the family (MSPM0C110X).
  const v2 = /@v2CliArgs\s+([^\n]*)/.exec(text)?.[1] ?? '';
  const device = /--device\s+"?([^"\s]+)"?/.exec(v2)?.[1] ?? /--device\s+"?([^"\s]+)"?/.exec(cli)?.[1];
  const pkg = /--package\s+"([^"]+)"|--package\s+(\S+)/.exec(v2) ?? /--package\s+"([^"]+)"|--package\s+(\S+)/.exec(cli);
  const lines = text.split(/\r?\n/);
  const moduleOf = new Map<string, string>();   // variable -> module ('GPIO', 'UART', 'sci' ...)
  const instanceOf = new Map<string, string>(); // instance variable -> module variable
  const props = new Map<string, string>();      // 'X.path.prop' -> value
  const assigns: Array<{ variable: string; path: string; value: string; line: number }> = [];
  // A pin or peripheral the user locked is `X.pin.$assign`; one the solver chose is only in the "Pinmux solution"
  // block at the end, as `X.pin.$suggestSolution`. Both are the configuration; a lock wins over a suggestion.
  const suggested: typeof assigns = [];
  lines.forEach((raw, index) => {
    const line = raw.replace(/\/\/.*$/, '').trim();
    let m = /^(?:const|let|var)\s+(\w+)\s*=\s*scripting\.addModule\(\s*"([^"]+)"/.exec(line);
    if (m) { moduleOf.set(m[1], m[2].split('/').pop() ?? m[2]); return; }
    m = /^(?:const|let|var)\s+(\w+)\s*=\s*(\w+)\.addInstance\(/.exec(line);
    if (m) { instanceOf.set(m[1], m[2]); return; }
    m = /^(\w+)((?:\.\w+|\[\d+\])*)\.\$(assign|suggestSolution)\s*=\s*"([^"]+)"/.exec(line);
    if (m) { (m[3] === 'assign' ? assigns : suggested).push({ variable: m[1], path: m[2], value: m[4], line: index + 1 }); return; }
    m = /^(\w+)((?:\.[\w$]+|\[\d+\])+)\s*=\s*"?([^";]*)"?\s*;?$/.exec(line);
    if (m) props.set(`${m[1]}${m[2]}`, m[3]);
  });
  const locked = new Set(assigns.map(a => `${a.variable}${a.path}`));
  assigns.push(...suggested.filter(s => !locked.has(`${s.variable}${s.path}`)));
  const moduleType = (variable: string): string => (moduleOf.get(instanceOf.get(variable) ?? variable) ?? variable).toLowerCase();

  const pins: ScannedPin[] = [];
  const peripherals = new Set<string>();
  for (const { variable, path, value, line } of assigns) {
    const segments = path.split('.').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const type = moduleType(variable);
    if (segments.length === 1 && !/pin$/i.test(last)) {
      // X.peripheral.$assign = "UART0" (MSPM0) / X.sci.$assign = "SCIA" (C2000)
      peripherals.add(tiPeripheral(value));
      continue;
    }
    if (!/pin\d*$/i.test(last) && last !== 'pin' && !/Pin$/.test(last)) continue;
    const where: Partial<ScannedPin> = {};
    const ball = /^ball\.(\d+)$/i.exec(value);
    if (ball) where.ball = Number(ball[1]);
    else where.pin = value.split('/')[0].trim();
    const source = `${sourceName}:${line}`;
    if (type === 'gpio' && (last === 'pin' || last === 'gpioPin')) {
      const owner = last === 'pin' ? `${variable}${path.slice(0, path.lastIndexOf('.'))}` : variable;
      const direction = props.get(`${owner}.direction`) ?? '';
      const resistor = props.get(`${owner}.internalResistor`) ?? props.get(`${owner}.padConfig`) ?? '';
      const label = props.get(`${owner}.$name`);
      pins.push({
        pin: where.pin ?? '',
        ball: where.ball,
        mode: /INPUT|_IN$/.test(direction) ? 'gpio-in' : 'gpio-out',
        label,
        pull: /PULL_?UP/i.test(resistor) ? 'up' : /PULL_?DOWN/i.test(resistor) ? 'down' : undefined,
        openDrain: props.get(`${owner}.hiZ`) === 'ENABLE' || /OD/.test(props.get(`${owner}.ioStructure`) ?? '') || undefined,
        source
      });
      continue;
    }
    // X.peripheral.txPin / X.sci.scitxdPin / X.peripheral.adcPin2 / X.peripheral.ccp0Pin
    const holder = `${variable}.${segments.slice(0, -1).join('.')}`;
    const assignedPeripheral = assigns.find(a => `${a.variable}${a.path}` === holder)?.value;
    const raw = last.replace(/Pin$/i, '');
    const adc = /^adc(\d+)$/i.exec(last.replace(/^adcPin/i, 'adc'));
    let fn = SYSCFG_SIGNAL[raw.toLowerCase()] ?? raw.toLowerCase();
    if (/^adcPin\d+$/i.test(last) && adc) fn = `ch${adc[1]}`;
    const peripheral = assignedPeripheral ? tiPeripheral(assignedPeripheral) : undefined;
    // MSPM0: a peripheral pin's pad settings are a GPIO config beside it (UART1.txPinConfig.internalResistor)
    const pad = `${variable}.${last}Config`;
    const padOn = props.get(`${pad}.enableConfig`) === 'true';
    const padResistor = padOn ? props.get(`${pad}.internalResistor`) ?? '' : '';
    pins.push({
      pin: where.pin ?? '',
      ball: where.ball,
      mode: /^adcPin/i.test(last) ? 'analog' : 'af',
      peripheral: peripheral ?? type,
      fn,
      signal: peripheral ? `${assignedPeripheral}.${fn.toUpperCase()}` : `${type.toUpperCase()}.${fn.toUpperCase()}`,
      label: props.get(`${variable}.$name`),
      pull: /PULL_?UP/i.test(padResistor) ? 'up' : /PULL_?DOWN/i.test(padResistor) ? 'down' : undefined,
      openDrain: (padOn && props.get(`${pad}.hiZ`) === 'ENABLE') || undefined,
      source
    });
    if (!assignedPeripheral) notes.push(`${variable}: peripheral not fixed in the .syscfg (SysConfig's solver picks it); matched by module type '${type}'`);
  }
  return {
    kind: 'ccs',
    format: 'syscfg',
    vendor: 'ti',
    device,
    package: pkg?.[1] ?? pkg?.[2],
    sources: [sourceName],
    pins,
    peripherals: [...peripherals].sort(),
    clock: Object.fromEntries([...props].filter(([k]) => /^SYSCTL\.|clockTree|\.inputFreq$|^hfxt|^HFXT/i.test(k))),
    configBits: {},
    notes
  };
}

/* ---------------- TI C2000 GPIO code (no SysConfig) ---------------- */

export function scanC2000Gpio(files: SourceFile[], device?: string): PinScan {
  const pins = new Map<number, ScannedPin>();
  const notes: string[] = [];
  const unresolved = new Set<string>();
  const get = (n: number, source: string): ScannedPin => {
    let pin = pins.get(n);
    if (!pin) { pin = { pin: `GPIO${n}`, mode: 'gpio-in', source }; pins.set(n, pin); }
    return pin;
  };
  const sources = files.filter(f => /\.(c|h)$/i.test(f.path));
  // only the code that is built and called: #if-disabled variants and functions nothing calls are left out
  const stripped = sources.map(f => stripComments(f.text));
  const defines = literalDefines(stripped);
  const live = dropUncalledFunctions(stripped.map(text => dropDisabledCode(text, defines)));
  sources.forEach((file, index) => {
    const text = live[index];
    const at = (index: number) => `${file.path}:${lineOf(file.text, index)}`;
    // Bit-field style: GpioCtrlRegs.GPAMUX2.bit.GPIO28 = 1; GPADIR / GPAPUD / GPAGMUX.
    for (const m of text.matchAll(/GpioCtrlRegs\.GP([A-H])(MUX[12]|GMUX[12]|DIR|PUD|ODR|INV)\.bit\.GPIO(\d+)\s*=\s*([^;]+);/g)) {
      const n = Number(m[3]);
      const value = parseLiteral(m[4]);
      const pin = get(n, at(m.index!));
      if (value === undefined) { unresolved.add(m[4].trim()); continue; }
      if (/^G?MUX/.test(m[2])) {
        const key = m[2].startsWith('G') ? 'gmux' : 'mux';
        // a later write to the same field wins (code often sets a pin more than once)
        const rest = (pin.signal ?? '').split(' ').filter(part => part && !part.startsWith(`${key}=`));
        pin.signal = [...rest, `${key}=${value}`].join(' ');
        if (/(?:^|\s)g?mux=[1-9]/.test(pin.signal)) pin.mode = 'af';
        else if (pin.mode === 'af') pin.mode = 'gpio-in';
      } else if (m[2] === 'DIR') {
        if (pin.mode !== 'af') pin.mode = value ? 'gpio-out' : 'gpio-in';
      } else if (m[2] === 'PUD') {
        if (value === 0) pin.pull = 'up';
      } else if (m[2] === 'ODR' && value) {
        pin.openDrain = true;
      }
    }
    // driverlib: GPIO_setPinConfig(GPIO_28_SCIRXDA); GPIO_setDirectionMode(31, GPIO_DIR_MODE_OUT); GPIO_setPadConfig(28, GPIO_PIN_TYPE_PULLUP)
    for (const m of text.matchAll(/GPIO_setPinConfig\s*\(\s*(\w+)\s*\)/g)) {
      const cfg = /^GPIO_(\d+)_(\w+)$/.exec(m[1]);
      if (!cfg) { unresolved.add(m[1]); continue; }
      const pin = get(Number(cfg[1]), at(m.index!));
      if (!/^GPIO\d+$/.test(cfg[2])) { pin.mode = 'af'; pin.signal = cfg[2]; }
    }
    for (const m of text.matchAll(/GPIO_setDirectionMode\s*\(\s*(\w+)\s*,\s*(GPIO_DIR_MODE_(?:OUT|IN))\s*\)/g)) {
      const n = parseLiteral(m[1]);
      if (n === undefined) { unresolved.add(m[1]); continue; }
      const pin = get(n, at(m.index!));
      if (pin.mode !== 'af') pin.mode = m[2].endsWith('OUT') ? 'gpio-out' : 'gpio-in';
    }
    for (const m of text.matchAll(/GPIO_setPadConfig\s*\(\s*(\w+)\s*,\s*([^)]+)\)/g)) {
      const n = parseLiteral(m[1]);
      if (n === undefined) { unresolved.add(m[1]); continue; }
      const pin = get(n, at(m.index!));
      if (/PULLUP/.test(m[2])) pin.pull = 'up';
      if (/OD\b/.test(m[2])) pin.openDrain = true;
    }
  });
  if (unresolved.size) notes.push(`not resolved (macros or variables, not literals): ${[...unresolved].slice(0, 8).join(', ')}${unresolved.size > 8 ? ', ...' : ''}`);
  const scanned = [...pins.values()];
  if (scanned.some(p => /mux=/.test(p.signal ?? ''))) notes.push('GPxMUX values need the device\'s mux table to name the function; shown as mux=<n>');
  return {
    kind: 'ccs', format: scanned.length ? 'c2000-code' : 'none', vendor: 'ti', device,
    sources: files.map(f => f.path), pins: scanned.sort((a, b) => a.pin.localeCompare(b.pin, undefined, { numeric: true })),
    peripherals: [], clock: {}, configBits: {}, notes
  };
}

/* ---------------- pin_configurator catalog and board matching ---------------- */

export interface PcAltFunction {
  function_id: number;
  pincm: number;
  name: string;
  peripheral: string;
  signal: string;
  direction: string;
  zephyr_pinmux?: string;
}

export interface PcPin {
  number: number;
  name: string;
  port?: string;
  gpio_num?: number;
  kind: string;
  alt_functions: PcAltFunction[];
}

export interface PcBoard {
  soc: string;
  board: string;
  vendor?: string;
  package: string;
  pin_count: number;
  pins: PcPin[];
  peripherals: Array<{ name: string }>;
}

export interface PcCatalogEntry {
  id: string;
  soc: string;
  package: string;
  pin_count: number;
  vendor?: string;
}

export interface BoardMatch {
  boardId?: string;
  entry?: PcCatalogEntry;
  /** Boards of the same part in other packages, or the choice when ambiguous. */
  candidates: PcCatalogEntry[];
  message: string;
  /** When the device is not covered: what pin_configurator would need. */
  needed?: string;
}

function packageKey(text: string | undefined): { kind: string; count: string } {
  const head = (text ?? '').toUpperCase().split('(')[0];
  const digits = head.match(/\d+/g);
  return { kind: head.replace(/[^A-Z]/g, ''), count: digits ? digits[digits.length - 1] : '' };
}

/** 'LQFP64' ~ 'LQFP64', 'LQFP-64(PM)' ~ 'LQFP-64', 'QFP-48' ~ 'LQFP-48(PT)'. */
export function samePackage(a: string | undefined, b: string | undefined): boolean {
  const x = packageKey(a);
  const y = packageKey(b);
  if (!x.count || x.count !== y.count) return false;
  return x.kind === y.kind || (x.kind.length > 0 && y.kind.length > 0 && (x.kind.endsWith(y.kind) || y.kind.endsWith(x.kind)));
}

export function matchBoard(scan: PinScan, catalog: PcCatalogEntry[]): BoardMatch {
  const device = (scan.device ?? '').trim();
  if (!device) return { candidates: [], message: 'the project names no device, so no pin_configurator board can be chosen' };
  const pick = (same: PcCatalogEntry[], what: string, prefer: (e: PcCatalogEntry) => boolean): BoardMatch => {
    if (!same.length) {
      return {
        candidates: [],
        message: `pin_configurator has no board package for ${what}`,
        needed: scan.vendor === 'microchip'
          ? `${what} is not in pin_configurator's Microchip data (src/data/microchip_pic.json.gz). Install the device's MPLAB X pack and rerun scripts/maintenance/extract_microchip_pins.py there.`
          : `a board package boards/<part>_<package>.py with the pins and their alternate functions, registered in boards/__init__.py (pin_configurator's datasheet importer or package generator gives a start; see "Adding a board package" in its docs).`
      };
    }
    const byPackage = scan.package ? same.filter(e => samePackage(scan.package, e.package)) : same;
    const ranked = [...byPackage].sort((a, b) => Number(prefer(b)) - Number(prefer(a)) || a.id.localeCompare(b.id));
    if (!ranked.length) {
      return {
        candidates: same,
        message: `pin_configurator has ${what} only in ${[...new Set(same.map(e => e.package))].join(', ')}, not in ${scan.package}`,
        needed: `a ${what} board package for the ${scan.package} package (boards/<part>_<package>.py), or open one of the listed packages and check the pin numbers by hand`
      };
    }
    const chosen = ranked[0];
    const ambiguous = !scan.package && ranked.length > 1;
    return {
      boardId: chosen.id,
      entry: chosen,
      candidates: ranked,
      message: ambiguous
        ? `${what}: no package in the project; took ${chosen.id} (${chosen.package}) of ${ranked.map(e => e.id).join(', ')}`
        : `${what} ${chosen.package} -> pin_configurator board ${chosen.id}`
    };
  };

  if (scan.vendor === 'st') {
    const line = stm32Line(device);
    if (!line) return { candidates: [], message: `'${device}' is not an STM32 part number` };
    const whole = catalog.filter(e => e.soc.toUpperCase() === line);
    if (whole.length && (!scan.package || whole.some(e => samePackage(scan.package, e.package)))) {
      return pick(whole, line, e => e.id.startsWith(line.toLowerCase()));
    }
    // boards of single parts, such as STM32F103C8Tx: the project's own part first, then the rest of the line
    const parts = catalog.filter(e => e.soc.toUpperCase().startsWith(line) && e.soc.toUpperCase() !== line);
    const own = parts.filter(e => device.toUpperCase().startsWith(e.soc.toUpperCase().replace(/X$/, '')));
    return own.length ? pick(own, device, () => true) : pick(parts.length ? parts : whole, line, () => true);
  }
  if (scan.vendor === 'microchip') {
    const id = device.toLowerCase();
    return pick(catalog.filter(e => e.id === id), device, () => true);
  }
  if (scan.vendor === 'ti') {
    const upper = device.toUpperCase();
    const same = catalog.filter(e => {
      const soc = e.soc.toUpperCase();
      if (soc === upper) return true;
      // one name for a group of parts on either side: MSPM0G350X, MSPM0L130X
      return soc.length === upper.length && ((upper.endsWith('X') && soc.startsWith(upper.slice(0, -1)))
        || (soc.endsWith('X') && upper.startsWith(soc.slice(0, -1))));
    });
    // the boards written for one chip before those of a whole group (MSPM0G350X)
    return pick(same, device, e => !e.id.startsWith('lp_') && !e.soc.toUpperCase().endsWith('X'));
  }
  return pick([], device, () => true);
}

/* ---------------- the pin_configurator project ---------------- */

export interface PinRow {
  /** As the source names it. */
  pin: string;
  boardPin?: number;
  boardPinName?: string;
  label?: string;
  mode: PinMode;
  signal?: string;
  /** Alternate function written to the project. */
  af?: string;
  status: 'exact' | 'approximate' | 'unmatched';
  note?: string;
  source: string;
}

export interface PinConfigBuild {
  boardId: string;
  document: Record<string, unknown>;
  rows: PinRow[];
  counts: { exact: number; approximate: number; unmatched: number };
  enabledPeripherals: string[];
  notes: string[];
}

const norm = (text: string | undefined) => (text ?? '').toUpperCase().replace(/\s*\([^)]*\)\s*$/, '').replace(/[^A-Z0-9]/g, '');

function findBoardPin(board: PcBoard, scanned: ScannedPin): PcPin | undefined {
  const io = board.pins;
  if (scanned.ball !== undefined) return io.find(p => p.number === scanned.ball);
  const name = scanned.pin.toUpperCase();
  const direct = io.find(p => p.name.toUpperCase() === name) ?? io.find(p => p.name.toUpperCase().split('/').includes(name));
  if (direct) return direct;
  const rp = /^RP(I?)(\d+)$/.exec(name);
  if (rp) return io.find(p => p.alt_functions.some(a => new RegExp(`\\(RPI?${rp[2]}\\)$`).test(a.name)));
  if (/^AN[A-Z]?\d+$/.test(name)) return io.find(p => p.alt_functions.some(a => a.name.toUpperCase() === name));
  return undefined;
}

function chooseAf(pin: PcPin, scanned: ScannedPin): { af?: PcAltFunction; exact: boolean; note?: string } {
  const afs = pin.alt_functions;
  const gpio = afs.find(a => /^gpio/.test(a.peripheral));
  if (scanned.pps) {
    const { kind, rp, value, func } = scanned.pps;
    if (kind === 'out') {
      const af = afs.find(a => a.function_id === value && (rp === undefined || new RegExp(`\\(RP${rp}\\)$`).test(a.name)));
      return af ? { af, exact: true } : { exact: false, note: `PPS output function ${value} has no entry in pin_configurator's table for this pin` };
    }
    const wanted = (func ?? '').toUpperCase();
    const af = afs.find(a => a.function_id === 0x100 && norm(a.name) === norm(wanted))
      ?? afs.find(a => a.function_id === 0x100 && norm(a.name).startsWith(norm(wanted)));
    return af ? { af, exact: true } : { exact: false, note: `PPS input ${func} not found on this pin in pin_configurator's table` };
  }
  if (scanned.mode === 'gpio-out' || scanned.mode === 'gpio-in') {
    return gpio ? { af: gpio, exact: true } : { exact: false, note: 'no GPIO function for this pin in pin_configurator' };
  }
  if (scanned.mode === 'exti') {
    return gpio ? { af: gpio, exact: false, note: 'external interrupt (EXTI) line: kept as GPIO, the interrupt mode is in tabs.project_import' } : { exact: false };
  }
  const signal = scanned.signal ?? '';
  const muxValue = /(?:^|\s)mux=(\d+)/.exec(signal);
  if (muxValue) {
    const gmux = /gmux=(\d+)/.exec(signal);
    const position = (gmux ? Number(gmux[1]) * 4 : 0) + Number(muxValue[1]);
    const af = afs.find(a => a.function_id === position);
    return af ? { af, exact: true } : { exact: false, note: `mux position ${position} has no function on this pin in pin_configurator's table` };
  }
  const variants = [signal, signal.replace(/^SYS_/, ''), signal.replace(/^S_/, ''), signal.replace('.', '_')].filter(Boolean).map(norm);
  const byName = afs.find(a => variants.includes(norm(a.name)));
  if (byName) return { af: byName, exact: true };
  if (scanned.peripheral && scanned.fn) {
    const bySignal = afs.find(a => a.peripheral === scanned.peripheral && a.signal === scanned.fn);
    if (bySignal) return { af: bySignal, exact: true };
    const byType = afs.filter(a => a.peripheral.startsWith(scanned.peripheral!.replace(/\d+$/, '')) && a.signal === scanned.fn);
    if (byType.length === 1) return { af: byType[0], exact: false, note: `peripheral instance not fixed in the source; took ${byType[0].name}` };
  }
  if (scanned.mode === 'analog') {
    const analog = afs.find(a => a.direction === 'analog' && (!signal || norm(a.name) === norm(signal)))
      ?? (signal ? undefined : afs.find(a => a.direction === 'analog'));
    if (analog) return { af: analog, exact: true };
    return { exact: false, note: `analog ${signal || 'input'}: pin_configurator has no analog function for this pin; kept as a named pin` };
  }
  return { exact: false, note: `${signal || 'this function'} is not among pin_configurator's functions for this pin` };
}

export interface BuildOptions {
  projectName: string;
  /** Project folder the sources are relative to (for the record only). */
  projectDir?: string;
  generatedAt?: string;
  tool?: string;
}

const PRIORITY: Record<PinMode, number> = { af: 3, analog: 2, exti: 1, 'gpio-out': 1, 'gpio-in': 0 };

export function buildPinConfigProject(scan: PinScan, board: PcBoard, boardId: string, options: BuildOptions): PinConfigBuild {
  const rows: PinRow[] = [];
  const notes = [...scan.notes];
  const states: Record<string, { af: PcAltFunction | null; props: Record<string, boolean>; custom_name?: string }> = {};
  const owner = new Map<number, { priority: number; row: PinRow }>();
  const periph = new Set<string>();
  const boardPeripherals = new Set(board.peripherals.map(p => p.name));
  let droppedImplicit = 0;
  const detail: Array<Record<string, unknown>> = [];
  const implicitRows = new Set<PinRow>();   // pins known only from TRIS/LAT bits

  for (const scanned of scan.pins) {
    const pin = findBoardPin(board, scanned);
    const desc = scanned.ball !== undefined ? `ball ${scanned.ball}` : scanned.pin;
    if (!pin) {
      if (scanned.implicit) { droppedImplicit++; continue; }
      rows.push({ pin: desc, label: scanned.label, mode: scanned.mode, signal: scanned.signal, status: 'unmatched', note: `no pin ${desc} on ${boardId} (${board.package})`, source: scanned.source });
      continue;
    }
    const choice = chooseAf(pin, scanned);
    const row: PinRow = {
      pin: desc, boardPin: pin.number, boardPinName: pin.name, label: scanned.label, mode: scanned.mode,
      signal: scanned.signal ?? (scanned.pps ? `PPS ${scanned.pps.kind} ${scanned.pps.func ?? scanned.pps.value}` : undefined),
      af: choice.af?.name, status: choice.af && choice.exact ? 'exact' : 'approximate', note: choice.note, source: scanned.source
    };
    const key = String(pin.number);
    const previous = owner.get(pin.number);
    const priority = PRIORITY[scanned.mode] + (choice.af ? 4 : 0);
    const state = states[key] ?? { af: null, props: {} };
    if (!previous || priority > previous.priority) {
      if (previous && previous.row.af && choice.af && previous.row.af !== choice.af.name) {
        previous.row.note = `${previous.row.note ? `${previous.row.note}; ` : ''}replaced by ${choice.af.name}`;
        previous.row.status = 'approximate';
      }
      state.af = choice.af ?? state.af;
      owner.set(pin.number, { priority, row });
    } else if (choice.af && previous.row.af && choice.af.name !== previous.row.af) {
      row.status = 'approximate';
      row.note = `${row.note ? `${row.note}; ` : ''}pin already set to ${previous.row.af}`;
    }
    if (scanned.label && !state.custom_name) state.custom_name = scanned.label;
    if (scanned.pull === 'up') state.props.bias_pull_up = true;
    if (scanned.pull === 'down') state.props.bias_pull_down = true;
    if (scanned.openDrain) state.props.drive_open_drain = true;
    if (scanned.mode === 'gpio-in' || scanned.mode === 'exti') state.props.input_enable = true;
    states[key] = state;
    if (choice.af) periph.add(choice.af.peripheral);
    if (scanned.implicit) implicitRows.add(row);
    rows.push(row);
    detail.push({
      pin: pin.name, number: pin.number, mode: scanned.mode, signal: scanned.signal, label: scanned.label,
      level: scanned.level, speed: scanned.speed, locked: scanned.locked, pps: scanned.pps, source: scanned.source,
      function: choice.af?.name ?? null
    });
  }

  // A pin known only from its TRIS bit that a peripheral (PPS, a module) also claims is that peripheral's pin:
  // a PPS output clears TRIS too, so RB10 would otherwise show as gpio-out and U1TX.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!implicitRows.has(row) || row.boardPin === undefined) continue;
    const winner = owner.get(row.boardPin)?.row;
    if (winner && winner !== row) rows.splice(i, 1);
  }

  for (const name of scan.peripherals) if (boardPeripherals.has(name)) periph.add(name);

  // Parts without PPS (dsPIC30F, PIC24 fixed pins): a peripheral in use owns its fixed pins.
  if (scan.vendor === 'microchip') {
    const core = /^(tx|rx|sdo|sdi|sck|scl|sda|out|in)$/;
    for (const name of scan.peripherals) {
      for (const pin of board.pins) {
        if (owner.has(pin.number)) continue;
        const af = pin.alt_functions.find(a => a.function_id === 0 && a.peripheral === name && core.test(a.signal) && !/^U\d+A|^A(SCL|SDA)/.test(a.name));
        if (!af) continue;
        states[String(pin.number)] = { af, props: {} };
        owner.set(pin.number, { priority: 3, row: { pin: pin.name, boardPin: pin.number, boardPinName: pin.name, mode: 'af', signal: af.name, af: af.name, status: 'approximate', note: `${name} is in use and ${af.name} is a fixed pin of it`, source: 'peripheral in use' } });
        rows.push(owner.get(pin.number)!.row);
        periph.add(name);
      }
    }
  }

  if (droppedImplicit) notes.push(`${droppedImplicit} register bit(s) for port pins this package does not have were skipped`);
  const pinStates: Record<string, unknown> = {};
  for (const [key, state] of Object.entries(states)) {
    // The same fields pin_configurator's own serializePinStates() writes.
    const af = state.af && {
      function_id: state.af.function_id, name: state.af.name, pincm: state.af.pincm,
      peripheral: state.af.peripheral, signal: state.af.signal, direction: state.af.direction || 'io'
    };
    const entry: Record<string, unknown> = { af, props: state.props };
    if (state.custom_name) entry.custom_name = state.custom_name;
    pinStates[key] = entry;
  }
  const periphStates = Object.fromEntries([...periph].filter(p => boardPeripherals.has(p)).sort().map(p => [p, true]));
  const counts = {
    exact: rows.filter(r => r.status === 'exact').length,
    approximate: rows.filter(r => r.status === 'approximate').length,
    unmatched: rows.filter(r => r.status === 'unmatched').length
  };
  const document: Record<string, unknown> = {
    version: 1,
    board_id: boardId,
    pin_states: pinStates,
    periph_states: periphStates,
    periph_core_states: {},
    external_device_states: {},
    protocol_editor: {},
    generated_overlay: '',
    generated_conf: '',
    generated_fragments: {},
    sensor_jobs: [],
    sensor_selected: '',
    mcu_jobs: [],
    mcu_selected: '',
    arduino_workspace: {},
    tabs: {
      project_import: {
        tool: options.tool ?? 'OpenOCD Studio',
        generated_at: options.generatedAt ?? new Date().toISOString(),
        project: options.projectName,
        kind: scan.kind,
        format: scan.format,
        device: scan.device ?? '',
        package: scan.package ?? '',
        board_id: boardId,
        sources: scan.sources,
        peripherals_in_use: scan.peripherals,
        clock: scan.clock,
        config_bits: scan.configBits,
        pins: detail,
        unmatched: rows.filter(r => r.status === 'unmatched'),
        counts,
        notes
      },
      // pin_configurator's System tab edits these; the write-back puts them back where they were read
      ...(scan.system ? { system: scan.system } : {})
    }
  };
  return { boardId, document, rows, counts, enabledPeripherals: Object.keys(periphStates), notes };
}

/* ---------------- request / report (wire types) ---------------- */

export interface PinConfigRequest {
  kind: ScanKind;
  /** The project folder (.X dir, CCS project dir, STM32 project dir). */
  projectDir: string;
  /** Device known from the import (MPLAB X targetDevice, CCS ccxml device). */
  device?: string;
  /** false = scan and match only. */
  write?: boolean;
  /** Board to use instead of the automatic match. */
  boardId?: string;
  /**
   * When pin_configurator has no board for the device: download its data sheet, parse it with pin_configurator's
   * parser and generate the board (default true). Off: report what is missing.
   */
  fetchDatasheet?: boolean;
  /** A data sheet PDF already on this computer, used instead of downloading one. */
  datasheetPdf?: string;
}

/** What the data sheet step did (bridge `fetch`). */
export interface DatasheetFetch {
  part: string;
  vendor?: string;
  pdf?: string;
  message?: string;
  parsed?: { soc: string; packages: Array<{ name: string; pins: number }>; muxPins: number };
  boards?: Array<{ id: string; package: string; pin_count: number }>;
  folder?: string;
  error?: string;
}

export interface PinConfigReport {
  projectDir: string;
  scan: Omit<PinScan, 'pins'> & { pinCount: number };
  match: BoardMatch;
  rows: PinRow[];
  counts: { exact: number; approximate: number; unmatched: number };
  enabledPeripherals: string[];
  /** Written (or would be written) .zpinproj. */
  file?: string;
  written: boolean;
  /** Where pin_configurator was found, and how it would be started. */
  pinConfigurator: { home?: string; python?: string; error?: string };
  /** Set when the device's data sheet was downloaded and turned into a board. */
  datasheet?: DatasheetFetch;
  notes: string[];
}
