import React, {useEffect, useMemo, useState} from 'react';
import styles from './styles.module.css';

export type ArchTone =
  | 'control'
  | 'workload'
  | 'data'
  | 'edge'
  | 'warn'
  | 'danger';

export interface ArchItem {
  id: string;
  name: string;
  badge?: string;
  sublabel?: string;
  tone: ArchTone;
  detail: string;
  connectsTo?: string[];
}

export interface ArchZone {
  id: string;
  title: string;
  subtitle?: string;
  tone?: 'control' | 'worker' | 'data' | 'edge' | 'warn';
  items: ArchItem[];
}

export interface ArchitectureCanvasProps {
  title: string;
  subtitle?: string;
  flow?: string[];
  zones: ArchZone[];
}

export default function ArchitectureCanvas({
  title,
  subtitle,
  flow,
  zones,
}: ArchitectureCanvasProps): React.JSX.Element {
  const flatItems = useMemo(
    () =>
      zones.flatMap((zone) =>
        zone.items.map((item) => ({...item, zoneTitle: zone.title})),
      ),
    [zones],
  );

  const [selectedId, setSelectedId] = useState<string>(
    flatItems[0]?.id ?? '',
  );
  const [playing, setPlaying] = useState<boolean>(false);

  const currentIdx = Math.max(
    0,
    flatItems.findIndex((item) => item.id === selectedId),
  );
  const activeItem = flatItems[currentIdx] ?? flatItems[0];
  const connectedSet = new Set(activeItem?.connectsTo ?? []);

  useEffect(() => {
    if (!playing || flatItems.length <= 1) {
      return;
    }
    const timer = window.setInterval(() => {
      setSelectedId((prevId) => {
        const idx = Math.max(
          0,
          flatItems.findIndex((item) => item.id === prevId),
        );
        return flatItems[(idx + 1) % flatItems.length]?.id ?? prevId;
      });
    }, 2800);
    return () => window.clearInterval(timer);
  }, [playing, flatItems]);

  const prev = () => {
    if (flatItems.length === 0) return;
    setPlaying(false);
    const nextIdx = (currentIdx - 1 + flatItems.length) % flatItems.length;
    setSelectedId(flatItems[nextIdx].id);
  };

  const next = () => {
    if (flatItems.length === 0) return;
    setPlaying(false);
    const nextIdx = (currentIdx + 1) % flatItems.length;
    setSelectedId(flatItems[nextIdx].id);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      next();
    } else if (e.key === 'ArrowLeft') {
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
          <span className={styles.kicker}>INTERACTIVE ARCHITECTURE MAP</span>
          <h4 className={styles.title}>{title}</h4>
          {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        </div>

        <div className={styles.controls}>
          <span className={styles.counter}>
            {currentIdx + 1} / {flatItems.length}
          </span>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={prev}
            aria-label="Previous component">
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
            aria-label="Next component">
            Next →
          </button>
        </div>
      </div>

      {flow && flow.length > 0 && (
        <div className={styles.flowRibbon} aria-label="Architecture path">
          {flow.map((step, idx) => (
            <React.Fragment key={`${step}-${idx}`}>
              <span className={styles.flowStep}>{step}</span>
              {idx < flow.length - 1 && (
                <span className={styles.flowArrow} aria-hidden="true">
                  →
                </span>
              )}
            </React.Fragment>
          ))}
        </div>
      )}

      <div
        className={
          zones.length >= 3 ? styles.zonesGridThree : styles.zonesGrid
        }>
        {zones.map((zone) => (
          <div
            key={zone.id}
            className={`${styles.zone} ${styles[`zone_${zone.tone ?? 'control'}`]}`}>
            <div className={styles.zoneHead}>
              <div className={styles.zoneTitle}>{zone.title}</div>
              {zone.subtitle && (
                <div className={styles.zoneSubtitle}>{zone.subtitle}</div>
              )}
            </div>

            <div className={styles.itemsGrid}>
              {zone.items.map((item) => {
                const isSelected = activeItem?.id === item.id;
                const isConnected = connectedSet.has(item.id);

                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      setPlaying(false);
                      setSelectedId(item.id);
                    }}
                    className={[
                      styles.itemCard,
                      styles[`tone_${item.tone}`],
                      isSelected ? styles.itemSelected : '',
                      isConnected ? styles.itemConnected : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}>
                    <div className={styles.itemTop}>
                      <span className={styles.itemName}>{item.name}</span>
                      {item.badge && (
                        <span className={styles.itemBadge}>{item.badge}</span>
                      )}
                    </div>
                    {item.sublabel && (
                      <div className={styles.itemSub}>{item.sublabel}</div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {activeItem && (
        <div className={styles.inspector} aria-live="polite">
          <div className={styles.inspectorHead}>
            <span
              className={`${styles.inspectorTone} ${styles[`pill_${activeItem.tone}`]}`}>
              {activeItem.zoneTitle}
            </span>
            <strong className={styles.inspectorName}>{activeItem.name}</strong>
            {activeItem.badge && (
              <code className={styles.inspectorBadge}>{activeItem.badge}</code>
            )}
          </div>
          <p className={styles.inspectorDetail}>{activeItem.detail}</p>
        </div>
      )}
    </section>
  );
}
