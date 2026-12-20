import test from 'node:test';
import assert from 'node:assert/strict';
import { applySystemEdits, markSystemWritten, scanSystem } from '../shared/systemSettings';

const c2000Cmd = `MEMORY
{
PAGE 0 :
   RAML0       : origin = 0x008000, length = 0x000800
   FLASHD      : origin = 0x3EC000, length = 0x004000
PAGE 1 :
   RAML1       : origin = 0x008800, length = 0x000400
}
SECTIONS
{
   ramfuncs            : LOAD = FLASHD,
                         RUN = RAML0,
                         LOAD_START(_RamfuncsLoadStart),
                         RUN_START(_RamfuncsRunStart),
                         PAGE = 0
   .text               : > FLASHD,     PAGE = 0
}
`;
const c2000Main = `#include "DSP28x_Project.h"
#pragma CODE_SECTION(epwm_isr, "ramfuncs");
void main(void)
{
    memcpy(&RamfuncsRunStart, &RamfuncsLoadStart, (Uint32)&RamfuncsLoadSize);
}

__interrupt void epwm_isr(void)
{
}

static void slow_part(int a)
{
    (void)a;
}
`;

test('C2000: RAM functions and the ramfuncs section are carried and written back', () => {
  const files = new Map([['F28069.cmd', c2000Cmd], ['main.c', c2000Main]]);
  const settings = scanSystem('ccs', { device: 'TMS320F28069', sources: [{ path: 'main.c', text: c2000Main }], linkers: [{ path: 'F28069.cmd', text: c2000Cmd }] });
  const ram = settings.items.filter(i => i.group === 'ramfunc');
  const get = (id: string) => ram.find(i => i.id === id)!;
  assert.equal(get('ramfunc:epwm_isr').value, 'RAM');
  assert.equal(get('ramfunc:slow_part').value, 'flash');
  assert.equal(get('ramfunc:main').value, 'flash');
  assert.equal(get('section:F28069.cmd:ramfuncs.load').value, 'FLASHD');
  assert.equal(get('section:F28069.cmd:ramfuncs.run').value, 'RAML0');
  assert.deepEqual(get('section:F28069.cmd:ramfuncs.run').options, ['RAML0', 'FLASHD', 'RAML1']);
  assert.ok(!settings.notes.some(n => /no copy/.test(n)), settings.notes.join('\n'));

  get('ramfunc:epwm_isr').value = 'flash';
  get('ramfunc:slow_part').value = 'RAM';
  get('section:F28069.cmd:ramfuncs.run').value = 'RAML1';
  const out = applySystemEdits(settings, f => files.get(f));
  assert.deepEqual(out.warnings, []);
  const main = out.files.get('main.c')!;
  assert.ok(!main.includes('CODE_SECTION(epwm_isr'), main);
  assert.match(main, /#pragma CODE_SECTION\(slow_part, "ramfuncs"\)\nstatic void slow_part\(int a\)/);
  assert.match(out.files.get('F28069.cmd')!, /RUN = RAML1,/);

  // and back again from the written files
  for (const [f, t] of out.files) files.set(f, t);
  markSystemWritten(settings, out.written);
  get('ramfunc:epwm_isr').value = 'RAM';
  get('ramfunc:slow_part').value = 'flash';
  const back = applySystemEdits(settings, f => files.get(f));
  assert.deepEqual(back.warnings, []);
  assert.equal(back.files.get('main.c'), c2000Main.replace('#pragma CODE_SECTION(epwm_isr, "ramfuncs");\n', '').replace('__interrupt void epwm_isr', '#pragma CODE_SECTION(epwm_isr, "ramfuncs")\n__interrupt void epwm_isr'));
});

test('STM32: __RAM_FUNC / section attributes and the .data RamFunc placement', () => {
  const ld = `MEMORY
{
  RAM    (xrw)    : ORIGIN = 0x20000000,   LENGTH = 36K
  FLASH    (rx)    : ORIGIN = 0x8000000,   LENGTH = 128K
}
SECTIONS
{
  .data :
  {
    . = ALIGN(4);
    _sdata = .;
    *(.data)
    *(.RamFunc)        /* .RamFunc sections */
    *(.RamFunc*)
    _edata = .;
  } >RAM AT> FLASH
}
`;
  const c = 'static __RAM_FUNC void fast(void)\n{\n}\n\n__attribute__((section(".RamFunc")))\nvoid isr(void)\n{\n}\n\nvoid plain(void) {\n}\n';
  const files = new Map([['STM32G071RBTX_FLASH.ld', ld], ['Core/Src/main.c', c]]);
  const settings = scanSystem('stm32', { device: 'STM32G071RBTx', sources: [{ path: 'Core/Src/main.c', text: c }], linkers: [{ path: 'STM32G071RBTX_FLASH.ld', text: ld }] });
  const get = (id: string) => settings.items.find(i => i.id === id)!;
  assert.equal(get('ramfunc:fast').value, 'RAM');
  assert.equal(get('ramfunc:isr').value, 'RAM');
  assert.equal(get('ramfunc:plain').value, 'flash');
  assert.equal(get('section:STM32G071RBTX_FLASH.ld:.data.run').value, 'RAM');
  assert.equal(get('section:STM32G071RBTX_FLASH.ld:.data.load').value, 'FLASH');
  get('ramfunc:fast').value = 'flash';
  get('ramfunc:isr').value = 'flash';
  get('ramfunc:plain').value = 'RAM';
  const out = applySystemEdits(settings, f => files.get(f));
  assert.deepEqual(out.warnings, []);
  assert.equal(out.files.get('Core/Src/main.c'), 'static void fast(void)\n{\n}\n\nvoid isr(void)\n{\n}\n\n__attribute__((section(".RamFunc")))\nvoid plain(void) {\n}\n');
});

test('dsPIC: no RAM functions (code runs from flash only)', () => {
  const settings = scanSystem('mplabx', { device: 'dsPIC33FJ128MC802', sources: [{ path: 'main.c', text: 'void f(void) {\n}\n' }] });
  assert.equal(settings.items.filter(i => i.group === 'ramfunc').length, 0);
});

test('TI style: the return type on the line before the name', () => {
  const c = 'void Gpio_setup1(void);\n\nvoid\nGpio_setup1(void)\n{\n}\n';
  const settings = scanSystem('ccs', { device: 'TMS320F28069', sources: [{ path: 'a.c', text: c }], linkers: [] });
  const f = settings.items.find(i => i.id === 'ramfunc:Gpio_setup1')!;
  assert.equal(f.source.line, 3);
  f.value = 'RAM';
  const out = applySystemEdits(settings, () => c);
  assert.equal(out.files.get('a.c'), 'void Gpio_setup1(void);\n\n#pragma CODE_SECTION(Gpio_setup1, ".TI.ramfunc")\nvoid\nGpio_setup1(void)\n{\n}\n');
});
