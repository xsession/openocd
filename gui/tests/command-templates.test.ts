// The ready-made commands parse in this OpenOCD: checked against the usage lines of its own source.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandGroups } from '../src/data/commandLibrary';

const gui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (file: string) => readFileSync(path.join(gui, '..', 'src', 'target', file), 'utf8');

test('profile takes seconds and a file, not addresses', () => {
  assert.match(source('target.c'), /\.name = "profile",[\s\S]{0,120}\.usage = "seconds filename \[start end\]"/);
  const profile = commandGroups.flatMap(group => group.templates).find(template => template.command.startsWith('profile'))!;
  assert.match(profile.command, /^profile \d{1,3} \S+( 0x[0-9a-f]+ 0x[0-9a-f]+)?$/i);
});

test('tpiu config: internal names an output, both name the trace clock', () => {
  const page = readFileSync(path.join(gui, 'src', 'components', 'RttTracePage.tsx'), 'utf8');
  const commands = [...page.matchAll(/'(tpiu config [^']+)'/g)].map(match => match[1]);
  assert.equal(commands.length, 3);
  for (const command of commands) assert.match(command, /^tpiu config (internal (-|:\d+|\S+\.\w+)|external) (uart|manchester) (on|off) \d+( \d+)?$/);
});
