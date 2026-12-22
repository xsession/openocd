import { useMemo, useState, type ChangeEvent } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { formatHex, parseSvd, type SvdDevice, type SvdRegister } from '../utils/svd';
import { copyItem, openMenu } from '../utils/contextMenu';
import { PathInput } from './PathInput';
import { Card, EmptyState, Field, OutputPanel } from './common';

function fieldValue(rawValue: bigint, offset: number, width: number): bigint {
  const mask = (1n << BigInt(Math.max(1, width))) - 1n;
  return (rawValue >> BigInt(offset)) & mask;
}

export function PeripheralsPage() {
  const { readFile, sendCommand, status } = useOpenOcd();
  const [path, setPath] = useState('');
  const [device, setDevice] = useState<SvdDevice>();
  const [selectedPeripheral, setSelectedPeripheral] = useState('');
  const [selectedRegister, setSelectedRegister] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [valueOutput, setValueOutput] = useState('');

  const peripheral = device?.peripherals.find(item => item.name === selectedPeripheral);
  const register = peripheral?.registers.find(item => item.name === selectedRegister);
  const filteredPeripherals = useMemo(() => {
    const query = search.toLowerCase();
    return (device?.peripherals ?? []).filter(item => `${item.name} ${item.description}`.toLowerCase().includes(query));
  }, [device, search]);

  function loadXml(xml: string) {
    try {
      const parsed = parseSvd(xml);
      setDevice(parsed);
      setSelectedPeripheral(parsed.peripherals[0]?.name ?? '');
      setSelectedRegister(parsed.peripherals[0]?.registers[0]?.name ?? '');
      setError('');
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : String(parseError));
    }
  }

  async function loadPath() {
    if (!path.trim()) return;
    try {
      loadXml(await readFile(path.trim()));
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : String(readError));
    }
  }

  function loadBrowserFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadXml(String(reader.result ?? ''));
    reader.onerror = () => setError('Could not read selected file');
    reader.readAsText(file);
  }

  function registerAddress(item: SvdRegister | undefined = register): number | undefined {
    return peripheral && item ? peripheral.baseAddress + item.offset : undefined;
  }

  async function readRegister(item: SvdRegister | undefined = register) {
    const address = registerAddress(item);
    if (address === undefined) return;
    const output = await sendCommand(`mdw ${formatHex(address)} 1`).catch(commandError => String(commandError));
    setValueOutput(output);
  }

  const rawMatch = valueOutput.match(/0x[0-9a-fA-F]+:\s+([0-9a-fA-F]+)/);
  const rawValue = rawMatch ? BigInt(`0x${rawMatch[1]}`) : undefined;

  return (
    <div className="peripheral-layout">
      <Card title="SVD source" subtitle="Load CMSIS-SVD files from disk or through the local bridge">
        <Field label="SVD file path"><PathInput value={path} onChange={setPath} extensions={['.svd', '.xml']} placeholder="E:\vendor\device.svd or /path/device.svd" /></Field>
        <div className="button-row">
          <button className="primary" onClick={() => void loadPath()} disabled={!path.trim()}>Load path</button>
          <label className="file-button">Choose file<input type="file" accept=".svd,.xml" onChange={loadBrowserFile} /></label>
        </div>
        {error && <p className="error-text">{error}</p>}
        <Field label="Filter peripherals"><input value={search} onChange={event => setSearch(event.target.value)} placeholder="GPIO, USART, TIMER…" /></Field>
        <div className="peripheral-list">
          {filteredPeripherals.map(item => (
            <button
              key={item.name}
              className={item.name === selectedPeripheral ? 'selected' : ''}
              onContextMenu={event => openMenu(event, [item.name, copyItem('Copy base address', formatHex(item.baseAddress)), copyItem('Copy name', item.name),
                copyItem('Copy its register list', item.registers.map(r => `${item.name}->${r.name}\t${formatHex(item.baseAddress + r.offset)}\t${r.description}`).join('\n'))])}
              onClick={() => {
                setSelectedPeripheral(item.name);
                setSelectedRegister(item.registers[0]?.name ?? '');
                setValueOutput('');
              }}
            >
              <strong>{item.name}</strong>
              <span>{formatHex(item.baseAddress)}</span>
            </button>
          ))}
          {!device && <EmptyState title="No SVD loaded">Load a device file to explore peripherals.</EmptyState>}
        </div>
      </Card>

      <Card title={peripheral ? `${peripheral.name} registers` : 'Registers'} subtitle={peripheral?.description}>
        {peripheral ? (
          <div className="table-wrap tall">
            <table>
              <thead><tr><th>Name</th><th>Offset</th><th>Address</th><th>Description</th><th /></tr></thead>
              <tbody>
                {peripheral.registers.map(item => (
                  <tr key={item.name} className={item.name === selectedRegister ? 'selected-row' : ''} onContextMenu={event => openMenu(event, [
                    `${peripheral.name}->${item.name}`,
                    { label: 'Read and show its fields', off: !status.connected, run: () => { setSelectedRegister(item.name); return readRegister(item); } },
                    { label: 'Show its fields', run: () => { setSelectedRegister(item.name); setValueOutput(''); } },
                    { label: 'Stop when it is written', off: !status.connected, title: 'A watchpoint', run: () => sendCommand(`wp ${formatHex(peripheral.baseAddress + item.offset)} 4 w`).catch(() => undefined) },
                    null,
                    copyItem('Copy address', formatHex(peripheral.baseAddress + item.offset)),
                    copyItem('Copy as C', `${peripheral.name}->${item.name}`),
                  ])}>
                    <td className="mono strong">{item.name}</td>
                    <td className="mono">{formatHex(item.offset)}</td>
                    <td className="mono">{formatHex(peripheral.baseAddress + item.offset)}</td>
                    <td>{item.description}</td>
                    <td><button className="ghost" onClick={() => { setSelectedRegister(item.name); void readRegister(item); }} disabled={!status.connected}>Read</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No peripheral selected" />
        )}
      </Card>

      <Card title={register ? `${register.name} bit fields` : 'Bit fields'} subtitle={register?.description}>
        {register ? (
          <>
            <div className="button-row">
              <button className="primary" disabled={!status.connected} onClick={() => void readRegister()}>Read register</button>
              <span className="mono muted">{formatHex(registerAddress() ?? 0)}</span>
            </div>
            <OutputPanel output={valueOutput} empty="Read the register to decode fields." />
            {register.fields.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Field</th><th>Bits</th><th>Value</th><th>Description</th></tr></thead>
                  <tbody>
                    {register.fields.map(field => {
                      const decoded = rawValue === undefined ? '—' : `0x${fieldValue(rawValue, field.bitOffset, field.bitWidth).toString(16)}`;
                      return <tr key={field.name}><td className="mono strong">{field.name}</td><td>{field.bitOffset + field.bitWidth - 1}:{field.bitOffset}</td><td className="mono">{decoded}</td><td>{field.description}</td></tr>;
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <EmptyState title="No register selected" />
        )}
      </Card>
    </div>
  );
}
