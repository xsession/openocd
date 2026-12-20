import assert from 'node:assert/strict';
import test from 'node:test';
import { applySystemEdits, deriveSystem, markSystemWritten, mergePragmas, scanSystem, type SystemSettings } from '../shared/systemSettings';

const set = (settings: SystemSettings, id: string, value: string) => {
  const item = settings.items.find(i => i.id === id);
  assert.ok(item, `no item ${id}: ${settings.items.map(i => i.id).join(', ')}`);
  item.value = value;
};

test('STM32 .ioc: RCC/IWDG read, derived, edited in place; linker MEMORY regions too', () => {
  const ioc = [
    '#MicroXplorer Configuration settings - do not modify',
    'IWDG.IPParameters=Prescaler,Reload',
    'IWDG.Prescaler=IWDG_PRESCALER_32',
    'IWDG.Reload=999',
    'Mcu.Family=STM32G0',
    'RCC.HCLKFreq_Value=64000000',
    'RCC.PLLN=16',
    'RCC.SYSCLKFreq_VALUE=64000000',
    'RCC.SYSCLKSource=RCC_SYSCLKSOURCE_PLLCLK',
    ''
  ].join('\r\n');
  const ld = 'ENTRY(Reset_Handler)\nMEMORY\n{\n  RAM    (xrw)    : ORIGIN = 0x20000000,   LENGTH = 36K\n  FLASH    (rx)    : ORIGIN = 0x8000000,   LENGTH = 128K\n}\n';
  const s = scanSystem('stm32', { device: 'STM32G071RB', ioc: { path: '../Demo.ioc', text: ioc }, linkers: [{ path: 'STM32G071RBTX_FLASH.ld', text: ld }] });
  assert.equal(s.family, 'stm32');
  assert.ok(!s.items.some(i => i.name === 'Mcu.Family'));
  assert.equal(s.items.find(i => i.name === 'IWDG.Reload')?.group, 'watchdog');
  assert.equal(s.items.find(i => i.name === 'RCC.PLLN')?.group, 'clock');
  assert.equal(s.items.find(i => i.name === 'RCC.SYSCLKFreq_VALUE')?.readOnly, true);
  assert.match(s.derived.SYSCLKFreq ?? '', /64 MHz/);
  assert.match(s.derived.watchdog, /IWDG on, timeout ≈ 1000\.0 ms/);
  assert.equal(s.derived['memory FLASH'], '128 KiB @ 0x8000000');

  set(s, 'ioc:RCC.PLLN', '20');
  set(s, 'ioc:IWDG.Reload', '1999');
  set(s, 'linker:STM32G071RBTX_FLASH.ld:RAM.length', '32K');
  set(s, 'ioc:RCC.SYSCLKFreq_VALUE', '1');            // read only: refused
  const files: Record<string, string> = { '../Demo.ioc': ioc, 'STM32G071RBTX_FLASH.ld': ld };
  const out = applySystemEdits(s, f => files[f]);
  assert.equal(out.applied.length, 3);
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /read only/);
  const newIoc = out.files.get('../Demo.ioc')!;
  assert.match(newIoc, /\r\nRCC\.PLLN=20\r\n/);
  assert.match(newIoc, /\r\nIWDG\.Reload=1999\r\n/);
  assert.equal(newIoc.split('\r\n').length, ioc.split('\r\n').length);
  assert.match(out.files.get('STM32G071RBTX_FLASH.ld')!, /RAM {4}\(xrw\) {4}: ORIGIN = 0x20000000, {3}LENGTH = 32K\n/);
  assert.match(out.files.get('STM32G071RBTX_FLASH.ld')!, /LENGTH = 128K/);
});

const MAIN = `#include <xc.h>
#pragma config FNOSC = FRCPLL, IESO = OFF
#pragma config FWDTEN = OFF, WDTPOST = PS32768
#pragma config ICS = PGD1, JTAGEN = OFF
#define FCY 39613750UL
/* PLLFBD = 99; in a comment: not a setting */
static void clock_init(void)
{
    PLLFBD = 41;                /* M = 43 */
    CLKDIVbits.PLLPRE = 0;      /* N1 = 2 */
    CLKDIVbits.PLLPOST = 0;     /* N2 = 2 */
    __builtin_write_OSCCONH(0x01);
}
int main(void) { clock_init(); return 0; }
`;

test('dsPIC33: pragmas, defines, PLL writes; Fosc worked out; edits in place, moved lines found by text', () => {
  const gld = 'MEMORY\n{\n  data  (a!xr)   : ORIGIN = 0x800,         LENGTH = 0x4000\n  program (xr)   : ORIGIN = 0x200,         LENGTH = 0x15600\n}\n';
  const s = scanSystem('mplabx', { device: 'dsPIC33FJ128MC802', sources: [{ path: 'src/main.c', text: MAIN }], linkers: [{ path: 'p33FJ128MC802.gld', text: gld }] });
  assert.equal(s.family, 'dspic33');
  const names = s.items.map(i => i.name);
  for (const n of ['FNOSC', 'IESO', 'FWDTEN', 'WDTPOST', 'ICS', 'JTAGEN', 'FCY', 'PLLFBD', 'CLKDIVbits.PLLPRE', 'CLKDIVbits.PLLPOST', '__builtin_write_OSCCONH']) assert.ok(names.includes(n), n);
  assert.equal(names.filter(n => n === 'PLLFBD').length, 1, 'the commented PLLFBD is not read');
  assert.equal(s.items.find(i => i.name === 'FWDTEN')?.group, 'watchdog');
  assert.equal(s.items.find(i => i.name === 'ICS')?.group, 'debug');
  // 7.37 MHz * 43 / (2 * 2) = 79.2275 MHz, Fcy half
  assert.equal(s.derived.FOSC, '79.2275 MHz (FRCPLL)');
  assert.equal(s.derived.FCY, '39.6138 MHz');
  assert.match(s.derived.watchdog, /^off/);
  assert.equal(s.derived['memory program'], '0x15600 B @ 0x200'.replace('0x15600 B', `${0x15600} B`));

  set(s, 'pragma:FWDTEN', 'ON');
  set(s, 'assign:PLLFBD', '38');
  set(s, 'define:FCY', '36850000UL');
  set(s, 'linker:p33FJ128MC802.gld:data.length', '0x3000');
  // the file got two lines on top since the import: lines are found again by their text
  const moved = `// added later\n// another\n${MAIN}`;
  const out = applySystemEdits(s, f => (f === 'src/main.c' ? moved : gld));
  assert.deepEqual(out.warnings, []);
  const main = out.files.get('src/main.c')!;
  assert.match(main, /#pragma config FWDTEN = ON, WDTPOST = PS32768/);
  assert.match(main, /PLLFBD = 38; {16}\/\* M = 43 \*\//);
  assert.match(main, /#define FCY 36850000UL/);
  assert.match(main, /PLLFBD = 99; in a comment/);
  assert.match(main, /^\/\/ added later/);
  assert.match(out.files.get('p33FJ128MC802.gld')!, /LENGTH = 0x3000\n {2}program/);
  assert.match(deriveSystem(s).FOSC ?? "", /^73\.7 MHz/);

  // a line edited by hand since the import is not touched
  set(s, 'pragma:ICS', 'PGD2');
  const stale = applySystemEdits(s, f => (f === 'src/main.c' ? MAIN.replace('ICS = PGD1, JTAGEN = OFF', 'ICS = PGD3, JTAGEN = OFF') : gld));
  assert.ok(stale.warnings.some(w => /ICS: line 4 of src\/main\.c changed/.test(w)));

  // bad values are refused
  set(s, 'pragma:ICS', 'PGD2; x');
  assert.ok(applySystemEdits(s, () => MAIN).warnings.some(w => /ICS: value/.test(w)));
});

test('C2000 F2806x: PLL defines, WDCR, DisableDog shown read only; SYSCLK and watchdog derived; .cmd PAGE regions', () => {
  const examples = '#define DSP28_DIVSEL   2 // Enable /2 for SYSCLKOUT\n#define DSP28_PLLCR   18\n#define CPU_RATE   11.111L   // for a 90MHz CPU clock speed (SYSCLKOUT)\n';
  const sysctrl = 'void DisableDog(void)\n{\n    EALLOW;\n    SysCtrlRegs.WDCR= 0x0068;\n    EDIS;\n}\nvoid InitSysCtrl(void)\n{\n    DisableDog();\n    SysCtrlRegs.LOSPCP.all = 0x0002;\n}\n';
  const cmd = 'MEMORY\n{\nPAGE 0 :   /* Program Memory */\n   RAML0       : origin = 0x008000, length = 0x000800\n   FLASHA      : origin = 0x3F4000, length = 0x003F80\nPAGE 1 :   /* Data Memory */\n   RAMM1       : origin = 0x000400, length = 0x000400\n}\nSECTIONS { }\n';
  const s = scanSystem('ccs', { device: 'TMS320F28069', sources: [{ path: 'DSP2806x_Examples.h', text: examples }, { path: 'DSP2806x_SysCtrl.c', text: sysctrl }], linkers: [{ path: '28069_RAM_lnk.cmd', text: cmd }] });
  assert.equal(s.family, 'c2000');
  assert.equal(s.items.find(i => i.name === 'WDCR')?.value, '0x0068');
  assert.equal(s.items.find(i => i.name === 'DisableDog()')?.readOnly, true);
  assert.ok(!s.items.some(i => i.name === 'DisableDog()' && i.source.line === 1), 'the definition is not a call');
  assert.match(s.derived.SYSCLK, /^90 MHz/);
  assert.equal(s.derived['CPU_RATE says'], '90.0009 MHz');
  assert.match(s.derived.watchdog, /^off \(WDCR = 0x68/);
  assert.equal(s.derived['memory PAGE1.RAMM1'], '1 KiB @ 0x400');
  set(s, 'assign:WDCR', '0x0028');
  set(s, 'define:DSP28_PLLCR', '16');
  set(s, 'linker:28069_RAM_lnk.cmd:PAGE0.RAML0.length', '0x000C00');
  const files: Record<string, string> = { 'DSP2806x_Examples.h': examples, 'DSP2806x_SysCtrl.c': sysctrl, '28069_RAM_lnk.cmd': cmd };
  const out = applySystemEdits(s, f => files[f]);
  assert.deepEqual(out.warnings, []);
  assert.match(out.files.get('DSP2806x_SysCtrl.c')!, /SysCtrlRegs\.WDCR= 0x0028;/);
  assert.match(out.files.get('DSP2806x_Examples.h')!, /#define DSP28_PLLCR   16\n/);
  assert.match(out.files.get('28069_RAM_lnk.cmd')!, /RAML0 {7}: origin = 0x008000, length = 0x000C00\n {3}FLASHA/);
  const after = deriveSystem(s);
  assert.match(after.SYSCLK, /^80 MHz/);
  assert.match(after.watchdog, /^on \(WDCR = 0x28/);
});

test('new MPLAB X project: pragma values replaced or added to config_bits.c', () => {
  const s = scanSystem('mplabx', { device: 'dsPIC33FJ128MC802', sources: [{ path: 'main.c', text: MAIN }] });
  const bits = '#include <xc.h>\n#pragma config FNOSC = FRC\n#pragma config FWDTEN = ON\n';
  const merged = mergePragmas(bits, s);
  assert.match(merged.text, /#pragma config FNOSC = FRCPLL/);
  assert.match(merged.text, /#pragma config FWDTEN = OFF/);
  assert.match(merged.text, /#pragma config JTAGEN = OFF/);
  assert.ok(merged.applied.includes('FNOSC = FRCPLL'));
});

test('a second write-back: written values become the originals, an unmarked earlier write is "already" there', () => {
  const files = new Map<string, string>([
    ['src/main.c', '#pragma config FWDTEN = OFF\nint main(void) { return 0; }\n'],
    ['app.gld', 'MEMORY\n{\n  program (xr)   : ORIGIN = 0x200,         LENGTH = 0x15600\n}\n']
  ]);
  const settings = scanSystem('mplabx', {
    device: 'dsPIC33FJ128MC802',
    sources: [{ path: 'src/main.c', text: files.get('src/main.c')! }],
    linkers: [{ path: 'app.gld', text: files.get('app.gld')! }]
  });
  const fwdten = settings.items.find(i => i.name === 'FWDTEN')!;
  const length = settings.items.find(i => i.id.endsWith('program.length'))!;
  fwdten.value = 'ON';
  length.value = '0x15000';

  // An earlier write-back changed the files but its .zpinproj kept the old originals.
  const first = applySystemEdits(settings, f => files.get(f));
  for (const [f, t] of first.files) files.set(f, t);
  const again = applySystemEdits(settings, f => files.get(f));
  assert.deepEqual(again.warnings, []);
  assert.equal(again.files.size, 0);
  assert.equal(again.written.length, 2);
  assert.ok(again.applied.every(a => a.includes('already in')));

  assert.equal(markSystemWritten(settings, again.written), 2);
  assert.equal(fwdten.original, 'ON');
  assert.equal(fwdten.source.text, '#pragma config FWDTEN = ON');
  assert.equal(length.original, '0x15000');
  const third = applySystemEdits(settings, f => files.get(f));
  assert.equal(third.applied.length + third.warnings.length + third.files.size, 0);
});

test('settings added in the clock editor: a new .ioc key, a new #pragma config after an existing one', () => {
  const files = new Map<string, string>([
    ['Demo.ioc', 'RCC.PLLN=70\nRCC.SYSCLKSource=RCC_SYSCLKSOURCE_PLLCLK\n\n'],
    ['main.c', '#pragma config FNOSC = FRC\n#pragma config FWDTEN = OFF\nint main(void) { return 0; }\n']
  ]);
  const settings = scanSystem('mplabx', { device: 'dsPIC33FJ128MC802', sources: [{ path: 'main.c', text: files.get('main.c')! }] });
  const fwdten = settings.items.find(i => i.name === 'FWDTEN')!;
  settings.items.push(
    { id: 'added:ioc:RCC.AHBCLKDivider', group: 'clock', name: 'RCC.AHBCLKDivider', value: 'RCC_SYSCLK_DIV2', original: '', added: true, source: { kind: 'ioc', file: 'Demo.ioc', line: 0, text: '', key: 'RCC.AHBCLKDivider' } },
    { id: 'added:pragma:WDTPOST', group: 'watchdog', name: 'WDTPOST', value: 'PS512', original: '', added: true, source: { ...fwdten.source, key: 'WDTPOST' } }
  );
  const out = applySystemEdits(settings, f => files.get(f));
  assert.deepEqual(out.warnings, []);
  assert.equal(out.files.get('Demo.ioc'), 'RCC.PLLN=70\nRCC.SYSCLKSource=RCC_SYSCLKSOURCE_PLLCLK\nRCC.AHBCLKDivider=RCC_SYSCLK_DIV2\n\n');
  assert.equal(out.files.get('main.c'), '#pragma config FNOSC = FRC\n#pragma config FWDTEN = OFF\n#pragma config WDTPOST = PS512\nint main(void) { return 0; }\n');
  markSystemWritten(settings, out.written);
  const wdtpost = settings.items.find(i => i.id === 'added:pragma:WDTPOST')!;
  assert.equal(wdtpost.original, 'PS512');
  assert.equal(wdtpost.added, undefined);
  assert.equal(wdtpost.source.line, 3);
});
