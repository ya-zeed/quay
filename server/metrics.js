// Keeps an hour of CPU, memory and network samples per container, so charts survive a
// page reload. Sampling runs whether or not a browser is open.
import { getRuntime } from './docker.js';

const INTERVAL = 10000;
const KEEP = 360;
const series = new Map();

async function sample() {
  let runtime;
  try {
    runtime = await getRuntime();
  } catch {
    return;
  }
  if (!runtime?.docker?.connected) return;
  const now = Date.now();
  const alive = new Set();
  for (const c of runtime.containers) {
    alive.add(c.id);
    if (c.state !== 'running') continue;
    if (!series.has(c.id)) series.set(c.id, []);
    const points = series.get(c.id);
    points.push({ t: now, cpu: c.cpu, mem: c.mem, rx: c.rx, tx: c.tx });
    if (points.length > KEEP) points.splice(0, points.length - KEEP);
  }
  for (const id of series.keys()) if (!alive.has(id)) series.delete(id);
}

export function startMetrics() {
  sample();
  setInterval(sample, INTERVAL).unref();
}

/** Samples for one container, with network counters turned into bytes per second. */
export function metricsFor(id) {
  const points = series.get(id) || [];
  return points.map((p, i) => {
    const prev = points[i - 1];
    const seconds = prev ? (p.t - prev.t) / 1000 : 0;
    const rate = (now, before) => (prev && seconds > 0 && now != null && before != null && now >= before ? (now - before) / seconds : null);
    return { t: p.t, cpu: p.cpu, mem: p.mem, rx: rate(p.rx, prev?.rx), tx: rate(p.tx, prev?.tx) };
  });
}
