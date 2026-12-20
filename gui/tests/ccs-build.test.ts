// The CCS managed build reproduced without CCS: options from .cproject, linked files from .project.
// The fixture is a cut-down C2000Ware-style example (made up here, laid out like device_support/<dev>/examples/c28/<ex>).
//   npx tsx --test tests/ccs-build.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ccsConfigNames, expandCcsPath, parseCcsBuildSettings, planCcsBuild } from '../shared/ccsBuild';

const P = 'com.ti.ccstudio.buildDefinitions.C2000_22.6';
const cproject = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<?fileVersion 4.0.0?><cproject storage_type_id="org.eclipse.cdt.core.XmlProjectDescriptionStorage">
<storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="x.Debug">
<storageModule moduleId="cdtBuildSystem" version="4.0.0">
<configuration artifactExtension="out" artifactName="Example_Timer" buildProperties="" name="Debug" parent="com.ti.ccstudio.buildDefinitions.C2000.Debug">
<folderInfo id="f" name="/" resourcePath="">
<toolChain id="t" superClass="com.ti.ccstudio.buildDefinitions.C2000_22.6.exe.DebugToolchain">
<option id="v" superClass="com.ti.ccstudio.buildDefinitions.core.OPT_CODEGEN_VERSION" value="22.6.0.LTS" valueType="string"/>
<tool id="c" superClass="${P}.exe.compilerDebug">
<option id="1" superClass="${P}.compilerID.LARGE_MEMORY_MODEL" value="true" valueType="boolean"/>
<option id="2" superClass="${P}.compilerID.UNIFIED_MEMORY" value="true" valueType="boolean"/>
<option id="3" superClass="${P}.compilerID.SILICON_VERSION" value="${P}.compilerID.SILICON_VERSION.28" valueType="enumerated"/>
<option id="4" superClass="${P}.compilerID.FLOAT_SUPPORT" value="${P}.compilerID.FLOAT_SUPPORT.fpu32" valueType="enumerated"/>
<option id="5" superClass="${P}.compilerID.DEBUGGING_MODEL" value="${P}.compilerID.DEBUGGING_MODEL.SYMDEBUG__DWARF" valueType="enumerated"/>
<option id="6" superClass="${P}.compilerID.INCLUDE_PATH" valueType="includePath">
<listOptionValue builtIn="false" value="&quot;\${CG_TOOL_ROOT}/include&quot;"/>
<listOptionValue builtIn="false" value="&quot;\${INSTALLROOT_DEV}/headers/include&quot;"/>
</option>
<option id="7" superClass="${P}.compilerID.DEFINE" valueType="definedSymbols"><listOptionValue builtIn="false" value="&quot;_DEBUG&quot;"/></option>
<option id="8" superClass="${P}.compilerID.DIAG_SUPPRESS" valueType="stringList"><listOptionValue builtIn="false" value="10063"/></option>
<option id="9" superClass="${P}.compilerID.SOMETHING_NEW" value="7" valueType="string"/>
</tool>
<tool id="l" superClass="${P}.exe.linkerDebug">
<option id="a" superClass="${P}.linkerID.STACK_SIZE" value="0x200" valueType="string"/>
<option id="b" superClass="${P}.linkerID.OUTPUT_FILE" value="&quot;Example_Timer.out&quot;" valueType="string"/>
<option id="c2" superClass="${P}.linkerID.MAP_FILE" value="&quot;Example_Timer.map&quot;" valueType="string"/>
<option id="d" superClass="${P}.linkerID.LIBRARY" valueType="libs"><listOptionValue builtIn="false" value="&quot;rts2800_fpu32.lib&quot;"/></option>
<option id="e" superClass="${P}.linkerID.SEARCH_PATH" valueType="libPaths"><listOptionValue builtIn="false" value="&quot;\${CG_TOOL_ROOT}/lib&quot;"/></option>
<option id="f2" superClass="${P}.linkerID.ENTRY_POINT" value="code_start" valueType="string"/>
</tool>
<tool id="h" superClass="${P}.hex"/>
</toolChain></folderInfo>
<sourceEntries><entry excluding="old_main.c" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name=""/></sourceEntries>
</configuration></storageModule></cconfiguration></storageModule></cproject>`;

const project = `<?xml version="1.0" encoding="UTF-8"?>
<projectDescription><name>Example_Timer</name>
<linkedResources>
<link><name>RAM_lnk.cmd</name><type>1</type><locationURI>INSTALLROOT_DEV/common/cmd/RAM_lnk.cmd</locationURI></link>
<link><name>DEV_CodeStart.asm</name><type>1</type><locationURI>INSTALLROOT_DEV/common/source/DEV_CodeStart.asm</locationURI></link>
<link><name>DEV_SysCtrl.c</name><type>1</type><locationURI>PARENT-3-PROJECT_LOC/common/source/DEV_SysCtrl.c</locationURI></link>
</linkedResources>
<variableList><variable><name>INSTALLROOT_DEV</name><value>$%7BPARENT-3-PROJECT_LOC%7D</value></variable></variableList>
</projectDescription>`;

const dir = '/ws/C2000Ware/device_support/dev/examples/c28/timer';
const cgt = '/opt/ti/ti-cgt-c2000_22.6.1.LTS';

test('the configuration and its options', () => {
  assert.deepEqual(ccsConfigNames(cproject), ['Debug']);
  const settings = parseCcsBuildSettings(cproject)!;
  assert.equal(settings.config, 'Debug');
  assert.equal(settings.toolchain, 'C2000');
  assert.equal(settings.compilerVersion, '22.6.0.LTS');
  assert.deepEqual(settings.excluded, ['old_main.c']);
  assert.deepEqual(settings.options.find(o => o.key === 'INCLUDE_PATH')!.list, ['${CG_TOOL_ROOT}/include', '${INSTALLROOT_DEV}/headers/include']);
});

test('path variables: PARENT-n-PROJECT_LOC, .project variables, CG_TOOL_ROOT', () => {
  const vars = { INSTALLROOT_DEV: '$%7BPARENT-3-PROJECT_LOC%7D' };
  assert.equal(expandCcsPath('${INSTALLROOT_DEV}/headers/include', dir, vars), '/ws/C2000Ware/device_support/dev/headers/include');
  assert.equal(expandCcsPath('INSTALLROOT_DEV/common/cmd/RAM_lnk.cmd', dir, vars), '/ws/C2000Ware/device_support/dev/common/cmd/RAM_lnk.cmd');
  assert.equal(expandCcsPath('${CG_TOOL_ROOT}/lib', dir, vars, { CG_TOOL_ROOT: cgt }), `${cgt}/lib`);
  assert.equal(expandCcsPath('${UNKNOWN_DIR}/x', dir, vars), '${UNKNOWN_DIR}/x');
});

test('compile and link commands like CCS: flags, sources, linked files, command files, libraries', () => {
  const plan = planCcsBuild({ projectDir: dir, projectXml: project, cprojectXml: cproject, cgtRoot: cgt,
    files: ['Example_Timer.c', 'old_main.c', 'Debug/stale.obj', '.settings/x.c', 'notes.txt'] });
  assert.ok(plan.ok, plan.error);
  assert.equal(plan.outFile, `${dir}/Debug/Example_Timer.out`);
  assert.deepEqual(plan.compile.map(s => s.label), ['compile Example_Timer.c', 'compile DEV_CodeStart.asm', 'compile DEV_SysCtrl.c']);
  const compile = plan.compile[0].args;
  assert.equal(compile[0], `${cgt}/bin/cl2000`);
  for (const flag of ['-ml', '-mt', '-v28', '--float_support=fpu32', '-g', `--include_path=${cgt}/include`,
    '--include_path=/ws/C2000Ware/device_support/dev/headers/include', '--define=_DEBUG', '--diag_suppress=10063', `--obj_directory=${dir}/Debug`]) {
    assert.ok(compile.includes(flag), flag);
  }
  const link = plan.link!.args;
  for (const flag of ['-z', '-mt', '--stack_size=0x200', `--map_file=${dir}/Debug/Example_Timer.map`, `-i${cgt}/lib`, '--entry_point=code_start',
    '--rom_model', '-o', '/ws/C2000Ware/device_support/dev/common/cmd/RAM_lnk.cmd', '-lrts2800_fpu32.lib', `${dir}/Debug/DEV_SysCtrl.obj`]) {
    assert.ok(link.includes(flag), flag);
  }
  assert.ok(!link.some(a => a.startsWith('--define')), 'no defines at link time');
  assert.match(plan.warnings.join('\n'), /SOMETHING_NEW/);
});

test('no compiler, or a toolchain this build does not cover: a reason, not a command', () => {
  const none = planCcsBuild({ projectDir: dir, projectXml: project, cprojectXml: cproject, cgtRoot: '', files: [] });
  assert.equal(none.ok, false);
  assert.match(none.error!, /no TI C2000 compiler found \(the project uses 22\.6\.0\.LTS\)/);
  const arm = planCcsBuild({ projectDir: dir, projectXml: project, cprojectXml: cproject.replaceAll('C2000_22.6', 'TMS470_20.2'), cgtRoot: cgt, files: [] });
  assert.match(arm.error!, /TMS470 compiler is not supported by this build yet/);
});
