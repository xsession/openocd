// The crash page against a small model of the debug port: registers and memory of a halted Cortex-M.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainFault, parseWords, readFault } from '../shared/cortexFault';

const FRAME = [3, 0x20000178, 0, 0x40013000, 0, 0x080003e5, 0x080007e4, 0x61000000];
type Memory = Record<number, number>;
const at = (address: number, words: number[]): Memory => Object.fromEntries(words.map((word, i) => [address + 4 * i, word]));

function target(registers: Record<string, number>, memory: Memory) {
  return async (command: string): Promise<string> => {
    const [name, first, second] = command.split(' ');
    if (name === 'reg') return registers[first] === undefined ? `register ${first} not found` : `${first} (/32): 0x${registers[first].toString(16).padStart(8, '0')}`;
    assert.equal(name, 'mdw');                       // it reads and never writes
    let out = '';
    for (let i = 0; i < Number(second); i += 1) {
      const address = Number(first) + 4 * i;
      if (i % 8 === 0) out += `${i ? '\n' : ''}0x${address.toString(16).padStart(8, '0')}:`;
      out += ` ${(memory[address] ?? 0).toString(16).padStart(8, '0')}`;
    }
    return out;
  };
}
const status = (cfsr: number, hfsr: number, mmfar = 0, bfar = 0) => ({ 0xe000ed00: 0x410fc241, ...at(0xe000ed28, [cfsr, hfsr, 0, mmfar, bfar]) });

test('a bus fault in a thread: cause, address and the saved registers from the process stack', async () => {
  const state = await readFault(target({ xpsr: 0x61000003, lr: 0xfffffffd, msp: 0x20001000, psp: 0x20002000 },
    { ...status(0x8200, 0x40000000, 0, 0x40013000), ...at(0x20002000, FRAME) }));
  assert.equal(state.core, 'Cortex-M4');
  assert.deepEqual([state.frame?.pc, state.frame?.lr, state.frame?.stack], [0x080007e4, 0x080003e5, 'PSP']);
  const report = explainFault(state);
  assert.equal(report.headline, 'Stopped in the HardFault handler');
  assert.deepEqual(report.causes.map(cause => cause.name), ['PRECISERR']);
  assert.match(report.notes.join(' '), /0x40013000.*clock is off/);
  assert.match(report.text, /CFSR=0x00008200 HFSR=0x40000000 BFAR=0x40013000\nPC=0x080007e4 LR=0x080003e5/);
});

test('a handler written in C: EXC_RETURN and the frame are found on the main stack', async () => {
  const state = await readFault(target({ xpsr: 0x61000006, lr: 0x08000201, msp: 0x20000f00, psp: 0 },
    { ...status(0x02000000, 0), ...at(0x20000f00, [7, 8, 0xfffffff9, ...FRAME]) }));
  assert.deepEqual([state.excReturn, state.frame?.address, state.frame?.stack], [0xfffffff9, 0x20000f0c, 'MSP']);
  assert.deepEqual(explainFault(state).causes.map(cause => cause.name), ['DIVBYZERO']);
});

test('a damaged stack gives no made-up address', async () => {
  const state = await readFault(target({ xpsr: 0x61000003, lr: 0xfffffffd, msp: 0x20001000, psp: 0x20002000 }, status(0x1000, 0x40000000)));
  assert.equal(state.frame, null);
  const notes = explainFault(state).notes.join(' ');
  assert.match(notes, /stack that was not valid/); assert.match(notes, /No valid register frame/);
});

test('a Cortex-M0+ has no fault status, and says so', async () => {
  const state = await readFault(target({ xpsr: 0x61000003, lr: 0xfffffff9, msp: 0x20000f00, psp: 0 }, { 0xe000ed00: 0x410cc601, ...at(0x20000f00, FRAME) }));
  const report = explainFault(state);
  assert.equal(state.core, 'Cortex-M0+'); assert.equal(state.frame?.pc, 0x080007e4);
  assert.deepEqual(report.causes, []); assert.match(report.notes[0], /no fault status registers/);
});

test('no fault, no answer, another processor', async () => {
  const running = await readFault(target({ xpsr: 0x61000000, lr: 0x08000201, msp: 0x20001000, psp: 0 }, status(0, 0)));
  assert.equal(explainFault(running).headline, 'No fault: the core is in normal code, no handler');
  await assert.rejects(readFault(async () => 'Error: target not halted'), /Reading 0xe000ed00 failed: Error: target not halted/);
  await assert.rejects(readFault(target({}, { 0xe000ed00: 0 })), /no Cortex-M this page knows/);
});

test('both answer formats of OpenOCD are read', () => {
  assert.deepEqual(parseWords('0x20000000: 00000001 deadbeef \n'), [1, 0xdeadbeef]);
  assert.deepEqual(parseWords('0x1 0xdeadbeef'), [1, 0xdeadbeef]);
  assert.deepEqual(parseWords('Error: something'), []);
});
