// The optional three-tier view: every service belongs to the presentation, application or
// data tier, and the canvas can line the cards up in those three columns.
import { KINDS } from './templates.js';

export const TIERS = [
  { id: 'presentation', label: 'Presentation', hint: 'Sites and the proxies in front of them' },
  { id: 'application', label: 'Application', hint: 'APIs and the services that do the work' },
  { id: 'data', label: 'Data', hint: 'Databases, caches and message brokers' },
];

const PRESENTATION = new Set(['angular', 'proxy', 'nginx']);
const DATA = new Set(['postgres', 'mysql', 'mariadb', 'mongo', 'redis', 'mqtt', 'rabbitmq', 'nats', 'meilisearch', 'clickhouse', 'minio']);

/** The tier Quay picks from the kind of service, when the user has not chosen one. */
export function defaultTier(kind) {
  if (PRESENTATION.has(kind)) return 'presentation';
  if (DATA.has(kind)) return 'data';
  return 'application';
}

/** A service's tier: the one chosen in its settings, otherwise the one its kind suggests. */
export function tierOf(svc) {
  return TIERS.some((t) => t.id === svc.tier) ? svc.tier : defaultTier(KINDS[svc.kind] ? svc.kind : 'custom');
}

const COLUMN = 330; // a card plus the gap beside it
const ROW = 190; // a card plus the gap under it
const TIER_GAP = 130; // extra room between two tiers, for the frames and the lines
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
  return services;
}

/** Where a new card goes while the tier view is on: under the last card of its tier. */
export function tierSlot(services, tier) {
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
