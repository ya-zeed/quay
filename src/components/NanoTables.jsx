import { useCallback, useEffect, useState } from 'react';
import { nanoDatabase, setNanoDatabase } from '../../shared/manage.js';
import { isUp, statusOf } from '../../shared/runtime.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { download } from '../format.js';

/** Why Quay cannot look, and the file to do it by hand. */
function ByHand({ why, notify }) {
  const save = async () => {
    try {
      download('nanomdm-schema.sql', (await api.nanoSchema()).sql);
    } catch (err) {
      notify(err.message, 'bad');
    }
  };
  return (
    <section>
      <h3>NanoMDM tables</h3>
      <div className="finding finding-info sim-trust">
        <p>Quay cannot check whether NanoMDM’s tables exist: {why}. NanoMDM does not create them itself. If its log says a relation does not exist, run this file once in its database.</p>
        <button type="button" className="btn btn-small" onClick={save}>Download the SQL file</button>
      </div>
    </section>
  );
}

/** NanoMDM does not make its own tables. Shown while its database has none, or cannot be checked. */
export default function NanoTables({ svc }) {
  const stack = useStore((s) => s.stack);
  const editStack = useStore((s) => s.editStack);
  const notify = useStore((s) => s.notify);
  const db = nanoDatabase(stack, svc);
  const container = useStore((s) => (db?.service ? s.matched[db.service] : null));
  const nanoUp = useStore((s) => isUp(statusOf(s.matched[svc.id])));
  const [found, setFound] = useState(null);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const running = isUp(statusOf(container));
  const containerId = container?.id;
  const database = db?.database;

  const look = useCallback(async () => {
    try {
      setFound((await api.manage(containerId, 'postgres', { action: 'nanoState', database })).message);
      setFailed('');
    } catch (err) {
      setFound(null);
      setFailed(err.message);
    }
  }, [containerId, database]);
  useEffect(() => {
    setFound(null);
    if (running && database) look();
  }, [running, database, look]);

  if (!db) return null;
  if (db.problem) return <ByHand why={db.problem} notify={notify} />;
  if (!running && !nanoUp) return null; // nothing is deployed yet
  if (!running) return <ByHand why={`${db.service} is not running`} notify={notify} />;
  if (failed) return <ByHand why={`${db.service} answered “${failed.replace(/\.$/, '')}”`} notify={notify} />;
  if (!found || found.state === 'ready') return null;
  const taken = found.state === 'taken';
  const own = `${svc.id}`.replace(/[^A-Za-z0-9_]/g, '_');
  const create = async () => {
    setBusy(true);
    try {
      const target = taken ? own : database;
      const { message } = await api.manage(containerId, 'postgres', { action: 'nanoTables', database: target, user: db.user });
      let changed = false;
      if (taken) editStack((next) => { changed = setNanoDatabase(next, svc.id, target); });
      notify(taken ? (changed ? `${message} Deploy ${svc.id} to use it.` : `${message} Now set the database in ${svc.id}’s address to ${target}, and deploy it.`) : message, 'ok');
      if (!taken) await look();
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3>NanoMDM tables</h3>
      <div className="finding finding-warn sim-trust">
        <p>
          {taken
            ? `NanoMDM’s tables are not in ${database}, and cannot go there: another application has tables with the same names (${found.taken.join(', ')}). Give NanoMDM a database of its own on ${db.service}.`
            : `NanoMDM does not create its own tables, and ${found.state === 'missing' ? `the database ${database} does not exist yet` : `the database ${database} has none`}. Until it does, NanoMDM answers every request with an error.`}
        </p>
        <button type="button" className="btn btn-small" disabled={busy} onClick={create}>{busy ? 'Working…' : taken ? `Create the database ${own}` : 'Create the tables'}</button>
      </div>
    </section>
  );
}
