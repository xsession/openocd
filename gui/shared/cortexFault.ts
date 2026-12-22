// Why a Cortex-M stopped in a fault handler: read over the debug probe, explained in words.
// The table of fault bits is shared with embeddyn's Logs workspace (embeddyn/local/cortex_faults.json).
import table from './cortexFaults.json';

export interface FaultBit { register: string; bit: number; name: string; text: string; advice: string }
export interface Frame { r0: number; r1: number; r2: number; r3: number; r12: number; lr: number; pc: number; xpsr: number; stack: 'MSP' | 'PSP'; address: number }
export interface FaultState { core: string; hasStatus: boolean; cfsr: number; hfsr: number; mmfar: number; bfar: number; exception: number; excReturn: number | null; frame: Frame | null }
export interface FaultReport { headline: string; causes: FaultBit[]; notes: string[]; text: string }

const EXCEPTIONS: Record<number, string> = { 0: 'normal code, no handler', 2: 'NMI', 3: 'HardFault', 4: 'MemManage fault', 5: 'BusFault', 6: 'UsageFault', 7: 'SecureFault', 11: 'SVCall', 12: 'DebugMonitor', 14: 'PendSV', 15: 'SysTick' };
const CORES: Record<number, string> = { 0xc20: 'Cortex-M0', 0xc60: 'Cortex-M0+', 0xc21: 'Cortex-M1', 0xc23: 'Cortex-M3', 0xc24: 'Cortex-M4', 0xc27: 'Cortex-M7', 0xd20: 'Cortex-M23', 0xd21: 'Cortex-M33', 0xd22: 'Cortex-M55', 0xd23: 'Cortex-M85', 0xd31: 'Cortex-M35P', 0xd24: 'Cortex-M52' };
const WITHOUT_STATUS = new Set([0xc20, 0xc60, 0xc21, 0xd20]);

export const hex = (value: number): string => `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
export const addressHint = (address: number): string => {
  const row = table.addresses.find(entry => address >= entry.from && address <= entry.to);
  return row ? `, ${row.text}` : '';
};
/** EXC_RETURN values start with 0xFF and are no code address. */
export const isExcReturn = (value: number): boolean => (value >>> 24) === 0xff && (value & 1) === 1;

export function explainFault(state: FaultState): FaultReport {
  const { cfsr, hfsr, frame } = state;
  const causes = state.hasStatus ? (table.bits as FaultBit[]).filter(bit => ((bit.register === 'CFSR' ? cfsr : hfsr) >>> bit.bit) & 1) : [];
  const names = new Set(causes.map(cause => cause.name));
  const notes: string[] = [];
  if (!state.hasStatus) notes.push(`${state.core} has no fault status registers: only the stopping address can be told.`);
  if (state.hasStatus && (cfsr >>> 7) & 1) notes.push(`The address it used: ${hex(state.mmfar)}${addressHint(state.mmfar)}.`);
  if (state.hasStatus && (cfsr >>> 15) & 1) notes.push(`The address it used: ${hex(state.bfar)}${addressHint(state.bfar)}.`);
  if (causes.length && (hfsr >>> 30) & 1) notes.push('It ended as a HardFault because the handler of this fault is not switched on (SHCSR), or another fault was being handled.');
  if (!causes.length && (hfsr >>> 31) & 1) notes.push('HardFault from a debug event: a breakpoint instruction ran without a debugger attached (a failed assertion often does that).');
  if (['MSTKERR', 'STKERR', 'STKOF'].some(name => names.has(name))) notes.push('The registers below were read from a stack that was not valid: do not trust them.');
  if (!frame && state.exception >= 3) notes.push('No valid register frame was found on the stacks: the stack pointer is damaged, or the handler has already moved it.');
  const inHandler = state.exception >= 2 && state.exception <= 7;
  const headline = inHandler ? `Stopped in the ${EXCEPTIONS[state.exception]} handler`
    : causes.length ? `A fault is recorded; the core is now in ${EXCEPTIONS[state.exception] ?? `interrupt ${state.exception - 16}`}`
      : `No fault: the core is in ${EXCEPTIONS[state.exception] ?? `interrupt ${state.exception - 16}`}`;
  const lines = [`${state.core}, ${headline}`];
  if (state.hasStatus) lines.push(`CFSR=${hex(cfsr)} HFSR=${hex(hfsr)}${(cfsr >>> 7) & 1 ? ` MMFAR=${hex(state.mmfar)}` : ''}${(cfsr >>> 15) & 1 ? ` BFAR=${hex(state.bfar)}` : ''}`);
  if (frame) {
    lines.push(`PC=${hex(frame.pc)} LR=${hex(frame.lr)} xPSR=${hex(frame.xpsr)} R12=${hex(frame.r12)}`,
      `R0=${hex(frame.r0)} R1=${hex(frame.r1)} R2=${hex(frame.r2)} R3=${hex(frame.r3)}`, `Frame at ${hex(frame.address)} on ${frame.stack}`);
  }
  return { headline, causes, notes, text: lines.join('\n') };
}

/** `read_memory` answers with hex words, `mdw` with "0x20000000: 00000001 ..."; errors have neither. */
export function parseWords(answer: string): number[] {
  const plain = answer.trim();
  if (/^(0x[0-9a-f]+\s*)+$/i.test(plain)) return plain.split(/\s+/).map(Number);
  return [...answer.matchAll(/^0x[0-9a-f]+:((?: [0-9a-f]{8})+)/gim)].flatMap(match => match[1].trim().split(' ').map(word => parseInt(word, 16)));
}
export function parseRegister(answer: string): number | null {
  const match = answer.match(/:\s*(0x[0-9a-f]+)/i) ?? answer.match(/\b(0x[0-9a-f]+)\s*$/i);
  return match ? Number(match[1]) : null;
}
function frameAt(words: number[], stack: 'MSP' | 'PSP', address: number): Frame | null {
  if (words.length < 8) return null;
  const [r0, r1, r2, r3, r12, lr, pc, xpsr] = words;
  // a frame has the Thumb bit in its xPSR, whose reserved bits are zero, and an even return address
  return (xpsr >>> 24) & 1 && !(xpsr & 0x00f00000) && !(pc & 1) && (lr & 1 || lr === 0) ? { r0, r1, r2, r3, r12, lr, pc, xpsr, stack, address } : null;
}

/** Reads the state through any command channel that answers like OpenOCD's Tcl server. The core must be halted. */
export async function readFault(send: (command: string) => Promise<string>): Promise<FaultState> {
  const words = async (address: number, count: number): Promise<number[]> => {
    const answer = await send(`mdw ${hex(address)} ${count}`);
    const found = parseWords(answer);
    if (found.length < count) throw new Error(`Reading ${hex(address)} failed: ${answer.trim() || 'no answer'}`);
    return found;
  };
  const register = async (name: string): Promise<number> => {
    const answer = await send(`reg ${name}`);
    const value = parseRegister(answer);
    if (value === null) throw new Error(`Register ${name} could not be read (is the core halted?): ${answer.trim() || 'no answer'}`);
    return value;
  };
  const [cpuid] = await words(0xe000ed00, 1);
  const part = (cpuid >>> 4) & 0xfff;
  if (cpuid >>> 24 !== 0x41 || !CORES[part]) throw new Error(`This is no Cortex-M this page knows (CPUID ${hex(cpuid)}).`);
  const hasStatus = !WITHOUT_STATUS.has(part);
  const [cfsr, hfsr, , mmfar, bfar] = hasStatus ? await words(0xe000ed28, 5) : [0, 0, 0, 0, 0];
  const exception = (await register('xpsr')) & 0x1ff;
  const [lr, msp, psp] = [await register('lr'), await register('msp'), await register('psp')];
  let excReturn = isExcReturn(lr) ? lr : null;
  let frame: Frame | null = null;
  const readable = async (address: number, count: number): Promise<number[]> => (address && !(address & 3) ? parseWords(await send(`mdw ${hex(address)} ${count}`)) : []);
  if (exception >= 2) {
    const stack = await readable(msp, 64);
    let after = 0;
    if (excReturn === null) {              // a handler written in C has pushed LR: the first EXC_RETURN on its stack
      const at = stack.findIndex(isExcReturn);
      if (at >= 0) { excReturn = stack[at]; after = at + 1; }
    }
    if (excReturn !== null && excReturn & 4) frame = frameAt(await readable(psp, 8), 'PSP', psp);
    else for (let at = after; at < stack.length - 7 && !frame && at < after + 16; at += 1) frame = frameAt(stack.slice(at, at + 8), 'MSP', msp + 4 * at);
  }
  return { core: CORES[part], hasStatus, cfsr, hfsr, mmfar, bfar, exception, excReturn, frame };
}
