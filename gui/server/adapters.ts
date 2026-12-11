import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DetectedAdapter } from '../shared/protocol';

const execFileAsync = promisify(execFile);

interface RawUsbDevice {
  name: string;
  product?: string;
  description?: string;
  manufacturer?: string;
  deviceClass?: string;
  driver?: string;
  deviceId?: string;
  serial?: string;
  vendorId?: string;
  productId?: string;
  childDevices: string[];
}

interface Classification {
  name?: string;
  transport?: string;
  confidence: DetectedAdapter['confidence'];
  configs: string[];
  notes: string[];
}

function parseWindowsIds(deviceId = ''): { vendorId?: string; productId?: string; serial?: string } {
  const ids = deviceId.match(/VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i);
  const parts = deviceId.split('\\');
  const serial = parts.length >= 3 && !parts[2].includes('&MI_') ? parts[2] : undefined;
  return {
    vendorId: ids?.[1]?.toLowerCase(),
    productId: ids?.[2]?.toLowerCase(),
    serial
  };
}

function textOf(device: RawUsbDevice): string {
  return [device.name, device.description, device.manufacturer, device.deviceClass, device.driver, ...device.childDevices]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function classify(device: RawUsbDevice): Classification | undefined {
  const vid = device.vendorId;
  const pid = device.productId;
  const text = textOf(device);

  if (vid === '0403' && pid === 'a6d0') {
    return {
      name: 'Texas Instruments XDS100v2',
      transport: 'JTAG; experimental SWD',
      confidence: 'high',
      configs: ['ti/xds100v2.cfg', 'ti/xds100.cfg', 'ti/xds100v2-swd.cfg'],
      notes: ['USB PID A6D0 identifies the XDS100v2 probe family.', 'FTDI channel A is the debug port; channel B is auxiliary/UART.', 'ti/xds100v2-swd.cfg requires external TDI/TDO-to-SWDIO resistor wiring.']
    };
  }
  if (vid === '0403' && pid === 'a6d1') {
    return {
      name: 'Texas Instruments XDS100v3',
      transport: 'JTAG',
      confidence: 'high',
      configs: ['ti/xds100v3.cfg', 'ti/xds100.cfg'],
      notes: ['USB PID A6D1 identifies the XDS100v3 probe family.']
    };
  }
  if (vid === '0403' && pid === '6014' && text.includes('digilent')) {
    return {
      name: 'Digilent FTDI JTAG adapter',
      transport: 'JTAG',
      confidence: 'medium',
      configs: ['ftdi/digilent_jtag_hs3.cfg', 'ftdi/digilent_jtag_smt2.cfg', 'ftdi/digilent_jtag_smt2_nc.cfg'],
      notes: ['Several Digilent adapters share VID 0403/PID 6014 and the same product string, so the exact model cannot be selected from USB descriptors alone.']
    };
  }
  if (vid === '0483' && ['3748', '374b', '3752', '3753', '3754'].includes(pid ?? '')) {
    return {
      name: 'STMicroelectronics ST-LINK',
      transport: 'SWD/JTAG',
      confidence: 'high',
      configs: ['stlink.cfg'],
      notes: ['ST-LINK firmware version determines available transports and features.']
    };
  }
  if (vid === '1366') {
    return {
      name: 'SEGGER J-Link',
      transport: 'SWD/JTAG',
      confidence: 'high',
      configs: ['jlink.cfg'],
      notes: ['OpenOCD J-Link support depends on the probe model and firmware.']
    };
  }
  if (text.includes('cmsis-dap') || text.includes('daplink')) {
    return {
      name: 'CMSIS-DAP/DAPLink adapter',
      transport: 'SWD/JTAG',
      confidence: 'high',
      configs: ['cmsis-dap.cfg'],
      notes: ['Detected by USB product or manufacturer string.']
    };
  }
  if (text.includes('olimex') || vid === '15ba') {
    return {
      name: 'Olimex FTDI JTAG adapter',
      transport: 'JTAG',
      confidence: 'medium',
      configs: ['ftdi/olimex-arm-usb-ocd-h.cfg', 'ftdi/olimex-arm-usb-tiny-h.cfg'],
      notes: ['Olimex adapters use several FTDI layouts; verify the exact hardware model.']
    };
  }
  if (text.includes('ulink')) {
    return {
      name: 'Keil ULINK adapter',
      transport: 'SWD/JTAG',
      confidence: 'medium',
      configs: ['ulink.cfg'],
      notes: ['Detected by USB product string.']
    };
  }
  if (vid === '0403' && pid === '6014') {
    return {
      name: 'Generic FTDI H-series adapter',
      transport: 'JTAG/SWD bitbang',
      confidence: 'low',
      configs: ['ftdi/um232h.cfg', 'ftdi/c232hm.cfg'],
      notes: ['PID 6014 is used by many FT232H/FT2232H designs; select the exact interface configuration manually when possible.']
    };
  }
  if (vid === '0403' && pid === '6010' && text.includes('digilent')) {
    return {
      name: 'Digilent on-board USB-JTAG (FT2232)',
      transport: 'JTAG',
      confidence: 'medium',
      configs: ['ftdi/digilent-hs1.cfg'],
      notes: ['The USB-JTAG of Basys 3, Arty, Nexys and Cmod boards: channel A is JTAG, channel B the UART. With two such boards connected, pick the probe by its serial number.']
    };
  }
  if (vid === '0403' && pid === '6010' && text.includes('sipeed')) {
    return {
      name: 'Sipeed USB debugger (FT2232 emulation)',
      transport: 'JTAG',
      confidence: 'low',
      configs: ['ftdi/digilent-hs1.cfg'],
      notes: ['The debugger of Tang Nano boards. It reaches the JTAG chain of the Gowin FPGA through a generic FT2232 layout; to load bitstreams use openFPGALoader.']
    };
  }
  if (vid === '0403' && pid === '6010') {
    return {
      name: 'Generic FTDI dual-channel adapter',
      transport: 'JTAG/SWD bitbang',
      confidence: 'low',
      configs: ['ftdi/digilent-hs1.cfg', 'ftdi/esp32_devkitj_v1.cfg'],
      notes: ['PID 6010 is shared by many FT2232-based designs; select the exact interface configuration manually when possible.']
    };
  }
  return undefined;
}

function isPossibleAdapter(device: RawUsbDevice): boolean {
  if (classify(device)) return true;
  return /jtag|debug|st-link|cmsis|daplink|xds|digilent|j-link|olimex|ulink|openocd/i.test(textOf(device));
}

function unique(items: Array<string | undefined>): string[] {
  return [...new Set(items.filter((item): item is string => Boolean(item)))];
}

function consolidateWindowsDevices(devices: RawUsbDevice[]): RawUsbDevice[] {
  const groups = new Map<string, RawUsbDevice[]>();
  for (const device of devices) {
    if (!device.vendorId || !device.productId) continue;
    const key = `${device.vendorId}:${device.productId}`;
    groups.set(key, [...(groups.get(key) ?? []), device]);
  }

  const consolidated: RawUsbDevice[] = [];
  for (const [key, group] of groups) {
    const meaningful = group.filter(device => !/^(usb composite device|generic usb hub|usb root hub)/i.test(device.name));
    const primary = meaningful.find(device => /&MI_00/i.test(device.deviceId ?? '')) ?? meaningful[0] ?? group[0];
    const serial = group.map(device => device.serial).find(Boolean);
    const name = primary.name.replace(/\s+Class Debug Port$/i, '');
    consolidated.push({
      ...primary,
      name,
      serial,
      childDevices: unique(group.flatMap(device => [device.name, device.description])),
      deviceId: primary.deviceId,
      vendorId: key.split(':')[0],
      productId: key.split(':')[1]
    });
  }
  return consolidated;
}

function toDetectedAdapter(device: RawUsbDevice, index: number): DetectedAdapter | undefined {
  const classification = classify(device);
  if (!classification || !isPossibleAdapter(device)) return undefined;
  return {
    id: `${device.vendorId ?? 'unknown'}:${device.productId ?? 'unknown'}:${device.serial ?? index}`,
    name: classification.name ?? device.name,
    description: device.description ?? device.name,
    manufacturer: device.manufacturer,
    product: device.product,
    serial: device.serial,
    vendorId: device.vendorId,
    productId: device.productId,
    deviceId: device.deviceId,
    driver: device.driver,
    deviceClass: device.deviceClass,
    transport: classification.transport,
    confidence: classification.confidence,
    suggestedConfigs: classification.configs,
    childDevices: device.childDevices,
    notes: classification.notes
  };
}

async function scanWindowsAdapters(): Promise<DetectedAdapter[]> {
  const command = '$devices = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.DeviceID -like "USB*" -and $_.Status -eq "OK" } | Select-Object Name,Description,Manufacturer,PNPClass,Service,DeviceID); ConvertTo-Json -Compress -InputObject $devices';
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  });
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === 'null') return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, string | undefined>>;
  const raw = rows.map(row => {
    const ids = parseWindowsIds(row.DeviceID ?? '');
    return {
      name: row.Name ?? row.Description ?? 'USB device',
      description: row.Description,
      manufacturer: row.Manufacturer,
      deviceClass: row.PNPClass,
      driver: row.Service,
      deviceId: row.DeviceID,
      serial: ids.serial,
      vendorId: ids.vendorId,
      productId: ids.productId,
      childDevices: []
    } satisfies RawUsbDevice;
  });
  return consolidateWindowsDevices(raw)
    .map(toDetectedAdapter)
    .filter((adapter): adapter is DetectedAdapter => Boolean(adapter));
}

/** USB devices as the kernel lists them: the strings each device reports, with its serial number. */
function scanLinuxSysfs(): RawUsbDevice[] {
  const root = '/sys/bus/usb/devices';
  const read = (dir: string, file: string) => { try { return readFileSync(join(root, dir, file), 'utf8').trim(); } catch { return ''; } };
  let entries: string[] = [];
  try { entries = readdirSync(root); } catch { return []; }
  return entries.filter(entry => !entry.includes(':')).map(entry => {
    const vendorId = read(entry, 'idVendor').toLowerCase();
    const productId = read(entry, 'idProduct').toLowerCase();
    if (!vendorId || !productId) return undefined;
    const manufacturer = read(entry, 'manufacturer');
    const product = read(entry, 'product');
    const interfaces = entries.filter(other => other.startsWith(`${entry}:`)).map(other => read(other, 'interface')).filter(Boolean);
    return {
      name: product || `${vendorId}:${productId}`,
      description: [manufacturer, product].filter(Boolean).join(' '),
      manufacturer: manufacturer || undefined,
      product: product || undefined,
      serial: read(entry, 'serial') || undefined,
      deviceId: `usb ${entry}`,
      vendorId,
      productId,
      childDevices: interfaces
    } as RawUsbDevice;
  }).filter((device): device is RawUsbDevice => Boolean(device));
}

async function scanLinuxAdapters(): Promise<DetectedAdapter[]> {
  const fromSysfs = scanLinuxSysfs();
  if (fromSysfs.length > 0) {
    return fromSysfs.map(toDetectedAdapter).filter((adapter): adapter is DetectedAdapter => Boolean(adapter));
  }
  try {
    const { stdout } = await execFileAsync('lsusb', [], { timeout: 5000, maxBuffer: 1024 * 1024 });
    return stdout.split(/\r?\n/).map((line, index) => {
      const match = line.match(/ID\s+([0-9a-f]{4}):([0-9a-f]{4})\s+(.+)$/i);
      if (!match) return undefined;
      return toDetectedAdapter({
        name: match[3].trim(),
        manufacturer: match[3].split(' ')[0],
        vendorId: match[1].toLowerCase(),
        productId: match[2].toLowerCase(),
        childDevices: []
      }, index);
    }).filter((adapter): adapter is DetectedAdapter => Boolean(adapter));
  } catch {
    return [];
  }
}

export async function scanConnectedAdapters(): Promise<DetectedAdapter[]> {
  const adapters = process.platform === 'win32'
    ? await scanWindowsAdapters()
    : process.platform === 'linux'
      ? await scanLinuxAdapters()
      : [];
  const rank = { high: 0, medium: 1, low: 2 };
  return adapters.sort((a, b) => rank[a.confidence] - rank[b.confidence] || a.name.localeCompare(b.name));
}
