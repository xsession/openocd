import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outdir = path.join(root, 'dist-electron');

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  minify: false,
  logLevel: 'info'
};

await build({
  ...shared,
  entryPoints: [path.join(root, 'electron/main.ts')],
  outfile: path.join(outdir, 'main.cjs'),
  format: 'cjs',
  external: ['electron']
});

await build({
  ...shared,
  entryPoints: [path.join(root, 'server/index.ts')],
  outfile: path.join(outdir, 'server.mjs'),
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
  }
});

// the build the generated VS Code "Build: <project>" task runs before a debug session (server/buildInvocation.ts)
await build({
  ...shared,
  entryPoints: [path.join(root, 'server/buildCli.ts')],
  outfile: path.join(outdir, 'build.mjs'),
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
  }
});

// the pin configurator bridge runs as a Python script next to server.mjs (server/pinconfig.ts)
await copyFile(path.join(root, 'server', 'pinconfig_bridge.py'), path.join(outdir, 'pinconfig_bridge.py'));
