import React, {useEffect, useState} from 'react';
import styles from './styles.module.css';

export type LayerTone =
  | 'control'
  | 'workload'
  | 'data'
  | 'edge'
  | 'warn'
  | 'danger';

export interface StackLayer {
  id: string;
  name: string;
  badge?: string;
  sublabel?: string;
  tone: LayerTone;
  detail: string;
  items?: string[];
}

export interface LayerStackProps {
  title: string;
  subtitle?: string;
  direction?: 'top-down' | 'bottom-up';
  layers: StackLayer[];
}

export default function LayerStack({
  title,
  subtitle,
  direction = 'top-down',
  layers,
}: LayerStackProps): React.JSX.Element {
  const [activeIdx, setActiveIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const current = layers[activeIdx] ?? layers[0];

  useEffect(() => {
    if (!playing || layers.length <= 1) {
      return;
    }
    const timer = window.setInterval(() => {
      setActiveIdx((idx) => (idx + 1) % layers.length);
    }, 2600);
    return () => window.clearInterval(timer);
  }, [playing, layers.length]);

  const prev = () => {
    if (layers.length === 0) return;
    setPlaying(false);
    setActiveIdx((idx) => (idx - 1 + layers.length) % layers.length);
  };
  const next = () => {
    if (layers.length === 0) return;
    setPlaying(false);
    setActiveIdx((idx) => (idx + 1) % layers.length);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      next();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      prev();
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
          <span className={styles.kicker}>
            INTERACTIVE LAYER STACK · {direction === 'bottom-up' ? 'BOTTOM-UP' : 'TOP-DOWN'}
          </span>
          <h4 className={styles.title}>{title}</h4>
          {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        </div>

        <div className={styles.controls}>
          <span className={styles.counter}>
            {activeIdx + 1} / {layers.length}
          </span>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={prev}
            aria-label="Previous layer">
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
            onClick={next}
            aria-label="Next layer">
            Next →
          </button>
        </div>
      </div>

      <div className={styles.stack}>
        {layers.map((layer, idx) => {
          const isSelected = idx === activeIdx;
          return (
            <button
              key={layer.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => {
                setPlaying(false);
                setActiveIdx(idx);
              }}
              className={[
                styles.layerCard,
                styles[`tone_${layer.tone}`],
                isSelected ? styles.layerActive : '',
              ]
                .filter(Boolean)
                .join(' ')}>
              <div className={styles.layerTop}>
                <span className={styles.layerIndex}>{idx + 1}</span>
                <span className={styles.layerName}>{layer.name}</span>
                {layer.badge && (
                  <span className={styles.layerBadge}>{layer.badge}</span>
                )}
              </div>

              {layer.sublabel && (
                <div className={styles.layerSub}>{layer.sublabel}</div>
              )}

              {layer.items && layer.items.length > 0 && (
                <div className={styles.chipRow}>
                  {layer.items.map((item) => (
                    <span key={item} className={styles.chip}>
                      {item}
                    </span>
                  ))}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {current && (
        <div className={styles.inspector} aria-live="polite">
          <div className={styles.inspectorHead}>
            <span className={`${styles.pill} ${styles[`pill_${current.tone}`]}`}>
              Layer {activeIdx + 1}
            </span>
            <strong className={styles.inspectorTitle}>{current.name}</strong>
          </div>
          <p className={styles.inspectorDetail}>{current.detail}</p>
        </div>
      )}
    </section>
  );
}
