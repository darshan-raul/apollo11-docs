import React, {useState} from 'react';
import Link from '@docusaurus/Link';
import styles from './styles.module.css';

export interface LabCardProps {
  title: string;
  badge?: string;
  directory?: string;
  command: string;
  environment?: string;
  duration?: string;
  verify?: string;
  walkthroughTo?: string;
  walkthroughLabel?: string;
}

export default function LabCard({
  title,
  badge = 'PRACTICE',
  directory,
  command,
  environment = 'Local kind / Docker',
  duration = '15–25 min',
  verify,
  walkthroughTo,
  walkthroughLabel = 'Open full walkthrough →',
}: LabCardProps): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section id="apollo-guided-lab" className={styles.card}>
      <div className={styles.header}>
        <div className={styles.kickerRow}>
          <span className={styles.kicker}>GUIDED LAB</span>
          <span className={styles.badge}>{badge}</span>
        </div>
        <h3 className={styles.title}>{title}</h3>
      </div>

      <div className={styles.metaRow}>
        {directory && (
          <span className={styles.metaItem}>
            Dir: <code>{directory}</code>
          </span>
        )}
        <span className={styles.metaItem}>Env: {environment}</span>
        <span className={styles.metaItem}>Est: {duration}</span>
      </div>

      <div className={styles.commandWrap}>
        <pre className={styles.commandPre}>
          <code>{command}</code>
        </pre>
        <button
          type="button"
          onClick={handleCopy}
          className={styles.copyBtn}
          aria-label="Copy lab command">
          {copied ? 'Copied ✓' : 'Copy'}
        </button>
      </div>

      {(verify || walkthroughTo) && (
        <div className={styles.footer}>
          {verify && (
            <p className={styles.verify}>
              <strong>Pass check:</strong> {verify}
            </p>
          )}
          {walkthroughTo && (
            <Link to={walkthroughTo} className={styles.walkthroughLink}>
              {walkthroughLabel}
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
