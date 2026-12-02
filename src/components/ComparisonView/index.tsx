import React from 'react';
import styles from './styles.module.css';

export type ComparisonTone =
  | 'control'
  | 'workload'
  | 'data'
  | 'edge'
  | 'warn'
  | 'danger';

export interface ComparisonSide {
  title: string;
  badge?: string;
  tone: ComparisonTone;
  summary: string;
  points: Array<{label: string; value: string}>;
  verdict?: string;
}

export interface ComparisonViewProps {
  title: string;
  subtitle?: string;
  left: ComparisonSide;
  right: ComparisonSide;
}

function SideCard({side}: {side: ComparisonSide}) {
  return (
    <div className={`${styles.card} ${styles[`tone_${side.tone}`]}`}>
      <div className={styles.cardHeader}>
        <h5 className={styles.cardTitle}>{side.title}</h5>
        {side.badge && <span className={styles.badge}>{side.badge}</span>}
      </div>
      <p className={styles.summary}>{side.summary}</p>
      <dl className={styles.list}>
        {side.points.map((pt) => (
          <div key={pt.label} className={styles.row}>
            <dt className={styles.dt}>{pt.label}</dt>
            <dd className={styles.dd}>{pt.value}</dd>
          </div>
        ))}
      </dl>
      {side.verdict && <div className={styles.verdict}>{side.verdict}</div>}
    </div>
  );
}

export default function ComparisonView({
  title,
  subtitle,
  left,
  right,
}: ComparisonViewProps): React.JSX.Element {
  return (
    <section className={styles.wrapper} aria-label={title}>
      <div className={styles.header}>
        <span className={styles.kicker}>ARCHITECTURE CONTRAST</span>
        <h4 className={styles.title}>{title}</h4>
        {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
      </div>

      <div className={styles.grid}>
        <SideCard side={left} />
        <SideCard side={right} />
      </div>
    </section>
  );
}
