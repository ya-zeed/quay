import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { bytes, clockTime, percent } from '../format.js';

// Validated for the dark chart surface (#132034) with the dataviz palette checker.
const SERIES_1 = '#338ced';
const SERIES_2 = '#e76624';

const rate = (n) => (n == null ? '–' : `${bytes(n)}/s`);

function niceMax(value) {
  if (!(value > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (value <= step * pow) return step * pow;
  return 10 * pow;
}

/** One measure over time. Never two scales: each measure gets its own chart. */
function LineChart({ title, points, series, format, floor = 0 }) {
  const box = useRef(null);
  const [hover, setHover] = useState(null);
  const width = 400;
  const height = 80;
  const times = points.map((p) => p.t);
  const t0 = times[0];
  const t1 = times[times.length - 1];
  const span = Math.max(1, t1 - t0);
  const peak = Math.max(0, ...series.flatMap((s) => points.map((p) => p[s.key] ?? 0)));
  const top = Math.max(niceMax(peak), floor);
  const x = (t) => ((t - t0) / span) * width;
  const y = (v) => height - 2 - (v / top) * (height - 6);

  const paths = useMemo(
    () => series.map((s) => {
      let d = '';
      let pen = false;
      for (const p of points) {
        const v = p[s.key];
        if (v == null) {
          pen = false;
          continue;
        }
        d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(v).toFixed(1)}`;
        pen = true;
      }
      return d;
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, series, top],
  );

  const onMove = (e) => {
    const rect = box.current.getBoundingClientRect();
    const t = t0 + ((e.clientX - rect.left) / rect.width) * span;
    let best = 0;
    for (let i = 1; i < points.length; i += 1) if (Math.abs(points[i].t - t) < Math.abs(points[best].t - t)) best = i;
    setHover(best);
  };

  const last = points[points.length - 1];
  const shown = hover != null ? points[hover] : null;
  const summary = series.map((s) => `${s.name} now ${format(last?.[s.key])}`).join(', ');

  return (
    <figure className="chart" aria-label={`${title}, last ${Math.round(span / 60000)} minutes. ${summary}. Peak ${format(peak)}.`}>
      <figcaption>
        <strong>{title}</strong>
        {series.length > 1 ? (
          <span className="chart-legend">
            {series.map((s) => (
              <span key={s.key}><i style={{ background: s.color }} />{s.name} <b>{format(last?.[s.key])}</b></span>
            ))}
          </span>
        ) : (
          <span className="chart-now">{format(last?.[series[0].key])}</span>
        )}
      </figcaption>
      <div className="chart-plot" ref={box} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <span className="chart-top">{format(top)}</span>
        <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" x2={width} y1={y(top)} y2={y(top)} className="chart-grid" />
          <line x1="0" x2={width} y1={y(top / 2)} y2={y(top / 2)} className="chart-grid" />
          <line x1="0" x2={width} y1={height - 1} y2={height - 1} className="chart-axis" />
          {paths.map((d, i) => <path key={series[i].key} d={d} fill="none" stroke={series[i].color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />)}
        </svg>
        {shown ? (
          <>
            <div className="chart-cross" style={{ left: `${(x(shown.t) / width) * 100}%` }} />
            {series.map((s) => (shown[s.key] == null ? null : (
              <div key={s.key} className="chart-dot" style={{ left: `${(x(shown.t) / width) * 100}%`, top: `${(y(shown[s.key]) / height) * 100}%`, background: s.color }} />
            )))}
            <div className={`chart-tip${x(shown.t) / width > 0.6 ? ' is-left' : ''}`} style={{ left: `${(x(shown.t) / width) * 100}%` }}>
              <time>{clockTime(shown.t)}</time>
              {series.map((s) => (
                <span key={s.key}><i style={{ background: s.color }} /><b>{format(shown[s.key])}</b>{series.length > 1 ? ` ${s.name}` : ''}</span>
              ))}
            </div>
          </>
        ) : null}
      </div>
      <div className="chart-x"><time>{clockTime(t0)}</time><time>{clockTime(t1)}</time></div>
    </figure>
  );
}

export default function MetricsCharts({ containerId }) {
  const [points, setPoints] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = () => api.metrics(containerId).then((r) => alive && setPoints(r.points)).catch(() => {});
    load();
    const timer = setInterval(() => !document.hidden && load(), 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [containerId]);

  if (!points) return null;
  if (points.length < 2) return <p className="muted">Collecting the first samples. Charts appear in a few seconds and keep the last hour.</p>;
  const hasNetwork = points.some((p) => p.rx != null);
  return (
    <div className="charts">
      <LineChart title="CPU" points={points} series={[{ key: 'cpu', name: 'CPU', color: SERIES_1 }]} format={percent} floor={1} />
      <LineChart title="Memory" points={points} series={[{ key: 'mem', name: 'Memory', color: SERIES_1 }]} format={bytes} />
      {hasNetwork ? (
        <LineChart
          title="Network"
          points={points}
          series={[{ key: 'rx', name: 'received', color: SERIES_1 }, { key: 'tx', name: 'sent', color: SERIES_2 }]}
          format={rate}
          floor={1024}
        />
      ) : null}
    </div>
  );
}
