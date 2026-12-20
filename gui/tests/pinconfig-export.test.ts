// pin_configurator project -> firmware project (shared/pinconfigExport.ts), on made-up boards and projects.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PcBoard } from '../shared/pinconfig';
import { addMplabxItems, c2000GpioFiles, c2000Include, exportPins, kindForBoard, pinAssignments, writeIoc, type ZpinProject } from '../shared/pinconfigExport';

const af = (function_id: number, name: string, peripheral: string, signal: string, direction = 'io') => ({ function_id, name, pincm: 0, peripheral, signal, direction });
const STM_BOARD: PcBoard = {
  soc: 'STM32G071RB', board: 'stm32g071_lqfp64', package: 'LQFP64', pin_count: 64, peripherals: [],
  pins: [
    { number: 22, name: 'PA5', kind: 'io', alt_functions: [] },
    { number: 37, name: 'PA9', kind: 'io', alt_functions: [] },
    { number: 44, name: 'PA12 [PA10]', kind: 'io', alt_functions: [] },
    { number: 30, name: 'PB0', kind: 'io', alt_functions: [] },
    { number: 31, name: 'PB1', kind: 'io', alt_functions: [] }
  ]
};
const IOC = [
  '#MicroXplorer Configuration settings - do not modify',
  'File.Version=6',
  'Mcu.IP0=NVIC', 'Mcu.IP1=RCC', 'Mcu.IP2=USART1', 'Mcu.IPNb=3',
  'Mcu.Name=STM32G071R(6-8-B)Tx',
  'Mcu.Pin0=PA5', 'Mcu.Pin1=PA9', 'Mcu.Pin2=PA12 [PA10]', 'Mcu.Pin3=PB1', 'Mcu.Pin4=VP_SYS_VS_Systick', 'Mcu.PinsNb=5',
  'PA12\\ [PA10].Locked=true', 'PA12\\ [PA10].Mode=Synchronous', 'PA12\\ [PA10].Signal=USART1_CK',
  'PA5.GPIOParameters=GPIO_Label', 'PA5.GPIO_Label=LED4', 'PA5.Locked=true', 'PA5.Signal=GPIO_Output',
  'PA9.Locked=true', 'PA9.Mode=Synchronous', 'PA9.Signal=USART1_TX',
  'PB1.Locked=true', 'PB1.Signal=GPIO_Input',
  'VP_SYS_VS_Systick.Mode=SysTick', 'VP_SYS_VS_Systick.Signal=SYS_VS_Systick',
  ''
].join('\n');
const imported = (states: ZpinProject['pin_states']): ZpinProject => ({
  board_id: 'stm32g071_lqfp64', pin_states: states,
  tabs: { project_import: { kind: 'stm32', device: 'STM32G071RBTx', package: 'LQFP64', project: 'demo', pins: [
    { pin: 'PA5', number: 22, mode: 'gpio-out', label: 'LED4', level: 'low', function: 'GPIOA5' },
    { pin: 'PA9', number: 37, mode: 'af', signal: 'USART1_TX', function: 'USART1_TX' },
    { pin: 'PA12', number: 44, mode: 'af', signal: 'USART1_CK', function: 'USART1_CK' },
    { pin: 'PB1', number: 31, mode: 'gpio-in', function: 'GPIOB1' }
  ] } }
});
const SAME = imported({
  22: { af: af(-1, 'GPIOA5', 'gpioa', '5'), props: {}, custom_name: 'LED4' },
  37: { af: af(1, 'USART1_TX', 'usart1', 'tx', 'out'), props: {} },
  44: { af: af(1, 'USART1_CK', 'usart1', 'ck'), props: {} },
  31: { af: af(-1, 'GPIOB1', 'gpiob', '1'), props: { input_enable: true } }
});
const meta = (p: ZpinProject) => ({ device: 'STM32G071RBTx', package: 'LQFP64', importedPins: p.tabs!.project_import!.pins!.map(x => x.number!), boardPinNames: new Map(STM_BOARD.pins.map(x => [x.number, x.name])) });

test('an unedited pin_configurator project writes the .ioc back unchanged', () => {
  const { pins } = exportPins(SAME, STM_BOARD);
  assert.deepEqual(pins.map(p => [p.name, p.mode, p.label]), [['PA5', 'gpio-out', 'LED4'], ['PB1', 'gpio-in', undefined], ['PA9', 'af', undefined], ['PA12 [PA10]', 'af', undefined]]);
  assert.equal(writeIoc(IOC, pins, meta(SAME)).text, IOC);
});

test('edits in pin_configurator: a renamed LED, a pin moved to another function, a removed pin, a new pin', () => {
  const edited = imported({
    22: { af: af(-1, 'GPIOA5', 'gpioa', '5', 'out'), props: {}, custom_name: 'STATUS' },
    37: { af: af(1, 'USART1_TX', 'usart1', 'tx', 'out'), props: {} },
    44: { af: af(-1, 'GPIOA12', 'gpioa', '12', 'out'), props: {} },
    30: { af: af(5, 'TIM3_CH3', 'tim3', 'ch3', 'out'), props: {} }
  });
  const { pins } = exportPins(edited, STM_BOARD);
  const out = writeIoc(IOC, pins, meta(edited));
  const keys = Object.fromEntries(out.text.split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(keys['PA5.GPIO_Label'], 'STATUS');
  assert.equal(keys['PA12\\ [PA10].Signal'], 'GPIO_Output');
  assert.equal(keys['PA12\\ [PA10].Mode'], undefined, 'the USART mode does not apply to a GPIO');
  assert.equal(keys['PB1.Signal'], undefined, 'PB1 was removed in pin_configurator');
  assert.equal(keys['PB0.Signal'], 'TIM3_CH3');
  assert.equal(keys['VP_SYS_VS_Systick.Mode'], 'SysTick', 'virtual pins stay');
  assert.equal(keys['Mcu.PinsNb'], '5');
  assert.deepEqual(['Mcu.Pin0', 'Mcu.Pin1', 'Mcu.Pin2', 'Mcu.Pin3', 'Mcu.Pin4'].map(k => keys[k]), ['PA5', 'PA9', 'PA12 [PA10]', 'VP_SYS_VS_Systick', 'PB0']);
  assert.equal(keys['Mcu.IPNb'], '4');
  assert.ok(Object.entries(keys).some(([k, v]) => /^Mcu\.IP\d$/.test(k) && v === 'TIM3'));
  assert.ok(out.warnings.some(w => /PB1: removed/.test(w)));
  assert.ok(out.warnings.some(w => /TIM3's mode/.test(w)));
});

test('without an .ioc a new one is started; CRLF files keep CRLF', () => {
  const { pins } = exportPins(SAME, STM_BOARD);
  const fresh = writeIoc(undefined, pins, { device: 'STM32G071RBTx', package: 'LQFP64', project: 'demo' }).text;
  for (const line of ['Mcu.Family=STM32G0', 'Mcu.UserName=STM32G071RBTx', 'Mcu.Package=LQFP64', 'Mcu.PinsNb=4', 'PA5.Signal=GPIO_Output', 'PA5.GPIO_Label=LED4', 'ProjectManager.ProjectName=demo'])
    assert.ok(fresh.split('\n').includes(line), line);
  const crlf = IOC.replace(/\n/g, '\r\n');
  assert.equal(writeIoc(crlf, pins, meta(SAME)).text, crlf);
});

test('C2000: mux, pull-ups and direction as PinConfig_InitGpio(); GMUX parts split the function number', () => {
  const board: PcBoard = { soc: 'TMS320F28069', board: 'x', package: 'LQFP100', pin_count: 100, peripherals: [], pins: [
    { number: 87, name: 'GPIO0', kind: 'io', alt_functions: [] }, { number: 40, name: 'GPIO34', kind: 'io', alt_functions: [] }, { number: 9, name: 'ADCINA0', kind: 'analog', alt_functions: [] }] };
  const project: ZpinProject = { board_id: 'x', pin_states: {
    87: { af: af(1, 'EPWM1A', 'epwm1', 'a', 'out'), props: {} },
    40: { af: af(0, 'GPIO34', 'gpiob', '34', 'out'), props: { bias_pull_up: true }, custom_name: 'LED' },
    9: { af: af(0, 'ADCINA0', 'adca', 'in0', 'analog'), props: {} } },
    tabs: { project_import: { pins: [{ number: 40, mode: 'gpio-out', level: 'high', function: 'GPIO34' }] } } };
  const { pins } = exportPins(project, board);
  const old = c2000GpioFiles(pins, 'TMS320F28069', 'DSP28x_Project.h');
  const c = old.files['pin_config_gpio.c'];
  assert.match(c, /#include "DSP28x_Project.h"/);
  assert.match(c, /GpioCtrlRegs\.GPAMUX1\.bit\.GPIO0 = 1;/);
  assert.match(c, /GpioCtrlRegs\.GPAPUD\.bit\.GPIO0 = 1;/);
  assert.match(c, /\/\* GPIO34 \(LED\): GPIO output \*\/\n {4}GpioCtrlRegs\.GPBMUX1\.bit\.GPIO34 = 0;\n {4}GpioCtrlRegs\.GPBPUD\.bit\.GPIO34 = 0;\n {4}GpioDataRegs\.GPBSET\.bit\.GPIO34 = 1;\n {4}GpioCtrlRegs\.GPBDIR\.bit\.GPIO34 = 1;/);
  assert.doesNotMatch(c, /GMUX/);
  assert.ok(old.warnings.some(w => /ADCINA0/.test(w)));
  const gmux = c2000GpioFiles([{ ...pins.find(p => p.name === 'GPIO0')!, functionId: 6 }], 'TMS320F28379D', 'F28x_Project.h').files['pin_config_gpio.c'];
  assert.match(gmux, /GPAGMUX1\.bit\.GPIO0 = 1;\n {4}GpioCtrlRegs\.GPAMUX1\.bit\.GPIO0 = 2;/);
  assert.equal(c2000Include('TMS320F28069', ['#include "F2806x_Device.h"']), 'F2806x_Device.h');
  assert.equal(c2000Include('TMS320F28335'), 'DSP2833x_Device.h');
});

test('MPLAB X: generator input and the project file entries', () => {
  const board: PcBoard = { soc: 'DSPIC33FJ128MC802', board: 'd', package: 'SPDIP28', pin_count: 28, peripherals: [], pins: [{ number: 14, name: 'RB5', kind: 'io', alt_functions: [] }, { number: 21, name: 'RB10', kind: 'io', alt_functions: [] }] };
  const project: ZpinProject = { board_id: 'd', pin_states: {
    14: { af: af(-1, 'GPIOB5', 'gpiob', '5'), props: {}, custom_name: 'LED' },
    21: { af: { ...af(3, 'U1TX (RP10)', 'uart1', 'tx', 'out'), pincm: 27 }, props: {} } } };
  const assignments = pinAssignments(exportPins(project, board).pins);
  assert.deepEqual(assignments.map(a => [a.pin_name, a.function_id, a.direction, a.custom_name, a.pincm]), [['RB5', -1, 'out', 'LED', 0], ['RB10', 3, 'out', '', 27]]);
  const xml = '<configurationDescriptor version="65">\n  <logicalFolder name="root" displayName="root" projectFiles="true">\n    <logicalFolder name="SourceFiles" displayName="Source Files" projectFiles="true">\n      <itemPath>main.c</itemPath>\n    </logicalFolder>\n  </logicalFolder>\n</configurationDescriptor>\n';
  const once = addMplabxItems(xml, ['mcc_generated_files/system/pins.c'], ['mcc_generated_files/system/pins.h']);
  assert.match(once.text, / {6}<itemPath>mcc_generated_files\/system\/pins\.c<\/itemPath>\n {6}<itemPath>main\.c<\/itemPath>/);
  assert.match(once.text, /<logicalFolder name="HeaderFiles" displayName="Header Files" projectFiles="true">\n {6}<itemPath>mcc_generated_files\/system\/pins\.h<\/itemPath>/);
  assert.deepEqual(addMplabxItems(once.text, ['mcc_generated_files/system/pins.c'], ['mcc_generated_files/system/pins.h']).added, []);
  assert.equal(kindForBoard('DSPIC33FJ128MC802'), 'mplabx');
  assert.equal(kindForBoard('TMS320F28069'), 'ccs');
  assert.equal(kindForBoard('STM32L476RG'), 'stm32');
});
