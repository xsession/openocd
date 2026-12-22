// "Open in VS Code": version comparison, extension states, and the check -> install -> open flow against a fake
// `code` (OPENOCD_STUDIO_CODE) with a throwaway --extensions-dir/--user-data-dir. Never touches a real profile.
//   npm test   (tsx --test tests/*.test.ts)
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  FORK_EXTENSIONS,
  classifyExtension,
  compareVersions,
  parseListExtensions,
  parseVsixFileName,
  vsixFileName
} from '../shared/vscodeExtensions';
import { extensionsDir, gitHead, openInVscode, splitArgs, vscodeArgs, vscodeStatus, installExtensions } from '../server/vscodeExtensions';

test('versions compare numerically, pre-releases below the release', () => {
  assert.ok(compareVersions('1.13.0-pre11', '1.13.0-pre9') > 0);
  assert.ok(compareVersions('1.13.0-pre11', '1.13.0') < 0);
  assert.ok(compareVersions('1.6.5', '1.6.1') > 0);
  assert.ok(compareVersions('0.0.29', '0.0.3') > 0);
  assert.equal(compareVersions('1.2.0', '1.2'), 0);
  assert.equal(compareVersions('v2.0.0', '2.0.0'), 0);
});

test('list output, vsix names and extension states', () => {
  assert.deepEqual(parseListExtensions('marus25.cortex-debug@1.13.0-pre11\nxsession.memory-view@0.0.29\n\nnoise'), [
    { id: 'marus25.cortex-debug', version: '1.13.0-pre11' },
    { id: 'xsession.memory-view', version: '0.0.29' }
  ]);
  const name = vsixFileName('xsession.cortex-debug', '1.13.0-pre11', '0123456789abcdef');
  assert.equal(name, 'xsession.cortex-debug-1.13.0-pre11-0123456.vsix');
  assert.deepEqual(parseVsixFileName(name), { id: 'xsession.cortex-debug', name: 'cortex-debug', version: '1.13.0-pre11', commit: '0123456' });
  assert.deepEqual(parseVsixFileName('rtos-views-0.0.18.vsix'), { name: 'rtos-views', version: '0.0.18' });
  const build = { file: 'x.vsix', version: '1.13.0-pre11', commit: 'aaaaaaa', mtimeMs: 0 };
  assert.equal(classifyExtension({ id: 'a.b', build }).state, 'missing');
  assert.equal(classifyExtension({ id: 'a.b', build, installed: { id: 'a.b', version: '1.13.0-pre10' } }).state, 'older');
  assert.equal(classifyExtension({ id: 'a.b', build, installed: { id: 'a.b', version: '1.13.0-pre11', commit: 'bbbbbbb' } }).state, 'other-build');
  assert.equal(classifyExtension({ id: 'a.b', build, installed: { id: 'a.b', version: '1.13.0-pre11', commit: 'aaaaaaa' } }).state, 'same');
  assert.equal(classifyExtension({ id: 'a.b', build, installed: { id: 'a.b', version: '1.13.1' } }).state, 'newer-installed');
  assert.equal(classifyExtension({ id: 'a.b', sourceVersion: '0.0.18', installed: { id: 'a.b', version: '0.0.17' } }).state, 'older');
  assert.equal(classifyExtension({ id: 'a.b', installed: { id: 'a.b', version: '1.0.0' } }).state, 'no-local-build');
  assert.deepEqual(FORK_EXTENSIONS.map(e => e.id), ['xsession.debug-tracker-vscode', 'xsession.memory-view', 'xsession.rtos-views', 'xsession.peripheral-viewer', 'xsession.cortex-debug']);
});

test('the isolation arguments come from the environment', () => {
  assert.deepEqual(splitArgs('--user-data-dir "/a b/u" --extensions-dir=/e'), ['--user-data-dir', '/a b/u', '--extensions-dir=/e']);
  const saved = { ...process.env };
  try {
    process.env.OPENOCD_STUDIO_VSCODE_ARGS = '--disable-gpu';
    process.env.OPENOCD_STUDIO_VSCODE_USER_DATA_DIR = '/tmp/u';
    process.env.OPENOCD_STUDIO_VSCODE_EXTENSIONS_DIR = '/tmp/e';
    const args = vscodeArgs();
    assert.deepEqual(args, ['--disable-gpu', '--user-data-dir', '/tmp/u', '--extensions-dir', '/tmp/e']);
    assert.equal(extensionsDir('/usr/bin/code', args), path.resolve('/tmp/e'));
  } finally {
    for (const key of ['OPENOCD_STUDIO_VSCODE_ARGS', 'OPENOCD_STUDIO_VSCODE_USER_DATA_DIR', 'OPENOCD_STUDIO_VSCODE_EXTENSIONS_DIR']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});

test('the HEAD commit is read from a submodule pointer and packed refs, without git', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ocd-git-'));
  try {
    const gitDir = path.join(root, 'modules', 'ext');
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(path.join(gitDir, 'packed-refs'), `# pack-refs\n${'c'.repeat(40)} refs/heads/main\n`);
    mkdirSync(path.join(root, 'ext'));
    writeFileSync(path.join(root, 'ext', '.git'), 'gitdir: ../modules/ext\n');
    assert.equal(gitHead(path.join(root, 'ext')), 'c'.repeat(40));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** A stand-in for `code`: --list-extensions/--version/--install-extension and "open a folder", all in the sandbox.
 *  Windows cannot execute a shebang script and run() only shells out .cmd/.bat, so there the stand-in is a
 *  .cmd wrapper around the same implementation. */
function fakeCode(root: string): string {
  const impl = path.join(root, 'code-impl.js');
  writeFileSync(impl, `const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const dirAt = args.indexOf('--extensions-dir');
const extDir = dirAt >= 0 ? args[dirAt + 1] : null;
if (!extDir || args.indexOf('--user-data-dir') < 0) { console.error('refusing: not an isolated profile'); process.exit(3); }
fs.mkdirSync(extDir, { recursive: true });
fs.appendFileSync(path.join(${JSON.stringify(root)}, 'calls.log'), JSON.stringify(args) + '\\n');
if (args.includes('--version')) { console.log('1.99.0-fake'); process.exit(0); }
if (args.includes('--list-extensions')) {
  for (const d of fs.readdirSync(extDir)) {
    try { const p = JSON.parse(fs.readFileSync(path.join(extDir, d, 'package.json'), 'utf8')); console.log(p.publisher + '.' + p.name + '@' + p.version); } catch {}
  }
  process.exit(0);
}
const inst = args.indexOf('--install-extension');
if (inst >= 0) {
  const p = JSON.parse(fs.readFileSync(args[inst + 1], 'utf8'));
  for (const d of fs.readdirSync(extDir)) if (d.startsWith(p.publisher + '.' + p.name + '-')) fs.rmSync(path.join(extDir, d), { recursive: true });
  const dest = path.join(extDir, p.publisher + '.' + p.name + '-' + p.version);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify(p));
  console.log("Extension '" + path.basename(args[inst + 1]) + "' was successfully installed.");
  process.exit(0);
}
fs.writeFileSync(path.join(${JSON.stringify(root)}, 'opened.txt'), args[args.length - 1]);
`);
  if (process.platform === 'win32') {
    const script = path.join(root, 'code.cmd');
    writeFileSync(script, `@ECHO OFF\r\n"${process.execPath}" "${impl}" %*\r\n`);
    return script;
  }
  const script = path.join(root, 'code');
  writeFileSync(script, `#!${process.execPath}\nrequire(${JSON.stringify(impl)});\n`);
  chmodSync(script, 0o755);
  return script;
}

const VERSIONS: Record<string, string> = {
  'debug-tracker-vscode': '0.0.15', memview: '0.0.29', 'rtos-views': '0.0.18', 'peripheral-viewer': '1.6.1', 'cortex-debug': '1.13.0-pre11'
};

function sandbox(withBuilds: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'ocd-vscode-'));
  const src = path.join(root, 'src');
  const vsix = path.join(root, 'vsix');
  const ext = path.join(root, 'ext');
  mkdirSync(vsix, { recursive: true });
  for (const fork of FORK_EXTENSIONS) {
    const [publisher, name] = fork.id.split('.');
    const pkg = { publisher, name, version: VERSIONS[fork.folder], extensionDependencies: fork.folder === 'cortex-debug' ? FORK_EXTENSIONS.slice(0, 4).map(f => f.id) : [] };
    mkdirSync(path.join(src, fork.folder), { recursive: true });
    writeFileSync(path.join(src, fork.folder, 'package.json'), JSON.stringify(pkg));
    if (withBuilds.includes(fork.folder)) {
      const file = path.join(vsix, vsixFileName(fork.id, pkg.version, 'abcdef1234'));
      writeFileSync(file, JSON.stringify(pkg));          // the fake `code` reads the "vsix" as JSON
      writeFileSync(`${file}.json`, JSON.stringify({ id: fork.id, version: pkg.version, commit: 'abcdef1234' }));
    }
  }
  // An upstream cortex-debug and an older fork dependency are already installed in the throwaway profile.
  for (const [dir, pkg] of [
    ['marus25.cortex-debug-1.13.0-pre11', { publisher: 'marus25', name: 'cortex-debug', version: '1.13.0-pre11' }],
    ['xsession.memory-view-0.0.28', { publisher: 'xsession', name: 'memory-view', version: '0.0.28' }]
  ] as const) {
    mkdirSync(path.join(ext, dir), { recursive: true });
    writeFileSync(path.join(ext, dir, 'package.json'), JSON.stringify(pkg));
  }
  const project = path.join(root, 'project');
  mkdirSync(project);
  const env: Record<string, string> = {
    OPENOCD_STUDIO_CODE: fakeCode(root),
    OPENOCD_STUDIO_VSCODE_ARGS: `--user-data-dir ${path.join(root, 'user')} --extensions-dir ${ext}`,
    OPENOCD_STUDIO_VSIX_DIR: vsix,
    OPENOCD_STUDIO_EXTENSIONS_SRC: src,
    OPENOCD_STUDIO_VSCE: path.join(root, 'no-vsce')
  };
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value; }
  return {
    root, ext, project,
    done() {
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('readiness: missing, older, upstream-only; only the xsession fork counts as installed', async () => {
  const box = sandbox(FORK_EXTENSIONS.map(f => f.folder));
  try {
    const status = await vscodeStatus();
    assert.ok(status.isolated);
    assert.equal(status.extensionsDir, box.ext);
    assert.equal(status.codeVersion, '1.99.0-fake');
    const state = Object.fromEntries(status.extensions.map(e => [e.id, e.state]));
    assert.deepEqual(state, {
      'xsession.debug-tracker-vscode': 'missing',
      'xsession.memory-view': 'older',
      'xsession.rtos-views': 'missing',
      'xsession.peripheral-viewer': 'missing',
      'xsession.cortex-debug': 'missing'
    });
    const cortex = status.extensions.find(e => e.id === 'xsession.cortex-debug')!;
    assert.deepEqual(cortex.upstreamInstalled.map(u => u.id), ['marus25.cortex-debug'], 'upstream is reported, not taken for ours');
    assert.ok(status.needsInstall && status.canInstall && !status.ready);
  } finally { box.done(); }
});

test('Open in VS Code installs all five in dependency order, logs old -> new, re-checks, then opens', async () => {
  const box = sandbox(FORK_EXTENSIONS.map(f => f.folder));
  try {
    const lines: string[] = [];
    const result = await openInVscode(box.project, { autoInstall: true }, line => lines.push(line));
    assert.deepEqual(result.installed.map(i => i.id), FORK_EXTENSIONS.map(f => f.id));
    assert.deepEqual(result.installed.find(i => i.id === 'xsession.memory-view'), { id: 'xsession.memory-view', from: '0.0.28', to: '0.0.29 (abcdef1)' });
    assert.ok(lines.some(l => /xsession\.memory-view: installing 0\.0\.28 -> 0\.0\.29 \(abcdef1\)/.test(l)));
    assert.ok(lines.some(l => /marus25\.cortex-debug .*upstream.*installing xsession\.cortex-debug alongside/.test(l)));
    assert.ok(result.status.ready, 'the re-check finds all five up to date');
    assert.ok(result.status.extensions.every(e => e.state === 'same' && e.installed?.commit === 'abcdef1234'));
    // Dependency order: every --install-extension call in FORK_EXTENSIONS order, and the folder opened last.
    const calls = readFileSync(path.join(box.root, 'calls.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
    const installs = calls.filter(c => c.includes('--install-extension')).map(c => parseVsixFileName(path.basename(c[c.indexOf('--install-extension') + 1]))?.id);
    assert.deepEqual(installs, FORK_EXTENSIONS.map(f => f.id));
    assert.ok(calls.every(c => c.includes('--extensions-dir') && c.includes('--user-data-dir')), 'every call used the throwaway profile');
    await new Promise(resolve => setTimeout(resolve, 600));        // the detached "window" writes opened.txt
    assert.equal(readFileSync(path.join(box.root, 'opened.txt'), 'utf8'), box.project);
    // The upstream build stays where it was.
    assert.ok(readdirSync(box.ext).includes('marus25.cortex-debug-1.13.0-pre11'));
  } finally { box.done(); }
});

test('with the automatic install off, or nothing to install from, VS Code still opens and the log says why', async () => {
  const off = sandbox(FORK_EXTENSIONS.map(f => f.folder));
  try {
    const lines: string[] = [];
    const result = await openInVscode(off.project, { autoInstall: false }, line => lines.push(line));
    assert.deepEqual(result.installed, []);
    assert.ok(lines.some(l => /automatic install is off/.test(l)));
  } finally { off.done(); }

  const missing = sandbox(['debug-tracker-vscode', 'memview', 'rtos-views', 'peripheral-viewer']);
  try {
    // A source without node_modules is buildable: the build downloads its dependencies (not run here: no network).
    const before = await vscodeStatus();
    assert.deepEqual(before.extensions.find(e => e.id === 'xsession.cortex-debug')!.buildMissing, []);
    // Without the source checkout there is nothing to build from.
    rmSync(path.join(missing.root, 'src', 'cortex-debug'), { recursive: true, force: true });
    const status = await vscodeStatus();
    const cortex = status.extensions.find(e => e.id === 'xsession.cortex-debug')!;
    assert.equal(cortex.build, undefined);
    assert.ok(cortex.buildMissing.some(m => /the source/.test(m)), cortex.buildMissing.join('; '));
    assert.ok(!status.canInstall);
    const lines: string[] = [];
    const installed = await installExtensions(line => lines.push(line));
    assert.equal(installed.length, 4);
    assert.ok(lines.some(l => /xsession\.cortex-debug: cannot build, missing the source/.test(l)), lines.join('\n'));
    assert.ok(lines.some(l => /git submodule update --init/.test(l)), 'the log says how to get the source');
    const result = await openInVscode(missing.project, { autoInstall: true }, () => {});
    assert.ok(result.commandLine.endsWith(missing.project));
    assert.ok(!existsSync(path.join(missing.ext, 'xsession.cortex-debug-1.13.0-pre11')));
  } finally { missing.done(); }
});

test('the forks build on Windows too: no Unix command in what vscode:prepublish runs', t => {
  const externals = path.resolve(import.meta.dirname, '..', '..', 'externals');
  let seen = 0;
  for (const ext of FORK_EXTENSIONS) {
    const file = path.join(externals, ext.folder, 'package.json');
    if (!existsSync(file)) continue;                                   // submodule not checked out
    seen++;
    const scripts = JSON.parse(readFileSync(file, 'utf8')).scripts as Record<string, string>;
    const todo = ['vscode:prepublish'];
    for (const name of todo) {
      for (const step of (scripts[name] ?? '').split('&&').map(part => part.trim())) {
        assert.doesNotMatch(step, /^(cp|mv|rm|mkdir|touch|chmod|ln|cat|sed|export|sh|bash)\b/, `${ext.folder}: ${name}`);
        const next = /^npm run (\S+)/.exec(step)?.[1];
        if (next && !todo.includes(next)) todo.push(next);
      }
    }
  }
  if (!seen) t.skip('no extension sources');
});
