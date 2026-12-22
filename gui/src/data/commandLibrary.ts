export interface CommandTemplate {
  label: string;
  command: string;
  description: string;
}

export interface CommandGroup {
  title: string;
  templates: CommandTemplate[];
}

export const commandGroups: CommandGroup[] = [
  {
    title: 'Core and target state',
    templates: [
      { label: 'Initialize', command: 'init', description: 'Complete OpenOCD initialization' },
      { label: 'Poll', command: 'poll', description: 'Query current target state' },
      { label: 'Targets', command: 'targets', description: 'List configured targets' },
      { label: 'Target names', command: 'target names', description: 'List target instance names' },
      { label: 'Halt', command: 'halt', description: 'Halt the selected target' },
      { label: 'Resume', command: 'resume', description: 'Resume execution' },
      { label: 'Step', command: 'step', description: 'Single-step one instruction' },
      { label: 'Reset init', command: 'reset init', description: 'Reset and initialize target' },
      { label: 'Reset halt', command: 'reset halt', description: 'Reset and halt target' },
      { label: 'Reset run', command: 'reset run', description: 'Reset and run target' },
      { label: 'Shutdown', command: 'shutdown', description: 'Shut down OpenOCD' }
    ]
  },
  {
    title: 'Memory and registers',
    templates: [
      { label: 'Read words', command: 'mdw 0x00000000 16', description: 'Display memory words' },
      { label: 'Read halfwords', command: 'mdh 0x00000000 16', description: 'Display memory halfwords' },
      { label: 'Read bytes', command: 'mdb 0x00000000 32', description: 'Display memory bytes' },
      { label: 'Write word', command: 'mww 0x00000000 0x00000000', description: 'Write one memory word' },
      { label: 'Registers', command: 'reg', description: 'Show architectural registers' },
      { label: 'Write register', command: 'reg pc 0x00000000', description: 'Set a register value' },
      { label: 'Cache info', command: 'cache_info', description: 'Display target cache information when supported' }
    ]
  },
  {
    title: 'Breakpoints and watchpoints',
    templates: [
      { label: 'List breakpoints', command: 'bp', description: 'List active breakpoints' },
      { label: 'Software breakpoint', command: 'bp 0x00000000 2', description: 'Set software breakpoint' },
      { label: 'Hardware breakpoint', command: 'bp 0x00000000 2 hw', description: 'Set hardware breakpoint' },
      { label: 'Remove breakpoint', command: 'rbp 0x00000000', description: 'Remove breakpoint by address' },
      { label: 'List watchpoints', command: 'wp', description: 'List active watchpoints' },
      { label: 'Write watchpoint', command: 'wp 0x20000000 4 w', description: 'Watch a word for writes' },
      { label: 'Remove watchpoint', command: 'rwp 0x20000000', description: 'Remove watchpoint' }
    ]
  },
  {
    title: 'Flash and images',
    templates: [
      { label: 'Flash banks', command: 'flash banks', description: 'List NOR flash banks' },
      { label: 'Flash list', command: 'flash list', description: 'Detailed flash bank description' },
      { label: 'Probe bank', command: 'flash probe 0', description: 'Probe flash bank zero' },
      { label: 'Erase check', command: 'flash erase_check 0', description: 'Check erased sectors' },
      { label: 'Protect check', command: 'flash protect_check 0', description: 'Check protection state' },
      { label: 'Program image', command: 'program firmware.elf verify reset exit', description: 'Program, verify, reset, and exit' },
      { label: 'Verify image', command: 'verify_image firmware.elf', description: 'Verify an image against target memory' },
      { label: 'NAND list', command: 'nand list', description: 'List NAND devices when configured' }
    ]
  },
  {
    title: 'Adapter, JTAG, and servers',
    templates: [
      { label: 'Adapter speed', command: 'adapter speed', description: 'Show adapter clock speed' },
      { label: 'Set speed', command: 'adapter speed 1000', description: 'Set adapter clock in kHz' },
      { label: 'Scan chain', command: 'scan_chain', description: 'Display JTAG scan chain' },
      { label: 'JTAG init', command: 'jtag init', description: 'Initialize JTAG chain' },
      { label: 'Tcl port', command: 'tcl port', description: 'Show Tcl server port' },
      { label: 'Telnet port', command: 'telnet port', description: 'Show telnet server port' },
      { label: 'GDB port', command: 'gdb port', description: 'Show GDB server port' }
    ]
  },
  {
    title: 'RTT, semihosting, trace, and profiling',
    templates: [
      { label: 'RTT setup', command: 'rtt setup 0x20000000 0x10000', description: 'Locate RTT control block' },
      { label: 'RTT start', command: 'rtt start', description: 'Start RTT server' },
      { label: 'RTT channels', command: 'rtt channels', description: 'List RTT channels' },
      { label: 'RTT stop', command: 'rtt stop', description: 'Stop RTT server' },
      { label: 'Semihosting on', command: 'arm semihosting enable', description: 'Enable ARM semihosting' },
      { label: 'Semihosting off', command: 'arm semihosting disable', description: 'Disable ARM semihosting' },
      { label: 'Profile', command: 'profile 5 gmon.out', description: 'Sample the program counter for 5 seconds into a gprof file; targets that cannot be sampled running are halted and resumed for every sample. Optional: start and end address' }
    ]
  },
  {
    title: 'NAND, PLD, RTOS, and boundary scan',
    templates: [
      { label: 'NAND list', command: 'nand list', description: 'List configured NAND devices' },
      { label: 'NAND probe', command: 'nand probe 0', description: 'Probe NAND bank zero' },
      { label: 'NAND write', command: 'nand write 0 image.bin 0x0 oob_softecc', description: 'Write a NAND image with ECC mode' },
      { label: 'PLD devices', command: 'pld devices', description: 'List configured programmable logic devices' },
      { label: 'PLD load', command: 'pld load 0 bitstream.bit', description: 'Load a bitstream into a PLD' },
      { label: 'Run SVF', command: 'svf program.svf -progress', description: 'Execute a Serial Vector Format file' },
      { label: 'Run XSVF', command: 'xsvf plain program.xsvf quiet', description: 'Execute a Xilinx SVF file' },
      { label: 'RTOS auto', command: 'stm32f4x.cpu configure -rtos auto', description: 'Example target-specific automatic RTOS awareness' }
    ]
  }
];
