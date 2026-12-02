import React, {useState} from 'react';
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
  const current = layers[activeIdx] ?? layers[0];

  const prev = () =>
    setActiveIdx((idx) => (idx - 1 + layers.length) % layers.length);
  const next = () => setActiveIdx((idx) => (idx + 1) % layers.length);

  return (
    <section className={styles.wrapper} aria-label={title}>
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
          <button type="button" className={styles.ctrlBtn} onClick={prev}>
            ← Prev
          </button>
          <button
            type="button"
            className={`${styles.ctrlBtn} ${styles.ctrlPrimary}`}
            onClick={next}>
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
              onClick={() => setActiveIdx(idx)}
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
        <div className={styles.inspector}>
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
