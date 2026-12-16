// Command-line front-end for the CCS importer / VS Code setup generator.
//
//   npm run ccs -- import <folder>
//   npm run ccs -- generate <folder> [--project <name>]... [--ccxml <file>] [--build-config <name>] [--dry-run] [--live-watch]
//
// `import` scans the folder for Eclipse-style CCS projects (.cproject/.ccsproject/.ccxml)
// and prints devices, target configs and build artifacts.
// `generate` resolves OpenOCD/toolchain paths and writes the cortex-debug
// launch.json/tasks.json plus .vscode/openocd/*-target.cfg files
// (pass --dry-run to only print them).

import path from 'node:path';
import { generateCcsVscodeSetup, importCcsProject } from './ccs';
import type { CcsProject } from '../shared/ccs';
import type { CcsGenerateRequest } from '../shared/ccsSetup';

function usage(): never {
  console.error(`usage:
  ccsCli import <folder>
  ccsCli generate <folder> [options]

options:
  --project <name>        only generate for the named CCS project (repeatable)
  --ccxml <file>          .ccxml file name to use (applied to every selection)
  --build-config <name>   build configuration name for artifact lookup
  --dry-run               print the files without writing them
  --live-watch            enable cortex-debug liveWatch in launch.json
  --renode                also generate embeddyn Renode sessions (.resc + attach + Renode task)
`);
  process.exit(2);
}

function printImport(root: string, projects: CcsProject[], warnings: string[]): void {
  console.log(`root: ${root}`);
  if (projects.length === 0) console.log('  (no CCS .cproject projects found)');
  for (const project of projects) {
    console.log(`\nproject: ${project.name}`);
    console.log(`  dir:      ${project.dir}`);
    console.log(`  family:   ${project.deviceFamily ?? '(unknown)'}${project.ccsVariant ? ` (${project.ccsVariant})` : ''}`);
    for (const tc of project.targetConfigs) {
      console.log(`  ccxml:    ${tc.file}  device=${tc.device ?? '?'}  conn=${tc.connection ?? '?'}  transport=${tc.transport ?? 'default'}${tc.speedKHz ? `  ${tc.speedKHz}kHz` : ''}`);
    }
    for (const bc of project.buildConfigs) {
      console.log(`  build:    ${bc.name}${bc.device ? ` -> ${bc.device}` : ''}${bc.artifactName ? ` (${bc.artifactName}.${bc.artifactExtension ?? 'out'})` : ''}`);
    }
    console.log(`  openocd:  ${project.family ?? '(unclassified)'}${project.deviceMapping?.notes ? ` — ${project.deviceMapping.notes}` : ''}`);
    console.log(`  debug img: ${project.debugImage ?? '(none)'}`);
    console.log(`  prog img:  ${project.programImage ?? '(none)'}`);
    if (project.artifacts.length > 2) console.log(`  artifacts: ${project.artifacts.length} files`);
    for (const warning of project.warnings) console.log(`  warn:     ${warning}`);
  }
  for (const warning of warnings) console.log(`warn: ${warning}`);
}

async function main(): Promise<void> {
  const [command, folder, ...rest] = process.argv.slice(2);
  if (!command || !folder) usage();
  const root = path.resolve(folder);

  if (command === 'import') {
    const result = await importCcsProject(root);
    printImport(result.root, result.projects, result.warnings);
    return;
  }

  if (command !== 'generate') usage();

  const options = {
    only: [] as string[],
    ccxml: undefined as string | undefined,
    buildConfig: undefined as string | undefined,
    dryRun: false,
    liveWatch: false,
    renode: false
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--project') options.only.push(rest[++i]);
    else if (arg === '--ccxml') options.ccxml = rest[++i];
    else if (arg === '--build-config') options.buildConfig = rest[++i];
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--live-watch') options.liveWatch = true;
    else if (arg === '--renode') options.renode = true;
    else usage();
  }

  const result = await importCcsProject(root);
  printImport(result.root, result.projects, result.warnings);

  const selected = options.only.length
    ? result.projects.filter(p => options.only.includes(p.name))
    : result.projects;
  if (selected.length === 0) {
    console.error('no matching projects to generate for');
    process.exit(1);
  }

  const request: CcsGenerateRequest = {
    projectRoot: result.root,
    selections: selected.map(project => ({
      projectDir: project.dir,
      targetConfig: options.ccxml,
      buildConfig: options.buildConfig
    })),
    write: !options.dryRun,
    liveWatch: options.liveWatch,
    renode: options.renode
  };

  const report = await generateCcsVscodeSetup(request);
  console.log('\nresolved:');
  for (const [key, value] of Object.entries(report.resolved)) console.log(`  ${key}: ${value}`);
  for (const target of report.targets) {
    console.log(`  target ${target.name}: ${target.device ?? '?'} [${target.family}] ${target.interfacePath ?? 'no-interface'} + ${target.targetPath ?? 'no-target'}`);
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
