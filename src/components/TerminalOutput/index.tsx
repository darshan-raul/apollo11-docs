import React, {useState} from 'react';
import styles from './styles.module.css';

export interface TerminalOutputProps {
  title?: string;
  command: string;
  output: string;
}

export default function TerminalOutput({
  title = 'Terminal',
  command,
  output,
}: TerminalOutputProps): React.JSX.Element {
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
    <div className={styles.block}>
      <div className={styles.header}>
        <div className={styles.dots} aria-hidden="true">
          <span className={styles.dotRed} />
          <span className={styles.dotAmber} />
          <span className={styles.dotGreen} />
        </div>
        <span className={styles.title}>{title}</span>
        <button
          type="button"
          onClick={handleCopy}
          className={styles.copyBtn}
          aria-label="Copy command">
          {copied ? 'Copied ✓' : 'Copy'}
        </button>
      </div>

      <pre className={styles.command}>
        <code>{command}</code>
      </pre>

      <div className={styles.outputLabel}>Output</div>
      <pre className={styles.output}>
        <code>{output}</code>
      </pre>
    </div>
  );
}
