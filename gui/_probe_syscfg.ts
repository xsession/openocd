
import { scanSyscfg } from './shared/pinconfig';
import { readFileSync } from 'node:fs';
const text = readFileSync('C:/Users/livanyi/Desktop/WORK/GIT/mcu_el-28-70-00/app/bsp/el_28_70_00_01/syscfg/pmt_head_board.syscfg', 'utf8');
const scan = scanSyscfg(text, 'pmt_head_board.syscfg');
console.log(JSON.stringify({ format: scan.format, device: scan.device, pinCount: scan.pins.length, notes: scan.notes, pins: scan.pins.slice(0, 12), peripherals: scan.peripherals }, null, 2));
process.exit(0);
