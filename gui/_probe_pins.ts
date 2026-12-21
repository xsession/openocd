import { scanProjectPins } from './server/pinconfig';
const scan = await scanProjectPins({
  kind: 'ccs',
  projectDir: 'C:/Users/livanyi/Desktop/WORK/GIT/mcu_el-28-70-00/app/.project/ccs20_mspm0c1103_m0/pmt_head_board',
  device: 'MSPM0C1103'
} as any);
console.log(JSON.stringify({ format: scan.format, device: scan.device, pinCount: scan.pins?.length, notes: scan.notes, peripherals: scan.peripherals?.slice(0,10) }, null, 2));
process.exit(0);
