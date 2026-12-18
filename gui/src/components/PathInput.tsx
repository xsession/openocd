import { useState } from 'react';
import type { DirListing } from '../../shared/protocol';
import { useOpenOcd } from '../state/OpenOcdContext';

/**
 * A path field with a Browse button. The panel lists folders of the machine the bridge (and so OpenOCD) runs on, so a
 * chosen path is one OpenOCD can open. Every field that takes a file or folder path uses this; the path-field test
 * fails on a bare <input> under a label that names a file, folder, directory, executable or path.
 */
export function PathInput({ value, onChange, mode = 'file', extensions = [], placeholder, title }: {
  value: string;
  onChange: (value: string) => void;
  /** file: pick an existing file; save: a folder and a typed name; dir: a folder. */
  mode?: 'file' | 'save' | 'dir';
  extensions?: string[];
  placeholder?: string;
  title?: string;
}) {
  const { bridge, session } = useOpenOcd();
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const filter = all ? [] : extensions;

  async function show(path: string, onlyThese = filter) {
    setError('');
    try {
      const found = await bridge.listDir({ path, kind: mode === 'dir' ? 'dir' : 'file', extensions: onlyThese, base: session.cwd || '.' });
      setListing(found);
      if (found.error) setError(found.error);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    }
  }

  function open() {
    if (listing) { setListing(null); return; }
    // save: the folder part of the typed path; a bare name starts in OpenOCD's working folder
    void show(mode === 'save' ? (/[/\\]/u.test(value) ? value.replace(/[/\\][^/\\]*$/u, '') || value.slice(0, 1) : '') : value);
  }

  const join = (name: string) => (listing ? `${listing.path.replace(/[/\\]+$/u, '')}${listing.sep}${name}` : name);
  const name = (value.split(/[/\\]/u).pop() || '').trim();

  return (
    <span className="path-input">
      <span className="path-input-row">
        <input value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} spellCheck={false} />
        <button type="button" className="path-browse" title={title ?? (mode === 'dir' ? 'Choose a folder' : 'Choose a file')}
          aria-expanded={Boolean(listing)} onClick={event => { event.preventDefault(); open(); }}>Browse…</button>
      </span>
      {(listing || error) && (
        <span className="path-panel" role="group" aria-label="Choose a path" onClick={event => {
          // the field is a <label>: a click on the panel must not jump to the text box (inputs and drop-downs keep theirs)
          const target = event.target as HTMLElement;
          if (!target.closest('input, select')) event.preventDefault();
        }}>
          {listing && (
            <span className="path-panel-bar">
              <button type="button" disabled={!listing.parent} title="Up one folder" onClick={() => void show(listing.parent)}>↑</button>
              <button type="button" title="Home folder" onClick={() => void show(listing.home)}>⌂</button>
              {listing.roots.length > 1 && (
                <select aria-label="Drive" value="" onChange={event => event.target.value && void show(event.target.value)}>
                  <option value="">Drive</option>
                  {listing.roots.map(root => <option key={root} value={root}>{root}</option>)}
                </select>
              )}
              <code className="path-panel-where" title={listing.path}>{listing.path}</code>
              {extensions.length > 0 && mode !== 'dir' && (
                <span className="path-panel-all"><input type="checkbox" aria-label="Show all files" checked={all}
                  onChange={event => { setAll(event.target.checked); void show(listing.path, event.target.checked ? [] : extensions); }} />all files</span>
              )}
            </span>
          )}
          {error && <span className="path-panel-error">{error}</span>}
          {listing && (
            <span className="path-panel-list">
              {listing.entries.map(entry => (
                <button type="button" key={entry.name} className={`path-entry ${entry.dir ? 'dir' : 'file'} ${entry.name === listing.selected ? 'selected' : ''}`}
                  onClick={() => {
                    if (entry.dir) { void show(join(entry.name)); return; }
                    onChange(join(entry.name));
                    setListing(null);
                  }}>
                  <span>{entry.dir ? '📁' : '📄'} {entry.name}</span>
                  {!entry.dir && <small>{entry.size.toLocaleString()} B</small>}
                </button>
              ))}
              {!listing.entries.length && <span className="path-panel-empty">Nothing to choose here.</span>}
              {listing.more > 0 && <span className="path-panel-empty">{listing.more} more not shown.</span>}
            </span>
          )}
          {listing && (mode === 'dir' || mode === 'save') && (
            <span className="path-panel-bar">
              <span className="path-panel-space" />
              <button type="button" className="primary" onClick={() => {
                onChange(mode === 'dir' ? listing.path : join(name || 'dump.bin'));
                setListing(null);
              }}>{mode === 'dir' ? 'Use this folder' : 'Save here'}</button>
            </span>
          )}
        </span>
      )}
    </span>
  );
}
