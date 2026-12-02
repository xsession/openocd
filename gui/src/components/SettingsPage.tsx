import { useOpenOcd } from '../state/OpenOcdContext';
import type { GuiSettings } from '../types';
import { Card, Field } from './common';

export function SettingsPage() {
  const { settings, setSettings, reconnectBridge, wsConnected } = useOpenOcd();

  function update<K extends keyof GuiSettings>(key: K, value: GuiSettings[K]) {
    setSettings({ ...settings, [key]: value });
  }

  return (
    <div className="two-column-page">
      <Card title="Bridge connection" subtitle="The local TypeScript bridge provides TCP, process, and filesystem access">
        <Field label="WebSocket bridge URL" hint="Default: ws://127.0.0.1:4500">
          <input value={settings.wsUrl} onChange={event => update('wsUrl', event.target.value)} />
        </Field>
        <div className="button-row">
          <button className="primary" onClick={() => void reconnectBridge()}>Reconnect bridge</button>
          <span className={`status-pill ${wsConnected ? 'active' : ''}`}><i />{wsConnected ? 'connected' : 'offline'}</span>
        </div>
        <Field label="Command timeout (ms)">
          <input type="number" value={settings.commandTimeoutMs} onChange={event => update('commandTimeoutMs', Number(event.target.value))} />
        </Field>
      </Card>

      <Card title="OpenOCD Tcl endpoint" subtitle="Default endpoint used by Connect and automatic launch">
        <div className="form-grid">
          <Field label="Host"><input value={settings.host} onChange={event => update('host', event.target.value)} /></Field>
          <Field label="Port"><input type="number" value={settings.port} onChange={event => update('port', Number(event.target.value))} /></Field>
        </div>
        <Field label="Theme">
          <select value={settings.theme} onChange={event => update('theme', event.target.value as 'dark' | 'light')}>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </Field>
        <p className="muted">
          Security note: the bridge is bound to loopback and intended for local debugging. Do not expose it to untrusted networks.
        </p>
      </Card>
    </div>
  );
}
