// From a pin_configurator project (pin_config.zpinproj) back to the firmware project it describes: the pins as
// pin_configurator holds them (pin_states, possibly edited there) are written in the project's own form.
//
//   STM32     the .ioc (CubeMX / CubeIDE regenerate the init code from it); an existing .ioc keeps everything
//             that is not a pin pin_configurator knows
//   CCS C2000 pin_config_gpio.c/.h with PinConfig_InitGpio() (GPxGMUX/GPxMUX/GPxDIR/GPxPUD writes)
//   MPLAB X   pin_configurator's own MCC-style generator (server side); this file adds its files to
//             nbproject/configurations.xml

import { type SystemSettings } from './systemSettings';
import type { PcBoard } from './pinconfig';

export type ExportKind = 'stm32' | 'ccs' | 'mplabx';

export interface ZpinState {
  af: { function_id: number; name: string; pincm: number; peripheral: string; signal: string; direction: string } | null;
  props?: Record<string, boolean>;
  custom_name?: string;
}

export interface ZpinProject {
  board_id: string;
  pin_states: Record<string, ZpinState>;
  tabs?: { project_import?: {
    kind?: ExportKind; device?: string; package?: string; project?: string;
    pins?: Array<{ pin?: string; number?: number; mode?: string; signal?: string; label?: string; level?: string; speed?: string; function?: string }>;
    sources?: string[];
  }; system?: SystemSettings };
}

export interface ExportPin {
  /** Package pin number (the pin_states key). */
  number: number;
  /** Board pin name: 'PA5', 'RB10', 'GPIO12'. */
  name: string;
  /** pin_configurator function name: 'USART1_TX', 'GPIOA5', 'U1TX (RP10)', 'EPWM1A'. */
  function: string;
  peripheral: string;
  signal: string;
  functionId: number;
  pincm: number;
  direction: string;
  gpio: boolean;
  mode: 'gpio-out' | 'gpio-in' | 'exti' | 'analog' | 'af';
  label?: string;
  pull?: 'up' | 'down';
  openDrain?: boolean;
  level?: 'high' | 'low';
  /** The .ioc signal the import read for this pin, when the function is still the same. */
  iocSignal?: string;
}

const isGpioFunction = (af: NonNullable<ZpinState['af']>) => af.function_id === -1 || /^gpio/i.test(af.peripheral) || /^GPIO\d+$/i.test(af.name) && af.function_id === 0;

/** The pins pin_configurator holds, with the board's pin names and what the import knew about the same function. */
export function exportPins(project: ZpinProject, board: PcBoard): { pins: ExportPin[]; warnings: string[] } {
  const warnings: string[] = [];
  const byNumber = new Map(board.pins.map(p => [p.number, p]));
  const scanned = project.tabs?.project_import?.pins ?? [];
  const pins: ExportPin[] = [];
  for (const [key, state] of Object.entries(project.pin_states ?? {})) {
    const number = Number(key);
    const boardPin = byNumber.get(number);
    if (!state?.af) continue;
    if (!boardPin) { warnings.push(`pin ${key}: not a pin of ${project.board_id}`); continue; }
    const af = state.af;
    const before = scanned.find(p => p.number === number && (p.function === af.name || !p.function));
    const gpio = isGpioFunction(af);
    const props = state.props ?? {};
    let mode: ExportPin['mode'] = 'af';
    if (gpio) {
      if (before?.mode === 'exti') mode = 'exti';
      else if (before?.mode === 'gpio-out' || before?.mode === 'gpio-in') mode = before.mode;
      else mode = af.direction === 'out' ? 'gpio-out' : props.input_enable || af.direction === 'in' ? 'gpio-in' : 'gpio-out';
    } else if (af.direction === 'analog' || /^(ADC|AN|AIO|DAC|COMP|OPAMP)/i.test(af.name) && before?.mode === 'analog') mode = 'analog';
    pins.push({
      number, name: boardPin.name, function: af.name, peripheral: af.peripheral, signal: af.signal,
      functionId: af.function_id, pincm: af.pincm, direction: af.direction, gpio, mode,
      label: (state.custom_name ?? '').trim() || before?.label || undefined,
      pull: props.bias_pull_up ? 'up' : props.bias_pull_down ? 'down' : undefined,
      openDrain: props.drive_open_drain || undefined,
      level: before?.level === 'high' || before?.level === 'low' ? before.level : undefined,
      iocSignal: before?.function === af.name ? before.signal : undefined
    });
  }
  pins.sort((a, b) => a.number - b.number);
  return { pins, warnings };
}

/** The firmware project kind a board belongs to. */
export function kindForBoard(soc: string): ExportKind | undefined {
  if (/^STM32/i.test(soc)) return 'stm32';
  if (/^(TMS320)?F28|^TMS320/i.test(soc)) return 'ccs';
  if (/^(DS)?PIC/i.test(soc)) return 'mplabx';
  return undefined;
}

// ── STM32 .ioc ──────────────────────────────────────────────────────────────

interface IocLine { key?: string; value?: string; raw: string }

const parseIoc = (text: string): IocLine[] => text.replace(/\r/g, '').split('\n').map(raw => {
  const at = raw.indexOf('=');
  return raw.startsWith('#') || at < 0 ? { raw } : { key: raw.slice(0, at), value: raw.slice(at + 1), raw };
});

/** 'PC14-OSC32_IN\ (PC14)' -> 'PC14', 'PA12\ [PA10]' -> 'PA12'. */
const iocPinBase = (name: string) => /^(P[A-Z]\d+)/.exec(name)?.[1] ?? name;
const isRealPin = (name: string) => /^P[A-Z]\d+/.test(name);

/** The .ioc Signal of a pin: GPIO_Output / GPIO_Input / GPXTI<n> / the function name. */
function iocSignal(pin: ExportPin): string {
  if (pin.mode === 'gpio-out') return 'GPIO_Output';
  if (pin.mode === 'gpio-in') return 'GPIO_Input';
  if (pin.mode === 'exti') return pin.iocSignal && /^GPXTI/.test(pin.iocSignal) ? pin.iocSignal : `GPXTI${/(\d+)$/.exec(pin.name)?.[1] ?? ''}`;
  return pin.iocSignal && !/^GPIO_|^GPXTI/.test(pin.iocSignal) ? pin.iocSignal : pin.function;
}

/** The IP (peripheral) a signal belongs to: USART1_TX -> USART1, ADC1_IN5 -> ADC1, SYS_SWDIO -> SYS. */
const iocIp = (signal: string) => (/^GPIO_|^GPXTI/.test(signal) ? '' : signal.split('_')[0]);

export interface IocWrite { text: string; changed: string[]; warnings: string[] }

/**
 * Write the pins into an .ioc. An existing .ioc keeps its order and every key that is not about a pin
 * pin_configurator knows; a pin the import had but pin_configurator no longer has is removed; virtual pins
 * (VP_*), and pins the import never read (oscillator, SWD), stay. Without an .ioc a new one is started.
 */
export function writeIoc(existing: string | undefined, pins: ExportPin[], meta: { device?: string; package?: string; project?: string; importedPins?: number[]; boardPinNames?: Map<number, string> }): IocWrite {
  const warnings: string[] = [];
  const changed: string[] = [];
  const lines = existing ? parseIoc(existing) : parseIoc([
    '#MicroXplorer Configuration settings - do not modify',
    'File.Version=6',
    `Mcu.Family=STM32${/^STM32([A-Z]+\d)/i.exec(meta.device ?? '')?.[1].toUpperCase() ?? ''}`,
    `Mcu.Name=${meta.device ?? 'STM32'}`,
    `Mcu.UserName=${meta.device ?? 'STM32'}`,
    `Mcu.Package=${meta.package ?? ''}`,
    'Mcu.IPNb=0',
    'Mcu.PinsNb=0',
    `ProjectManager.ProjectName=${meta.project ?? 'pin_config'}`,
    'ProjectManager.TargetToolchain=STM32CubeIDE',
    'ProjectManager.NoMain=false',
    ''
  ].join('\n'));
  if (!existing) warnings.push(`a new .ioc: open it in STM32CubeMX (or CubeIDE), check the MCU it picked for ${meta.device ?? 'the device'} and press Generate Code`);
  const get = (key: string) => lines.find(l => l.key === key);
  const set = (key: string, value: string) => {
    const line = get(key);
    if (line) { if (line.value !== value) { line.value = value; line.raw = `${key}=${value}`; changed.push(key); } }
    else { lines.splice(insertAt(key), 0, { key, value, raw: `${key}=${value}` }); changed.push(key); }
  };
  // new keys go after the last key that sorts before them (CubeMX writes the file sorted)
  const insertAt = (key: string) => {
    let at = -1;
    lines.forEach((line, i) => { if (line.key !== undefined && line.key < key) at = i; });
    if (at >= 0) return at + 1;
    const first = lines.findIndex(line => line.key !== undefined);
    return first >= 0 ? first : lines.length;
  };
  const remove = (test: (key: string) => boolean) => {
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].key && test(lines[i].key!)) { changed.push(lines[i].key!); lines.splice(i, 1); }
  };

  // the pin list as it stands
  const pinCount = Number(get('Mcu.PinsNb')?.value ?? 0);
  const listed: string[] = [];
  for (let i = 0; i < Math.max(pinCount, 200); i++) {
    const name = get(`Mcu.Pin${i}`)?.value;
    if (name === undefined) { if (i >= pinCount) break; continue; }
    listed.push(name);
  }
  // Mcu.PinN=PA12 [PA10] but PA12\ [PA10].Signal=…: keys escape the space (Java properties)
  const keyOf = (name: string) => name.replace(/\\? /g, '\\ ');
  const wanted = new Map(pins.map(p => [iocPinBase(p.name), p]));
  const importedNames = new Set((meta.importedPins ?? []).map(n => meta.boardPinNames?.get(n)).filter(Boolean) as string[]);

  const kept: string[] = [];
  for (const name of listed) {
    const base = iocPinBase(name);
    if (isRealPin(name) && !wanted.has(base) && importedNames.has(base)) {
      // pin_configurator had this pin and no longer has it
      remove(k => k.startsWith(`${keyOf(name)}.`));
      warnings.push(`${base}: removed (no function in pin_configurator)`);
      continue;
    }
    kept.push(name);
  }
  const ips = new Set<string>();
  for (const pin of pins) {
    const listedName = kept.find(n => iocPinBase(n) === iocPinBase(pin.name));
    const name = listedName ?? pin.name;
    if (!listedName) kept.push(name);
    const k = keyOf(name);
    const signal = iocSignal(pin);
    const before = get(`${k}.Signal`)?.value;
    if (before && before !== signal) {
      // another function: the IP mode of the old one does not apply
      if (iocIp(before) !== iocIp(signal)) remove(key => key === `${k}.Mode`);
      if (/^GPIO_|^GPXTI/.test(before) && !/^GPIO_|^GPXTI/.test(signal)) remove(key => key === `${k}.GPIO_PuPd` || key === `${k}.PinState` || key === `${k}.GPIO_ModeDefaultEXTI`);
    }
    set(`${k}.Signal`, signal);
    set(`${k}.Locked`, 'true');
    const params = new Set((get(`${k}.GPIOParameters`)?.value ?? '').split(',').map(s => s.trim()).filter(Boolean));
    if (pin.label) { set(`${k}.GPIO_Label`, pin.label); params.add('GPIO_Label'); }
    else if (get(`${k}.GPIO_Label`)) { remove(key => key === `${k}.GPIO_Label`); params.delete('GPIO_Label'); }
    if (pin.gpio && pin.pull) { set(`${k}.GPIO_PuPd`, pin.pull === 'up' ? 'GPIO_PULLUP' : 'GPIO_PULLDOWN'); params.add('GPIO_PuPd'); }
    if (pin.mode === 'gpio-out' && pin.level && (pin.level === 'high' || get(`${k}.PinState`))) { set(`${k}.PinState`, pin.level === 'high' ? 'GPIO_PIN_SET' : 'GPIO_PIN_RESET'); params.add('PinState'); }
    if (params.size) set(`${k}.GPIOParameters`, [...params].join(','));
    else remove(key => key === `${k}.GPIOParameters`);
    const ip = iocIp(signal);
    if (ip) ips.add(ip);
    if (ip && !get(`${k}.Mode`) && !listedName) warnings.push(`${pin.name} ${signal}: set ${ip}'s mode in CubeMX (the .ioc names the pin, not the peripheral's mode)`);
  }
  // rewrite the pin list
  remove(key => /^Mcu\.Pin\d+$/.test(key));
  kept.forEach((name, i) => set(`Mcu.Pin${i}`, name));
  set('Mcu.PinsNb', String(kept.length));
  // the IP list gets the peripherals the pins use
  const ipCount = Number(get('Mcu.IPNb')?.value ?? 0);
  const ipList: string[] = [];
  for (let i = 0; i < ipCount; i++) { const v = get(`Mcu.IP${i}`)?.value; if (v) ipList.push(v); }
  const added = [...ips].filter(ip => !ipList.includes(ip) && ip !== 'SYS');
  if (added.length) {
    ipList.push(...added);
    remove(key => /^Mcu\.IP\d+$/.test(key));
    ipList.sort().forEach((ip, i) => set(`Mcu.IP${i}`, ip));
    set('Mcu.IPNb', String(ipList.length));
  }
  const eol = existing?.includes('\r\n') ? '\r\n' : '\n';
  return { text: lines.map(l => (l.key !== undefined ? `${l.key}=${l.value}` : l.raw)).join(eol), changed: [...new Set(changed)], warnings };
}

// ── C2000 (CCS) ─────────────────────────────────────────────────────────────

/** Parts whose GPIO mux is GPxGMUXy:GPxMUXy (function = gmux * 4 + mux); the older ones have GPxMUXy only. */
export const c2000HasGmux = (device: string) => /F2837|F2838|F28004|F28002|F28003|F280013|F280015|F28P5|F28P6|F28E1/i.test(device);

/** The include a C2000 project's sources use for the register bit fields. */
export function c2000Include(device: string, sourceTexts: string[] = []): string {
  for (const text of sourceTexts) {
    const m = /#include\s+"((?:DSP28x|F28x|DSP2833x|DSP2803x|F2806x|F2802x|F2805x|DSP280x)_(?:Project|Device))\.h"/.exec(text);
    if (m) return `${m[1]}.h`;
  }
  if (/F2806/i.test(device)) return 'F2806x_Device.h';
  if (/F2833|F2823/i.test(device)) return 'DSP2833x_Device.h';
  if (/F2803/i.test(device)) return 'DSP2803x_Device.h';
  if (/F2802/i.test(device)) return 'F2802x_Device.h';
  if (/F2805/i.test(device)) return 'F2805x_Device.h';
  return 'F28x_Project.h';
}

/** pin_config_gpio.c/.h: PinConfig_InitGpio() sets every pin pin_configurator holds (bit-field register style). */
export function c2000GpioFiles(pins: ExportPin[], device: string, include: string, origin = 'pin_config.zpinproj'): { files: Record<string, string>; warnings: string[] } {
  const warnings: string[] = [];
  const gmux = c2000HasGmux(device);
  const body: string[] = [];
  for (const pin of pins) {
    const gpio = /^GPIO(\d+)$/i.exec(pin.name);
    if (!gpio) { warnings.push(`${pin.name}: not a GPIO pin (AIO and analog-only pins keep their default); skipped`); continue; }
    const n = Number(gpio[1]);
    const port = String.fromCharCode('A'.charCodeAt(0) + Math.floor(n / 32));
    const half = n % 32 < 16 ? 1 : 2;
    const id = pin.gpio ? 0 : Math.max(0, pin.functionId);
    const what = `${pin.name}${pin.label ? ` (${pin.label})` : ''}: ${pin.gpio ? (pin.mode === 'gpio-in' || pin.mode === 'exti' ? 'GPIO input' : 'GPIO output') : pin.function}`;
    body.push(`    /* ${what} */`);
    if (gmux) body.push(`    GpioCtrlRegs.GP${port}GMUX${half}.bit.GPIO${n} = ${id >> 2};`);
    body.push(`    GpioCtrlRegs.GP${port}MUX${half}.bit.GPIO${n} = ${gmux ? id & 3 : id};`);
    body.push(`    GpioCtrlRegs.GP${port}PUD.bit.GPIO${n} = ${pin.pull === 'up' ? 0 : 1};${pin.pull === 'up' ? '' : '   /* pull-up off */'}`);
    if (pin.gpio) {
      const out = pin.mode === 'gpio-out';
      if (out) body.push(`    GpioDataRegs.GP${port}${pin.level === 'high' ? 'SET' : 'CLEAR'}.bit.GPIO${n} = 1;`);
      body.push(`    GpioCtrlRegs.GP${port}DIR.bit.GPIO${n} = ${out ? 1 : 0};`);
    }
    body.push('');
  }
  const guard = 'PIN_CONFIG_GPIO_H';
  const banner = (file: string) => `/*\n * ${file} - written by OpenOCD Studio from ${origin} (pin_configurator).\n * Device: ${device}. Writing back from pin_configurator again replaces this file.\n */\n`;
  return {
    warnings,
    files: {
      'pin_config_gpio.h': `${banner('pin_config_gpio.h')}#ifndef ${guard}\n#define ${guard}\n\n/* Pin multiplexing, direction and pull-ups as set in pin_configurator. Call after InitSysCtrl(). */\nvoid PinConfig_InitGpio(void);\n\n#endif\n`,
      'pin_config_gpio.c': `${banner('pin_config_gpio.c')}#include "${include}"\n#include "pin_config_gpio.h"\n\nvoid PinConfig_InitGpio(void)\n{\n    EALLOW;\n${body.join('\n')}    EDIS;\n}\n`
    }
  };
}

// ── MPLAB X ─────────────────────────────────────────────────────────────────

/** Add files to the project's Source/Header Files folders in nbproject/configurations.xml (once each). */
export function addMplabxItems(xml: string, sources: string[], headers: string[]): { text: string; added: string[] } {
  const added: string[] = [];
  let text = xml;
  const addTo = (folder: string, display: string, items: string[]) => {
    const todo = items.filter(item => !text.includes(`<itemPath>${item}</itemPath>`));
    if (!todo.length) return;
    const entries = todo.map(item => `      <itemPath>${item}</itemPath>\n`).join('');
    const open = new RegExp(`(<logicalFolder\\s+name="${folder}"[^>]*>[ \\t]*\\r?\\n)`);
    if (open.test(text)) text = text.replace(open, `$1${entries}`);
    else text = text.replace(/(<logicalFolder\s+name="root"[^>]*>[ \t]*\r?\n)/, `$1    <logicalFolder name="${folder}" displayName="${display}" projectFiles="true">\n${entries}    </logicalFolder>\n`);
    added.push(...todo);
  };
  addTo('HeaderFiles', 'Header Files', headers);
  addTo('SourceFiles', 'Source Files', sources);
  return { text, added };
}

/** pin_configurator's generator input (src/dts_generator.py PinAssignment) for these pins. */
export function pinAssignments(pins: ExportPin[]): Array<Record<string, unknown>> {
  return pins.map(pin => ({
    pin_name: pin.name, pincm: pin.pincm, function_id: pin.functionId, af_name: pin.function,
    peripheral: pin.peripheral, signal: pin.signal,
    direction: pin.gpio ? (pin.mode === 'gpio-out' ? 'out' : 'in') : pin.direction,
    custom_name: pin.label ?? '',
    bias_pull_up: pin.pull === 'up', bias_pull_down: pin.pull === 'down',
    drive_open_drain: Boolean(pin.openDrain), input_enable: pin.mode === 'gpio-in' || pin.mode === 'exti'
  }));
}

// ── request / report ────────────────────────────────────────────────────────

export interface PinExportRequest {
  /** pin_config.zpinproj (as pin_configurator saved it). */
  pinProject: string;
  /** Default: the kind the project was imported from, else the board's vendor. */
  kind?: ExportKind;
  /** 'update' (default): write into the firmware project; 'new': a new project (STM32: an .ioc; MPLAB X: a .X) in outDir. */
  mode?: 'update' | 'new';
  /** The firmware project to update (default: the folder of pinProject). */
  projectDir?: string;
  outDir?: string;
  /** Name of a new project (default: the imported project's name). */
  name?: string;
  /** false: report what would be written, with the contents. */
  write?: boolean;
}

export interface PinExportFile { path: string; action: 'written' | 'updated' | 'unchanged' | 'preview'; bytes: number; backup?: string; content?: string }

export interface PinExportReport {
  kind: ExportKind;
  mode: 'update' | 'new';
  device: string;
  board: string;
  pins: number;
  files: PinExportFile[];
  warnings: string[];
  /** What to do next (call PinConfig_InitGpio(), Generate Code in CubeMX, ...). */
  notes: string[];
  /** System settings (clock, watchdog, config bits, linker regions) changed in pin_configurator and written. */
  system?: { applied: string[]; derived: Record<string, string> };
}
