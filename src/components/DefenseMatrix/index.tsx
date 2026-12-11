import React, {useEffect, useState} from 'react';
import styles from './styles.module.css';

export interface DefenseRow {
  id: string;
  attempt: string;
  attemptDetail?: string;
  control: string;
  mechanism: string;
  status: 'blocked' | 'exposed';
  explanation: string;
}

export interface DefenseMatrixProps {
  title: string;
  subtitle?: string;
  source: {
    label: string;
    detail: string;
  };
  rows: DefenseRow[];
  /** Connector text for blocked / exposed rows. Defaults suit security controls. */
  blockedLabel?: string;
  exposedLabel?: string;
  /** Narration prefixes; the row's control is appended to blockedSummary. */
  blockedSummary?: string;
  exposedSummary?: string;
}

export default function DefenseMatrix({
  title,
  subtitle,
  source,
  rows,
  blockedLabel = 'BLOCKED',
  exposedLabel = 'EXPOSED',
  blockedSummary = 'Blocked by',
  exposedSummary = 'Not stopped by container flags',
}: DefenseMatrixProps): React.JSX.Element {
  // -1 means "overview / show all"; 0..rows.length-1 steps through individual paths
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(false);

  const activeRow =
    activeIndex >= 0 && activeIndex < rows.length ? rows[activeIndex] : null;

  useEffect(() => {
    if (!playing || rows.length <= 1) {
      return;
    }
    const timer = window.setInterval(() => {
      setActiveIndex((idx) => (idx < 0 || idx >= rows.length - 1 ? 0 : idx + 1));
    }, 2600);
    return () => window.clearInterval(timer);
  }, [playing, rows.length]);

  const prev = () => {
    setPlaying(false);
    setActiveIndex((idx) => (idx <= 0 ? rows.length - 1 : idx - 1));
  };

  const next = () => {
    setPlaying(false);
    setActiveIndex((idx) => (idx < 0 || idx >= rows.length - 1 ? 0 : idx + 1));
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
          <span className={styles.kicker}>INTERACTIVE BOUNDARY MATRIX</span>
          <h4 className={styles.title}>{title}</h4>
          {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        </div>
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={prev}
            aria-label="Previous path">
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
            aria-label="Next path">
            Next →
          </button>
          <button
            type="button"
            className={
              activeIndex === -1
                ? `${styles.ctrlBtn} ${styles.ctrlActive}`
                : styles.ctrlBtn
            }
            onClick={() => {
              setPlaying(false);
              setActiveIndex(-1);
            }}>
            All paths
          </button>
        </div>
      </div>

      <div className={styles.canvas}>
        <div className={styles.sourceCol}>
          <div className={styles.sourceCard}>
            <span className={styles.sourceTag}>TRIGGER</span>
            <div className={styles.sourceLabel}>{source.label}</div>
            <div className={styles.sourceDetail}>{source.detail}</div>
          </div>
        </div>

        <div className={styles.rowsCol}>
          {rows.map((row, idx) => {
            const isSelected = activeIndex === idx;
            const isDimmed = activeIndex !== -1 && !isSelected;
            const isBlocked = row.status === 'blocked';

            return (
              <button
                key={row.id}
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setActiveIndex(idx);
                }}
                className={[
                  styles.rowBtn,
                  isSelected ? styles.rowSelected : '',
                  isDimmed ? styles.rowDimmed : '',
                ]
                  .filter(Boolean)
                  .join(' ')}>
                <div className={styles.attemptCard}>
                  <span className={styles.stepNum}>{idx + 1}</span>
                  <div>
                    <div className={styles.attemptTitle}>{row.attempt}</div>
                    {row.attemptDetail && (
                      <div className={styles.attemptDetail}>{row.attemptDetail}</div>
                    )}
                  </div>
                </div>

                <div
                  className={
                    isBlocked ? styles.connectorBlocked : styles.connectorExposed
                  }
                  aria-hidden="true">
                  <span className={styles.line} />
                  <span className={styles.statusPill}>
                    {isBlocked ? `✕ ${blockedLabel}` : `→ ${exposedLabel}`}
                  </span>
                  <span className={styles.line} />
                </div>

                <div
                  className={
                    isBlocked ? styles.controlCard : styles.exposedCard
                  }>
                  <div className={styles.controlTitle}>{row.control}</div>
                  <code className={styles.mechanism}>{row.mechanism}</code>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.narration}>
        {activeRow ? (
          <>
            <span
              className={
                activeRow.status === 'blocked'
                  ? styles.badgeBlocked
                  : styles.badgeExposed
              }>
              {activeRow.status === 'blocked'
                ? `Path ${activeIndex + 1} · ${blockedSummary} ${activeRow.control}`
                : `Path ${activeIndex + 1} · ${exposedSummary}`}
            </span>
            <p className={styles.narrationText}>{activeRow.explanation}</p>
          </>
        ) : (
          <>
            <span className={styles.badgeOverview}>Overview · All {rows.length} paths</span>
            <p className={styles.narrationText}>
              Container flags isolate the host filesystem, capabilities, and UID—but cannot stop an
              exploited app from abusing its own valid credentials or database grants. Click any row
              or press <strong>Next →</strong> to inspect each boundary.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
