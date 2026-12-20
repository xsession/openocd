// The generated VS Code files build the project before every debug session (shared/buildTask.ts): the launch's
// preLaunchTask is the build, or a "Before debug" sequence of the build and the image preparation.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { beforeDebugLabel, buildTask, buildTaskLabel, debugPreparation, mplabxProjectFromImage, type BuildInvocation } from '../shared/buildTask';
import { buildFileSet, hexTaskLabel, type VscodeSetupOptions, type VscodeTargetSpec } from '../shared/vscodeSetup';
import { DEBUG_TOOLS, deviceProfile } from '../shared/microchip';
import { ccsDebugPreparation, ccsFlashTask, ccsGdbElfTaskLabel, ccsLaunchConfigurations, type CcsSetupOptions, type CcsTargetSpec } from '../shared/ccsSetup';
import { stm32DebugPreparation, stm32FlashTask, stm32LaunchConfigurations, type Stm32SetupOptions, type Stm32TargetSpec } from '../shared/stm32Setup';
import { buildProject } from '../server/buildCli';

const RUN: BuildInvocation = { command: '/opt/studio/node', args: ['/opt/studio/build.mjs'] };
type Task = { label: string; command?: string; args?: string[]; dependsOn?: string[]; dependsOrder?: string };

test('build task runs the studio build CLI for the project and configuration', () => {
  const task = buildTask({ name: 'motor', kind: 'stm32', projectDir: 'C:\\work\\motor', config: 'Debug' }, RUN) as Task & { group: string };
  assert.equal(task.label, buildTaskLabel('motor'));
  assert.equal(task.command, '/opt/studio/node');
  assert.deepEqual(task.args, ['/opt/studio/build.mjs', 'stm32', 'C:/work/motor', '--config', 'Debug']);
  assert.equal(task.group, 'build');
});

test('debug preparation: build alone, build then steps, or the steps without a build', () => {
  const target = { name: 'a', kind: 'ccs' as const, projectDir: '/p' };
  assert.deepEqual(debugPreparation(target, RUN, []).preLaunchTask, 'Build: a');
  const chained = debugPreparation(target, RUN, ['GDB ELF: a']);
  assert.equal(chained.preLaunchTask, beforeDebugLabel('a'));
  const sequence = chained.tasks[1] as Task;
  assert.deepEqual(sequence.dependsOn, ['Build: a', 'GDB ELF: a']);
  assert.equal(sequence.dependsOrder, 'sequence');
  assert.deepEqual(debugPreparation(target, undefined, ['GDB ELF: a']), { preLaunchTask: 'GDB ELF: a', tasks: [] });
  assert.deepEqual(debugPreparation(undefined, RUN, []), { tasks: [] });
});

test('MPLAB X output path gives the project folder and configuration', () => {
  assert.deepEqual(mplabxProjectFromImage('/w/motor.X/dist/default/debug/motor.X.debug.elf'), { projectDir: '/w/motor.X', config: 'default' });
  assert.deepEqual(mplabxProjectFromImage('C:\\w\\m.X\\dist\\XC16_dsPIC\\production\\m.X.production.hex'), { projectDir: 'C:\\w\\m.X', config: 'XC16_dsPIC' });
  assert.equal(mplabxProjectFromImage('/w/out/app.elf'), undefined);
});

test('MPLAB X launch builds, then makes the HEX it programs', () => {
  const target: VscodeTargetSpec = {
    name: 'motor', slug: 'motor', device: 'dsPIC30F5011',
    elfRel: '${workspaceFolder}/motor.X/dist/default/debug/motor.X.debug.elf',
    hexRel: '${workspaceFolder}/motor.X/dist/default/debug/motor.X.debug.hex',
    build: { name: 'motor', kind: 'mplabx', projectDir: '/w/motor.X', config: 'default' }
  };
  const options: VscodeSetupOptions = {
    build: RUN, tool: DEBUG_TOOLS.pk4, profile: deviceProfile('dsPIC30F5011')!, gdbBinDir: '/gdb', bin2hexPath: '/xc16/bin/xc16-bin2hex',
    openocdPath: '/openocd', scriptRoot: '/scripts', scriptsPath: '', debugExecPath: '', svdPath: ''
  };
  const out = buildFileSet({ projectRoot: '/w', targets: [target], options });
  const launch = JSON.parse(out.files.find(f => f.kind === 'launch')!.content).configurations as { request: string; preLaunchTask?: string }[];
  const tasks = JSON.parse(out.files.find(f => f.kind === 'tasks')!.content).tasks as Task[];
  const byLabel = new Map(tasks.map(t => [t.label, t]));
  const managed = launch.find(c => c.request === 'launch')!;
  assert.equal(managed.preLaunchTask, beforeDebugLabel('motor'));
  assert.deepEqual(byLabel.get(beforeDebugLabel('motor'))!.dependsOn, ['Build: motor', hexTaskLabel(target)]);
  assert.deepEqual(byLabel.get('Build: motor')!.args!.slice(1), ['mplabx', '/w/motor.X', '--config', 'default']);
  const flash = tasks.find(t => t.label.startsWith('Flash ') && t.label !== hexTaskLabel(target))!;
  assert.deepEqual(flash.dependsOn, ['Build: motor', hexTaskLabel(target)]);

  // no build command known: the launch keeps its HEX step only
  const plain = buildFileSet({ projectRoot: '/w', targets: [{ ...target, build: undefined }], options: { ...options, build: undefined } });
  const plainLaunch = JSON.parse(plain.files.find(f => f.kind === 'launch')!.content).configurations as { request: string; preLaunchTask?: string }[];
  assert.equal(plainLaunch.find(c => c.request === 'launch')!.preLaunchTask, hexTaskLabel(target));
});

const ccsOptions = (extra: Partial<CcsSetupOptions> = {}): CcsSetupOptions => ({
  openocdPath: '/openocd', scriptRoot: '/scripts', gdbBinDir: '/gdb', gdbExeName: 'arm-none-eabi-gdb', svdPath: '', build: RUN, ...extra
});

test('CCS Cortex-M launch builds first and loads the new image', () => {
  const target: CcsTargetSpec = {
    name: 'blinky', slug: 'blinky', device: 'MSPM0C1103', family: 'arm', interfacePath: 'interface/xds110.cfg', targetPath: 'target/ti/mspm0.cfg',
    elfRel: '${workspaceFolder}/Debug/blinky.out', hexRel: '${workspaceFolder}/Debug/blinky.out',
    build: { name: 'blinky', kind: 'ccs', projectDir: '/w/blinky', config: 'Debug' }
  };
  const [launch, attach] = ccsLaunchConfigurations(target, ccsOptions(), '/w/.vscode/openocd/blinky-target.cfg') as Record<string, unknown>[];
  assert.equal(launch.preLaunchTask, 'Build: blinky');
  assert.ok((launch.overrideLaunchCommands as string[]).includes('load'));
  assert.equal(attach.preLaunchTask, undefined);
  assert.deepEqual((ccsFlashTask(target, ccsOptions(), 'x.cfg') as Task).dependsOn, ['Build: blinky']);
  assert.equal(ccsDebugPreparation(target, ccsOptions()).tasks.length, 1);
});

test('CCS C2000 launch builds, then converts the COFF image for GDB; attach converts only', () => {
  const target: CcsTargetSpec = {
    name: 'f28', slug: 'f28', device: 'TMS320F28069', family: 'c2000', interfacePath: 'interface/xds100v2.cfg', targetPath: 'target/ti/f28069.cfg',
    elfRel: '${workspaceFolder}/Debug/f28.out', hexRel: '${workspaceFolder}/Debug/f28.hex',
    build: { name: 'f28', kind: 'ccs', projectDir: '/w/f28', config: 'Debug' }
  };
  const options = ccsOptions({ gdbExeName: 'c28x-elf-gdb', hex2000Path: '/cgt/bin/hex2000', gdbElf: { elfRel: '${workspaceFolder}/Debug/f28.gdb.elf', python: 'python3', script: 'conv.py', ofd2000: 'ofd2000', nm2000: 'nm2000' } });
  const [launch, attach] = ccsLaunchConfigurations(target, options, 'x.cfg') as Record<string, unknown>[];
  assert.equal(launch.preLaunchTask, beforeDebugLabel('f28'));
  assert.equal(attach.preLaunchTask, ccsGdbElfTaskLabel(target));
  const sequence = ccsDebugPreparation(target, options).tasks[1] as Task;
  assert.deepEqual(sequence.dependsOn, ['Build: f28', ccsGdbElfTaskLabel(target)]);
  assert.deepEqual((ccsFlashTask(target, options, 'x.cfg') as Task).dependsOn, ['Build: f28', 'Flash HEX: f28']);
});

test('STM32 launch builds first; the attach variants do not', () => {
  const target: Stm32TargetSpec = {
    name: 'nucleo', slug: 'nucleo', device: 'STM32L476RG', targetPath: 'target/stm32l4x.cfg',
    elfRel: '${workspaceFolder}/Debug/nucleo.elf', imageRel: '${workspaceFolder}/Debug/nucleo.elf',
    build: { name: 'nucleo', kind: 'stm32', projectDir: '/w/nucleo', config: 'Debug' }
  };
  const options: Stm32SetupOptions = { openocdPath: '/openocd', scriptRoot: '/scripts', gdbBinDir: '', svdPath: '', build: RUN };
  const [launch, attach, external] = stm32LaunchConfigurations(target, options, 'x.cfg') as Record<string, unknown>[];
  assert.equal(launch.preLaunchTask, 'Build: nucleo');
  assert.equal(attach.preLaunchTask, undefined);
  assert.equal(external.preLaunchTask, undefined);
  assert.deepEqual((stm32FlashTask(target, options, 'x.cfg') as Task).dependsOn, ['Build: nucleo']);
  assert.equal(stm32DebugPreparation(target, { ...options, build: undefined }).preLaunchTask, undefined);
});

test('build CLI falls back to the project makefile when the studio builder cannot build it', async () => {
  const dir = mkdtempSync(path.join(process.env.TEST_TMP || tmpdir(), 'build-cli-'));
  mkdirSync(path.join(dir, 'Debug'));
  // a CCS project with no .cproject: the planner refuses, CCS's generated makefile builds
  writeFileSync(path.join(dir, 'Debug', 'makefile'), 'all:\n\t@echo built > out.txt\n');
  const written: string[] = [];
  let code = await buildProject('ccs', dir, 'Debug', text => { written.push(text); });
  assert.equal(code, 0, written.join(''));
  assert.match(written.join(''), /trying the project's own build files/);

  const empty = mkdtempSync(path.join(process.env.TEST_TMP || tmpdir(), 'build-cli-'));
  code = await buildProject('stm32', empty, 'Debug', () => {});
  assert.equal(code, 1);
});
