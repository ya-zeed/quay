import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Background, BackgroundVariant, Controls, ReactFlow, ViewportPortal, getViewportForBounds, useNodesInitialized, useNodesState, useReactFlow } from '@xyflow/react';
import { isUp, statusOf } from '../../shared/runtime.js';
import { SIM_LANE, TIERS, tierOf } from '../../shared/tiers.js';
import { useStore } from '../store.js';
import ServiceNode from './ServiceNode.jsx';

const nodeTypes = { service: ServiceNode };

export default function Canvas() {
  const services = useStore((s) => s.stack.services);
  const matched = useStore((s) => s.matched);
  const layoutVersion = useStore((s) => s.layoutVersion);
  const select = useStore((s) => s.select);
  const selectedId = useStore((s) => s.selectedId);
  const connect = useStore((s) => s.connect);
  const disconnect = useStore((s) => s.disconnect);
  const openMenu = useStore((s) => s.openMenu);
  const tiersOn = useStore((s) => s.stack.layout === 'tiers');
  const moveServices = useStore((s) => s.moveServices);
  const removeServices = useStore((s) => s.removeServices);
  const notify = useStore((s) => s.notify);
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [selectedEdge, setSelectedEdge] = useState(null);
  const lastLayout = useRef(-1);
  const fitVersion = useStore((s) => s.fitVersion);
  const fitted = useRef(-1);
  const initialized = useNodesInitialized();
  const flow = useReactFlow();

  const idsKey = services.map((s) => s.id).join('\n');
  useEffect(() => {
    const force = lastLayout.current !== layoutVersion;
    lastLayout.current = layoutVersion;
    setNodes((prev) =>
      services.map((s) => {
        const old = prev.find((n) => n.id === s.id);
        if (old && !force) return old;
        return { ...(old || {}), id: s.id, type: 'service', position: { ...s.position }, data: {}, deletable: false };
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, layoutVersion]);

  // Fit the view once the cards have been measured, after a load, an import or a tidy-up.
  useEffect(() => {
    if (!initialized || fitVersion === fitted.current) return undefined;
    const fit = () => {
      const frames = lanesRef.current;
      const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
      if (!frames.length || !pane) {
        flow.fitView({ padding: 0.14, maxZoom: 1, duration: 250 });
        return;
      }
      // With the tier frames on, fit the frames and their titles, not only the cards.
      const left = Math.min(...frames.map((f) => f.left));
      const top = Math.min(...frames.map((f) => f.top));
      const bounds = { x: left, y: top, width: Math.max(...frames.map((f) => f.right)) - left, height: Math.max(...frames.map((f) => f.bottom)) - top };
      flow.setViewport(getViewportForBounds(bounds, pane.width, pane.height, 0.25, 1, 0.04), { duration: 250 });
    };
    const frame = requestAnimationFrame(() => {
      fitted.current = fitVersion;
      fit();
    });
    // Banners above the canvas can change its height a moment after it appears; fit once more.
    const again = setTimeout(fit, 400);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(again);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialized, fitVersion]);

  // Opening the inspector narrows the canvas; slide the selected service back into view.
  useEffect(() => {
    if (!selectedId) return undefined;
    const timer = setTimeout(() => {
      const node = flow.getInternalNode(selectedId);
      const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
      if (!node || !pane) return;
      const { x, y, zoom } = flow.getViewport();
      const left = pane.left + x + node.internals.positionAbsolute.x * zoom;
      const right = left + (node.measured?.width || 270) * zoom;
      const top = pane.top + y + node.internals.positionAbsolute.y * zoom;
      const bottom = top + (node.measured?.height || 140) * zoom;
      let dx = 0;
      let dy = 0;
      if (right > pane.right - 32) dx = pane.right - 32 - right;
      else if (left < pane.left + 32) dx = pane.left + 32 - left;
      if (bottom > pane.bottom - 40) dy = pane.bottom - 40 - bottom;
      else if (top < pane.top + 24) dy = pane.top + 24 - top;
      if (dx || dy) flow.setViewport({ x: x + dx, y: y + dy, zoom }, { duration: 220 });
    }, 80);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // Select all, delete the selection, and Escape to let go of it.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  useEffect(() => {
    const onKey = (e) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      // Typing fields, the side panel (logs, terminal) and dialogs keep these keys for themselves.
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.closest('.inspector, dialog, .palette, .ctx'))) return;
      const state = useStore.getState();
      if (document.querySelector('dialog[open]') || state.paletteOpen || state.menu) return;
      const mod = e.metaKey || e.ctrlKey;
      const picked = nodesRef.current.filter((n) => n.selected).map((n) => n.id);
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
        if (!nodesRef.current.length) return;
        e.preventDefault();
        setNodes((ns) => ns.map((n) => (n.selected ? n : { ...n, selected: true })));
        const count = nodesRef.current.length;
        notify(`${count} service${count === 1 ? '' : 's'} selected. Drag one to move them together, or right-click for actions.`);
      } else if (!mod && (e.key === 'Delete' || e.key === 'Backspace')) {
        if (!picked.length) return;
        // With the side panel open, only a key pressed on the canvas itself counts.
        if (picked.length === 1 && state.selectedId && !el?.closest('.react-flow')) return;
        e.preventDefault();
        removeServices(picked);
      } else if (e.key === 'Escape' && picked.length > 1) {
        setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The three tier frames, drawn behind the cards. Each frame wraps the cards of its tier,
  // so it follows them when they are dragged; all three share the same top and bottom.
  // The simulators have a frame of their own.
  const lanes = useMemo(() => {
    if (!tiersOn) return [];
    const tierById = new Map(services.map((s) => [s.id, tierOf(s)]));
    const box = (tier) => {
      const members = nodes.filter((n) => tierById.get(n.id) === tier.id);
      if (!members.length) return null;
      return {
        ...tier,
        count: members.length,
        left: Math.min(...members.map((n) => n.position.x)) - 26,
        right: Math.max(...members.map((n) => n.position.x + (n.measured?.width || 270))) + 26,
        top: Math.min(...members.map((n) => n.position.y)) - 78,
        bottom: Math.max(...members.map((n) => n.position.y + (n.measured?.height || 150))) + 28,
      };
    };
    const boxes = TIERS.map(box).filter(Boolean);
    const sims = box(SIM_LANE);
    const top = Math.min(...boxes.map((b) => b.top));
    const bottom = Math.max(...boxes.map((b) => b.bottom));
    return [...boxes.map((b) => ({ ...b, top, bottom })), ...(sims ? [sims] : [])];
  }, [tiersOn, nodes, services]);

  const lanesRef = useRef(lanes);
  lanesRef.current = lanes;

  const saveDrag = (dragged) => moveServices(dragged.map((n) => ({ id: n.id, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } })));

  const edges = useMemo(() => {
    const out = [];
    for (const svc of services) {
      for (const d of svc.dependsOn) {
        if (!services.some((s) => s.id === d.service)) continue;
        const consumerUp = isUp(statusOf(matched[svc.id]));
        const depUp = isUp(statusOf(matched[d.service]));
        const id = `${svc.id}\u2192${d.service}`;
        const state = consumerUp && depUp ? 'live' : consumerUp && !depUp ? 'broken' : 'idle';
        out.push({
          id,
          source: svc.id,
          target: d.service,
          className: `edge-${state}`,
          animated: state === 'live',
          selected: selectedEdge === id,
          interactionWidth: 24,
        });
      }
    }
    return out;
  }, [services, matched, selectedEdge]);

  const onEdgesChange = useCallback(
    (changes) => {
      for (const c of changes) {
        if (c.type === 'select') setSelectedEdge((cur) => (c.selected ? c.id : cur === c.id ? null : cur));
        if (c.type === 'remove') {
          const [consumer, dependency] = c.id.split('\u2192');
          disconnect(consumer, dependency);
          setSelectedEdge(null);
        }
      }
    },
    [disconnect],
  );

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onNodeClick={(_e, node) => select(node.id)}
      onPaneClick={() => select(null)}
      onNodeDragStop={(_e, node, dragged) => saveDrag(dragged?.length ? dragged : [node])}
      onSelectionDragStop={(_e, dragged) => saveDrag(dragged)}
      onConnect={(c) => connect(c.source, c.target)}
      onNodeContextMenu={(e, node) => {
        e.preventDefault();
        const picked = nodes.filter((n) => n.selected).map((n) => n.id);
        // Right-clicking one of several selected cards acts on all of them.
        if (picked.length > 1 && picked.includes(node.id)) openMenu({ kind: 'nodes', ids: picked, x: e.clientX, y: e.clientY });
        else openMenu({ kind: 'node', id: node.id, x: e.clientX, y: e.clientY });
      }}
      onSelectionContextMenu={(e, picked) => {
        e.preventDefault();
        if (picked.length) openMenu({ kind: 'nodes', ids: picked.map((n) => n.id), x: e.clientX, y: e.clientY });
      }}
      onEdgeContextMenu={(e, edge) => {
        e.preventDefault();
        setSelectedEdge(edge.id);
        openMenu({ kind: 'edge', id: edge.id, x: e.clientX, y: e.clientY });
      }}
      onPaneContextMenu={(e) => {
        e.preventDefault();
        openMenu({ kind: 'pane', x: e.clientX, y: e.clientY });
      }}
      deleteKeyCode={['Backspace', 'Delete']}
      minZoom={0.25}
      maxZoom={1.5}
      snapToGrid
      snapGrid={[10, 10]}
    >
      <Background variant={BackgroundVariant.Dots} gap={20} size={1.4} color="#2c4064" />
      {lanes.length ? (
        <ViewportPortal>
          {lanes.map((lane) => (
            <div
              key={lane.id}
              className={`tier-lane tier-${lane.id}`}
              style={{ transform: `translate(${lane.left}px, ${lane.top}px)`, width: lane.right - lane.left, height: lane.bottom - lane.top }}
            >
              <div className="tier-head">
                <strong>{lane.label}</strong>
                <span>{lane.count} service{lane.count === 1 ? '' : 's'}</span>
              </div>
              <p>{lane.hint}</p>
            </div>
          ))}
        </ViewportPortal>
      ) : null}
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
  );
}
