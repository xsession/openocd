import { useMemo, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { parseFlashBanks } from '../utils/parsing';
import { tclQuote } from '../utils/tcl';
import { PathInput } from './PathInput';
import { Card, Field, OutputPanel } from './common';

export function FlashPage() {
  const { sendCommand, status } = useOpenOcd();
  const [output, setOutput] = useState('');
  const [bank, setBank] = useState('0');
  const [image, setImage] = useState('firmware.elf');
  const [offset, setOffset] = useState('');
  const [erase, setErase] = useState(true);
  const [unlock, setUnlock] = useState(false);
  const [verifyReset, setVerifyReset] = useState(true);
  const [firstSector, setFirstSector] = useState('0');
  const [lastSector, setLastSector] = useState('last');
  const [eraseAddress, setEraseAddress] = useState('0x08000000');
  const [eraseLength, setEraseLength] = useState('0x1000');
  const [protectOn, setProtectOn] = useState(false);
  const banks = useMemo(() => parseFlashBanks(output), [output]);

  async function run(command: string) {
    const result = await sendCommand(command).catch(error => String(error));
    setOutput(result);
  }

  const quotedImage = tclQuote(image);
  const writeImageCommand = `flash write_image ${erase ? 'erase ' : ''}${unlock ? 'unlock ' : ''}${quotedImage}${offset ? ` ${offset}` : ''}`;
  const programCommand = `program ${quotedImage}${offset ? ` ${offset}` : ''}${verifyReset ? ' verify reset' : ''}`;

  return (
    <div className="two-column-page wide-left">
      <Card
        title="Flash banks"
        subtitle="NOR flash inventory and driver information"
        actions={<button className="primary" disabled={!status.connected} onClick={() => void run('flash banks')}>Refresh banks</button>}
      >
        {banks.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead><tr><th>#</th><th>Name</th><th>Driver</th><th>Base</th><th>Size</th></tr></thead>
              <tbody>
                {banks.map(row => (
                  <tr key={row.id} onClick={() => setBank(row.id)}>
                    <td>{row.id}</td><td>{row.name}</td><td>{row.driver}</td><td className="mono">{row.address}</td><td className="mono">{row.size}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <OutputPanel output={output} empty="Refresh banks after flash init or target initialization." />
        )}
        <div className="button-row">
          <button disabled={!status.connected} onClick={() => void run('flash init')}>Flash init</button>
          <button disabled={!status.connected} onClick={() => void run('flash list')}>Detailed list</button>
          <button disabled={!status.connected} onClick={() => void run(`flash probe ${bank}`)}>Probe bank</button>
          <button disabled={!status.connected} onClick={() => void run(`flash info ${bank}`)}>Bank info</button>
        </div>
      </Card>

      <div className="stack">
        <Card title="Program and verify">
          <Field label="Image file"><PathInput value={image} onChange={setImage} extensions={['.bin', '.hex', '.elf', '.ihex', '.s19', '.srec']} /></Field>
          <Field label="Offset / address"><input value={offset} onChange={event => setOffset(event.target.value)} placeholder="optional" /></Field>
          <label className="check-row"><input type="checkbox" checked={erase} onChange={event => setErase(event.target.checked)} />Erase before write</label>
          <label className="check-row"><input type="checkbox" checked={unlock} onChange={event => setUnlock(event.target.checked)} />Unlock before write</label>
          <label className="check-row"><input type="checkbox" checked={verifyReset} onChange={event => setVerifyReset(event.target.checked)} />Verify and reset</label>
          <OutputPanel output={`${writeImageCommand}\n${programCommand}`} />
          <div className="button-row">
            <button className="primary" disabled={!status.connected} onClick={() => void run(writeImageCommand)}>Write image</button>
            <button disabled={!status.connected} onClick={() => void run(programCommand)}>Program helper</button>
            <button disabled={!status.connected} onClick={() => void run(`verify_image ${quotedImage}${offset ? ` ${offset}` : ''}`)}>Verify</button>
          </div>
        </Card>

        <Card title="Erase and protect">
          <div className="form-grid three">
            <Field label="Bank"><input value={bank} onChange={event => setBank(event.target.value)} /></Field>
            <Field label="First sector"><input value={firstSector} onChange={event => setFirstSector(event.target.value)} /></Field>
            <Field label="Last sector"><input value={lastSector} onChange={event => setLastSector(event.target.value)} /></Field>
          </div>
          <div className="button-row">
            <button className="danger" disabled={!status.connected} onClick={() => void run(`flash erase_sector ${bank} ${firstSector} ${lastSector}`)}>Erase sectors</button>
            <button disabled={!status.connected} onClick={() => void run(`flash erase_check ${bank}`)}>Erase check</button>
            <button disabled={!status.connected} onClick={() => void run(`flash protect_check ${bank}`)}>Protect check</button>
          </div>
          <div className="form-grid">
            <Field label="Address"><input value={eraseAddress} onChange={event => setEraseAddress(event.target.value)} /></Field>
            <Field label="Length"><input value={eraseLength} onChange={event => setEraseLength(event.target.value)} /></Field>
          </div>
          <div className="button-row">
            <button className="danger" disabled={!status.connected} onClick={() => void run(`flash erase_address ${eraseAddress} ${eraseLength}`)}>Erase address range</button>
            <label className="check-row compact"><input type="checkbox" checked={protectOn} onChange={event => setProtectOn(event.target.checked)} />Protect on</label>
            <button disabled={!status.connected} onClick={() => void run(`flash protect ${bank} ${firstSector} ${lastSector} ${protectOn ? 'on' : 'off'}`)}>Apply protection</button>
          </div>
        </Card>
      </div>
    </div>
  );
}
