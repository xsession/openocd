import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { importMplabxProject } from '../server/mplabx';

const CONFIG = `<?xml version="1.0" encoding="UTF-8"?>
<configurationDescriptor version="65">
  <confs><conf name="default" type="2"><toolsSet><targetDevice>dsPIC33FJ128MC802</targetDevice></toolsSet></conf></confs>
</configurationDescriptor>`;

function makeProject(dir: string): void {
  mkdirSync(path.join(dir, 'nbproject'), { recursive: true });
  writeFileSync(path.join(dir, 'nbproject', 'configurations.xml'), CONFIG);
}

test('import finds .X projects in a workspace folder and takes a project folder itself', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ocd-mplabx-'));
  try {
    makeProject(path.join(root, 'ws', 'Blink.X'));
    makeProject(path.join(root, 'Plain')); // a project folder whose name has no .X

    const workspace = await importMplabxProject(path.join(root, 'ws'));
    assert.deepEqual(workspace.projects.map(p => p.device), ['dsPIC33FJ128MC802']);

    const xdir = await importMplabxProject(path.join(root, 'ws', 'Blink.X'));
    assert.equal(xdir.projects.length, 1);
    assert.equal(xdir.projects[0].dir, path.join(root, 'ws', 'Blink.X'));
    assert.ok(!xdir.warnings.some(w => w.includes('no MPLAB X')));

    const plain = await importMplabxProject(path.join(root, 'Plain'));
    assert.equal(plain.projects.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
