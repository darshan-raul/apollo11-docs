import React, {useEffect, useState} from 'react';
import {useLocation} from '@docusaurus/router';
import styles from './styles.module.css';

export default function ReadingProgress(): React.JSX.Element | null {
  const {pathname} = useLocation();
  const isDocsPage = pathname.startsWith('/docs');
  const [progress, setProgress] = useState(0);
  const [showTop, setShowTop] = useState(false);

  useEffect(() => {
    if (!isDocsPage) {
      setProgress(0);
      setShowTop(false);
      return;
    }

    const updateScroll = () => {
      const scrollTop = window.scrollY || document.documentElement.scrollTop;
      const docHeight =
        document.documentElement.scrollHeight - document.documentElement.clientHeight;
      const ratio = docHeight > 0 ? Math.min(100, Math.max(0, (scrollTop / docHeight) * 100)) : 0;
      setProgress(ratio);
      setShowTop(scrollTop > 400);
    };

    updateScroll();
    window.addEventListener('scroll', updateScroll, {passive: true});
    window.addEventListener('resize', updateScroll, {passive: true});
    return () => {
      window.removeEventListener('scroll', updateScroll);
      window.removeEventListener('resize', updateScroll);
    };
  }, [isDocsPage, pathname]);

  if (!isDocsPage) {
    return null;
  }

  return (
    <>
      <div className={styles.track} aria-hidden="true">
        <div className={styles.bar} style={{width: `${progress}%`}} />
      </div>
      {showTop && (
        <button
          type="button"
          className={styles.scrollTop}
          onClick={() => window.scrollTo({top: 0, behavior: 'smooth'})}
          aria-label="Scroll back to top"
          title="Back to top">
          ↑
        </button>
      )}
    </>
  );
}
