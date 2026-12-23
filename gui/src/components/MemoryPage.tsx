import { useMemo, useRef, useState, type MouseEvent } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { parseMemoryDump, type MemoryWord } from '../utils/parsing';
import { copyItem, openMenu } from '../utils/contextMenu';
import { tclQuote } from '../utils/tcl';
import { PathInput } from './PathInput';
import { Card, Field, OutputPanel } from './common';

export function MemoryPage() {
  const { sendCommand, status } = useOpenOcd();
  const [address, setAddress] = useState('0x00000000');
  const [count, setCount] = useState('32');
  const [width, setWidth] = useState<'w' | 'h' | 'b'>('w');
  const [shownWidth, setShownWidth] = useState<'w' | 'h' | 'b'>('w');       // of the dump on screen
  const writeInput = useRef<HTMLInputElement>(null);
  const [phys, setPhys] = useState(false);
  const [writeAddress, setWriteAddress] = useState('0x00000000');
  const [writeValue, setWriteValue] = useState('0x00000000');
  const [writeWidth, setWriteWidth] = useState<'w' | 'h' | 'b'>('w');
  const [imageFile, setImageFile] = useState('firmware.bin');
  const [imageAddress, setImageAddress] = useState('0x08000000');
  const [dumpFile, setDumpFile] = useState('dump.bin');
  const [dumpSize, setDumpSize] = useState('0x1000');
  const [output, setOutput] = useState('');
  const rows = useMemo(() => parseMemoryDump(output), [output]);

  async function run(command: string) {
    const result = await sendCommand(command).catch(error => String(error));
    setOutput(result);
  }

  /** What the right mouse button offers on one value of the dump. */
  function valueMenu(event: MouseEvent, row: MemoryWord, index?: number) {
    const size = { w: 4, h: 2, b: 1 }[shownWidth];
    const at = `0x${(BigInt(row.address) + BigInt((index ?? 0) * size)).toString(16).padStart(8, '0')}`;
    const value = index === undefined ? undefined : `0x${row.values[index]}`;
    const off = !status.connected;
    openMenu(event, [
      value ? `${at} = ${value}` : at,
      copyItem('Copy address', at),
      value ? copyItem('Copy value', value) : copyItem('Copy the row', `${row.address}: ${row.values.join(' ')}`),
      copyItem('Copy all of it', output),
      null,
      { label: 'Read from here', off, run: () => { setAddress(at); void read(at); } },
      { label: 'Change this value…', run: () => { setWriteAddress(at); setWriteWidth(shownWidth); if (value) setWriteValue(value); writeInput.current?.focus(); writeInput.current?.select(); } },
      ...(value && size === 4 ? [{ label: `Follow it to ${value}`, off, run: () => { setAddress(value); void read(value); } }] : []),
      null,
      { label: 'Break when it runs here', off, title: 'A hardware breakpoint', run: () => sendCommand(`bp ${at} 2 hw`).catch(() => undefined) },
      { label: 'Stop when it is written', off, title: 'A watchpoint', run: () => sendCommand(`wp ${at} ${size} w`).catch(() => undefined) },
    ]);
  }

  const read = (from = address) => { setShownWidth(width); return run(`${phys ? 'phys ' : ''}md${width} ${from} ${count}`); };
  const writeCommand = `${phys ? 'phys ' : ''}mw${writeWidth} ${writeAddress} ${writeValue}`;

  return (
    <div className="two-column-page wide-left">
      <Card title="Memory inspector" subtitle="Hexadecimal memory display parsed from mdw/mdh/mdb output">
        <div className="memory-toolbar">
          <Field label="Address"><input value={address} onChange={event => setAddress(event.target.value)} /></Field>
          <Field label="Count"><input value={count} onChange={event => setCount(event.target.value)} /></Field>
          <Field label="Width">
            <select value={width} onChange={event => setWidth(event.target.value as 'w' | 'h' | 'b')}>
              <option value="w">Word</option>
              <option value="h">Halfword</option>
              <option value="b">Byte</option>
            </select>
          </Field>
          <label className="check-row compact"><input type="checkbox" checked={phys} onChange={event => setPhys(event.target.checked)} />Physical</label>
          <button className="primary" disabled={!status.connected} onClick={() => void read()}>Read memory</button>
        </div>

        {rows.length > 0 ? (
          <div className="hex-table-wrap">
            <table className="hex-table">
              <thead><tr><th>Address</th><th>Values</th></tr></thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.address}>
                    <td onContextMenu={event => valueMenu(event, row)}>{row.address}</td>
                    <td>{row.values.map((value, index) => <span key={`${row.address}-${index}`} onContextMenu={event => valueMenu(event, row, index)}>{value}</span>)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <OutputPanel output={output} empty="Read memory to inspect target address space." />
        )}
      </Card>

      <div className="stack">
        <Card title="Write memory">
          <div className="form-grid three">
          <Field label="Address"><input value={writeAddress} onChange={event => setWriteAddress(event.target.value)} /></Field>
          <Field label="Value"><input ref={writeInput} value={writeValue} onChange={event => setWriteValue(event.target.value)} /></Field>
          <Field label="Width">
            <select value={writeWidth} onChange={event => setWriteWidth(event.target.value as 'w' | 'h' | 'b')}>
              <option value="w">Word</option>
              <option value="h">Halfword</option>
              <option value="b">Byte</option>
            </select>
          </Field>
          </div>
          <code className="muted">{writeCommand}</code>
          <button className="danger" disabled={!status.connected} onClick={() => void run(writeCommand)}>Write memory</button>
        </Card>

        <Card title="Image load, verify, and dump">
          <Field label="Image file"><PathInput value={imageFile} onChange={setImageFile} extensions={['.bin', '.hex', '.elf', '.ihex', '.s19', '.srec']} /></Field>
          <Field label="Image address / offset"><input value={imageAddress} onChange={event => setImageAddress(event.target.value)} /></Field>
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void run(`load_image ${tclQuote(imageFile)} ${imageAddress}`)}>Load image</button>
            <button disabled={!status.connected} onClick={() => void run(`verify_image ${tclQuote(imageFile)} ${imageAddress}`)}>Verify image</button>
          </div>
          <div className="form-grid">
            <Field label="Dump file"><PathInput value={dumpFile} onChange={setDumpFile} mode="save" /></Field>
            <Field label="Dump size"><input value={dumpSize} onChange={event => setDumpSize(event.target.value)} /></Field>
          </div>
          <button disabled={!status.connected} onClick={() => void run(`dump_image ${tclQuote(dumpFile)} ${imageAddress} ${dumpSize}`)}>Dump memory to file</button>
        </Card>

        <Card title="Architecture utilities">
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void run('cache_info')}>Cache info</button>
            <button disabled={!status.connected} onClick={() => void run('arm corestate arm')}>ARM state</button>
            <button disabled={!status.connected} onClick={() => void run('arm corestate thumb')}>Thumb state</button>
          </div>
          <p className="muted">Architecture commands are available when supported by the active target.</p>
        </Card>
      </div>
    </div>
  );
}
