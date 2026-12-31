// The optional three-tier view: every service belongs to the presentation, application or
// data tier, and the canvas can line the cards up in those three columns.
import { SIM_KINDS } from './simulators.js';
import { KINDS } from './templates.js';

export const TIERS = [
  { id: 'presentation', label: 'Presentation', hint: 'Sites and the proxies in front of them' },
  { id: 'application', label: 'Application', hint: 'APIs and the services that do the work' },
  { id: 'data', label: 'Data', hint: 'Databases, caches and message brokers' },
];

// The simulators are no part of the system itself, so they get a frame of their own under the tiers.
export const SIM_LANE = { id: 'simulators', label: 'Simulators', hint: 'For testing on this machine, never in production' };
const LANES = [...TIERS, SIM_LANE];
export const laneLabel = (id) => LANES.find((t) => t.id === id)?.label || '';

const PRESENTATION = new Set(['angular', 'proxy', 'nginx']);
const DATA = new Set(['postgres', 'mysql', 'mariadb', 'mongo', 'redis', 'mqtt', 'rabbitmq', 'nats', 'meilisearch', 'clickhouse', 'minio']);

/** The tier Quay picks from the kind of service, when the user has not chosen one. */
export function defaultTier(kind) {
  if (PRESENTATION.has(kind)) return 'presentation';
  if (DATA.has(kind)) return 'data';
  if (SIM_KINDS.includes(kind)) return SIM_LANE.id;
  return 'application';
}

/** A service's tier: the one chosen in its settings, otherwise the one its kind suggests. */
export function tierOf(svc) {
  return TIERS.some((t) => t.id === svc.tier) ? svc.tier : defaultTier(KINDS[svc.kind] ? svc.kind : 'custom');
}

const COLUMN = 330; // a card plus the gap beside it
const ROW = 190; // a card plus the gap under it
const TIER_GAP = 130; // extra room between two tiers, for the frames and the lines
const LANE_GAP = 120; // extra room above the simulators, for their frame and its title
const LANE_WIDTH = 4; // simulators in a row
const TALLEST = 5; // cards in a column before a tier grows a second column

/** Lines the services up as three tiers, left to right, keeping each tier's top-to-bottom order. */
export function tierLayout(services) {
  let x = 0;
  for (const tier of TIERS) {
    const members = services
      .filter((s) => tierOf(s) === tier.id)
      .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
    const columns = Math.max(1, Math.ceil(members.length / TALLEST));
    const perColumn = Math.max(1, Math.ceil(members.length / columns));
    members.forEach((s, i) => {
      s.position = { x: x + Math.floor(i / perColumn) * COLUMN, y: (i % perColumn) * ROW };
    });
    // An empty tier keeps its column, so the other two do not slide into its place.
    x += columns * COLUMN + TIER_GAP;
  }
  return placeSimulators(services);
}

// Each phone next to the server it talks to, so the lines between them stay short.
const LANE_ORDER = ['iphone', 'apple-server', 'samsung', 'google-server', 'windows'];
const isInLane = (s) => tierOf(s) === SIM_LANE.id;

/** Lines the simulators up in rows under everything else. */
function placeSimulators(services) {
  const rest = services.filter((s) => !isInLane(s));
  const left = rest.length ? Math.min(...rest.map((s) => s.position.x)) : 0;
  const top = rest.length ? Math.max(...rest.map((s) => s.position.y)) + ROW + LANE_GAP : 0;
  services.filter(isInLane)
    .sort((a, b) => LANE_ORDER.indexOf(a.kind) - LANE_ORDER.indexOf(b.kind))
    .forEach((s, i) => { s.position = { x: left + (i % LANE_WIDTH) * COLUMN, y: top + Math.floor(i / LANE_WIDTH) * ROW }; });
  return services;
}

/**
 * Moves the simulators back under the tiers when one of them sits among the other cards, as
 * after adding a card or opening a canvas from before they had a frame of their own. A row
 * the user dragged clear of the tiers stays there. Returns true when cards moved.
 */
export function keepSimulatorsApart(services) {
  const sims = services.filter(isInLane);
  const rest = services.filter((s) => !isInLane(s));
  if (!sims.length || !rest.length) return false;
  const span = (list, axis) => [Math.min(...list.map((s) => s.position[axis])), Math.max(...list.map((s) => s.position[axis]))];
  const meet = (axis, size) => {
    const [a, b] = span(sims, axis);
    const [c, d] = span(rest, axis);
    return a < d + size && c < b + size;
  };
  if (!meet('x', COLUMN) || !meet('y', ROW)) return false;
  placeSimulators(services);
  return true;
}

/** Where a new card goes while the tier view is on: under the last card of its tier. */
export function tierSlot(services, tier) {
  if (tier === SIM_LANE.id && services.length) {
    // Among the other cards, so that keepSimulatorsApart() lines the whole row up again.
    const rest = services.filter((s) => !isInLane(s));
    if (rest.length) return { x: Math.min(...rest.map((s) => s.position.x)), y: Math.max(...rest.map((s) => s.position.y)) };
    return { x: Math.max(...services.map((s) => s.position.x)) + COLUMN, y: services[0].position.y };
  }
  const members = services.filter((s) => tierOf(s) === tier);
  if (members.length) {
    const left = Math.min(...members.map((s) => s.position.x));
    const firstColumn = members.filter((s) => s.position.x === left);
    return { x: left, y: Math.max(...firstColumn.map((s) => s.position.y)) + ROW };
  }
  if (!services.length) return { x: TIERS.findIndex((t) => t.id === tier) * (COLUMN + TIER_GAP), y: 0 };
  const xs = services.map((s) => s.position.x);
  const top = Math.min(...services.map((s) => s.position.y));
  if (tier === 'presentation') return { x: Math.min(...xs) - COLUMN - TIER_GAP, y: top };
  if (tier === 'data') return { x: Math.max(...xs) + COLUMN + TIER_GAP, y: top };
  const left = services.filter((s) => tierOf(s) === 'presentation').map((s) => s.position.x);
  return { x: left.length ? Math.max(...left) + COLUMN + TIER_GAP : Math.min(...xs) - COLUMN - TIER_GAP, y: top };
}
