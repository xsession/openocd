export interface SvdField {
  name: string;
  description: string;
  bitOffset: number;
  bitWidth: number;
}

export interface SvdRegister {
  name: string;
  description: string;
  offset: number;
  fields: SvdField[];
}

export interface SvdPeripheral {
  name: string;
  description: string;
  baseAddress: number;
  registers: SvdRegister[];
}

export interface SvdDevice {
  name: string;
  peripherals: SvdPeripheral[];
}

function parseNumber(text: string | null | undefined): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (/^0x/i.test(trimmed)) return Number.parseInt(trimmed, 16);
  if (/^#/.test(trimmed)) return Number.parseInt(trimmed.slice(1), 2);
  return Number.parseInt(trimmed, 10);
}

function firstElement(parent: Element, name: string): Element | undefined {
  return Array.from(parent.children).find(child => child.tagName === name);
}

function text(parent: Element, name: string): string {
  return firstElement(parent, name)?.textContent?.trim() ?? '';
}

function directChildren(parent: Element | undefined, name: string): Element[] {
  return parent ? Array.from(parent.children).filter(child => child.tagName === name) : [];
}

function parseField(field: Element): SvdField {
  const range = text(field, 'bitRange').match(/\[(\d+):(\d+)\]/);
  const lsb = parseNumber(text(field, 'bitOffset') || text(field, 'lsb') || range?.[2]);
  const msb = parseNumber(text(field, 'msb') || range?.[1]);
  const explicitWidth = parseNumber(text(field, 'bitWidth'));
  return {
    name: text(field, 'name'),
    description: text(field, 'description'),
    bitOffset: lsb,
    bitWidth: explicitWidth || (msb >= lsb ? msb - lsb + 1 : 1)
  };
}

export function parseSvd(xml: string): SvdDevice {
  const documentXml = new DOMParser().parseFromString(xml, 'application/xml');
  const parserError = documentXml.querySelector('parsererror');
  if (parserError) throw new Error('Invalid SVD/XML file');
  const device = documentXml.documentElement;
  if (!device || device.tagName !== 'device') throw new Error('XML document is not an SVD device');

  const peripheralsParent = firstElement(device, 'peripherals');
  const peripherals = directChildren(peripheralsParent, 'peripheral').map(peripheral => {
    const registersParent = firstElement(peripheral, 'registers');
    const registers = directChildren(registersParent, 'register').map(register => {
      const fieldsParent = firstElement(register, 'fields');
      const fields = directChildren(fieldsParent, 'field').map(parseField);
      return {
        name: text(register, 'name'),
        description: text(register, 'description'),
        offset: parseNumber(text(register, 'addressOffset')),
        fields
      };
    });
    return {
      name: text(peripheral, 'name'),
      description: text(peripheral, 'description'),
      baseAddress: parseNumber(text(peripheral, 'baseAddress')),
      registers
    };
  }).filter(peripheral => peripheral.name);

  return {
    name: text(device, 'name') || 'Unknown device',
    peripherals
  };
}

export function formatHex(value: number, width = 8): string {
  return `0x${value.toString(16).padStart(width, '0')}`;
}
