// Chip identification behind a probe: the parser and the decision, from OpenOCD output recorded on two Nucleo
// boards (G071RB, L476RG on ST-LINK/V2-1) and a J-Link with nothing attached.
//   npm test   (tsx --test tests/*.test.ts)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreName, identifyChip, needsHla, parseIdentOutput, probePlan, swdScript } from '../shared/identify';
import type { DetectedAdapter } from '../shared/protocol';

const catalog = ['stm32g0x.cfg', 'stm32l4x.cfg', 'stm32f4x.cfg', 'nordic/nrf52.cfg', 'ti/mspm0.cfg', 'ti/stellaris.cfg', 'stm32h7x.cfg'];

const g071 = `Info : STLINK V2J31M21 (API v2) VID:PID 0483:374B
Info : Target voltage: 3.231496
Info : SWD DPIDR 0x0bc11477
IDENT dpidr 0x0bc11477
IDENT cpuid 0x410cc601
IDENT designer 020
IDENT part 460
IDENT mem:0x40015800 0x20006460
shutdown command invoked`;

const l476 = `Info : SWD DPIDR 0x2ba01477
IDENT dpidr 0x2ba01477
IDENT cpuid 0x410fc241
IDENT designer 020
IDENT part 415
IDENT mem:0xE0042000 0x10076415`;

const jlinkNothing = `Info : J-Link V10 compiled Jan 30 2023 11:28:07
Info : VTarget = 0.000 V
Error: Error connecting DP: cannot read IDR
/tmp/identify.cfg:12: Error:`;

const adapter = (over: Partial<DetectedAdapter>): DetectedAdapter => ({
  id: 'a', name: 'probe', confidence: 'high', suggestedConfigs: [], childDevices: [], notes: [], ...over
});

test('STM32G071 behind an ST-LINK: DBGMCU at 0x40015800 on a Cortex-M0+', () => {
  const chip = identifyChip(parseIdentOutput(g071), catalog);
  assert.equal(chip.ok, true);
  assert.equal(chip.deviceId, '0x460');
  assert.deepEqual(chip.targets, ['stm32g0x.cfg']);
  assert.match(chip.summary, /STM32G07x\/G08x .*rev 0x2000.*Cortex-M0\+/);
});

test('STM32L476 behind an ST-LINK: DBGMCU at 0xE0042000 on a Cortex-M4', () => {
  const chip = identifyChip(parseIdentOutput(l476), catalog);
  assert.equal(chip.deviceId, '0x415');
  assert.deepEqual(chip.targets, ['stm32l4x.cfg']);
  assert.match(chip.core ?? '', /^Cortex-M4/);
});

test('an STM32 without a readable DBGMCU still names its family from the ROM table part', () => {
  const chip = identifyChip(parseIdentOutput('IDENT cpuid 0x411fc271\nIDENT designer 020\nIDENT part 450\nIDENT mem:0x5C001000 ERR\nIDENT mem:0xE0042000 0x00000000'), catalog);
  assert.deepEqual(chip.targets, ['stm32h7x.cfg']);
});

test('nothing attached: not ok, the reason and a hint', () => {
  const chip = identifyChip(parseIdentOutput(jlinkNothing), catalog);
  assert.equal(chip.ok, false);
  assert.match(chip.summary, /cannot read IDR/);
  assert.ok(chip.notes.some(note => /connected and powered/.test(note)));
});

test('Nordic and TI MSPM0 by their factory ID registers', () => {
  const nrf = identifyChip(parseIdentOutput('IDENT cpuid 0x410fc241\nIDENT designer 244\nIDENT mem:0x10000100 0x00052832'), catalog);
  assert.equal(nrf.device, 'nRF52832');
  assert.deepEqual(nrf.targets, ['nordic/nrf52.cfg']);
  const mspm0 = identifyChip(parseIdentOutput('IDENT cpuid 0x410cc601\nIDENT designer 017\nIDENT mem:0x41C40004 0x2bb8802f'), catalog);
  assert.deepEqual(mspm0.targets, ['ti/mspm0.cfg']);
});

test('TI MSPM0C behind ARM\'s ROM table: vendor from TARGETID, part from USERID and the flash size', () => {
  // what an XDS110 reads from an MSPM0C1104 board: the AP0 ROM table says ARM (0x23b, part 0x4c1)
  const ids = (flash: string) => identifyChip(parseIdentOutput([
    'IDENT dpidr 0x6ba02477', 'IDENT targetid 0x3bba102f', 'IDENT cpuid 0x410cc601', 'IDENT designer 23b', 'IDENT part 4c1',
    'IDENT vendor 017', 'IDENT mem:0x41C40004 0x3bba102f', 'IDENT mem:0x41C40008 0x807357b3', `IDENT mem:0x41C40018 ${flash}`
  ].join('\n')), [...catalog, 'ti/mspm0c1103.cfg', 'ti/mspm0c1104.cfg']);
  const c1104 = ids('0x00010010');
  assert.equal(c1104.designer, 'Texas Instruments');
  assert.match(c1104.device ?? '', /^TI MSPM0C1104 RUK .*16 KB flash, 1 KB SRAM/);
  assert.deepEqual(c1104.targets, ['ti/mspm0c1104.cfg']);
  const c1103 = ids('0x00010008');
  assert.match(c1103.device ?? '', /^TI MSPM0C1103 /);
  assert.deepEqual(c1103.targets, ['ti/mspm0c1103.cfg']);
  // a value without TI's code is not taken for an MSPM0
  const other = identifyChip(parseIdentOutput('IDENT cpuid 0x410cc601\nIDENT designer 017\nIDENT mem:0x41C40004 0x12345678'), catalog);
  assert.equal(other.device, undefined);
});

test('the scan script reads TARGETID and takes the vendor from TARGETID when the ROM table is ARM\'s', () => {
  const script = swdScript('cmsis-dap.cfg', 'MG350001');
  assert.match(script, /chip\.dap dpreg 0x24/);
  assert.match(script, /set vendor \$tdesigner/);
  assert.match(script, /0x41C40004 0x41C40008 0x41C40018/);
});

test('JTAG chains are reported tap by tap', () => {
  const chip = identifyChip(parseIdentOutput('Info : JTAG tap: auto0.tap tap/device found: 0x4ba00477 (mfg: 0x23b (ARM Ltd), part: 0xba00, ver: 0x4)'), catalog);
  assert.equal(chip.ok, true);
  assert.match(chip.summary, /0x4ba00477 \(ARM Ltd, part 0xba00\)/);
});

test('the script reads vendor registers only for a known designer, and never resets or halts', () => {
  const script = swdScript('stlink.cfg', '0669FF484951717867061129');
  assert.match(script, /adapter serial 0669FF484951717867061129/);
  assert.match(script, /reset_config none/);
  assert.match(script, /mem_ap/);
  assert.doesNotMatch(script, /\breset (halt|init|run)\b|\bhalt\b|write_memory|mww|program/);
  // every vendor address is inside the designer switch
  const head = script.slice(0, script.indexOf('switch --'));
  assert.doesNotMatch(head, /0x40015800|0xE0042000|0x10000100|0x41C40004/);
});

test('which probes are asked, and how', () => {
  assert.equal(probePlan(adapter({ vendorId: '0483', suggestedConfigs: ['stlink.cfg'] })).kind, 'swd');
  assert.equal(probePlan(adapter({ vendorId: '1366', suggestedConfigs: ['jlink.cfg'] })).kind, 'swd');
  assert.equal(probePlan(adapter({ vendorId: '0403', productId: 'a6d0', suggestedConfigs: ['ti/xds100v2.cfg'], transport: 'JTAG' })).kind, 'jtag');
  const pic = probePlan(adapter({ vendorId: '04d8', name: 'MPLAB PICkit 4', suggestedConfigs: ['microchip/pickit4.cfg'] }));
  assert.equal(pic.kind, 'unsupported');
  assert.match(pic.reason ?? '', /resets the chip/);
});

test('ST-LINK without DAP mode falls back to HLA; core names', () => {
  assert.equal(needsHla('Error: ST-Link firmware does not support dapdirect'), true);
  assert.equal(needsHla(jlinkNothing), false);
  assert.equal(coreName('0x410cc601'), 'Cortex-M0+ r0p1');
  assert.equal(coreName('ERR'), undefined);
});
