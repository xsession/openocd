// The load line of a generated .resc keeps Renode's '@' file prefix (without it the monitor cannot parse the path).
//   npx tsx --test tests/renode-load.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renodeLoadCommands, type RenodeSessionSpec } from '../shared/renodeSetup';

const spec = (loader?: string) => ({ elfAbs: 'C:\\work\\Debug\\app.out', profile: loader ? { image: { loader } } : {} }) as unknown as RenodeSessionSpec;

test('profile loader templates and the LoadELF fallback load @<path>', () => {
  assert.deepEqual(renodeLoadCommands(spec('cpu LoadTIProgram @{elf}')), ['cpu LoadTIProgram @C:/work/Debug/app.out']);
  assert.deepEqual(renodeLoadCommands(spec('c28 LoadTIProgram @{elf} false; cla LoadTIProgram @{image}')),
    ['c28 LoadTIProgram @C:/work/Debug/app.out false', 'cla LoadTIProgram @C:/work/Debug/app.out']);
  assert.deepEqual(renodeLoadCommands(spec()), ['sysbus LoadELF @C:/work/Debug/app.out']);
});

test('the C2000 debugger copy (<image>.gdb.elf) is not taken for a build output', async () => {
  const { artifactKind } = await import('../shared/ccs');
  assert.equal(artifactKind('Example.gdb.elf'), undefined);
  assert.equal(artifactKind('Example.out'), 'out');
});
