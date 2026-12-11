import React, {useEffect, useState} from 'react';
import styles from './styles.module.css';

export type StatTone = 'ok' | 'warn' | 'danger' | 'purple' | 'cyan' | 'muted';

export interface WalkthroughStat {
  label: string;
  value: string;
  tone?: StatTone;
}

export interface WalkthroughPhaseBase {
  id: string;
  label: string;
  title: string;
  description: string;
  stats: WalkthroughStat[];
}

export interface WalkthroughScenario<P extends WalkthroughPhaseBase> {
  id: string;
  title: string;
  dotTone: 'ok' | 'purple' | 'cyan' | 'warn' | 'danger';
  phases: P[];
}

export interface WalkthroughFrameProps<P extends WalkthroughPhaseBase> {
  kicker: string;
  title: string;
  subtitle: string;
  scenarios: WalkthroughScenario<P>[];
  intervalMs?: number;
  viewBox?: string;
  renderSvg: (phase: P, scenario: WalkthroughScenario<P>) => React.ReactNode;
}

export {styles as walkthroughStyles};

export default function WalkthroughFrame<P extends WalkthroughPhaseBase>({
  kicker,
  title,
  subtitle,
  scenarios,
  intervalMs = 2600,
  viewBox = '0 0 820 264',
  renderSvg,
}: WalkthroughFrameProps<P>): React.JSX.Element {
  const [scenarioIdx, setScenarioIdx] = useState(0);
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [playing, setPlaying] = useState(false);

  const scenario = scenarios[scenarioIdx] ?? scenarios[0];
  const phase = scenario.phases[phaseIdx] ?? scenario.phases[0];

  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setPlaying(true);
    }
  }, []);

  useEffect(() => {
    if (!playing || scenario.phases.length <= 1) return;
    const timer = window.setInterval(() => {
      setPhaseIdx((prev) => (prev + 1) % scenario.phases.length);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [playing, scenario.phases.length, scenarioIdx, intervalMs]);

  const selectScenario = (nextIdx: number) => {
    setScenarioIdx(nextIdx);
    setPhaseIdx(0);
    const reduceMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setPlaying(!reduceMotion);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (scenario.phases.length === 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setPlaying(false);
      setPhaseIdx((prev) => (prev + 1) % scenario.phases.length);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setPlaying(false);
      setPhaseIdx(
        (prev) => (prev - 1 + scenario.phases.length) % scenario.phases.length,
      );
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
          <span className={styles.kicker}>{kicker}</span>
          <h4 className={styles.title}>{title}</h4>
          <p className={styles.subtitle}>{subtitle}</p>
        </div>

        <div className={styles.controls}>
          <span className={styles.counter}>
            {phaseIdx + 1} / {scenario.phases.length}
          </span>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={() => {
              setPlaying(false);
              setPhaseIdx(
                (prev) =>
                  (prev - 1 + scenario.phases.length) % scenario.phases.length,
              );
            }}>
            ← Prev
          </button>
          <button
            type="button"
            className={`${styles.ctrlBtn} ${styles.ctrlPrimary}`}
            onClick={() => setPlaying((p) => !p)}>
            {playing ? '⏸ Pause' : '▶ Play'}
          </button>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={() => {
              setPlaying(false);
              setPhaseIdx((prev) => (prev + 1) % scenario.phases.length);
            }}>
            Next →
          </button>
        </div>
      </div>

      <div className={styles.scenarioBar} role="tablist" aria-label="Scenarios">
        {scenarios.map((sc, idx) => (
          <button
            key={sc.id}
            type="button"
            role="tab"
            aria-selected={idx === scenarioIdx}
            onClick={() => selectScenario(idx)}
            className={[
              styles.scenarioTab,
              idx === scenarioIdx ? styles.scenarioTabActive : '',
            ]
              .filter(Boolean)
              .join(' ')}>
            <span
              className={`${styles.scenarioDot} ${styles[`dot_${sc.dotTone}`]}`}
            />
            <span>{sc.title}</span>
          </button>
        ))}
      </div>

      <div className={styles.svgStage}>
        <svg
          className={styles.svg}
          viewBox={viewBox}
          role="img"
          aria-label={`${scenario.title}: ${phase.title}`}>
          {renderSvg(phase, scenario)}
        </svg>
      </div>

      <div className={styles.phaseTrack} role="tablist" aria-label="Phase steps">
        {scenario.phases.map((p, idx) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={idx === phaseIdx}
            onClick={() => {
              setPlaying(false);
              setPhaseIdx(idx);
            }}
            className={[
              styles.phasePill,
              idx === phaseIdx ? styles.phasePillActive : '',
            ]
              .filter(Boolean)
              .join(' ')}>
            {p.label}
          </button>
        ))}
      </div>

      <div className={styles.telemetry}>
        <div className={styles.kubectlRow}>
          {phase.stats.map((st) => (
            <div key={st.label} className={styles.statCell}>
              <span className={styles.statLabel}>{st.label}</span>
              <span
                className={`${styles.statValue} ${
                  st.tone ? styles[`tone_${st.tone}`] : ''
                }`}>
                {st.value}
              </span>
            </div>
          ))}
        </div>
        <h5 className={styles.captionTitle}>{phase.title}</h5>
        <p className={styles.captionDesc}>{phase.description}</p>
      </div>
    </section>
  );
}
