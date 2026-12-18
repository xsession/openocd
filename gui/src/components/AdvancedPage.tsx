import { useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { tclQuote } from '../utils/tcl';
import { PathInput } from './PathInput';
import { Card, Field, OutputPanel } from './common';

const rtosTypes = ['auto', 'FreeRTOS', 'Zephyr', 'ThreadX', 'embKernel', 'eCos', 'Linux', 'Chromium-EC', 'RIOT', 'uCOS-III', 'nuttx', 'mqx', 'rtkernel', 'chibios', 'hwthread'];

export function AdvancedPage() {
  const { sendCommand, status } = useOpenOcd();
  const [output, setOutput] = useState('');
  const [nandBank, setNandBank] = useState('0');
  const [nandFile, setNandFile] = useState('nand-image.bin');
  const [nandOffset, setNandOffset] = useState('0x0');
  const [nandLength, setNandLength] = useState('0x10000');
  const [oobMode, setOobMode] = useState('oob_softecc');
  const [pldName, setPldName] = useState('0');
  const [pldFile, setPldFile] = useState('bitstream.bit');
  const [svfFile, setSvfFile] = useState('program.svf');
  const [xsvfTap, setXsvfTap] = useState('plain');
  const [xsvfFile, setXsvfFile] = useState('program.xsvf');
  const [rtosTarget, setRtosTarget] = useState('');
  const [rtosType, setRtosType] = useState('auto');

  async function run(command: string) {
    const result = await sendCommand(command).catch(error => String(error));
    setOutput(result);
  }

  return (
    <div className="page-grid">
      <div className="two-column-page no-page-margin">
        <Card title="NAND flash" subtitle="NAND devices are configured separately from NOR flash banks">
          <div className="form-grid three">
            <Field label="Bank"><input value={nandBank} onChange={event => setNandBank(event.target.value)} /></Field>
            <Field label="Offset"><input value={nandOffset} onChange={event => setNandOffset(event.target.value)} /></Field>
            <Field label="Length"><input value={nandLength} onChange={event => setNandLength(event.target.value)} /></Field>
          </div>
          <Field label="Image file"><PathInput value={nandFile} onChange={setNandFile} /></Field>
          <Field label="OOB mode">
            <select value={oobMode} onChange={event => setOobMode(event.target.value)}>
              <option value="oob_softecc">oob_softecc</option>
              <option value="oob_softecc_kw">oob_softecc_kw</option>
              <option value="oob_raw">oob_raw</option>
              <option value="oob_only">oob_only</option>
            </select>
          </Field>
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void run('nand list')}>List</button>
            <button disabled={!status.connected} onClick={() => void run(`nand probe ${nandBank}`)}>Probe</button>
            <button disabled={!status.connected} onClick={() => void run(`nand info ${nandBank}`)}>Info</button>
            <button disabled={!status.connected} onClick={() => void run(`nand check_bad_blocks ${nandBank} ${nandOffset} ${nandLength}`)}>Bad blocks</button>
            <button className="danger" disabled={!status.connected} onClick={() => void run(`nand erase ${nandBank} ${nandOffset} ${nandLength}`)}>Erase range</button>
            <button className="primary" disabled={!status.connected} onClick={() => void run(`nand write ${nandBank} ${tclQuote(nandFile)} ${nandOffset} ${oobMode}`)}>Write</button>
            <button disabled={!status.connected} onClick={() => void run(`nand verify ${nandBank} ${tclQuote(nandFile)} ${nandOffset} ${oobMode}`)}>Verify</button>
            <button disabled={!status.connected} onClick={() => void run(`nand dump ${nandBank} ${tclQuote(nandFile)} ${nandOffset} ${nandLength} ${oobMode}`)}>Dump</button>
          </div>
        </Card>

        <Card title="RTOS awareness" subtitle="Configure thread awareness for a target before attaching GDB">
          <Field label="Target instance" hint="Use target names from the Targets page">
            <input value={rtosTarget} onChange={event => setRtosTarget(event.target.value)} placeholder="stm32f4x.cpu" />
          </Field>
          <Field label="RTOS type">
            <select value={rtosType} onChange={event => setRtosType(event.target.value)}>
              {rtosTypes.map(type => <option key={type} value={type.trim()}>{type.trim()}</option>)}
            </select>
          </Field>
          <div className="button-row">
            <button className="primary" disabled={!status.connected || !rtosTarget.trim()} onClick={() => void run(`${rtosTarget.trim()} configure -rtos ${rtosType}`)}>Configure RTOS</button>
            <button disabled={!status.connected || !rtosTarget.trim()} onClick={() => void run(`${rtosTarget.trim()} configure -rtos auto`)}>Auto detect</button>
            <button disabled={!status.connected} onClick={() => void run('target names')}>Target names</button>
          </div>
          <p className="muted">Thread awareness is target-specific and normally configured before examination. Incorrect RTOS symbols can produce unreliable thread data.</p>
        </Card>
      </div>

      <div className="two-column-page no-page-margin">
        <Card title="PLD configuration" subtitle="Program configurable logic through OpenOCD PLD drivers">
          <div className="form-grid">
            <Field label="PLD device"><input value={pldName} onChange={event => setPldName(event.target.value)} /></Field>
            <Field label="Bitstream file"><PathInput value={pldFile} onChange={setPldFile} extensions={['.bit', '.bin', '.jed', '.svf']} /></Field>
          </div>
          <div className="button-row">
            <button disabled={!status.connected} onClick={() => void run('pld devices')}>List PLDs</button>
            <button className="primary" disabled={!status.connected} onClick={() => void run(`pld load ${pldName} ${tclQuote(pldFile)}`)}>Load PLD</button>
          </div>
        </Card>

        <Card title="SVF and XSVF playback" subtitle="Boundary-scan programming and test vector execution">
          <div className="form-grid">
            <Field label="SVF file"><PathInput value={svfFile} onChange={setSvfFile} extensions={['.svf']} /></Field>
            <Field label="XSVF file"><PathInput value={xsvfFile} onChange={setXsvfFile} extensions={['.xsvf']} /></Field>
          </div>
          <Field label="XSVF tap"><input value={xsvfTap} onChange={event => setXsvfTap(event.target.value)} /></Field>
          <div className="button-row">
            <button className="primary" disabled={!status.connected} onClick={() => void run(`svf ${tclQuote(svfFile)} -progress`)}>Run SVF</button>
            <button className="primary" disabled={!status.connected} onClick={() => void run(`xsvf ${xsvfTap} ${tclQuote(xsvfFile)} quiet`)}>Run XSVF</button>
            <button disabled={!status.connected} onClick={() => void run('scan_chain')}>Scan chain</button>
          </div>
        </Card>
      </div>

      <Card title="Advanced operation output">
        <OutputPanel output={output} empty="NAND, RTOS, PLD, SVF, and XSVF operation output appears here." />
      </Card>
    </div>
  );
}
