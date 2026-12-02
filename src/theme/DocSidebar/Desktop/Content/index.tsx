import React, {type ReactNode} from 'react';
import OriginalDocSidebarDesktopContent from '@theme-original/DocSidebar/Desktop/Content';
import type DocSidebarDesktopContentType from '@theme/DocSidebar/Desktop/Content';
import type {WrapperProps} from '@docusaurus/types';
import {useLessonProgress} from '@site/src/lib/progress';
import styles from './styles.module.css';

type Props = WrapperProps<typeof DocSidebarDesktopContentType>;

export default function DocSidebarDesktopContentWrapper(props: Props): ReactNode {
  const {totalDone, totalLessons, resetProgress} = useLessonProgress();
  const pct = totalLessons > 0 ? Math.round((totalDone / totalLessons) * 100) : 0;

  return (
    <>
      <div className={styles.widget}>
        <div className={styles.row}>
          <span className={styles.label}>Course progress</span>
          <span className={styles.count}>
            {totalDone}/{totalLessons}
          </span>
        </div>
        <div className={styles.track} aria-hidden="true">
          <div className={styles.fill} style={{width: `${pct}%`}} />
        </div>
        {totalDone > 0 && (
          <button
            type="button"
            onClick={resetProgress}
            className={styles.resetBtn}>
            Reset progress
          </button>
        )}
      </div>
      <OriginalDocSidebarDesktopContent {...props} />
    </>
  );
}
