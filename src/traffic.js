// Recordings of live traffic, one for each container. They live outside the page's parts, so
// one goes on while you look at another service, until it is stopped or the page closes.
import { useSyncExternalStore } from 'react';

const MAX = 2000; // events kept for each recording; the counts go on
const recordings = new Map();
const EMPTY = { state: 'off', error: '', events: [], groups: [], total: 0, paused: false };

class Recording {
  constructor(id) {
    this.id = id;
    this.listeners = new Set();
    this.view = EMPTY;
    this.wipe();
  }

  wipe() {
    this.events = [];
    this.groups = new Map(); // topic or bucket -> counts
    this.total = 0;
    this.n = 0;
  }

  publish(change = {}) {
    this.view = { ...this.view, ...change, events: this.events.slice(), groups: [...this.groups.values()], total: this.total };
    for (const l of this.listeners) l();
  }

  add(e) {
    this.n += 1;
    this.events.unshift({ ...e, n: this.n });
    if (this.events.length > MAX) this.events.length = MAX;
    if (e.kind === 'client') return;
    this.total += 1;
    const name = e.kind === 'message' ? e.topic : e.bucket || '(no bucket)';
    const g = this.groups.get(name) || { name, count: 0, in: 0, out: 0, failed: 0 };
    if (!this.groups.has(name) && this.groups.size >= 5000) this.groups.delete(this.groups.keys().next().value);
    // Kept as a new object, so the list knows it changed.
    this.groups.set(name, { ...g, count: g.count + 1, in: g.in + (e.size ?? e.in ?? 0), out: g.out + (e.out || 0), failed: g.failed + (e.status >= 400 ? 1 : 0), at: e.at, last: e });
  }

  async start(kind, login = {}) {
    this.stop();
    const abort = new AbortController();
    this.abort = abort;
    this.publish({ state: 'connecting', error: '', paused: false });
    let dirty = false;
    const flush = setInterval(() => { if (dirty && !this.view.paused) { dirty = false; this.publish(); } }, 200);
    let why = '';
    try {
      const res = await fetch(`/api/containers/${this.id}/traffic`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, ...login }), signal: abort.signal });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Quay answered ${res.status}.`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let rest = ''; ;) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (rest + value).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const e = JSON.parse(line);
          if (e.kind === 'state') { if (e.state === 'live') this.publish({ state: 'live' }); else why = e.why; } else if (e.kind !== 'beat') { this.add(e); dirty = true; }
        }
      }
      why ||= 'The connection ended.';
    } catch (err) {
      why = err.message;
    } finally {
      clearInterval(flush);
    }
    if (this.abort === abort) { this.abort = null; this.publish({ state: 'failed', error: why }); }
  }

  stop() {
    const { abort } = this;
    this.abort = null;
    abort?.abort();
    this.publish({ state: 'off', error: '', paused: false });
  }

  clear() { this.wipe(); this.publish(); }
  pause(on) { this.publish({ paused: on }); }
}

export function recordingOf(id) {
  if (!recordings.has(id)) recordings.set(id, new Recording(id));
  return recordings.get(id);
}

/** What a recording shows now. Drawing follows by itself. */
export function useRecording(id) {
  const r = recordingOf(id);
  return useSyncExternalStore((l) => { r.listeners.add(l); return () => r.listeners.delete(l); }, () => r.view);
}
