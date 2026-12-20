// Where a new card lands on the canvas: under the pointer when the user right-clicked,
// otherwise near the middle of what is on screen.
const snap = (v) => Math.round(v / 10) * 10;

export function placeAt(flow, screen, nth = 0) {
  if (screen) {
    const p = flow.screenToFlowPosition(screen);
    return { x: snap(p.x + nth * 40), y: snap(p.y + nth * 40) };
  }
  const rect = document.querySelector('.react-flow')?.getBoundingClientRect();
  const center = rect ? flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }) : { x: 0, y: 0 };
  const jitter = nth ? nth * 40 : Math.round(Math.random() * 6) * 10;
  return { x: snap(center.x - 130 + jitter), y: snap(center.y - 60 + jitter) };
}

export const isMac = () => /Mac|iPhone|iPad/i.test(navigator.platform || '');
export const modKey = () => (isMac() ? '⌘' : 'Ctrl+');
