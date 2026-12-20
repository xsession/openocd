// Builds one project from the command line: what the generated VS Code "Build: <project>" task runs before a debug
// session (shared/buildTask.ts). Bundled as dist-electron/build.mjs.
//
//   node build.mjs <mplabx|ccs|stm32> <project folder> [--config <name>]
//   npm run build-project -- stm32 ../my-board/Core --config Debug
//
// Tries OpenOCD Studio's own builder first (the one the Projects page uses), then what the IDE left behind:
//   ccs     its generated <config>/makefile (gmake from CCS when CCS_ROOT/CCS_UTILS is set, else make)
//   stm32   CMake (CMakePresets.json, else a build/<config> tree), CubeIDE's <config>/makefile, a Makefile
//   mplabx  MPLAB X's own Makefile (make CONF=<conf> build; needs its generated nbproject/Makefile-*.mk)
// Exit code 0 when the image was built.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { buildCcsProject } from './ccsBuild';
import { buildMplabxProject } from './mplabxBuild';
import { buildStm32Project } from './stm32Build';

type Kind = 'mplabx' | 'ccs' | 'stm32';
let say = (text: string) => { process.stdout.write(text); };

function run(command: string, args: string[], cwd: string): Promise<number> {
  say(`> ${[command, ...args].join(' ')}   (in ${cwd})\n`);
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32' });
    child.on('error', error => { say(`${error.message}\n`); resolve(127); });
    child.on('close', code => resolve(code ?? 1));
  });
}

const jobs = () => `-j${Math.max(1, Math.min(8, Number(process.env.BUILD_JOBS) || 4))}`;

function make(): string {
  const utils = process.env.CCS_UTILS || (process.env.CCS_ROOT ? path.join(process.env.CCS_ROOT, 'utils', 'bin') : '');
  const gmake = utils ? path.join(utils, process.platform === 'win32' ? 'gmake.exe' : 'gmake') : '';
  return gmake && existsSync(gmake) ? gmake : 'make';
}

async function cmake(dir: string, config: string): Promise<number | undefined> {
  if (!existsSync(path.join(dir, 'CMakeLists.txt'))) return undefined;
  const presetsFile = path.join(dir, 'CMakePresets.json');
  if (existsSync(presetsFile)) {
    try {
      const presets = JSON.parse(readFileSync(presetsFile, 'utf8')) as { configurePresets?: { name: string }[]; buildPresets?: { name: string; configurePreset?: string }[] };
      const names = (presets.configurePresets ?? []).map(p => p.name);
      const preset = names.find(n => n.toLowerCase() === config.toLowerCase()) ?? names.find(n => /debug/i.test(n)) ?? names[0];
      if (preset) {
        const configured = await run('cmake', ['--preset', preset], dir);
        if (configured) return configured;
        const buildPreset = (presets.buildPresets ?? []).find(p => p.configurePreset === preset || p.name === preset);
        return run('cmake', buildPreset ? ['--build', '--preset', buildPreset.name, jobs()] : ['--build', '--preset', preset, jobs()], dir);
      }
    } catch (error) {
      say(`CMakePresets.json: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  const tree = path.join('build', config);
  if (!existsSync(path.join(dir, tree, 'CMakeCache.txt'))) {
    const configured = await run('cmake', ['-S', '.', '-B', tree, `-DCMAKE_BUILD_TYPE=${config}`], dir);
    if (configured) return configured;
  }
  return run('cmake', ['--build', tree, jobs()], dir);
}

async function fallback(kind: Kind, dir: string, config: string): Promise<number | undefined> {
  if (kind === 'stm32') {
    const viaCmake = await cmake(dir, config);
    if (viaCmake !== undefined) return viaCmake;
    if (existsSync(path.join(dir, config, 'makefile'))) return run(make(), [jobs(), 'all'], path.join(dir, config));
    if (existsSync(path.join(dir, 'Makefile'))) return run(make(), [jobs()], dir);
  }
  if (kind === 'ccs' && existsSync(path.join(dir, config, 'makefile'))) return run(make(), ['-k', jobs(), 'all'], path.join(dir, config));
  if (kind === 'mplabx' && existsSync(path.join(dir, 'Makefile')) && existsSync(path.join(dir, 'nbproject', `Makefile-${config}.mk`))) {
    return run(make(), [`CONF=${config}`, 'build'], dir);
  }
  return undefined;
}

/** Build one project; the log goes to `log` (default stdout). Returns the exit code. */
export async function buildProject(kind: Kind, projectDir: string, config?: string, log?: (text: string) => void): Promise<number> {
  const previous = say;
  if (log) say = log;
  try { return await buildProjectNow(kind, projectDir, config); } finally { say = previous; }
}

async function buildProjectNow(kind: Kind, projectDir: string, config?: string): Promise<number> {
  const dir = path.resolve(projectDir);
  if (!existsSync(dir)) { say(`error: no project folder ${dir}\n`); return 2; }
  const builder = kind === 'stm32' ? buildStm32Project : kind === 'mplabx' ? buildMplabxProject : buildCcsProject;
  const result = await builder(dir, config, say);
  if (result.ok) return 0;
  const conf = result.config || config || 'Debug';
  const why = result.error ?? 'failed';
  // a compile or link error is the answer; a project the builder cannot handle (no compiler, an unknown
  // toolchain, no IDE project file) goes on to the project's own build files
  if (/failed \(exit (?!-1\))-?\d+\)$/.test(why)) {
    say(`build failed: ${why}\n`);
    return 1;
  }
  say(`OpenOCD Studio's builder: ${why}; trying the project's own build files\n`);
  const code = await fallback(kind, dir, conf);
  if (code === undefined) {
    say(`error: nothing to build ${dir} with (no ${kind === 'stm32' ? 'CMakeLists.txt, ' : ''}${conf}/makefile${kind === 'mplabx' ? ' or nbproject/Makefile-' + conf + '.mk' : ''}); ` +
      'build it once in the IDE or set the toolchain path, then try again\n');
    return 1;
  }
  return code;
}

const isMain = process.argv[1] && /buildCli\.[cm]?[jt]s$|build\.mjs$/.test(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const configAt = args.indexOf('--config');
  const config = configAt >= 0 ? args.splice(configAt, 2)[1] : undefined;
  const [kind, projectDir] = args;
  if (!['mplabx', 'ccs', 'stm32'].includes(kind) || !projectDir) {
    say('usage: build.mjs <mplabx|ccs|stm32> <project folder> [--config <name>]\n');
    process.exit(2);
  }
  buildProject(kind as Kind, projectDir, config).then(code => process.exit(code), error => {
    say(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
