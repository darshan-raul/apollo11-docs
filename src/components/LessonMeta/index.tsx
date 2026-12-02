import React, {useEffect, useState} from 'react';
import {findLessonMeta, normalizeDocPath, useLessonProgress} from '@site/src/lib/progress';
import styles from './styles.module.css';

interface LessonMetaProps {
  permalink: string;
  stage?: string;
  minutes?: number;
}

export default function LessonMeta({
  permalink,
  stage,
  minutes,
}: LessonMetaProps): React.JSX.Element {
  const {isCompleted, toggleLesson} = useLessonProgress();
  const [hasLab, setHasLab] = useState(false);
  const [hasQuiz, setHasQuiz] = useState(false);

  const meta = findLessonMeta(permalink);
  const stageLabel = stage ?? meta?.stageLabel ?? 'Course guide';
  const readingMinutes = minutes ?? meta?.minutes ?? 15;
  const done = isCompleted(normalizeDocPath(permalink));

  useEffect(() => {
    setHasLab(Boolean(document.getElementById('apollo-guided-lab')));
    setHasQuiz(Boolean(document.getElementById('apollo-knowledge-check')));
  }, [permalink]);

  return (
    <div className={styles.bar}>
      <div className={styles.pills}>
        <span className={styles.stagePill}>{stageLabel}</span>
        <span className={styles.timePill}>{readingMinutes} min read</span>
        {hasLab && (
          <a href="#apollo-guided-lab" className={styles.jumpPill}>
            Guided lab ↓
          </a>
        )}
        {hasQuiz && (
          <a href="#apollo-knowledge-check" className={styles.jumpPill}>
            Knowledge check ↓
          </a>
        )}
      </div>

      <button
        type="button"
        onClick={() => toggleLesson(permalink)}
        className={done ? `${styles.readBtn} ${styles.readBtnDone}` : styles.readBtn}
        aria-pressed={done}>
        {done ? '✓ Completed' : 'Mark as read'}
      </button>
    </div>
  );
}
