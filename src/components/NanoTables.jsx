import { useCallback, useEffect, useState } from 'react';
import { nanoDatabase, setNanoDatabase } from '../../shared/manage.js';
import { isUp, statusOf } from '../../shared/runtime.js';
import { api } from '../api.js';
import { useStore } from '../store.js';

/** NanoMDM does not make its own tables. Shown while its database has none. */
export default function NanoTables({ svc }) {
  const stack = useStore((s) => s.stack);
  const editStack = useStore((s) => s.editStack);
  const notify = useStore((s) => s.notify);
  const db = nanoDatabase(stack, svc);
  const container = useStore((s) => (db ? s.matched[db.service] : null));
  const [found, setFound] = useState(null);
  const [busy, setBusy] = useState(false);
  const running = isUp(statusOf(container));
  const containerId = container?.id;
  const database = db?.database;

  const look = useCallback(async () => {
    try {
      setFound((await api.manage(containerId, 'postgres', { action: 'nanoState', database })).message);
    } catch {
      setFound(null); // it is still starting; the next change of state asks again
    }
  }, [containerId, database]);
  useEffect(() => {
    setFound(null);
    if (running && database) look();
  }, [running, database, look]);

  if (!db || !running || !found || found.state === 'ready') return null;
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
