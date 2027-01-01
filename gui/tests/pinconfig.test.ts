// STM32 .ioc parsing, the MCC / init-code / SysConfig / C2000 pin scanners, board matching, the pin_configurator
// project writer, and pin_configurator itself loading the written file (through its Python modules).
//   npm test   (tsx --test tests/*.test.ts)
// pin_configurator: PIN_CONFIGURATOR_HOME (default: the sibling checkout ../pin_configurator), Python:
// PIN_CONFIGURATOR_PYTHON (default python3). With Flask in that Python the real /api/project-file/load runs too.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseIoc, stm32DeviceName, stm32Line, classifyStm32Device, parseCubeIdeCproject } from '../shared/stm32';
import {
  buildPinConfigProject,
  dropDisabledCode,
  matchBoard,
  samePackage,
  scanC2000Gpio,
  scanIoc,
  scanMicrochipSources,
  scanSyscfg,
  type PcCatalogEntry
} from '../shared/pinconfig';
import { checkPinConfigFile, makePinConfigProject, pinConfiguratorBoard, pinConfiguratorCatalog, pinConfiguratorHome, scanProjectPins, scanProjectSystem } from '../server/pinconfig';
import { importStm32Project } from '../server/stm32';

/* ---------------- fixtures ---------------- */

export const IOC_L476 = `#MicroXplorer Configuration settings - do not modify
File.Version=6
KeepUserPlacement=false
Mcu.CPN=STM32L476RGT6
Mcu.Family=STM32L4
Mcu.IP0=ADC1
Mcu.IP1=I2C1
Mcu.IP2=NVIC
Mcu.IP3=RCC
Mcu.IP4=SYS
Mcu.IP5=USART2
Mcu.IPNb=6
Mcu.Name=STM32L476R(C-E-G)Tx
Mcu.Package=LQFP64
Mcu.Pin0=PC13
Mcu.Pin1=PC14-OSC32_IN (PC14)
Mcu.Pin2=PA0
Mcu.Pin3=PA2
Mcu.Pin4=PA3
Mcu.Pin5=PA5
Mcu.Pin6=PA13 (JTMS-SWDIO)
Mcu.Pin7=PB6
Mcu.Pin8=VP_SYS_VS_Systick
Mcu.PinsNb=9
Mcu.UserName=STM32L476RGTx
PA0.Signal=SharedAnalog_PA0
SH.SharedAnalog_PA0.0=ADC1_IN5,IN5-Single-Ended
PA2.Mode=Asynchronous
PA2.Signal=USART2_TX
PA3.Mode=Asynchronous
PA3.Signal=USART2_RX
PA5.GPIOParameters=GPIO_Speed,GPIO_Label
PA5.GPIO_Label=LD2 [green Led]
PA5.GPIO_Speed=GPIO_SPEED_FREQ_HIGH
PA5.Locked=true
PA5.PinState=GPIO_PIN_SET
PA5.Signal=GPIO_Output
PA13\\ (JTMS-SWDIO).Mode=Serial_Wire
PA13\\ (JTMS-SWDIO).Signal=SYS_JTMS-SWDIO
PB6.GPIOParameters=GPIO_Pu,GPIO_Mode
PB6.GPIO_Mode=GPIO_MODE_AF_OD
PB6.GPIO_Pu=GPIO_PULLUP
PB6.Mode=I2C
PB6.Signal=I2C1_SCL
PC13.GPIOParameters=GPIO_PuPd,GPIO_Label,GPIO_ModeDefaultEXTI
PC13.GPIO_Label=B1 [blue push button]
PC13.GPIO_ModeDefaultEXTI=GPIO_MODE_IT_FALLING
PC13.GPIO_PuPd=GPIO_PULLUP
PC13.Locked=true
PC13.Signal=GPXTI13
PC14-OSC32_IN\\ (PC14).Mode=LSE-External-Oscillator
PC14-OSC32_IN\\ (PC14).Signal=RCC_OSC32_IN
ProjectManager.ProjectName=blinky
ProjectManager.TargetToolchain=STM32CubeIDE
RCC.IPParameters=SYSCLKFreq_VALUE,SYSCLKSource,PLLN
RCC.PLLN=10
RCC.SYSCLKFreq_VALUE=80000000
RCC.SYSCLKSource=RCC_SYSCLKSOURCE_PLLCLK
USART2.BaudRate=115200
USART2.IPParameters=VirtualMode-Asynchronous,BaudRate
VP_SYS_VS_Systick.Mode=SysTick
VP_SYS_VS_Systick.Signal=SYS_VS_Systick
board=custom
`;

const MCC_PIN_MANAGER_C = `#include <xc.h>
#include "pin_manager.h"
void PIN_MANAGER_Initialize(void)
{
    /* Setting the Output Latch SFR(s) */
    LATA = 0x0000;
    LATB = 0x8000;
    /* Setting the GPIO Direction SFR(s) */
    TRISA = 0x001F;
    TRISB = 0x7FDF;
    /* Setting the Weak Pull Up and Weak Pull Down SFR(s) */
    CNPU1 = 0x0000;
    CNPU2 = 0x0000;
    /* Setting the Open Drain SFR(s) */
    ODCA = 0x0000;
    ODCB = 0x0000;
    /* Setting the Analog/Digital Configuration SFR(s) */
    AD1PCFGL = 0x1FFE;
    /* Set the PPS */
    __builtin_write_OSCCONL(OSCCON & 0xbf); // unlock PPS
    RPINR18bits.U1RXR = 0x0006;    //RB6->UART1:U1RX
    RPOR2bits.RP5R = 0x0003;    //RB5->UART1:U1TX
    // RPOR7bits.RP15R = 0x0003;  commented out: must not count
    __builtin_write_OSCCONL(OSCCON | 0x40); // lock PPS
}
`;

const MCC_PIN_MANAGER_H = `#ifndef _PIN_MANAGER_H
#define _PIN_MANAGER_H
#define LED1_SetHigh()          (_LATB15 = 1)
#define LED1_SetLow()           (_LATB15 = 0)
#define LED1_GetValue()         _RB15
#define LED1_SetDigitalOutput() (_TRISB15 = 0)
#define BTN_SetHigh()           (_LATA4 = 1)
#define BTN_GetValue()          _RA4
#define IO_RA0_SetHigh()        (_LATA0 = 1)
#define IO_RA0_GetValue()       _RA0
void PIN_MANAGER_Initialize (void);
#endif
`;

const MCC_SYSTEM_C = `#pragma config FNOSC = FRCPLL    // Oscillator Mode
#pragma config FCKSM = CSDCMD, OSCIOFNC = OFF
#pragma config FWDTEN = OFF
#include "pin_manager.h"
void SYSTEM_Initialize(void) { PIN_MANAGER_Initialize(); CLOCK_Initialize(); }
void CLOCK_Initialize(void) { CLKDIVbits.PLLPRE = 0; PLLFBD = 41; }
`;

const DSPIC30_MAIN_C = `#include <xc.h>
_FOSC(CSW_FSCM_OFF & XT_PLL8);
_FWDT(WDT_OFF);
#define FCY 20000000UL
int main(void) {
    TRISD = 0xFFFE;           // RD0 output
    LATDbits.LATD0 = 1;
    TRISBbits.TRISB2 = 0;     /* RB2 output */
    ADPCFG = 0xFFFF;          // all digital
    U1BRG = 10;
    U1MODEbits.UARTEN = 1;
    for (;;) { }
}
`;

const SYSCFG_MSPM0 = `/**
 * These arguments were used when this file was generated. They will be automatically applied on subsequent loads
 * via the GUI or CLI. Run CLI with '--help' for additional information on how to override these arguments.
 * @cliArgs --device "MSPM0G350X" --package "LQFP-64(PM)" --part "Default" --product "mspm0_sdk@2.01.00.03"
 * @versions {"tool":"1.20.0+3587"}
 */
const GPIO   = scripting.addModule("/ti/driverlib/GPIO", {}, false);
const GPIO1  = GPIO.addInstance();
const UART   = scripting.addModule("/ti/driverlib/UART", {}, false);
const UART1  = UART.addInstance();
const ADC12  = scripting.addModule("/ti/driverlib/ADC12", {}, false);
const ADC121 = ADC12.addInstance();

GPIO1.$name                          = "GPIO_LEDS";
GPIO1.associatedPins.create(2);
GPIO1.associatedPins[0].$name        = "USER_LED_1";
GPIO1.associatedPins[0].pin.$assign  = "PA0";
GPIO1.associatedPins[1].$name        = "USER_SWITCH";
GPIO1.associatedPins[1].direction    = "INPUT";
GPIO1.associatedPins[1].internalResistor = "PULL_UP";
GPIO1.associatedPins[1].pin.$assign  = "PB21";

UART1.$name                    = "UART_0";
UART1.peripheral.$assign       = "UART0";
UART1.peripheral.rxPin.$assign = "PA11";
UART1.peripheral.txPin.$assign = "ball.56"; // PA10

ADC121.$name                    = "ADC12_0";
ADC121.peripheral.$assign       = "ADC0";
ADC121.peripheral.adcPin2.$assign = "PA25";
`;

const C2000_GPIO_C = `#include "F2806x_Device.h"
void InitGpio(void) {
    EALLOW;
    GpioCtrlRegs.GPAMUX2.bit.GPIO28 = 1;   // SCIRXDA
    GpioCtrlRegs.GPAPUD.bit.GPIO28 = 0;    // pull-up on
    GpioCtrlRegs.GPAMUX2.bit.GPIO29 = 1;   // SCITXDA
    GpioCtrlRegs.GPADIR.bit.GPIO31 = 1;    // LED
    GpioCtrlRegs.GPAMUX1.bit.GPIO7 = 2;    // an earlier setup routine ...
    GpioCtrlRegs.GPAMUX1.bit.GPIO7 = 3;    // ... and a later one: the last write wins (ECAP2)
    GPIO_setPinConfig(GPIO_34_GPIO34);
    GPIO_setDirectionMode(34, GPIO_DIR_MODE_OUT);
    GPIO_setPinConfig(DEVICE_GPIO_CFG_LED1);
    EDIS;
}
`;

const home = pinConfiguratorHome();
const skipNoHome = home ? false : 'pin_configurator checkout not found (PIN_CONFIGURATOR_HOME)';

function scratch(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/* ---------------- pure parsers ---------------- */

test('the .ioc parser reads MCU, pins with escaped keys, labels, modes, IPs and RCC', () => {
  const ioc = parseIoc(IOC_L476);
  assert.equal(ioc.userName, 'STM32L476RGTx');
  assert.equal(ioc.package, 'LQFP64');
  assert.deepEqual(ioc.ips, ['ADC1', 'I2C1', 'NVIC', 'RCC', 'SYS', 'USART2']);
  assert.equal(ioc.pins.length, 9);
  const pa13 = ioc.pins.find(p => p.pin === 'PA13')!;
  assert.equal(pa13.key, 'PA13 (JTMS-SWDIO)');
  assert.equal(pa13.signal, 'SYS_JTMS-SWDIO');
  const pc14 = ioc.pins.find(p => p.pin === 'PC14')!;
  assert.equal(pc14.mode, 'LSE-External-Oscillator');
  const pa5 = ioc.pins.find(p => p.pin === 'PA5')!;
  assert.equal(pa5.label, 'LD2 [green Led]');
  assert.equal(pa5.locked, true);
  assert.equal(pa5.speed, 'GPIO_SPEED_FREQ_HIGH');
  assert.equal(ioc.pins.find(p => p.pin === 'PA0')!.resolvedSignal, 'ADC1_IN5');
  assert.equal(ioc.pins.find(p => p.pin === 'PB6')!.gpioMode, 'GPIO_MODE_AF_OD');
  assert.equal(ioc.rcc.SYSCLKFreq_VALUE, '80000000');
  assert.equal(ioc.ipParams.USART2.BaudRate, '115200');
  assert.ok(ioc.pins.find(p => p.key === 'VP_SYS_VS_Systick')!.virtual);
  assert.equal(ioc.board, undefined, 'board=custom is no board');
});

test('STM32 names, series and target cfgs', () => {
  assert.equal(stm32DeviceName('STM32L476RGTx'), 'STM32L476RG');
  assert.equal(stm32DeviceName('STM32F411CEUx'), 'STM32F411CE');
  assert.equal(stm32DeviceName('STM32G071RBT6'), 'STM32G071RB');
  assert.equal(stm32Line('STM32L476RGTx'), 'STM32L476');
  assert.equal(stm32Line('STM32WB55RG'), 'STM32WB55');
  assert.equal(classifyStm32Device('STM32L476RG').targetCandidates[0], 'target/stm32l4x.cfg');
  assert.equal(classifyStm32Device('STM32G071RB').targetCandidates[0], 'target/stm32g0x.cfg');
  assert.ok(classifyStm32Device('STM32L073RZ').targetCandidates.includes('target/stm32l0.cfg'));
  assert.equal(classifyStm32Device('STM32WB55RG').targetCandidates[0], 'target/stm32wbx.cfg');
  const cproject = parseCubeIdeCproject(`<cproject><storageModule><cconfiguration id="a"><storageModule><configuration artifactExtension="elf" artifactName="\${ProjName}" buildArtefactType="org.eclipse.cdt.build.core.buildArtefactType.exe" name="Debug" parent="x"><option id="o1" superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.target_mcu" value="STM32L476RGTx" valueType="string"/><option id="o2" superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.target_board" value="NUCLEO-L476RG" valueType="string"/></configuration></storageModule></cconfiguration></storageModule></cproject>`);
  assert.equal(cproject.targetMcu, 'STM32L476RGTx');
  assert.equal(cproject.targetBoard, 'NUCLEO-L476RG');
  assert.deepEqual(cproject.configs.map(c => c.name), ['Debug']);
  assert.ok(cproject.isCubeIde);
});

test('the .ioc scan: modes, pulls, open drain, level, peripherals and clock', () => {
  const scan = scanIoc(IOC_L476);
  assert.equal(scan.pins.length, 8, 'the virtual Systick pin is no package pin');
  const by = (pin: string) => scan.pins.find(p => p.pin === pin)!;
  assert.equal(by('PA5').mode, 'gpio-out');
  assert.equal(by('PA5').level, 'high');
  assert.equal(by('PC13').mode, 'exti');
  assert.equal(by('PC13').pull, 'up');
  assert.equal(by('PA0').mode, 'analog');
  assert.equal(by('PA0').signal, 'ADC1_IN5');
  assert.equal(by('PB6').openDrain, true);
  assert.equal(by('PB6').pull, 'up');
  assert.deepEqual([by('PA2').peripheral, by('PA2').fn], ['usart2', 'tx']);
  assert.deepEqual(scan.peripherals, ['adc1', 'i2c1', 'usart2']);
  assert.equal(scan.clock.SYSCLKSource, 'RCC_SYSCLKSOURCE_PLLCLK');
});

test('the MCC scan: Pin Module labels, directions, PPS, analog, config bits, drivers', () => {
  const scan = scanMicrochipSources([
    { path: 'mcc_generated_files/pin_manager.c', text: MCC_PIN_MANAGER_C },
    { path: 'mcc_generated_files/pin_manager.h', text: MCC_PIN_MANAGER_H },
    { path: 'mcc_generated_files/system.c', text: MCC_SYSTEM_C },
    { path: 'mcc_generated_files/uart1.c', text: 'void UART1_Initialize(void) { U1MODE = 0x8008; }' },
    { path: 'mcc_generated_files/adc1.c', text: 'void ADC1_Initialize(void) { AD1CON1 = 0x8000; }' }
  ], 'dsPIC33FJ128MC802');
  assert.equal(scan.format, 'mcc');
  assert.deepEqual(scan.peripherals, ['adc', 'uart1']);
  const by = (pin: string) => scan.pins.find(p => p.pin === pin);
  assert.equal(by('RB15')?.label, 'LED1');
  assert.equal(by('RB15')?.mode, 'gpio-out');
  assert.equal(by('RB15')?.level, 'high');
  assert.equal(by('RA4')?.label, 'BTN');
  assert.equal(by('RA4')?.mode, 'gpio-in');
  assert.equal(by('RA0')?.label, undefined, 'IO_RA0 is the default name, not a label');
  assert.deepEqual(by('RP5')?.pps, { kind: 'out', rp: 5, value: 3 });
  assert.deepEqual(by('RP6')?.pps, { kind: 'in', rp: 6, func: 'U1RX' });
  assert.equal(by('RP15'), undefined, 'commented-out PPS is ignored');
  assert.equal(by('AN0')?.mode, 'analog');
  assert.equal(scan.configBits.FNOSC, 'FRCPLL');
  assert.equal(scan.configBits.OSCIOFNC, 'OFF');
  assert.equal(scan.clock.PLLFBD, '41');
});

test('init code without MCC: TRIS/LAT bits, legacy config macros, peripherals from registers', () => {
  const scan = scanMicrochipSources([{ path: 'main.c', text: DSPIC30_MAIN_C }], 'dsPIC30F5011');
  assert.equal(scan.format, 'init-code');
  const rd0 = scan.pins.find(p => p.pin === 'RD0')!;
  assert.equal(rd0.mode, 'gpio-out');
  assert.equal(rd0.level, 'high');
  assert.equal(scan.pins.find(p => p.pin === 'RB2')!.mode, 'gpio-out');
  assert.deepEqual(scan.peripherals, ['uart1']);
  assert.equal(scan.configBits._FOSC, 'CSW_FSCM_OFF & XT_PLL8');
  assert.equal(scan.clock.FCY, '20000000');
});

test('the SysConfig scan: GPIO names/directions/pulls, peripheral pins by name and ball, ADC channels', () => {
  const scan = scanSyscfg(SYSCFG_MSPM0);
  assert.equal(scan.device, 'MSPM0G350X');
  assert.equal(scan.package, 'LQFP-64(PM)');
  const led = scan.pins.find(p => p.label === 'USER_LED_1')!;
  assert.deepEqual([led.pin, led.mode], ['PA0', 'gpio-out']);
  const sw = scan.pins.find(p => p.label === 'USER_SWITCH')!;
  assert.deepEqual([sw.pin, sw.mode, sw.pull], ['PB21', 'gpio-in', 'up']);
  const tx = scan.pins.find(p => p.fn === 'tx')!;
  assert.deepEqual([tx.ball, tx.peripheral], [56, 'uart0']);
  const adc = scan.pins.find(p => p.fn === 'ch2')!;
  assert.deepEqual([adc.pin, adc.peripheral, adc.mode], ['PA25', 'adc0', 'analog']);
  assert.deepEqual(scan.peripherals, ['adc0', 'uart0']);
});

test('the SysConfig scan prefers the exact @v2CliArgs part over the @cliArgs family', () => {
  const scan = scanSyscfg(`/**
 * @cliArgs --device "MSPM0C110X" --part "Default" --package "WQFN-20(RUK)" --product "mspm0_sdk@2.08.00.03"
 * @v2CliArgs --device "MSPM0C1103" --package "WQFN-20(RUK)" --product "mspm0_sdk@2.08.00.03"
 */
const GPIO = scripting.addModule("/ti/driverlib/GPIO", {}, false);
const GPIO1 = GPIO.addInstance();
GPIO1.associatedPins[0].pin.$assign = "PA2";
`);
  assert.equal(scan.device, 'MSPM0C1103');
  assert.equal(scan.package, 'WQFN-20(RUK)');
});

test('the CCS pin scan reads a .syscfg that lives in a linked resource folder (bsp), not just the project dir', async () => {
  const dir = scratch('ocd-pinconfig-linked-');
  try {
    // board support layout: the project links ../bsp, which holds the SysConfig
    const project = path.join(dir, 'app', '.project', 'ccs20_mspm0c1103_m0', 'sensor_board');
    const bsp = path.join(dir, 'app', 'bsp', 'el_28_70_00_01', 'syscfg');
    mkdirSync(project, { recursive: true });
    mkdirSync(bsp, { recursive: true });
    writeFileSync(path.join(bsp, 'sensor_board.syscfg'), SYSCFG_MSPM0);
    writeFileSync(path.join(project, '.project'), `<?xml version="1.0" encoding="UTF"?>
<projectDescription>
\t<name>sensor_board</name>
\t<linkedResources>
\t\t<link>
\t\t\t<name>bsp</name>
\t\t\t<type>2</type>
\t\t\t<locationURI>PARENT-3-PROJECT_LOC/bsp</locationURI>
\t\t</link>
\t</linkedResources>
</projectDescription>
`);
    const scan = await scanProjectPins({ kind: 'ccs', projectDir: project, device: 'MSPM0C1103' });
    assert.equal(scan.format, 'syscfg');
    assert.equal(scan.device, 'MSPM0G350X');
    assert.ok(scan.pins.length >= 4, `expected the linked .syscfg pins, got ${scan.pins.length}`);
    assert.ok(scan.pins.some(p => p.label === 'USER_LED_1' && p.pin === 'PA0'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the SysConfig scan takes the solver\'s pins and peripherals ($suggestSolution); a lock ($assign) wins', () => {
  const scan = scanSyscfg(`/**
 * @cliArgs --device "MSPM0C110X" --package "VSSOP-20(DGS20)" --part "Default"
 * @v2CliArgs --device "MSPM0C1103" --package "VSSOP-20(DGS20)"
 */
const GPIO  = scripting.addModule("/ti/driverlib/GPIO", {}, false);
const GPIO1 = GPIO.addInstance();
const UART  = scripting.addModule("/ti/driverlib/UART", {}, false);
const UART1 = UART.addInstance();
GPIO1.$name = "GPIO_GRP_0";
GPIO1.associatedPins.create(2);
GPIO1.associatedPins[0].$name = "LED";
GPIO1.associatedPins[1].$name = "KEY";
GPIO1.associatedPins[1].direction = "INPUT";
GPIO1.associatedPins[1].pin.$assign = "PA16";
UART1.$name = "UART_0";

/**
 * Pinmux solution for unlocked pins/peripherals. This ensures that minor changes to the automatic solver in a future
 * version of the tool will not impact the pinmux you originally saw.  These lines can be completely deleted in order to
 * re-solve from scratch.
 */
GPIO1.associatedPins[0].pin.$suggestSolution = "PA22";
GPIO1.associatedPins[1].pin.$suggestSolution = "PA2";
UART1.peripheral.$suggestSolution = "UART0";
UART1.peripheral.rxPin.$suggestSolution = "PA26";
UART1.peripheral.txPin.$suggestSolution = "PA27";
`, 'pmt.syscfg');
  assert.equal(scan.device, 'MSPM0C1103');
  const by = (label: string) => scan.pins.find(p => p.label === label);
  assert.equal(by('LED')?.pin, 'PA22');
  assert.equal(by('KEY')?.pin, 'PA16', 'the locked pin, not the suggestion');
  assert.equal(by('KEY')?.mode, 'gpio-in');
  assert.deepEqual(scan.peripherals, ['uart0']);
  assert.ok(scan.pins.some(p => p.pin === 'PA27' && p.signal === 'UART0.TX'));
  assert.ok(!scan.notes.some(n => /not fixed/.test(n)), scan.notes.join('; '));
});

test('the CCS pin scan follows a single linked .syscfg file, also as an absolute file: URI', async () => {
  const dir = scratch('ocd-pinconfig-linkedfile-');
  try {
    const project = path.join(dir, 'ws', 'proj');
    const elsewhere = path.join(dir, 'shared', 'cfg');
    mkdirSync(project, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, 'board.syscfg'), SYSCFG_MSPM0);
    const uri = `file:/${path.join(elsewhere, 'board.syscfg').split(path.sep).join('/').replace(/^\/+/, '')}`;
    writeFileSync(path.join(project, '.project'), `<?xml version="1.0" encoding="UTF-8"?>
<projectDescription>
\t<name>proj</name>
\t<linkedResources>
\t\t<link>
\t\t\t<name>board.syscfg</name>
\t\t\t<type>1</type>
\t\t\t<locationURI>${uri}</locationURI>
\t\t</link>
\t</linkedResources>
</projectDescription>
`);
    const scan = await scanProjectPins({ kind: 'ccs', projectDir: project, device: 'MSPM0G3507' });
    assert.equal(scan.format, 'syscfg');
    assert.ok(scan.pins.some(p => p.label === 'USER_LED_1' && p.pin === 'PA0'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the C2000 GPIO code scan: mux, direction, pull-up, driverlib, unresolved macros', () => {
  const scan = scanC2000Gpio([{ path: 'gpio.c', text: C2000_GPIO_C }], 'TMS320F28069');
  const by = (pin: string) => scan.pins.find(p => p.pin === pin)!;
  assert.equal(by('GPIO28').mode, 'af');
  assert.equal(by('GPIO28').pull, 'up');
  assert.equal(by('GPIO28').signal, 'mux=1');
  assert.equal(by('GPIO7').signal, 'mux=3');
  assert.equal(by('GPIO7').mode, 'af');
  assert.equal(by('GPIO31').mode, 'gpio-out');
  assert.equal(by('GPIO34').mode, 'gpio-out');
  assert.ok(scan.notes.some(n => n.includes('DEVICE_GPIO_CFG_LED1')));
});

test('board matching: device + package, other packages, devices pin_configurator lacks', () => {
  const catalog: PcCatalogEntry[] = [
    { id: 'stm32l476_lqfp64', soc: 'STM32L476', package: 'LQFP64', pin_count: 64 },
    { id: 'stm32l476_lqfp100', soc: 'STM32L476', package: 'LQFP100', pin_count: 100 },
    { id: 'mspm0g3507', soc: 'MSPM0G3507', package: 'QFP-48', pin_count: 48 },
    { id: 'lp_mspm0g3507', soc: 'MSPM0G3507', package: 'LQFP-64', pin_count: 64 },
    { id: 'dspic33fj128mc802', soc: 'dsPIC33FJ128MC802', package: '28-pin', pin_count: 28 }
  ];
  const base = { kind: 'stm32' as const, format: 'ioc' as const, sources: [], pins: [], peripherals: [], clock: {}, configBits: {}, notes: [] };
  assert.equal(matchBoard({ ...base, vendor: 'st', device: 'STM32L476RGTx', package: 'LQFP64' }, catalog).boardId, 'stm32l476_lqfp64');
  const wrongPackage = matchBoard({ ...base, vendor: 'st', device: 'STM32L476JGYx', package: 'WLCSP72' }, catalog);
  assert.equal(wrongPackage.boardId, undefined);
  assert.match(wrongPackage.message, /only in LQFP64, LQFP100/);
  const absent = matchBoard({ ...base, vendor: 'st', device: 'STM32F103C8Tx', package: 'LQFP48' }, catalog);
  assert.equal(absent.boardId, undefined);
  assert.match(absent.needed ?? '', /board package/);
  assert.equal(matchBoard({ ...base, vendor: 'ti', device: 'MSPM0G350X', package: 'LQFP-64(PM)' }, catalog).boardId, 'lp_mspm0g3507');
  assert.equal(matchBoard({ ...base, vendor: 'ti', device: 'MSPM0G350X', package: 'LQFP-48(PT)' }, catalog).boardId, 'mspm0g3507');
  assert.equal(matchBoard({ ...base, vendor: 'microchip', device: 'dsPIC33FJ128MC802' }, catalog).boardId, 'dspic33fj128mc802');
  assert.match(matchBoard({ ...base, vendor: 'microchip', device: 'PIC32MX795F512L' }, catalog).needed ?? '', /extract_microchip_pins/);
  assert.match(matchBoard({ ...base, vendor: 'ti', device: 'TMS320F28069' }, catalog).message, /no board package/);
  assert.ok(samePackage('QFP-48', 'LQFP-48(PT)'));
  assert.ok(!samePackage('LQFP64', 'LQFP100'));
});

test('boards of single parts: the exact part, then its line, and a package the whole-line boards lack', () => {
  const entry = (id: string, soc: string, pkg: string): PcCatalogEntry => ({ ...({} as PcCatalogEntry), id, soc, package: pkg });
  const catalog = [entry('stm32l476_lqfp64', 'STM32L476', 'LQFP64'), entry('stm32l476jgyx', 'STM32L476JGYx', 'WLCSP72'),
    entry('stm32f103cbtx', 'STM32F103CBTx', 'LQFP48'), entry('stm32f103c8tx', 'STM32F103C8Tx', 'LQFP48'), entry('mspm0l130x_vqfn32rhb', 'MSPM0L130X', 'VQFN-32(RHB)')];
  const find = (vendor: string, device: string, pkg?: string) => matchBoard({ ...scanIoc(IOC_L476), vendor, device, package: pkg } as Parameters<typeof matchBoard>[0], catalog).boardId;
  assert.equal(find('st', 'STM32F103C8Tx', 'LQFP48'), 'stm32f103c8tx');
  assert.equal(find('st', 'STM32F103C8T6'), 'stm32f103c8tx');
  assert.equal(find('st', 'STM32L476RGTx', 'LQFP64'), 'stm32l476_lqfp64');
  assert.equal(find('st', 'STM32L476JGYx', 'WLCSP72'), 'stm32l476jgyx');
  assert.equal(find('ti', 'MSPM0L1306', 'VQFN-32'), 'mspm0l130x_vqfn32rhb');
});

/* ---------------- against pin_configurator's own data ---------------- */

test('STM32 .ioc -> pin_configurator project: pins, labels, modes, peripherals; pin_configurator loads it', { skip: skipNoHome }, async () => {
  const catalog = await pinConfiguratorCatalog(home!);
  const scan = scanIoc(IOC_L476);
  const match = matchBoard(scan, catalog);
  assert.equal(match.boardId, 'stm32l476_lqfp64');
  const board = await pinConfiguratorBoard(home!, match.boardId!);
  const built = buildPinConfigProject(scan, board, match.boardId!, { projectName: 'blinky', generatedAt: 'fixed' });
  const doc = built.document as { board_id: string; pin_states: Record<string, { af: { name: string } | null; props: Record<string, boolean>; custom_name?: string }>; periph_states: Record<string, boolean>; tabs: { project_import: { clock: Record<string, string> } } };
  const byName = (name: string) => {
    const pin = board.pins.find(p => p.name === name)!;
    return doc.pin_states[String(pin.number)];
  };
  assert.equal(doc.board_id, 'stm32l476_lqfp64');
  assert.equal(byName('PA5').af?.name, 'GPIOA5');
  assert.equal(byName('PA5').custom_name, 'LD2 [green Led]');
  assert.equal(byName('PA2').af?.name, 'USART2_TX');
  assert.equal(byName('PA3').af?.name, 'USART2_RX');
  assert.equal(byName('PA13').af?.name, 'JTMS-SWDIO');
  assert.equal(byName('PB6').af?.name, 'I2C1_SCL');
  assert.deepEqual(byName('PB6').props, { bias_pull_up: true, drive_open_drain: true });
  assert.equal(byName('PC13').af?.name, 'GPIOC13');
  assert.equal(byName('PC13').custom_name, 'B1 [blue push button]');
  assert.deepEqual(byName('PC13').props, { bias_pull_up: true, input_enable: true });
  assert.equal(byName('PA0').af, null, 'pin_configurator has no analog function for PA0');
  assert.deepEqual(doc.periph_states, { gpioa: true, gpioc: true, i2c1: true, jtms: true, usart2: true });
  assert.equal(doc.tabs.project_import.clock.SYSCLKFreq_VALUE, '80000000');
  assert.deepEqual(built.counts, { exact: 5, approximate: 3, unmatched: 0 });
  const status = (pin: string) => built.rows.find(r => r.pin === pin)!.status;
  assert.equal(status('PC13'), 'approximate');
  assert.equal(status('PA0'), 'approximate');
  assert.equal(status('PC14'), 'approximate');

  const dir = scratch('ocd-pinconfig-');
  try {
    const file = path.join(dir, 'pin_config.zpinproj');
    writeFileSync(file, JSON.stringify(built.document, null, 2));
    const checked = await checkPinConfigFile(home!, file) as { board_id: string; pins: Record<string, { af?: string; custom_name?: string }>; mismatched: unknown[]; missing_pins: unknown[]; peripherals: string[]; tabs_kept: boolean; flask: unknown };
    assert.equal(checked.board_id, 'stm32l476_lqfp64');
    assert.deepEqual(checked.mismatched, []);
    assert.deepEqual(checked.missing_pins, []);
    assert.equal(Object.keys(checked.pins).length, 8);
    assert.ok(checked.tabs_kept);
    assert.deepEqual(checked.peripherals, ['gpioa', 'gpioc', 'i2c1', 'jtms', 'usart2']);
    if (typeof checked.flask === 'object') assert.deepEqual(checked.flask, { load_status: 200, board_status: 200, same_document: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('MPLAB X MCC project -> pin_configurator project with PPS (dsPIC33FJ128MC802), written into the .X folder', { skip: skipNoHome }, async () => {
  const dir = scratch('ocd-pinconfig-mcc-');
  try {
    const xdir = path.join(dir, 'app.X');
    mkdirSync(path.join(xdir, 'mcc_generated_files'), { recursive: true });
    mkdirSync(path.join(xdir, 'nbproject'));
    writeFileSync(path.join(xdir, 'mcc_generated_files', 'pin_manager.c'), MCC_PIN_MANAGER_C);
    writeFileSync(path.join(xdir, 'mcc_generated_files', 'pin_manager.h'), MCC_PIN_MANAGER_H);
    writeFileSync(path.join(xdir, 'mcc_generated_files', 'system.c'), MCC_SYSTEM_C);
    writeFileSync(path.join(xdir, 'mcc_generated_files', 'uart1.c'), 'void UART1_Initialize(void) { U1MODE = 0x8008; }');
    writeFileSync(path.join(xdir, 'mcc_generated_files', 'adc1.c'), 'void ADC1_Initialize(void) { AD1CON1 = 0x8000; }');
    writeFileSync(path.join(xdir, 'nbproject', 'configurations.xml'), '<configurationDescriptor><itemPath>../src/main.c</itemPath></configurationDescriptor>');
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src', 'main.c'), '#include "mcc_generated_files/system.h"\nint main(void) { SYSTEM_Initialize(); for (;;) {} }\n');
    const report = await makePinConfigProject({ kind: 'mplabx', projectDir: xdir, device: 'dsPIC33FJ128MC802', write: true });
    assert.equal(report.match.boardId, 'dspic33fj128mc802');
    assert.ok(report.written);
    assert.equal(report.file, path.join(xdir, 'pin_config.zpinproj'));
    const doc = JSON.parse(readFileSync(report.file!, 'utf8'));
    const board = await pinConfiguratorBoard(home!, 'dspic33fj128mc802');
    const state = (name: string) => doc.pin_states[String(board.pins.find(p => p.name === name)!.number)];
    assert.equal(state('RB5').af.name, 'U1TX (RP5)');
    assert.equal(state('RB6').af.name, 'U1RX (RP6)');
    assert.equal(state('RB15').af.name, 'GPIOB15');
    assert.equal(state('RB15').custom_name, 'LED1');
    assert.equal(state('RA4').custom_name, 'BTN');
    assert.equal(state('RA4').props.input_enable, true);
    assert.equal(state('RA0').af.name, 'AN0');
    assert.deepEqual(Object.keys(doc.periph_states).sort(), ['adc', 'gpioa', 'gpiob', 'uart1']);
    assert.equal(doc.tabs.project_import.config_bits.FNOSC, 'FRCPLL');
    assert.ok(doc.tabs.project_import.sources.includes('mcc_generated_files/pin_manager.c'));
    assert.ok(!JSON.stringify(doc).includes(dir), 'no absolute machine paths in the project file');
    const checked = await checkPinConfigFile(home!, report.file!) as { mismatched: unknown[]; pins: Record<string, { af?: string }> };
    assert.deepEqual(checked.mismatched, [], 'U1RX (RP6) shares id 0x100 with U1CTS (RP6): the loader must match by name');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('dsPIC30F init code: fixed UART pins of a peripheral in use are inferred (approximate)', { skip: skipNoHome }, async () => {
  const scan = scanMicrochipSources([{ path: 'main.c', text: DSPIC30_MAIN_C }], 'dsPIC30F5011');
  const board = await pinConfiguratorBoard(home!, 'dspic30f5011');
  const built = buildPinConfigProject(scan, board, 'dspic30f5011', { projectName: 'x' });
  const row = (pin: string) => built.rows.find(r => r.boardPinName === pin)!;
  assert.equal(row('RF3').af, 'U1TX');
  assert.equal(row('RF3').status, 'approximate');
  assert.equal(row('RF2').af, 'U1RX');
  assert.equal(row('RD0').af, 'GPIOD0');
  assert.equal(row('RD0').status, 'exact');
});

test('CCS SysConfig project (MSPM0G3507 LQFP-64) -> pin_configurator project; C2000 without a board says what is needed', { skip: skipNoHome }, async () => {
  const dir = scratch('ocd-pinconfig-ti-');
  try {
    const project = path.join(dir, 'mspm0_app');
    mkdirSync(project);
    writeFileSync(path.join(project, 'app.syscfg'), SYSCFG_MSPM0);
    const report = await makePinConfigProject({ kind: 'ccs', projectDir: project, write: true });
    assert.equal(report.match.boardId, 'lp_mspm0g3507');
    assert.deepEqual(report.counts, { exact: 5, approximate: 0, unmatched: 0 });
    const doc = JSON.parse(readFileSync(report.file!, 'utf8'));
    const board = await pinConfiguratorBoard(home!, 'lp_mspm0g3507');
    const state = (name: string) => doc.pin_states[String(board.pins.find(p => p.name === name)!.number)];
    assert.equal(state('PA0').af.name, 'GPIOA0');
    assert.equal(state('PA0').custom_name, 'USER_LED_1');
    assert.deepEqual(state('PB21').props, { bias_pull_up: true, input_enable: true });
    assert.equal(state('PA10').af.name, 'UART0_TX');
    assert.equal(state('PA11').af.name, 'UART0_RX');
    assert.equal(state('PA25').af.name, 'ADC0_CH2');
    assert.deepEqual(Object.keys(doc.periph_states).sort(), ['adc0', 'gpioa', 'gpiob', 'uart0']);
    const checked = await checkPinConfigFile(home!, report.file!) as { mismatched: unknown[] };
    assert.deepEqual(checked.mismatched, []);

    const c2000 = path.join(dir, 'c2000_app');
    mkdirSync(c2000);
    writeFileSync(path.join(c2000, 'gpio.c'), C2000_GPIO_C);
    const none = await makePinConfigProject({ kind: 'ccs', projectDir: c2000, device: 'TMS320F2812', write: true, fetchDatasheet: false });
    assert.equal(none.match.boardId, undefined);
    assert.equal(none.written, false);
    assert.ok(none.scan.pinCount >= 4);
    assert.match(none.match.message, /no board package for TMS320F2812/);
    assert.match(none.match.needed ?? '', /boards\//);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('STM32 import: .ioc + CubeIDE .cproject + startup/linker files, then the pin_configurator project', { skip: skipNoHome }, async () => {
  const dir = scratch('ocd-stm32-');
  try {
    const project = path.join(dir, 'blinky');
    mkdirSync(path.join(project, 'Core', 'Startup'), { recursive: true });
    mkdirSync(path.join(project, 'Debug'));
    writeFileSync(path.join(project, 'blinky.ioc'), IOC_L476);
    writeFileSync(path.join(project, '.project'), '<projectDescription><name>blinky</name></projectDescription>');
    writeFileSync(path.join(project, '.cproject'), '<cproject><cconfiguration id="com.st.stm32cube.ide.mcu.gnu.managedbuild.config.exe.debug.1"><storageModule><configuration artifactExtension="elf" artifactName="${ProjName}" buildArtefactType="org.eclipse.cdt.build.core.buildArtefactType.exe" name="Debug"><option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.target_mcu" value="STM32L476RGTx"/></configuration></storageModule></cconfiguration></cproject>');
    writeFileSync(path.join(project, 'Core', 'Startup', 'startup_stm32l476rgtx.s'), '');
    writeFileSync(path.join(project, 'STM32L476RGTX_FLASH.ld'), '');
    writeFileSync(path.join(project, 'Debug', 'blinky.elf'), '');
    const imported = await importStm32Project(dir);
    assert.equal(imported.projects.length, 1);
    const p = imported.projects[0];
    assert.equal(p.name, 'blinky');
    assert.equal(p.device, 'STM32L476RG');
    assert.equal(p.package, 'LQFP64');
    assert.equal(p.mapping.targetCandidates[0], 'target/stm32l4x.cfg');
    assert.equal(path.basename(p.debugElf ?? ''), 'blinky.elf');
    assert.equal(path.basename(p.startupFiles[0]), 'startup_stm32l476rgtx.s');
    assert.equal(path.basename(p.linkerScripts[0]), 'STM32L476RGTX_FLASH.ld');
    assert.equal(p.sysclkHz, 80000000);
    const report = await makePinConfigProject({ kind: 'stm32', projectDir: p.dir, write: false });
    assert.equal(report.match.boardId, 'stm32l476_lqfp64');
    assert.equal(report.written, false);
    assert.equal(report.counts.exact, 5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the C2000 scan reads only built and called code: #if variants and uncalled setup functions are left out', () => {
  const code = `#define VARIANT_A 1
#define VARIANT_B 0
void setupA(void);
void setupB(void);
void spare(void);
void
main(void)
{
#if VARIANT_A
    setupA();
#endif
#if VARIANT_B
    setupB();
#else
    // nothing else
#endif
}
void
setupA(void)
{
    EALLOW;
    GpioCtrlRegs.GPAMUX1.bit.GPIO12 = 1;
    EDIS;
}
void setupB(void) {
    GpioCtrlRegs.GPAMUX1.bit.GPIO12 = 3;
    GpioCtrlRegs.GPAMUX1.bit.GPIO13 = 3;
}
void spare(void) { GpioCtrlRegs.GPAMUX1.bit.GPIO14 = 2; }
`;
  const scan = scanC2000Gpio([{ path: 'main.c', text: code }], 'TMS320F28069');
  assert.deepEqual(scan.pins.map(p => `${p.pin} ${p.signal}`), ['GPIO12 mux=1']);
  assert.match(scan.pins[0].source, /main\.c:22$/);
});

test('dropDisabledCode keeps both branches when it cannot tell', () => {
  const kept = dropDisabledCode('#if SOMETHING_ELSE\nA\n#else\nB\n#endif\n#ifdef KNOWN\nC\n#else\nD\n#endif', new Map([['KNOWN', true]]));
  assert.deepEqual(kept.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')), ['A', 'B', 'C']);
});

test('Microchip scan reads |= and &= ~ bit writes (the write-back\'s own pins.c)', () => {
  const scan = scanMicrochipSources([{
    path: 'mcc_generated_files/system/pins.c',
    text: `void PINS_Initialize(void)
{
    LATB &= ~(1u << 5);
    TRISB &= ~(1u << 5); /* output */
    TRISB &= ~((1u << 6) | 0x0400);
    TRISB |= (1u << 11); /* input */
    CNPUB |= 1u << 12;
}`
  }], 'dsPIC33FJ128MC802');
  const mode = (pin: string) => scan.pins.find(p => p.pin === pin)?.mode;
  assert.equal(mode('RB5'), 'gpio-out');
  assert.equal(mode('RB6'), 'gpio-out');
  assert.equal(mode('RB10'), 'gpio-out');
  assert.equal(mode('RB12'), 'gpio-in');   // pull-up only: kept as an input
  assert.equal(mode('RB11'), undefined);   // a plain input with nothing else is not listed
});

test('MCC IO_<name> macros give the pin the name <name> (no IO_IO_ after a round trip)', () => {
  const scan = scanMicrochipSources([{
    path: 'mcc_generated_files/system/pins.h',
    text: '#define IO_LED2_SetHigh()        (LATBbits.LATB6 = 1)\n#define IO_RB5_SetHigh()        (LATBbits.LATB5 = 1)\n'
  }], 'dsPIC33FJ128MC802');
  assert.equal(scan.pins.find(p => p.pin === 'RB6')?.label, 'LED2');
  assert.equal(scan.pins.find(p => p.pin === 'RB5')?.label, undefined);
});

test('the memory layout includes a bootloader kept beside the project, and only that', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pinconfig-boot-'));
  const put = (file: string, text: string) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text); };
  const linker = (name: string, origin: string) => `MEMORY {\n  ${name} (rx) : ORIGIN = ${origin}, LENGTH = 0x800\n}\n`;
  try {
    put('repo/.gitignore', 'build\n');
    put('repo/app/ccs/main.c', 'int main(void) { return 0; }\n');
    put('repo/app/ccs/device.lds', linker('FLASH', '0x0'));
    put('repo/bl/firmware/boot.ld', linker('BOOT', '0x0'));
    put('repo/bl/firmware/app.ld', linker('APP', '0x800'));
    put('repo/tools/other.ld', linker('OTHER', '0x0'));
    put('bootloader/outside.ld', linker('OUTSIDE', '0x0'));
    const { items } = await scanProjectSystem('ccs', path.join(root, 'repo/app/ccs'), 'MSPM0C1103', true);
    assert.deepEqual(items.filter(i => i.id.endsWith('.origin')).map(i => i.id).sort(),
      ['linker:../../bl/firmware/app.ld:APP.origin', 'linker:../../bl/firmware/boot.ld:BOOT.origin', 'linker:device.lds:FLASH.origin']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
