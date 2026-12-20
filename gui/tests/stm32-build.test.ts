// The STM32CubeIDE build planner (shared/stm32Build.ts) on a made-up project in CubeIDE's file layout.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCubeIdeConfigs, planStm32Build, stm32CoreFlags } from '../shared/stm32Build';

const P = 'com.st.stm32cube.ide.mcu.gnu.managedbuild';
const CPROJECT = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<cproject><storageModule moduleId="org.eclipse.cdt.core.settings">
<cconfiguration id="debug.1"><storageModule moduleId="cdtBuildSystem">
<configuration artifactExtension="elf" artifactName="\${ProjName}" buildArtefactType="org.eclipse.cdt.build.core.buildArtefactType.exe" id="debug.1" name="Debug">
<folderInfo id="debug.1." name="/" resourcePath="">
<toolChain id="tc.1" name="MCU ARM GCC" superClass="${P}.toolchain.exe.debug">
<option id="o1" superClass="${P}.option.target_mcu" value="STM32L476RGTx" valueType="string"/>
<option id="o2" superClass="${P}.option.fpu" value="${P}.option.fpu.value.fpv4-sp-d16" valueType="enumerated"/>
<option id="o3" superClass="${P}.option.floatabi" value="${P}.option.floatabi.value.hard" valueType="enumerated"/>
<tool id="t1" superClass="${P}.tool.assembler"><option id="a1" superClass="${P}.tool.assembler.option.debuglevel" value="${P}.tool.assembler.option.debuglevel.value.g3" valueType="enumerated"/></tool>
<tool id="t2" superClass="${P}.tool.c.compiler">
<option id="c1" superClass="${P}.tool.c.compiler.option.debuglevel" value="${P}.tool.c.compiler.option.debuglevel.value.g3" valueType="enumerated"/>
<option id="c2" superClass="${P}.tool.c.compiler.option.optimization.level" value="${P}.tool.c.compiler.option.optimization.level.value.og" valueType="enumerated"/>
<option id="c3" superClass="${P}.tool.c.compiler.option.definedsymbols" valueType="definedSymbols"><listOptionValue builtIn="false" value="STM32L476xx"/><listOptionValue builtIn="false" value="USE_HAL_DRIVER"/></option>
<option id="c4" superClass="${P}.tool.c.compiler.option.includepaths" valueType="includePath"><listOptionValue builtIn="false" value="../Core/Inc"/><listOptionValue builtIn="false" value="../../../Drivers/CMSIS/Include"/></option>
</tool>
<tool id="t3" superClass="${P}.tool.c.linker"><option id="l1" superClass="${P}.tool.c.linker.option.script" value="\${workspace_loc:/\${ProjName}/STM32L476RGTX_FLASH.ld}" valueType="string"/></tool>
</toolChain></folderInfo>
<sourceEntries><entry excluding="Core/Src/unused.c" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name=""/></sourceEntries>
</configuration></storageModule></cconfiguration>
</storageModule></cproject>`;
const PROJECT = `<projectDescription><name>blinky</name><linkedResources>
<link><name>Drivers/HAL/stm32l4xx_hal.c</name><type>1</type><locationURI>PARENT-2-PROJECT_LOC/Drivers/HAL/Src/stm32l4xx_hal.c</locationURI></link>
<link><name>Doc/readme.txt</name><type>1</type><locationURI>PARENT-1-PROJECT_LOC/readme.txt</locationURI></link>
</linkedResources></projectDescription>`;

test('CubeIDE .cproject: MCU, FPU and each tool\'s options', () => {
  const [debug] = parseCubeIdeConfigs(CPROJECT);
  assert.equal(debug.name, 'Debug');
  assert.equal(debug.mcu, 'STM32L476RGTx');
  assert.equal(debug.tools.find(t => t.kind === 'toolchain')?.values.fpu, 'fpv4-sp-d16');
  const cc = debug.tools.find(t => t.kind === 'c.compiler')!;
  assert.ok(Object.values(cc.lists).some(v => v.includes('USE_HAL_DRIVER')));
  assert.ok(debug.tools.some(t => t.kind === 'c.linker'));
  assert.deepEqual(debug.excluded, ['Core/Src/unused.c']);
});

test('core flags follow the STM32 line; the .cproject FPU wins', () => {
  assert.deepEqual(stm32CoreFlags('STM32G071RBTx'), ['-mcpu=cortex-m0plus', '-mthumb', '-mfloat-abi=soft']);
  assert.deepEqual(stm32CoreFlags('STM32L476RGTx', 'fpv4-sp-d16', 'hard'), ['-mcpu=cortex-m4', '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard']);
  assert.deepEqual(stm32CoreFlags('STM32H743ZITx'), ['-mcpu=cortex-m7', '-mthumb', '-mfpu=fpv5-d16', '-mfloat-abi=hard']);
  assert.deepEqual(stm32CoreFlags('STM32U575ZITxQ'), ['-mcpu=cortex-m33', '-mthumb', '-mfpu=fpv5-sp-d16', '-mfloat-abi=hard']);
  assert.deepEqual(stm32CoreFlags('STM32F103C8Tx'), ['-mcpu=cortex-m3', '-mthumb', '-mfloat-abi=soft']);
});

test('the plan: sources from the folder and the links, includes relative to Debug/, script, ELF name', () => {
  const plan = planStm32Build({
    projectDir: '/w/Proj/STM32CubeIDE', projectXml: PROJECT, cprojectXml: CPROJECT, gccBin: '/tc/bin',
    files: ['Core/Src/main.c', 'Core/Src/unused.c', 'Core/Startup/startup_stm32l476rgtx.s', 'Debug/old.c', 'STM32L476RGTX_FLASH.ld']
  });
  assert.ok(plan.ok, plan.error);
  assert.equal(plan.outFile, '/w/Proj/STM32CubeIDE/Debug/blinky.elf');
  const sources = plan.compile.map(s => s.args[s.args.indexOf('-c') + 1]);
  assert.deepEqual(sources.sort(), ['/w/Drivers/HAL/Src/stm32l4xx_hal.c', '/w/Proj/STM32CubeIDE/Core/Src/main.c', '/w/Proj/STM32CubeIDE/Core/Startup/startup_stm32l476rgtx.s'].sort());
  const main = plan.compile.find(s => s.label === 'compile main.c')!.args;
  assert.equal(main[0], '/tc/bin/arm-none-eabi-gcc');
  for (const flag of ['-mcpu=cortex-m4', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard', '-g3', '-Og', '-DSTM32L476xx', '-DUSE_HAL_DRIVER',
    '-I/w/Proj/STM32CubeIDE/Core/Inc', '-I/w/Drivers/CMSIS/Include']) assert.ok(main.includes(flag), `${flag} in ${main.join(' ')}`);
  const asm = plan.compile.find(s => s.label.endsWith('.s'))!.args;
  assert.ok(asm.includes('assembler-with-cpp'));
  assert.ok(plan.link!.args.includes('-T/w/Proj/STM32CubeIDE/STM32L476RGTX_FLASH.ld'));
});

test('no compiler or no MCU: a plain reason', () => {
  assert.match(planStm32Build({ projectDir: '/w', projectXml: PROJECT, cprojectXml: CPROJECT, gccBin: '', files: ['a.c'] }).error ?? '', /arm-none-eabi-gcc was not found/);
  assert.match(planStm32Build({ projectDir: '/w', projectXml: PROJECT, cprojectXml: CPROJECT.replace(/STM32L476RGTx/, ''), gccBin: '/b', files: ['a.c'] }).error ?? '', /names no target MCU/);
  const noNano = planStm32Build({ projectDir: '/w', projectXml: PROJECT, cprojectXml: CPROJECT, gccBin: '/b', files: ['a.c'], nano: false });
  assert.ok(!noNano.link!.args.includes('--specs=nano.specs'));
});
