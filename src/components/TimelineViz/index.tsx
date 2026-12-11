import React, {useEffect, useState} from 'react';
import styles from './styles.module.css';

export type TimelineTone =
  | 'control'
  | 'workload'
  | 'data'
  | 'edge'
  | 'warn'
  | 'danger';

export interface TimelineMetric {
  label: string;
  value: string;
  percent?: number;
  tone?: TimelineTone;
}

export interface TimelineStage {
  id: string;
  time: string;
  title: string;
  badge?: string;
  tone: TimelineTone;
  description: string;
  metrics?: TimelineMetric[];
}

export interface TimelineVizProps {
  title: string;
  subtitle?: string;
  stages: TimelineStage[];
}

export default function TimelineViz({
  title,
  subtitle,
  stages,
}: TimelineVizProps): React.JSX.Element {
  const [idx, setIdx] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (!playing || stages.length <= 1) return;
    const timer = window.setInterval(() => {
      setIdx((prev) => (prev + 1) % stages.length);
    }, 2600);
    return () => window.clearInterval(timer);
  }, [playing, stages.length]);

  const current = stages[idx] ?? stages[0];
  const progressPct =
    stages.length > 1 ? Math.round((idx / (stages.length - 1)) * 100) : 100;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (stages.length === 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setPlaying(false);
      setIdx((prev) => (prev + 1) % stages.length);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setPlaying(false);
      setIdx((prev) => (prev - 1 + stages.length) % stages.length);
    }
  };

  return (
    <section
      className={styles.wrapper}
      aria-label={title}
      tabIndex={0}
      onKeyDown={handleKeyDown}>
      <div className={styles.toolbar}>
        <div>
          <span className={styles.kicker}>INTERACTIVE TIMELINE</span>
          <h4 className={styles.title}>{title}</h4>
          {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        </div>

        <div className={styles.controls}>
          <span className={styles.counter}>
            {idx + 1} / {stages.length}
          </span>
          <button
            type="button"
            className={styles.ctrlBtn}
            aria-label="Previous stage"
            onClick={() => {
              setPlaying(false);
              setIdx((prev) => (prev - 1 + stages.length) % stages.length);
            }}>
            ← Prev
          </button>
          <button
            type="button"
            className={styles.ctrlBtn}
            aria-label={playing ? 'Pause timeline' : 'Play timeline'}
            onClick={() => setPlaying((p) => !p)}>
            {playing ? '⏸ Pause' : '▶ Play'}
          </button>
          <button
            type="button"
            className={`${styles.ctrlBtn} ${styles.ctrlPrimary}`}
            aria-label="Next stage"
            onClick={() => {
              setPlaying(false);
              setIdx((prev) => (prev + 1) % stages.length);
            }}>
            Next →
          </button>
        </div>
      </div>

      <div className={styles.scrubber}>
        <div className={styles.rail} aria-hidden="true">
          <div className={styles.railFill} style={{width: `${progressPct}%`}} />
        </div>
        <div className={styles.nodesRow}>
          {stages.map((st, sIdx) => {
            const isActive = sIdx === idx;
            const isPast = sIdx <= idx;
            return (
              <button
                key={st.id}
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setIdx(sIdx);
                }}
                className={[
                  styles.nodeBtn,
                  isPast ? styles.nodePast : '',
                  isActive ? styles.nodeActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')}>
                <span className={`${styles.dot} ${styles[`dot_${st.tone}`]}`} />
                <span className={styles.nodeTime}>{st.time}</span>
              </button>
            );
          })}
        </div>
      </div>

      {current && (
        <div className={styles.detail} aria-live="polite">
          <div className={styles.detailHead}>
            <span className={`${styles.badge} ${styles[`pill_${current.tone}`]}`}>
              {current.badge ?? current.time}
            </span>
            <strong className={styles.detailTitle}>{current.title}</strong>
          </div>
          <p className={styles.detailDesc}>{current.description}</p>

          {current.metrics && current.metrics.length > 0 && (
            <div className={styles.metricsGrid}>
              {current.metrics.map((m) => (
                <div key={m.label} className={styles.metricCard}>
                  <div className={styles.metricTop}>
                    <span className={styles.metricLabel}>{m.label}</span>
                    <strong className={styles.metricValue}>{m.value}</strong>
                  </div>
                  {typeof m.percent === 'number' && (
                    <div className={styles.barTrack}>
                      <div
                        className={`${styles.barFill} ${styles[`fill_${m.tone ?? current.tone}`]}`}
                        style={{width: `${Math.max(0, Math.min(100, m.percent))}%`}}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
