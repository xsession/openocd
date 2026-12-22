import { useState } from 'react';
import { explainFault, hex, readFault, type FaultReport, type FaultState } from '../../shared/cortexFault';
import { useOpenOcd } from '../state/OpenOcdContext';
import { Card, OutputPanel } from './common';

export function CrashPage() {
  const { sendCommand, status } = useOpenOcd();
  const [report, setReport] = useState<FaultReport>();
  const [state, setState] = useState<FaultState>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function read(halt: boolean) {
    setBusy(true); setError(''); setReport(undefined); setState(undefined);
    try {
      if (halt) await sendCommand('halt');
      const found = await readFault(sendCommand);
      setState(found);
      setReport(explainFault(found));
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }

  return (
    <div className="two-column-page">
      <div className="stack">
        <Card title="Why did it crash?" subtitle="Reads the fault registers and the saved registers of a Cortex-M; changes nothing in its memory">
          <div className="button-row">
            <button className="primary" disabled={!status.connected || busy} onClick={() => void read(true)}>Halt and explain</button>
            <button disabled={!status.connected || busy} onClick={() => void read(false)}>It is halted already</button>
          </div>
          <p className="muted">Halting stops the firmware: motors, heaters and power stages keep their last state. Do not reset first: a reset clears the fault registers.</p>
          {error && <p className="error-text" role="alert">{error}</p>}
          {report && (
            <>
              <h3>{report.headline}</h3>
              {report.causes.map(cause => <p key={cause.name}><strong>{cause.text}</strong> <code>{cause.name}</code><br /><span className="muted">{cause.advice}</span></p>)}
              {report.notes.map(note => <p key={note}>{note}</p>)}
            </>
          )}
        </Card>
      </div>
      <div className="stack">
        <Card title="Where" subtitle="The registers the processor saved when it happened" actions={report && <button onClick={() => void navigator.clipboard.writeText(report.text)}>Copy report</button>}>
          {state?.frame ? (
            <div className="table-wrap"><table><tbody>
              <tr><td>It stopped at (PC)</td><td className="mono strong">{hex(state.frame.pc)}</td><td><button className="ghost" onClick={() => void sendCommand(`arm disassemble ${hex(state.frame!.pc)} 4`).catch(() => undefined)}>Disassemble to log</button></td></tr>
              <tr><td>Called from (LR)</td><td className="mono strong">{hex(state.frame.lr)}</td><td /></tr>
              <tr><td>Stack in use</td><td className="mono">{state.frame.stack}, {hex(state.frame.address)}</td><td /></tr>
            </tbody></table></div>
          ) : <p className="muted">{report ? 'No saved registers found.' : 'Read the target first.'}</p>}
          <OutputPanel output={report?.text ?? ''} empty="The report as text appears here." />
          <p className="muted">For the function and source line, paste the report into embeddyn Lab → Logs → “Paste a report…” with the ELF file chosen, or run <code>arm-none-eabi-addr2line -e firmware.elf -f &lt;PC&gt;</code>.</p>
        </Card>
      </div>
    </div>
  );
}
