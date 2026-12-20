// The VS Code "Build" task the generated launch.json starts before every debug session, so F5 debugs what is in
// the editor, not the last image someone built. The task runs OpenOCD Studio's own project build
// (server/buildCli.ts: the same builders as the Projects page, with the IDE's makefiles or CMake as fallback).
// Filesystem-free: the server resolves how to start the build command (BuildInvocation).

export type BuildKind = 'mplabx' | 'ccs' | 'stm32';

/** How to start server/buildCli (node + build.mjs beside server.mjs, or tsx in a checkout). */
export interface BuildInvocation {
  command: string;
  args: string[];
  /** Extra environment, e.g. ELECTRON_RUN_AS_NODE when the command is the Electron binary. */
  env?: Record<string, string>;
}

/** What one target's build needs: the project folder and the build configuration. */
export interface BuildTarget {
  name: string;
  kind: BuildKind;
  /** Absolute project folder (the .X folder for MPLAB X), forward slashes or native. */
  projectDir: string;
  config?: string;
}

export const buildTaskLabel = (name: string) => `Build: ${name}`;
export const beforeDebugLabel = (name: string) => `Before debug: ${name}`;

// gcc, xc16-gcc and arm-none-eabi-gcc: file:line:column: error: text
const GCC_MATCHER = {
  owner: 'openocd-studio-build',
  source: 'build',
  fileLocation: ['autoDetect', '${workspaceFolder}'],
  pattern: { regexp: '^(.*?):(\\d+):(\\d+):\\s+(?:fatal\\s+)?(warning|error):\\s+(.*)$', file: 1, line: 2, column: 3, severity: 4, message: 5 }
};
// TI compilers (cl2000, armcl): "file.c", line 12: error #20: identifier "x" is undefined
const TI_MATCHER = {
  owner: 'openocd-studio-build',
  source: 'build',
  fileLocation: ['autoDetect', '${workspaceFolder}'],
  pattern: { regexp: '^"(.*)", line (\\d+):\\s+(?:fatal\\s+)?(warning|error|remark)[^:]*:\\s+(.*)$', file: 1, line: 2, severity: 3, message: 4 }
};

/** The task that builds one target (VS Code's Build command lists it too). */
export function buildTask(target: BuildTarget, invocation: BuildInvocation): object {
  const projectDir = target.projectDir.replace(/\\/g, '/');
  return {
    label: buildTaskLabel(target.name),
    type: 'process',
    command: invocation.command,
    args: [...invocation.args, target.kind, projectDir, ...(target.config ? ['--config', target.config] : [])],
    ...(invocation.env ? { options: { env: invocation.env } } : {}),
    group: 'build',
    presentation: { reveal: 'silent', revealProblems: 'onProblem', panel: 'dedicated', clear: true },
    problemMatcher: target.kind === 'ccs' ? [TI_MATCHER, GCC_MATCHER] : [GCC_MATCHER]
  };
}

/**
 * The task a debug launch starts: the build, then what the image needs before a session (HEX for MPLAB X
 * programming, the GDB ELF of a C2000 COFF image), one after the other.
 */
export function beforeDebugTask(name: string, steps: string[]): object {
  return {
    label: beforeDebugLabel(name),
    dependsOrder: 'sequence',
    dependsOn: steps,
    problemMatcher: []
  };
}

/**
 * The preLaunchTask for a target's launch configurations: the build alone, or a "Before debug" task that runs the
 * build and then `after` (the labels of the existing preparation tasks). Returns the label and the tasks to add.
 */
export function debugPreparation(target: BuildTarget | undefined, invocation: BuildInvocation | undefined, after: string[]):
  { preLaunchTask?: string; tasks: object[] } {
  if (!target || !invocation) {
    return after.length === 1 ? { preLaunchTask: after[0], tasks: [] }
      : after.length ? { preLaunchTask: beforeDebugLabel(target?.name ?? 'image'), tasks: [beforeDebugTask(target?.name ?? 'image', after)] }
        : { tasks: [] };
  }
  const build = buildTask(target, invocation);
  if (!after.length) return { preLaunchTask: buildTaskLabel(target.name), tasks: [build] };
  return { preLaunchTask: beforeDebugLabel(target.name), tasks: [build, beforeDebugTask(target.name, [buildTaskLabel(target.name), ...after])] };
}

/** MPLAB X writes its debug image to <project>.X/dist/<conf>/debug/: the project folder and configuration from it. */
export function mplabxProjectFromImage(image: string | undefined): { projectDir: string; config: string } | undefined {
  const found = /^(.*\.X)[\\/]dist[\\/]([^\\/]+)[\\/](?:debug|production)[\\/]/i.exec(image ?? '');
  return found ? { projectDir: found[1], config: found[2] } : undefined;
}
