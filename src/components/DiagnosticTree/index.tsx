import React, {useState} from 'react';
import styles from './styles.module.css';

export type DiagnosticTone =
  | 'control'
  | 'workload'
  | 'data'
  | 'edge'
  | 'warn'
  | 'danger';

export interface DiagnosticBranch {
  id: string;
  symptom: string;
  badge?: string;
  tone: DiagnosticTone;
  owner: string;
  command: string;
  lookFor: string;
  fix: string;
}

export interface DiagnosticTreeProps {
  title: string;
  subtitle?: string;
  prompt?: string;
  branches: DiagnosticBranch[];
}

export default function DiagnosticTree({
  title,
  subtitle,
  prompt = 'Select the symptom you observe:',
  branches,
}: DiagnosticTreeProps): React.JSX.Element {
  const [selectedId, setSelectedId] = useState(branches[0]?.id ?? '');
  const [copied, setCopied] = useState(false);

  const active = branches.find((b) => b.id === selectedId) ?? branches[0];

  const handleCopy = async () => {
    if (!active) return;
    try {
      await navigator.clipboard.writeText(active.command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (branches.length === 0) return;
    const currentIdx = Math.max(
      0,
      branches.findIndex((b) => b.id === active?.id),
    );
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setSelectedId(branches[(currentIdx + 1) % branches.length].id);
      setCopied(false);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setSelectedId(
        branches[(currentIdx - 1 + branches.length) % branches.length].id,
      );
      setCopied(false);
    }
  };

  return (
    <section
      className={styles.wrapper}
      aria-label={title}
      tabIndex={0}
      onKeyDown={handleKeyDown}>
      <div className={styles.header}>
        <span className={styles.kicker}>INTERACTIVE DIAGNOSTIC TRIAGE</span>
        <h4 className={styles.title}>{title}</h4>
        {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
      </div>

      <div className={styles.selectorArea}>
        <div className={styles.prompt}>{prompt}</div>
        <div className={styles.pills}>
          {branches.map((branch) => {
            const isSelected = active?.id === branch.id;
            return (
              <button
                key={branch.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => {
                  setSelectedId(branch.id);
                  setCopied(false);
                }}
                className={[
                  styles.symptomBtn,
                  styles[`tone_${branch.tone}`],
                  isSelected ? styles.symptomActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')}>
                <span>{branch.symptom}</span>
                {branch.badge && (
                  <span className={styles.symptomBadge}>{branch.badge}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {active && (
        <div className={styles.result}>
          <div className={styles.metaGrid}>
            <div className={styles.metaBox}>
              <span className={styles.metaLabel}>Likely Owner</span>
              <strong className={styles.metaValue}>{active.owner}</strong>
            </div>
            <div className={styles.metaBox}>
              <span className={styles.metaLabel}>What to Look For</span>
              <span className={styles.metaText}>{active.lookFor}</span>
            </div>
          </div>

          <div className={styles.cmdBox}>
            <div className={styles.cmdHead}>
              <span>First diagnostic command</span>
              <button
                type="button"
                onClick={handleCopy}
                className={styles.copyBtn}>
                {copied ? 'Copied ✓' : 'Copy'}
              </button>
            </div>
            <pre className={styles.cmdPre}>
              <code>{active.command}</code>
            </pre>
          </div>

          <div className={styles.fixBox}>
            <strong>Fix:</strong> {active.fix}
          </div>
        </div>
      )}
    </section>
  );
}
