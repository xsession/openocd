// The MPLAB X XC16 build planner (shared/mplabxBuild.ts) on a made-up nbproject/configurations.xml.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mplabDebuggerMacro, parseMplabxConfigurations, planMplabxBuild, xc16Cpu } from '../shared/mplabxBuild';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<configurationDescriptor version="65">
  <logicalFolder name="root" displayName="root" projectFiles="true">
    <logicalFolder name="HeaderFiles" displayName="Header Files" projectFiles="true"><itemPath>inc/io.h</itemPath></logicalFolder>
    <logicalFolder name="LinkerScript" displayName="Linker Files" projectFiles="true"><itemPath>custom.gld</itemPath></logicalFolder>
    <logicalFolder name="SourceFiles" displayName="Source Files" projectFiles="true">
      <itemPath>main.c</itemPath>
      <logicalFolder name="drv" displayName="drv" projectFiles="true"><itemPath>../common/io.c</itemPath><itemPath>drv/io.c</itemPath><itemPath>drv/delay.s</itemPath></logicalFolder>
    </logicalFolder>
    <logicalFolder name="ExternalFiles" displayName="Important Files" projectFiles="false"><itemPath>Makefile</itemPath><itemPath>notes.c</itemPath></logicalFolder>
  </logicalFolder>
  <confs>
    <conf name="default" type="2">
      <toolsSet><targetDevice>dsPIC33EP128GM604</targetDevice><platformTool>ICD4Tool</platformTool><languageToolchain>XC16</languageToolchain></toolsSet>
      <C30>
        <property key="optimization-level" value="1"/>
        <property key="preprocessor-macros" value="FCY=40000000UL;USE_UART"/>
        <property key="extra-include-directories" value="inc;../common"/>
      </C30>
      <C30-LD><property key="heap-size" value="512"/><property key="stack-size" value="16"/></C30-LD>
      <C30Global><property key="omf" value="elf"/></C30Global>
    </conf>
    <conf name="sim" type="2">
      <toolsSet><targetDevice>PIC24FJ64GA002</targetDevice><platformTool>Simulator</platformTool><languageToolchain>XC16</languageToolchain></toolsSet>
    </conf>
  </confs>
</configurationDescriptor>`;

test('sources come from the project folders, not from Important Files; configurations keep their properties', () => {
  const parsed = parseMplabxConfigurations(XML);
  assert.deepEqual(parsed.sources, ['main.c', '../common/io.c', 'drv/io.c', 'drv/delay.s']);
  assert.deepEqual(parsed.linkerScripts, ['custom.gld']);
  assert.deepEqual(parsed.confs.map(c => [c.name, c.device, c.platformTool]), [['default', 'dsPIC33EP128GM604', 'ICD4Tool'], ['sim', 'PIC24FJ64GA002', 'Simulator']]);
  assert.equal(parsed.confs[0].props['C30-LD']['heap-size'], '512');
});

test('device and debugger names as XC16 and MPLAB X spell them', () => {
  assert.equal(xc16Cpu('dsPIC33FJ128MC802'), '33FJ128MC802');
  assert.equal(xc16Cpu('PIC24FJ64GA002'), '24FJ64GA002');
  assert.equal(mplabDebuggerMacro('PICkit4PlatformTool'), 'PK4');
  assert.equal(mplabDebuggerMacro('ICD4Tool'), 'ICD4');
  assert.equal(mplabDebuggerMacro('Simulator'), '');
});

test('the plan: MPLAB X debug-image command lines and output paths', () => {
  const plan = planMplabxBuild({ projectDir: '/w/App.X', configurationsXml: XML, xc16Bin: '/xc16/bin' });
  assert.ok(plan.ok, plan.error);
  assert.equal(plan.outFile, '/w/App.X/dist/default/debug/App.X.debug.elf');
  assert.equal(plan.hexFile, '/w/App.X/dist/default/debug/App.X.debug.hex');
  const objs = plan.compile.map(s => s.args[s.args.indexOf('-o') + 1]);
  assert.deepEqual(objs, ['build/default/debug/main.o', 'build/default/debug/_ext/common/io.o', 'build/default/debug/drv/io.o', 'build/default/debug/drv/delay.o']);
  const main = plan.compile[0].args;
  for (const flag of ['-mcpu=33EP128GM604', '-omf=elf', '-g', '-D__DEBUG', '-D__MPLAB_DEBUGGER_ICD4=1', '-O1', '-Iinc', '-I../common', '-DFCY=40000000UL', '-DUSE_UART'])
    assert.ok(main.includes(flag), `${flag} in ${main.join(' ')}`);
  assert.ok(plan.compile[3].args.some(a => a.startsWith('-Wa,-g,--defsym=__DEBUG=1')));
  const wl = plan.link!.args.find(a => a.startsWith('-Wl,'))!;
  for (const part of ['--script=custom.gld', '--heap=512', '--stack=16', '--defsym=__MPLAB_DEBUG=1', '--defsym=__MPLAB_DEBUGGER_ICD4=1']) assert.ok(wl.includes(part), part);
  assert.deepEqual(plan.hex!.args, ['/xc16/bin/xc16-bin2hex', plan.outFile, '-a', '-omf=elf']);
});

test('the simulator configuration, and plain reasons when it cannot build', () => {
  const sim = planMplabxBuild({ projectDir: '/w/App.X', configurationsXml: XML, xc16Bin: '/b', config: 'sim' });
  assert.ok(sim.link!.args.some(a => a.includes('--script=custom.gld')));
  assert.ok(!sim.compile[0].args.some(a => a.startsWith('-D__MPLAB_DEBUGGER')));
  assert.match(sim.warnings[0], /not a hardware debugger/);
  assert.match(planMplabxBuild({ projectDir: '/w/App.X', configurationsXml: XML, xc16Bin: '' }).error ?? '', /xc16-gcc was not found/);
  assert.match(planMplabxBuild({ projectDir: '/w/App.X', configurationsXml: XML.replace(/XC16/g, 'XC32'), xc16Bin: '/b' }).error ?? '', /XC16 only/);
});
