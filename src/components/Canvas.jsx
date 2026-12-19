import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Background, BackgroundVariant, Controls, ReactFlow, useNodesInitialized, useNodesState, useReactFlow } from '@xyflow/react';
import { isUp, statusOf } from '../../shared/runtime.js';
import { useStore } from '../store.js';
import ServiceNode from './ServiceNode.jsx';

const nodeTypes = { service: ServiceNode };

export default function Canvas() {
  const services = useStore((s) => s.stack.services);
  const matched = useStore((s) => s.matched);
  const layoutVersion = useStore((s) => s.layoutVersion);
  const select = useStore((s) => s.select);
  const selectedId = useStore((s) => s.selectedId);
  const moveService = useStore((s) => s.moveService);
  const connect = useStore((s) => s.connect);
  const disconnect = useStore((s) => s.disconnect);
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
    const fit = () => flow.fitView({ padding: 0.14, maxZoom: 1, duration: 250 });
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
      onNodeDragStop={(_e, node) => moveService(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) })}
      onConnect={(c) => connect(c.source, c.target)}
      deleteKeyCode={['Backspace', 'Delete']}
      minZoom={0.25}
      maxZoom={1.5}
      snapToGrid
      snapGrid={[10, 10]}
    >
      <Background variant={BackgroundVariant.Dots} gap={20} size={1.4} color="#2c4064" />
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
  );
}
