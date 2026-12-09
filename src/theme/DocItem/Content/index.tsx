import React, {type ReactNode} from 'react';
import OriginalDocItemContent from '@theme-original/DocItem/Content';
import type DocItemContentType from '@theme/DocItem/Content';
import type {WrapperProps} from '@docusaurus/types';
import {useDoc} from '@docusaurus/plugin-content-docs/client';
import LessonMeta from '@site/src/components/LessonMeta';
import {normalizeDocPath, useLessonProgress} from '@site/src/lib/progress';
import styles from './styles.module.css';

type Props = WrapperProps<typeof DocItemContentType>;

export default function DocItemContentWrapper(props: Props): ReactNode {
  const {metadata, frontMatter} = useDoc();
  const {isCompleted, toggleLesson} = useLessonProgress();
  const normalizedPath = normalizeDocPath(metadata.permalink);
  const isOverviewPage = normalizedPath === '/docs';
  const isLearnPage = normalizedPath.startsWith('/docs/learn/');
  const done = isCompleted(normalizedPath);

  const customStage =
    typeof (frontMatter as Record<string, unknown>).stage === 'string'
      ? ((frontMatter as Record<string, unknown>).stage as string)
      : undefined;
  const customMinutes =
    typeof (frontMatter as Record<string, unknown>).reading_time === 'number'
      ? ((frontMatter as Record<string, unknown>).reading_time as number)
      : undefined;

  const issueUrl = `https://github.com/darshan-raul/apollo11-docs/issues/new?title=${encodeURIComponent(
    `[Docs] ${metadata.title}`,
  )}&body=${encodeURIComponent(`Page: ${metadata.permalink}\n\nWhat needs fixing?\n`)}`;

  return (
    <>
      {!isOverviewPage && (
        <LessonMeta
          permalink={metadata.permalink}
          stage={customStage}
          minutes={customMinutes}
        />
      )}
      {isLearnPage ? (
        <div className="apollo-learn-doc">
          <OriginalDocItemContent {...props} />
        </div>
      ) : (
        <OriginalDocItemContent {...props} />
      )}
      {!isOverviewPage && (
        <div className={styles.bottomBar}>
          <button
            type="button"
            onClick={() => toggleLesson(normalizedPath)}
            className={done ? `${styles.actionBtn} ${styles.actionBtnDone}` : styles.actionBtn}
            aria-pressed={done}>
            {done ? '✓ Lesson completed' : 'Mark lesson as read'}
          </button>
          <a
            href={issueUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.improveLink}>
            Spot a mistake? Improve this page ↗
          </a>
        </div>
      )}
    </>
  );
}
