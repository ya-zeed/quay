import { useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { Check, Plus, RefreshCw, Search } from 'lucide-react';
import { detectKind } from '../../shared/templates.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { bytes } from '../format.js';
import { placeAt } from '../place.js';
import Dialog from './Dialog.jsx';
import KindIcon from './KindIcon.jsx';

function age(ms) {
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days < 1) return 'today';
  if (days < 2) return 'yesterday';
  if (days < 60) return `${days} days ago`;
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

// Lists the images Docker already has on this machine. Adds one to the canvas as a new
// service, or, when opened from a service's settings, sets that service's image.
export default function ImagesDialog({ pickFor, point }) {
  const connected = useStore((s) => s.runtime.docker.connected);
  const services = useStore((s) => s.stack.services);
  const closeDialog = useStore((s) => s.closeDialog);
  const addFromImage = useStore((s) => s.addFromImage);
  const updateService = useStore((s) => s.updateService);
  const notify = useStore((s) => s.notify);
  const flow = useReactFlow();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [added, setAdded] = useState([]);
  const search = useRef(null);

  const load = () => {
    setError('');
    setData(null);
    api.images().then(setData).catch((err) => setError(err.message));
  };
  useEffect(() => {
    if (connected) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);
  useEffect(() => { search.current?.focus(); }, [data]);

  const rows = useMemo(() => {
    const all = (data?.images || []).flatMap((img) => img.tags.map((ref) => ({ ...img, ref })));
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((r) => words.every((w) => r.ref.toLowerCase().includes(w)));
  }, [data, query]);
  const total = (data?.images || []).reduce((sum, img) => sum + img.size, 0);
  const onCanvas = (ref) => services.filter((s) => s.source?.image === ref).map((s) => s.id);

  const add = (row) => {
    const id = addFromImage({ ref: row.ref, exposedPorts: row.exposedPorts, volumes: row.volumes }, placeAt(flow, point, added.length));
    setAdded((list) => [...list, row.ref]);
    notify(`Added ${id} from ${row.ref}. Check its settings, then deploy it.`, 'ok');
  };
  const use = (row) => {
    updateService(pickFor, (s) => {
      s.source.type = 'image';
      s.source.image = row.ref;
    });
    notify(`${pickFor} now uses ${row.ref}.`);
    closeDialog();
  };

  return (
    <Dialog
      title={pickFor ? `Choose an image for ${pickFor}` : 'Images on this machine'}
      size="lg"
      onClose={closeDialog}
      footer={(
        <>
          <span className="muted">
            {data ? `${data.images.length} image${data.images.length === 1 ? '' : 's'}, ${bytes(total)} on disk${data.untagged ? `. ${data.untagged} unnamed build leftover${data.untagged === 1 ? ' is' : 's are'} not listed.` : ''}` : ''}
          </span>
          <span className="spacer" />
          <button type="button" className="btn" disabled={!connected} onClick={load}><RefreshCw size={14} />Refresh</button>
          <button type="button" className="btn btn-primary" onClick={closeDialog}>{added.length ? 'Done' : 'Close'}</button>
        </>
      )}
    >
      {!connected ? (
        <p className="empty">Docker is not running, so its images cannot be listed. Start Docker and open this again.</p>
      ) : error ? (
        <p className="empty">The images could not be listed: {error}</p>
      ) : !data ? (
        <p className="empty">Reading the images…</p>
      ) : !data.images.length ? (
        <p className="empty">Docker has no images on this machine yet. Deploy a service or run “docker pull” and they appear here.</p>
      ) : (
        <>
          <label className="search-field">
            <Search size={15} />
            <span className="sr-only">Filter images by name</span>
            <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by name or tag" spellCheck={false} autoComplete="off" />
          </label>
          {rows.length ? (
            <ul className="image-list">
              {rows.map((r) => {
                const here = onCanvas(r.ref);
                const justAdded = added.includes(r.ref);
                return (
                  <li key={`${r.id}:${r.ref}`}>
                    <span className="node-icon"><KindIcon kind={detectKind(r.ref)} size={18} /></span>
                    <div className="image-main">
                      <span className="mono image-ref" title={r.ref}>{r.ref}</span>
                      <span className="muted image-meta">
                        {bytes(r.size)}, built {age(r.created)}
                        {r.exposedPorts.length ? `, port${r.exposedPorts.length === 1 ? '' : 's'} ${[...new Set(r.exposedPorts.map((p) => p.port))].join(', ')}` : ''}
                        {here.length ? `. On the canvas as ${here.join(', ')}` : r.usedBy.length ? `. Used by ${r.usedBy.slice(0, 3).join(', ')}${r.usedBy.length > 3 ? ` and ${r.usedBy.length - 3} more` : ''}` : ''}
                      </span>
                    </div>
                    {pickFor ? (
                      <button type="button" className="btn" onClick={() => use(r)}>Use this image</button>
                    ) : (
                      <button type="button" className="btn" onClick={() => add(r)}>
                        {justAdded ? <Check size={14} /> : <Plus size={14} />}{justAdded ? 'Add another' : 'Add to canvas'}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="empty">No image matches “{query}”.</p>
          )}
        </>
      )}
    </Dialog>
  );
}
