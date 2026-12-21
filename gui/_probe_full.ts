import { makePinConfigProject } from './server/pinconfig';
const t0 = Date.now();
const report = await makePinConfigProject({
  kind: 'ccs',
  projectDir: 'C:/Users/livanyi/Desktop/WORK/GIT/mcu_el-28-70-00/app/.project/ccs20_mspm0c1103_m0/pmt_head_board',
  device: 'MSPM0C1103',
  write: false
} as any);
console.log(JSON.stringify({
  ms: Date.now() - t0,
  format: report.scan.format,
  device: report.scan.device,
  pinCount: report.scan.pinCount,
  matchMessage: report.match.message,
  candidates: report.match.candidates.map(c => c.id),
  datasheet: report.datasheet ? { part: report.datasheet.part, error: report.datasheet.error, boards: report.datasheet.boards?.map(b => b.id) } : undefined,
  notes: report.notes,
  written: report.written
}, null, 2));
process.exit(0);
