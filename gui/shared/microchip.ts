// Microchip PICkit 4 / ICD 4 debug-tool and PIC/dsPIC device profiles for the
// native RI4 (mchp_ri4) OpenOCD target. Values mirror the verified examples in
// examples/microchip/ and docs/development/dspic30_debug.md.

export type DebugToolId = 'pk4' | 'icd4';

export interface DebugTool {
  id: DebugToolId;
  label: string;
  /** USB VID:PID the RI4 transport opens. */
  vid: string;
  pid: string;
  /** OpenOCD programmer config relative to the script root. */
  ri4Config: string;
  /** MPLAB pack directory under ~/.mchp_packs/Microchip that carries scripts.xml and the debug executive. */
  packName: string;
}

export const DEBUG_TOOLS: Record<DebugToolId, DebugTool> = {
  pk4: {
    id: 'pk4',
    label: 'PICkit 4',
    vid: '0x04d8',
    pid: '0x9012',
    ri4Config: 'programmer/microchip/pickit4-ri4.cfg',
    packName: 'PICkit4_TP'
  },
  icd4: {
    id: 'icd4',
    label: 'ICD 4',
    vid: '0x04d8',
    pid: '0x9036',
    ri4Config: 'programmer/microchip/icd4-ri4.cfg',
    packName: 'ICD4_TP'
  }
};

export type DeviceFamily = 'DSPIC33F' | 'DSPIC30F';

export interface DeviceProfile {
  /** Exact processor name or a prefix match ('dsPIC33FJ' matches any dsPIC33FJ*). */
  match: string;
  prefix?: boolean;
  family: DeviceFamily;
  /** MCHP_RI4_FAMILY for the debug (debug-executive) session. */
  debugFamily: string;
  /** MCHP_RI4_FAMILY for plain ICSP programming. */
  programFamily: string;
  /** MCHP_RI4_PC_BYTES: debug executive protocol vs ICSP image programming. */
  debugPcBytes: number;
  programPcBytes: number;
  /** Debug executive hex file name pattern inside the tool pack's firmware dir. */
  dePattern: string;
  deDescription: string;
  /** Default MCHP_RI4_VDD: probe-supplied volts or 'external'. */
  vddDefault: string;
  /** Default MCHP_RI4_VPP: 'vdd' (low-voltage entry) or volts on MCLR. */
  vppDefault: string;
  /** SVD file name under svd/microchip/, when the repo ships one. */
  svdName?: string;
  /** Reference example config in examples/microchip/. */
  exampleCfg?: string;
  /** How MCHP_RI4_SCRIPTS is resolved: the bundled 802 extract or the full pack catalog. */
  scriptsCatalog: 'bundled-802' | 'pack';
  supported: boolean;
  notes?: string;
}

const DSPIC33F_BASE: Omit<DeviceProfile, 'match' | 'prefix' | 'svdName' | 'exampleCfg' | 'scriptsCatalog'> = {
  family: 'DSPIC33F',
  debugFamily: 'DSPIC33F',
  programFamily: 'DSPIC33',
  debugPcBytes: 3,
  programPcBytes: 4,
  dePattern: 'PK3DE_01_A_*.hex',
  deDescription: 'dsPIC33F debug executive (PK3DE_01_A, for 33FJ…MC80x/GP80x and related groups)',
  vddDefault: '3.3',
  vppDefault: 'vdd',
  supported: true,
  notes: 'Low-voltage ICSP (VPP = VDD). Firmware must reserve the debug RAM (__ICD2RAM/__MPLAB_DEBUG) and link with the device .gld so __reset is at PC >= 0x200.'
};

const DSPIC30F_BASE: Omit<DeviceProfile, 'match' | 'prefix'> = {
  family: 'DSPIC30F',
  debugFamily: 'DSPIC30F',
  programFamily: 'DSPIC30F',
  debugPcBytes: 3,
  programPcBytes: 3,
  dePattern: 'RIDE_02_*.hex',
  deDescription: 'dsPIC30F debug executive (RIDE_02)',
  vddDefault: 'external',
  vppDefault: '12.0',
  svdName: 'dspic30f5011.svd',
  exampleCfg: 'dspic30f5011-pickit4-debug.cfg',
  scriptsCatalog: 'pack',
  supported: true,
  notes: 'No low-voltage ICSP: MCLR needs 9-13.25 V (default VPP 12.0).'
};

export const DEVICE_PROFILES: DeviceProfile[] = [
  {
    ...DSPIC33F_BASE,
    match: 'dsPIC33FJ128MC802',
    svdName: 'dspic33fj128mc802.svd',
    exampleCfg: 'dspic33fj128mc802-pickit4-debug.cfg',
    scriptsCatalog: 'bundled-802'
  },
  {
    ...DSPIC33F_BASE,
    match: 'dsPIC33FJ128MC804',
    svdName: 'dspic33fj128mc804.svd',
    exampleCfg: 'dspic33fj128mc802-pickit4-debug.cfg',
    scriptsCatalog: 'pack',
    notes: `${DSPIC33F_BASE.notes} The bundled script extract covers only the MC802 name; use the pack scripts.xml so MC804 scripts resolve.`
  },
  {
    ...DSPIC33F_BASE,
    match: 'dsPIC33FJ',
    prefix: true,
    scriptsCatalog: 'pack',
    supported: false,
    notes: 'Generic dsPIC33FJ: verify the debug-executive image (PK3DE_xx) MPLAB assigns to this part and that the pack catalog has its scripts.'
  },
  {
    ...DSPIC30F_BASE,
    match: 'dsPIC30F5011'
  },
  {
    ...DSPIC30F_BASE,
    match: 'dsPIC30F',
    prefix: true,
    supported: false,
    notes: 'Generic dsPIC30F: the verified profile is dsPIC30F5011; check the RIDE debug executive and scripts for this part.'
  }
];

export function deviceProfile(processor: string): DeviceProfile | undefined {
  const exact = DEVICE_PROFILES.find(profile => profile.match === processor);
  if (exact) return exact;
  return DEVICE_PROFILES.find(profile => profile.prefix && processor.toLowerCase().startsWith(profile.match.toLowerCase()));
}

export function isSupportedDevice(processor: string): boolean {
  return deviceProfile(processor)?.supported === true;
}
