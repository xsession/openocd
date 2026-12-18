// Command-line front-end for the MPLAB X importer / VS Code setup generator.
//
//   npm run mplabx -- import <folder>
//   npm run mplabx -- generate <folder> [--tool pk4|icd4] [--project <name>]... [--dry-run] [--live-watch]
//
// `import` scans the folder and prints the discovered projects and artifacts.
// `generate` additionally resolves the OpenOCD/toolchain paths and writes the
// cortex-debug launch.json/tasks.json and the .vscode/openocd/*.cfg files
// (pass --dry-run to only print them).

import path from 'node:path';
import { generateVscodeSetup, importMplabxProject } from './mplabx';
import { expectedArtifactPaths, type MplabxProject } from '../shared/mplabx';
import type { DebugToolId } from '../shared/microchip';
import type { VscodeGenerateRequest } from '../shared/vscodeSetup';

function usage(): never {
  console.error(`usage:
  mplabxCli import <folder>
  mplabxCli generate <folder> [options]

options:
  --tool pk4|icd4     debug probe (default pk4)
  --project <name>    only generate for the named MPLAB X project (repeatable)
  --dry-run           print the files without writing them
  --live-watch        enable cortex-debug liveWatch in launch.json
  --renode            also generate embeddyn Renode sessions (.resc + attach + Renode task)
  --vdd <volts|external>   MCHP_RI4_VDD override
  --vpp <volts|vdd>       MCHP_RI4_VPP override
`);
  process.exit(2);
}

function printImport(root: string, projects: MplabxProject[], warnings: string[]): void {
  console.log(`root: ${root}`);
  if (projects.length === 0) console.log('  (no MPLAB X .X projects found)');
  for (const project of projects) {
    console.log(`\nproject: ${project.name}`);
    console.log(`  dir:      ${project.dir}`);
    console.log(`  device:   ${project.device ?? '(unknown)'}`);
    for (const conf of project.configurations) {
      console.log(`  config:   ${conf.name}${conf.targetDevice ? ` -> ${conf.targetDevice}` : ''}${conf.devicePack ? ` (${conf.devicePack})` : ''}`);
    }
    console.log(`  debug elf: ${project.debugElf ?? '(none)'}`);
    console.log(`  program hex: ${project.programHex ?? '(none)'}`);
    if (project.artifacts.length > (project.debugElf || project.programHex ? 2 : 0)) {
      console.log(`  artifacts: ${project.artifacts.length} files under dist/`);
    }
    if (project.hasDebugImage === false) console.log('  note:     no debug image type detected in Makefile-default.mk');
    if (project.reservesDebugRam === false) console.log('  note:     debug RAM (__ICD2RAM/__MPLAB_DEBUG) is not reserved by the link flags');
    for (const warning of project.warnings) console.log(`  warn:     ${warning}`);
  }
  for (const warning of warnings) console.log(`warn: ${warning}`);
}

async function main(): Promise<void> {
  const [command, folder, ...rest] = process.argv.slice(2);
  if (!command || !folder) usage();
  const root = path.resolve(folder);

  if (command === 'import') {
    const result = await importMplabxProject(root);
    printImport(result.root, result.projects, result.warnings);
    return;
  }

  if (command !== 'generate') usage();

  const options = {
    tool: 'pk4' as DebugToolId,
    only: [] as string[],
    dryRun: false,
    liveWatch: false,
    renode: false,
    vdd: undefined as string | undefined,
    vpp: undefined as string | undefined
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--tool') options.tool = rest[++i] as DebugToolId;
    else if (arg === '--project') options.only.push(rest[++i]);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--live-watch') options.liveWatch = true;
    else if (arg === '--renode') options.renode = true;
    else if (arg === '--vdd') options.vdd = rest[++i];
    else if (arg === '--vpp') options.vpp = rest[++i];
    else usage();
  }
  if (!['pk4', 'icd4'].includes(options.tool)) usage();

  const result = await importMplabxProject(root);
  printImport(result.root, result.projects, result.warnings);

  const selected = options.only.length
    ? result.projects.filter(p => options.only.includes(p.name))
    : result.projects;
  if (selected.length === 0) {
    console.error('no matching projects to generate for');
    process.exit(1);
  }

  const targets = selected.map(project => {
    const conf = project.configurations[0]?.name ?? 'default';
    const expected = expectedArtifactPaths(path.basename(project.dir), conf);
    return {
      name: project.name,
      device: project.device ?? '',
      elfPath: project.debugElf,
      hexPath: project.programHex,
      expectedElfPath: project.debugElf ? undefined : path.join(project.dir, expected.elf),
      expectedHexPath: project.programHex ? undefined : path.join(project.dir, expected.hex)
    };
  }).filter(t => t.device);

  if (targets.length === 0) {
    console.error('no project with a known targetDevice; nothing to generate');
    process.exit(1);
  }

  const request: VscodeGenerateRequest = {
    projectRoot: result.root,
    targets,
    tool: options.tool,
    write: !options.dryRun,
    liveWatch: options.liveWatch,
    renode: options.renode,
    vdd: options.vdd,
    vpp: options.vpp
  };

  const report = await generateVscodeSetup(request);
  console.log('\nresolved:');
  for (const [key, value] of Object.entries(report.resolved)) console.log(`  ${key}: ${value}`);
  for (const [device, info] of Object.entries(report.devices)) {
    console.log(`  device ${device}: scripts=${info.scriptsPath ?? '-'} de=${info.debugExecPath ?? '-'} svd=${info.svdPath ?? '-'}`);
  }
  console.log('\nfiles:');
  for (const file of report.files) {
    console.log(`  [${file.action}] ${file.path} (${file.bytes} bytes)`);
    if (options.dryRun && file.content) console.log(file.content.split('\n').map(line => `    ${line}`).join('\n'));
  }
  for (const warning of report.warnings) console.log(`warn: ${warning}`);
  if (options.dryRun) console.log('\n(dry run — nothing was written; drop --dry-run to apply)');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
