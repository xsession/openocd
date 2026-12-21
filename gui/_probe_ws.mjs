import WebSocket from 'ws';
const ws = new WebSocket('ws://127.0.0.1:4599/ws');
const pending = new Map();
let id = 0;
function call(type, extra, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const mid = `${type}-${++id}`;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ type, id: mid, ...extra }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); reject(new Error(`${type} timed out`)); } }, timeout);
  });
}
ws.on('message', raw => {
  const msg = JSON.parse(raw.toString());
  const p = pending.get(msg.id);
  if (p) { pending.delete(msg.id); p.resolve(msg); }
});
ws.on('open', async () => {
  try {
    const imp = await call('importProject', { kind: 'ccs', root: 'C:/Users/livanyi/Desktop/WORK/GIT/mcu_el-28-70-00/app/.project' });
    console.log('IMPORT error:', imp.error ?? '(none)');
    console.log('IMPORT projects:', JSON.stringify(imp.result?.projects?.map(p => ({ name: p.name, family: p.family, warns: p.warnings })) ?? imp.result?.warnings, null, 2));
    const pins = await call('pinConfig', { request: { kind: 'ccs', projectDir: 'C:/Users/livanyi/Desktop/WORK/GIT/mcu_el-28-70-00/app/.project/ccs20_mspm0c1103_m0/pmt_head_board', device: 'MSPM0C1103', write: false } }, 120000);
    console.log('PINS error:', pins.error ?? '(none)');
    if (pins.report) console.log('PINS report:', JSON.stringify({ format: pins.report.scan?.format, pinCount: pins.report.scan?.pinCount, notes: pins.report.notes, match: pins.report.match?.message, pcErr: pins.report.pinConfigurator?.error }, null, 2));
  } catch (e) { console.log('FAIL:', e.message); }
  ws.close(); process.exit(0);
});
ws.on('error', e => { console.log('WS error:', e.message); process.exit(1); });
