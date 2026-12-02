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

  useEffect(() => {
    if (!playing || steps.length <= 1) {
      return;
    }
    const timer = window.setInterval(() => {
      setStepIndex((prev) => (prev + 1) % steps.length);
    }, 2800);
    return () => window.clearInterval(timer);
  }, [playing, steps.length]);

  const nodeMap = useMemo(() => {
    const map = new Map<string, {node: FlowNode; cx: number; cy: number; w: number; h: number}>();
    for (const node of nodes) {
      const w = node.width ?? 156;
      const h = node.height ?? 56;
      map.set(node.id, {
        node,
        cx: node.x + w / 2,
        cy: node.y + h / 2,
        w,
        h,
      });
    }
    return map;
  }, [nodes]);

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

  const activeNodeSet = new Set(currentStep?.activeNodes ?? []);
  const activeEdgeSet = new Set(currentStep?.activeEdges ?? []);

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
            onClick={() => {
              setPlaying(false);
              setStepIndex((prev) => (prev - 1 + steps.length) % steps.length);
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
            onClick={() => {
              setPlaying(false);
              setStepIndex((prev) => (prev + 1) % steps.length);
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
          viewBox={viewBox}
          role="img"
          aria-label={currentStep?.title ?? title}>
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

          {zones.map((zone) => (
            <g key={zone.id} className={styles[`zone_${zone.tone ?? 'control'}`]}>
              <rect
                x={zone.x}
                y={zone.y}
                width={zone.width}
                height={zone.height}
                rx={12}
                className={styles.zoneRect}
              />
              <text x={zone.x + 14} y={zone.y + 20} className={styles.zoneLabel}>
                {zone.label}
              </text>
            </g>
          ))}

          {edges.map((edge) => {
            const fromBox = nodeMap.get(edge.from);
            const toBox = nodeMap.get(edge.to);
            if (!fromBox || !toBox) {
              return null;
            }
            const start = getAnchorPoint(fromBox, toBox);
            const end = getAnchorPoint(toBox, fromBox);
            const isActive = activeEdgeSet.has(edge.id);
            const midX = (start.x + end.x) / 2;
            const midY = (start.y + end.y) / 2;

            return (
              <g
                key={edge.id}
                className={isActive ? styles.edgeActiveGroup : styles.edgeIdleGroup}>
                <line
                  x1={start.x}
                  y1={start.y}
                  x2={end.x}
                  y2={end.y}
                  className={
                    isActive
                      ? styles.edgeLineActive
                      : edge.dashed
                        ? styles.edgeLineDashed
                        : styles.edgeLineIdle
                  }
                  markerEnd={`url(#${isActive ? `arrow-active-${safeId}` : `arrow-idle-${safeId}`})`}
                />
                {edge.label && (
                  <g transform={`translate(${midX}, ${midY})`}>
                    <rect
                      x={-(edge.label.length * 3.5 + 8)}
                      y={-11}
                      width={edge.label.length * 7 + 16}
                      height={20}
                      rx={5}
                      className={styles.edgeLabelBg}
                    />
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      y={-1}
                      className={
                        isActive ? styles.edgeLabelActive : styles.edgeLabelIdle
                      }>
                      {edge.label}
                    </text>
                  </g>
                )}
              </g>
            );
          })}

          {nodes.map((node) => {
            const w = node.width ?? 156;
            const h = node.height ?? 56;
            const isActive = activeNodeSet.has(node.id);
            const toneClass = styles[`tone_${node.tone}`];

            return (
              <g
                key={node.id}
                onClick={() => {
                  const targetStep = steps.findIndex((s) =>
                    s.activeNodes.includes(node.id),
                  );
                  if (targetStep !== -1) {
                    setPlaying(false);
                    setStepIndex(targetStep);
                  }
                }}
                className={[
                  styles.nodeGroup,
                  toneClass,
                  isActive ? styles.nodeActive : styles.nodeIdle,
                ].join(' ')}>
                <rect
                  x={node.x}
                  y={node.y}
                  width={w}
                  height={h}
                  rx={10}
                  className={styles.nodeRect}
                />
                <text
                  x={node.x + w / 2}
                  y={node.y + (node.sublabel ? h / 2 - 7 : h / 2 + 1)}
                  textAnchor="middle"
                  dominantBaseline="central"
                  className={styles.nodeLabel}>
                  {node.label}
                </text>
                {node.sublabel && (
                  <text
                    x={node.x + w / 2}
                    y={node.y + h / 2 + 11}
                    textAnchor="middle"
                    dominantBaseline="central"
                    className={styles.nodeSublabel}>
                    {node.sublabel}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      <div className={styles.footer}>
        <div className={styles.dots} role="tablist" aria-label="Diagram steps">
          {steps.map((s, idx) => (
            <button
              key={s.title}
              type="button"
              role="tab"
              aria-selected={idx === stepIndex}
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

        <div className={styles.narration}>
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
