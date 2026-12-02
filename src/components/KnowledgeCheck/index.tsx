import React, {useState} from 'react';
import styles from './styles.module.css';

export interface QuizQuestion {
  question: string;
  options: string[];
  answer: number;
  explanation: string;
}

export interface KnowledgeCheckProps {
  title?: string;
  questions: QuizQuestion[];
}

export default function KnowledgeCheck({
  title = 'Knowledge check',
  questions,
}: KnowledgeCheckProps): React.JSX.Element {
  const [selected, setSelected] = useState<Record<number, number>>({});

  const answeredCount = Object.keys(selected).length;
  const correctCount = questions.reduce(
    (sum, q, idx) => (selected[idx] === q.answer ? sum + 1 : sum),
    0,
  );
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  const choose = (qIndex: number, optIndex: number) => {
    setSelected((prev) => ({...prev, [qIndex]: optIndex}));
  };

  const reset = () => setSelected({});

  return (
    <section id="apollo-knowledge-check" className={styles.card}>
      <div className={styles.header}>
        <div>
          <span className={styles.kicker}>KNOWLEDGE CHECK</span>
          <h3 className={styles.title}>{title}</h3>
        </div>
        <div className={styles.scoreBadge}>
          {answeredCount}/{questions.length} answered
          {allAnswered ? ` · ${correctCount}/${questions.length} correct` : ''}
        </div>
      </div>

      <div className={styles.questions}>
        {questions.map((q, qIdx) => {
          const picked = selected[qIdx];
          const hasPicked = typeof picked === 'number';
          const isRight = hasPicked && picked === q.answer;

          return (
            <div key={qIdx} className={styles.questionBlock}>
              <p className={styles.prompt}>
                <span className={styles.qNum}>{qIdx + 1}.</span> {q.question}
              </p>

              <div className={styles.options}>
                {q.options.map((opt, optIdx) => {
                  const isSelected = picked === optIdx;
                  const isCorrectOpt = optIdx === q.answer;
                  let optClass = styles.optionBtn;
                  if (hasPicked) {
                    if (isCorrectOpt) {
                      optClass = `${styles.optionBtn} ${styles.optionCorrect}`;
                    } else if (isSelected) {
                      optClass = `${styles.optionBtn} ${styles.optionWrong}`;
                    }
                  }

                  return (
                    <button
                      key={optIdx}
                      type="button"
                      onClick={() => choose(qIdx, optIdx)}
                      className={optClass}
                      aria-pressed={isSelected}>
                      <span className={styles.optLetter}>
                        {String.fromCharCode(65 + optIdx)}
                      </span>
                      <span>{opt}</span>
                    </button>
                  );
                })}
              </div>

              {hasPicked && (
                <div
                  className={
                    isRight ? styles.feedbackCorrect : styles.feedbackWrong
                  }>
                  <strong>{isRight ? 'Correct.' : 'Not quite.'}</strong>{' '}
                  {q.explanation}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {answeredCount > 0 && (
        <div className={styles.footer}>
          {allAnswered && (
            <span className={styles.summary}>
              Score: {correctCount} / {questions.length}
            </span>
          )}
          <button type="button" onClick={reset} className={styles.resetBtn}>
            Retry check
          </button>
        </div>
      )}
    </section>
  );
}
