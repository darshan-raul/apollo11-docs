import React, {useEffect, useId, useMemo, useState} from 'react';
import styles from './styles.module.css';

export type FlowTone =
  | 'control'
  | 'workload'
  | 'data'
  | 'edge'
  | 'warn'
  | 'danger';

export interface FlowZone {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  tone?: 'control' | 'worker' | 'data' | 'edge';
}

export interface FlowNode {
  id: string;
  label: string;
  sublabel?: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  tone: FlowTone;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  tone?: FlowTone;
}

export interface FlowStep {
  title: string;
  description: string;
  activeNodes: string[];
  activeEdges: string[];
  badge?: string;
}

export interface FlowStepperProps {
  title: string;
  subtitle?: string;
  viewBox?: string;
  zones?: FlowZone[];
  nodes: FlowNode[];
  edges: FlowEdge[];
  steps: FlowStep[];
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function measurePillWidth(label: string): number {
  return Math.ceil(label.length * 6.6 + 18);
}

interface PlacedNode {
  node: FlowNode;
  x: number;
  y: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

interface PlacedZone {
  zone: FlowZone;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface RoutedEdge {
  edge: FlowEdge;
  start: {x: number; y: number};
  end: {x: number; y: number};
  ctrl: {x: number; y: number} | null;
  labelPos: {x: number; y: number};
  pillWidth: number;
}

function getAnchorPoint(
  a: {cx: number; cy: number; w: number; h: number},
  b: {cx: number; cy: number; w: number; h: number},
): {x: number; y: number} {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
    return {x: a.cx, y: a.cy};
  }
  const hw = a.w / 2;
  const hh = a.h / 2;
  const tx = dx !== 0 ? hw / Math.abs(dx) : Infinity;
  const ty = dy !== 0 ? hh / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return {
    x: a.cx + dx * t,
    y: a.cy + dy * t,
  };
}

export default function FlowStepper({
  title,
  subtitle,
  viewBox = '0 0 900 340',
  zones = [],
  nodes,
  edges,
  steps,
}: FlowStepperProps): React.JSX.Element {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const [stepIndex, setStepIndex] = useState(0);
  const [playing, setPlaying] = useState(false);

  const currentStep = steps[stepIndex] ?? steps[0];
  const isFirst = stepIndex <= 0;
  const isLast = stepIndex >= steps.length - 1;

  useEffect(() => {
    if (!playing || steps.length <= 1) {
      return;
    }
    const timer = window.setInterval(() => {
      setStepIndex((prev) => (prev + 1) % steps.length);
    }, 2800);
    return () => window.clearInterval(timer);
  }, [playing, steps.length]);

  const layout = useMemo(() => {
    // 1. Fit each node width to guarantee label + sublabel fit comfortably inside box borders.
    const rawMetrics = nodes.map((node) => {
      const rawW = node.width ?? 156;
      const h = node.height ?? 56;
      const labelW = Math.ceil(node.label.length * 7.8 + 26);
      const subW = node.sublabel ? Math.ceil(node.sublabel.length * 6.5 + 24) : 0;
      const fittedW = Math.max(rawW, labelW, subW);
      return {
        node,
        rawW,
        fittedW,
        h,
        rawCx: node.x + rawW / 2,
        rawCy: node.y + h / 2,
      };
    });

    const rawById = new Map(rawMetrics.map((m) => [m.node.id, m]));

    // 2. Track widest edge label between any unordered node pair for horizontal gap reservation.
    const pairMaxPill = new Map<string, number>();
    for (const edge of edges) {
      if (!edge.label) {
        continue;
      }
      const key = [edge.from, edge.to].sort().join('::');
      const pw = measurePillWidth(edge.label);
      pairMaxPill.set(key, Math.max(pairMaxPill.get(key) ?? 0, pw));
    }

    // 3. Compute uniform horizontal scaleX so adjacent row nodes and edge pills never collide.
    let scaleX = 1;
    for (let i = 0; i < rawMetrics.length; i += 1) {
      for (let j = i + 1; j < rawMetrics.length; j += 1) {
        const a = rawMetrics[i];
        const b = rawMetrics[j];
        const rawDx = Math.abs(a.rawCx - b.rawCx);
        const rawDy = Math.abs(a.rawCy - b.rawCy);
        if (rawDx < 12) {
          continue;
        }
        const yThreshold = (a.h + b.h) / 2 + 16;
        const key = [a.node.id, b.node.id].sort().join('::');
        const pillW = pairMaxPill.get(key) ?? 0;

        if (rawDy < yThreshold || pillW > 0) {
          const minGap =
            rawDy < yThreshold
              ? Math.max(28, pillW > 0 ? pillW + 22 : 0)
              : pillW + 18;
          const requiredCenterDist = (a.fittedW + b.fittedW) / 2 + minGap;
          if (rawDy < yThreshold + 24) {
            scaleX = Math.max(scaleX, requiredCenterDist / rawDx);
          }
        }
      }
    }
    scaleX = clamp(scaleX, 1, 2.2);

    // 4. Place fitted nodes preserving column alignment via rawCx * scaleX.
    const placedNodes: PlacedNode[] = rawMetrics.map((m) => {
      const cx = m.rawCx * scaleX;
      const cy = m.rawCy;
      return {
        node: m.node,
        x: cx - m.fittedW / 2,
        y: m.node.y,
        cx,
        cy,
        w: m.fittedW,
        h: m.h,
      };
    });

    const nodeMap = new Map<string, PlacedNode>(
      placedNodes.map((p) => [p.node.id, p]),
    );

    // 5. Scale zones and expand any zone whose raw inner nodes widened slightly past zone edges.
    const placedZones: PlacedZone[] = zones.map((zone) => {
      let zx = zone.x * scaleX;
      let zy = zone.y;
      let zx2 = (zone.x + zone.width) * scaleX;
      let zy2 = zone.y + zone.height;

      for (const p of placedNodes) {
        const raw = rawById.get(p.node.id);
        if (!raw) {
          continue;
        }
        const wasInside =
          raw.rawCx >= zone.x &&
          raw.rawCx <= zone.x + zone.width &&
          raw.rawCy >= zone.y &&
          raw.rawCy <= zone.y + zone.height;
        if (wasInside) {
          zx = Math.min(zx, p.x - 16);
          zx2 = Math.max(zx2, p.x + p.w + 16);
          zy = Math.min(zy, p.y - 28);
          zy2 = Math.max(zy2, p.y + p.h + 14);
        }
      }

      return {
        zone,
        x: zx,
        y: zy,
        width: zx2 - zx,
        height: zy2 - zy,
      };
    });

    // 6. Group parallel/bidirectional edges between the same unordered node pair and bow smoothly.
    const edgeGroups = new Map<string, FlowEdge[]>();
    for (const edge of edges) {
      const key = [edge.from, edge.to].sort().join('::');
      const list = edgeGroups.get(key) ?? [];
      list.push(edge);
      edgeGroups.set(key, list);
    }

    const routedEdges: RoutedEdge[] = [];
    for (const edge of edges) {
      const fromBox = nodeMap.get(edge.from);
      const toBox = nodeMap.get(edge.to);
      if (!fromBox || !toBox) {
        continue;
      }

      const key = [edge.from, edge.to].sort().join('::');
      const group = edgeGroups.get(key) ?? [edge];
      const idx = group.indexOf(edge);
      const offsetIndex = idx - (group.length - 1) / 2;
      const bow = group.length > 1 ? offsetIndex * 28 : 0;

      // Orient perpendicular normal consistently by sorted node ID so forward/reverse bow apart.
      const swap = edge.from > edge.to ? -1 : 1;
      const baseDx = toBox.cx - fromBox.cx;
      const baseDy = toBox.cy - fromBox.cy;
      const len = Math.hypot(baseDx, baseDy) || 1;
      const nx = (-baseDy / len) * swap;
      const ny = (baseDx / len) * swap;

      const shiftedTo = {
        ...toBox,
        cx: toBox.cx + nx * bow * 0.45,
        cy: toBox.cy + ny * bow * 0.45,
      };
      const shiftedFrom = {
        ...fromBox,
        cx: fromBox.cx + nx * bow * 0.45,
        cy: fromBox.cy + ny * bow * 0.45,
      };

      const start = getAnchorPoint(fromBox, shiftedTo);
      const end = getAnchorPoint(toBox, shiftedFrom);
      const midX = (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;

      const ctrl =
        bow !== 0
          ? {x: midX + nx * bow * 2, y: midY + ny * bow * 2}
          : null;
      const labelPos = ctrl
        ? {
            x: 0.25 * start.x + 0.5 * ctrl.x + 0.25 * end.x,
            y: 0.25 * start.y + 0.5 * ctrl.y + 0.25 * end.y,
          }
        : {x: midX, y: midY};

      routedEdges.push({
        edge,
        start,
        end,
        ctrl,
        labelPos,
        pillWidth: edge.label ? measurePillWidth(edge.label) : 0,
      });
    }

    // 7. Compute tight auto-fitted viewBox covering all zones, nodes, and edge label pills.
    const parsedVb = viewBox.split(/\s+/).map(Number);
    let minX = Number.isFinite(parsedVb[0]) ? parsedVb[0] : Infinity;
    let minY = Number.isFinite(parsedVb[1]) ? parsedVb[1] : Infinity;
    let maxX =
      Number.isFinite(parsedVb[0]) && Number.isFinite(parsedVb[2])
        ? parsedVb[0] + parsedVb[2]
        : -Infinity;
    let maxY =
      Number.isFinite(parsedVb[1]) && Number.isFinite(parsedVb[3])
        ? parsedVb[1] + parsedVb[3]
        : -Infinity;

    if (placedNodes.length > 0 || placedZones.length > 0) {
      minX = Infinity;
      minY = Infinity;
      maxX = -Infinity;
      maxY = -Infinity;
    }

    for (const z of placedZones) {
      minX = Math.min(minX, z.x);
      minY = Math.min(minY, z.y);
      maxX = Math.max(maxX, z.x + z.width);
      maxY = Math.max(maxY, z.y + z.height);
    }
    for (const n of placedNodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    }
    for (const re of routedEdges) {
      if (re.edge.label) {
        minX = Math.min(minX, re.labelPos.x - re.pillWidth / 2);
        maxX = Math.max(maxX, re.labelPos.x + re.pillWidth / 2);
        minY = Math.min(minY, re.labelPos.y - 12);
        maxY = Math.max(maxY, re.labelPos.y + 12);
      }
    }

    const padX = 22;
    const padY = 20;
    const fittedViewBox =
      minX < maxX && minY < maxY
        ? `${Math.floor(minX - padX)} ${Math.floor(minY - padY)} ${Math.ceil(maxX - minX + padX * 2)} ${Math.ceil(maxY - minY + padY * 2)}`
        : viewBox;

    return {
      placedNodes,
      placedZones,
      routedEdges,
      fittedViewBox,
    };
  }, [nodes, edges, zones, viewBox]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setPlaying(false);
      setStepIndex((prev) => (prev + 1) % steps.length);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setPlaying(false);
      setStepIndex((prev) => (prev - 1 + steps.length) % steps.length);
    }
  };

  const activateNode = (nodeId: string) => {
    const matchingIndices = steps
      .map((s, idx) => (s.activeNodes.includes(nodeId) ? idx : -1))
      .filter((idx) => idx !== -1);
    if (matchingIndices.length === 0) {
      return;
    }
    const nextAfterCurrent = matchingIndices.find((idx) => idx > stepIndex);
    setPlaying(false);
    setStepIndex(nextAfterCurrent !== undefined ? nextAfterCurrent : matchingIndices[0]);
  };

  const activeNodeSet = new Set(currentStep?.activeNodes ?? []);
  const activeEdgeSet = new Set(currentStep?.activeEdges ?? []);

  // Render idle edge labels first and active edge labels last so active paths stay on top.
  const orderedLabelEdges = [
    ...layout.routedEdges.filter((re) => !activeEdgeSet.has(re.edge.id)),
    ...layout.routedEdges.filter((re) => activeEdgeSet.has(re.edge.id)),
  ];

  return (
    <section
      className={styles.wrapper}
      aria-label={title}
      tabIndex={0}
      onKeyDown={handleKeyDown}>
      <div className={styles.toolbar}>
        <div>
          <span className={styles.kicker}>INTERACTIVE ARCHITECTURE FLOW</span>
          <h4 className={styles.title}>{title}</h4>
          {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        </div>

        <div className={styles.controls}>
          <span className={styles.counter}>
            {stepIndex + 1} / {steps.length}
          </span>
          <button
            type="button"
            className={styles.ctrlBtn}
            disabled={isFirst}
            onClick={() => {
              setPlaying(false);
              setStepIndex((prev) => Math.max(0, prev - 1));
            }}
            aria-label="Previous step">
            ← Prev
          </button>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? 'Pause animation' : 'Play animation'}>
            {playing ? '⏸ Pause' : '▶ Play'}
          </button>
          <button
            type="button"
            className={`${styles.ctrlBtn} ${styles.ctrlPrimary}`}
            disabled={isLast}
            onClick={() => {
              setPlaying(false);
              setStepIndex((prev) => Math.min(steps.length - 1, prev + 1));
            }}
            aria-label="Next step">
            Next →
          </button>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={() => {
              setPlaying(false);
              setStepIndex(0);
            }}
            aria-label="Reset to step 1">
            ↺
          </button>
        </div>
      </div>

      <div className={styles.svgStage}>
        <svg
          className={styles.svg}
          viewBox={layout.fittedViewBox}
          role="group"
          aria-label={`${title}: ${currentStep?.title ?? ''}`}>
          <defs>
            <marker
              id={`arrow-active-${safeId}`}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" className={styles.arrowActive} />
            </marker>
            <marker
              id={`arrow-idle-${safeId}`}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" className={styles.arrowIdle} />
            </marker>
          </defs>

          {/* Layer 1: Zones */}
          {layout.placedZones.map(({zone, x, y, width, height}) => (
            <g key={zone.id} className={styles[`zone_${zone.tone ?? 'control'}`]}>
              <rect
                x={x}
                y={y}
                width={width}
                height={height}
                rx={12}
                className={styles.zoneRect}
              />
              <text x={x + 14} y={y + 20} className={styles.zoneLabel}>
                {zone.label}
              </text>
            </g>
          ))}

          {/* Layer 2: Edge lines/paths */}
          {layout.routedEdges.map(({edge, start, end, ctrl}) => {
            const isActive = activeEdgeSet.has(edge.id);
            const lineClass = isActive
              ? styles.edgeLineActive
              : edge.dashed
                ? styles.edgeLineDashed
                : styles.edgeLineIdle;
            const markerUrl = `url(#${isActive ? `arrow-active-${safeId}` : `arrow-idle-${safeId}`})`;

            return (
              <g
                key={edge.id}
                className={isActive ? styles.edgeActiveGroup : styles.edgeIdleGroup}>
                {ctrl ? (
                  <path
                    d={`M ${start.x} ${start.y} Q ${ctrl.x} ${ctrl.y} ${end.x} ${end.y}`}
                    className={lineClass}
                    markerEnd={markerUrl}
                  />
                ) : (
                  <line
                    x1={start.x}
                    y1={start.y}
                    x2={end.x}
                    y2={end.y}
                    className={lineClass}
                    markerEnd={markerUrl}
                  />
                )}
              </g>
            );
          })}

          {/* Layer 3: Nodes */}
          {layout.placedNodes.map(({node, x, y, w, h}) => {
            const isActive = activeNodeSet.has(node.id);
            const toneClass = styles[`tone_${node.tone}`];

            return (
              <g
                key={node.id}
                onClick={() => activateNode(node.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    activateNode(node.id);
                  }
                }}
                role={steps.some((s) => s.activeNodes.includes(node.id)) ? 'button' : undefined}
                tabIndex={steps.some((s) => s.activeNodes.includes(node.id)) ? 0 : undefined}
                aria-label={`${node.label}${node.sublabel ? ` (${node.sublabel})` : ''}: jump to its step`}
                className={[
                  styles.nodeGroup,
                  toneClass,
                  isActive ? styles.nodeActive : styles.nodeIdle,
                ].join(' ')}>
                <rect
                  x={x}
                  y={y}
                  width={w}
                  height={h}
                  rx={10}
                  className={styles.nodeRect}
                />
                <text
                  x={x + w / 2}
                  y={y + (node.sublabel ? h / 2 - 7 : h / 2 + 1)}
                  textAnchor="middle"
                  dominantBaseline="central"
                  className={styles.nodeLabel}>
                  {node.label}
                </text>
                {node.sublabel && (
                  <text
                    x={x + w / 2}
                    y={y + h / 2 + 11}
                    textAnchor="middle"
                    dominantBaseline="central"
                    className={styles.nodeSublabel}>
                    {node.sublabel}
                  </text>
                )}
              </g>
            );
          })}

          {/* Layer 4: Edge labels rendered above nodes so pills are never sliced */}
          {orderedLabelEdges.map(({edge, labelPos, pillWidth}) => {
            if (!edge.label) {
              return null;
            }
            const isActive = activeEdgeSet.has(edge.id);
            return (
              <g
                key={`lbl-${edge.id}`}
                transform={`translate(${labelPos.x}, ${labelPos.y})`}
                className={[
                  styles.edgeLabelGroup,
                  isActive ? styles.edgeActiveGroup : styles.edgeIdleGroup,
                ].join(' ')}>
                <rect
                  x={-pillWidth / 2}
                  y={-10.5}
                  width={pillWidth}
                  height={21}
                  rx={6}
                  className={isActive ? styles.edgeLabelActiveBg : styles.edgeLabelBg}
                />
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  y={0}
                  className={
                    isActive ? styles.edgeLabelActive : styles.edgeLabelIdle
                  }>
                  {edge.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className={styles.footer}>
        {playing && steps.length > 1 && (
          <div className={styles.playProgressTrack} aria-hidden="true">
            <div key={stepIndex} className={styles.playProgressFill} />
          </div>
        )}
        <div className={styles.dots} role="group" aria-label="Diagram steps">
          {steps.map((s, idx) => (
            <button
              key={s.title}
              type="button"
              aria-current={idx === stepIndex ? 'step' : undefined}
              aria-label={`Step ${idx + 1}: ${s.title}`}
              onClick={() => {
                setPlaying(false);
                setStepIndex(idx);
              }}
              className={
                idx === stepIndex ? `${styles.dot} ${styles.dotActive}` : styles.dot
              }
            />
          ))}
        </div>

        <div className={styles.narration} aria-live="polite">
          {currentStep?.badge && (
            <span className={styles.stepBadge}>{currentStep.badge}</span>
          )}
          <div className={styles.stepTitle}>{currentStep?.title}</div>
          <p className={styles.stepDesc}>{currentStep?.description}</p>
        </div>
      </div>
    </section>
  );
}
