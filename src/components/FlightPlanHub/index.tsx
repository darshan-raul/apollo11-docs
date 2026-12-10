import React from 'react';
import Link from '@docusaurus/Link';
import {COURSE_STAGES, useLessonProgress} from '@site/src/lib/progress';
import styles from './styles.module.css';

const LOOP_STEPS = [
  {step: '01', name: 'Build', detail: 'Add one real mechanism to Apollo Airlines.'},
  {step: '02', name: 'Inspect', detail: 'Verify status, events, logs, metrics, or traces.'},
  {step: '03', name: 'Break', detail: 'Trigger a safe, reversible failure experiment.'},
  {step: '04', name: 'Recover', detail: 'Restore health and prove it with cluster evidence.'},
  {step: '05', name: 'Explain', detail: 'Check cause and effect before advancing.'},
];

const ONBOARDING_LINKS = [
  {step: '1', title: 'Before you board', meta: 'Prerequisites', to: '/docs/start/prerequisites'},
  {step: '2', title: 'How this course works', meta: 'Study loop', to: '/docs/start/how-to-use-this-course'},
  {step: '3', title: 'Terminal, Git & YAML', meta: 'Fluency check', to: '/docs/start/terminal-git-and-yaml'},
  {step: '4', title: 'Meet Apollo Airlines', meta: '10-service app', to: '/docs/start/apollo-airlines'},
  {step: '5', title: 'Prepare your launchpad', meta: 'Local cluster setup', to: '/docs/labs/setup'},
];

export interface FlightPlanHubProps {
  section?: 'all' | 'hero' | 'onboarding' | 'stages';
  bannerSrc?: string;
  bannerAlt?: string;
}

export default function FlightPlanHub({
  section = 'all',
  bannerSrc,
  bannerAlt,
}: FlightPlanHubProps): React.JSX.Element {
  const {totalDone, totalLessons, getStageStats} = useLessonProgress();
  const pct = totalLessons > 0 ? Math.round((totalDone / totalLessons) * 100) : 0;

  const showHero = section === 'all' || section === 'hero';
  const showOnboarding = section === 'all' || section === 'onboarding';
  const showStages = section === 'all' || section === 'stages';

  const heroCopy = (
    <div>
      <p className={styles.eyebrow}>
        APOLLO11 KUBERNETES COURSE · FREE &amp; OPEN SOURCE
      </p>
      <h2 className={styles.heroTitle}>
        Take one real airline from Docker Compose to production-shaped Kubernetes
      </h2>
      <p className={styles.heroLead}>
        Every stage solves a real operational bottleneck in the 10-component{' '}
        <strong>Apollo Airlines</strong> platform. Read concepts alongside runnable{' '}
        <code>kind</code> labs, fault drills, and verification scripts—or follow as a pure
        architectural study track.
      </p>
    </div>
  );

  const progressElement = (
    <div className={styles.progressBox}>
      <div className={styles.progressHeader}>
        <span>Course progress</span>
        <strong>
          {totalDone} / {totalLessons} read
        </strong>
      </div>
      <div className={styles.progressTrack} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className={styles.progressFill} style={{width: `${pct}%`}} />
      </div>
      <span className={styles.progressHint}>Saved locally in your browser</span>
    </div>
  );

  return (
    <div className={section === 'all' ? styles.hub : styles.hubSection}>
      {showHero && (
        <section className={styles.heroCard}>
          {bannerSrc ? (
            <div className={`${styles.heroTop} ${styles.heroTopWithBanner}`}>
              <div className={styles.heroContent}>
                {heroCopy}
                {progressElement}
              </div>
              <div className={styles.heroMedia}>
                <img
                  src={bannerSrc}
                  alt={bannerAlt ?? ''}
                  className={styles.heroBannerImg}
                />
              </div>
            </div>
          ) : (
            <div className={styles.heroTop}>
              {heroCopy}
              {progressElement}
            </div>
          )}

          <div className={styles.trustRow}>
            <span className={styles.trustPill}>Launchpad → Stage 7 runnable today</span>
            <span className={styles.trustPill}>10-component Go, Python &amp; React app</span>
            <span className={styles.trustPill}>Fault-injection &amp; recovery drills</span>
            <Link className={styles.trustLink} to="/docs/status">
              View live verification status →
            </Link>
          </div>

          <div className={styles.loopGrid}>
            {LOOP_STEPS.map((item) => (
              <div key={item.step} className={styles.loopStep}>
                <span className={styles.loopNum}>{item.step}</span>
                <div>
                  <div className={styles.loopName}>{item.name}</div>
                  <div className={styles.loopDetail}>{item.detail}</div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {showOnboarding && (
        <section className={styles.section}>
          {section === 'all' ? (
            <div className={styles.sectionHeader}>
              <h3>Start here · Mission onboarding</h3>
              <span>5 short primers before Launchpad</span>
            </div>
          ) : (
            <p className={styles.sectionSubtitle}>5 short primers before Launchpad</p>
          )}
          <div className={styles.onboardingGrid}>
            {ONBOARDING_LINKS.map((item) => (
              <Link key={item.to} to={item.to} className={styles.onboardingCard}>
                <span className={styles.onboardingStep}>{item.step}</span>
                <div>
                  <div className={styles.onboardingTitle}>{item.title}</div>
                  <div className={styles.onboardingMeta}>{item.meta}</div>
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}

      {showStages && (
        <section className={styles.section}>
          {section === 'all' ? (
            <div className={styles.sectionHeader}>
              <h3>Choose your stage</h3>
              <span>11 progressive stages · Launchpad through Cloud Capstone</span>
            </div>
          ) : (
            <p className={styles.sectionSubtitle}>
              11 progressive stages · Launchpad through Cloud Capstone
            </p>
          )}
          <div className={styles.stageGrid}>
            {COURSE_STAGES.map((stage) => {
              const {done, total} = getStageStats(stage.id);
              const statusClass =
                stage.status === 'runnable'
                  ? styles.statusRunnable
                  : stage.status === 'partial'
                    ? styles.statusPartial
                    : styles.statusPlanned;

              return (
                <article key={stage.id} className={styles.stageCard}>
                  <div className={styles.stageCardTop}>
                    <span className={styles.stageBadge}>{stage.badge}</span>
                    <span className={`${styles.statusBadge} ${statusClass}`}>
                      {stage.statusText}
                    </span>
                    <span className={styles.stageCount}>
                      {done}/{total} read
                    </span>
                  </div>

                  <h4 className={styles.stageTitle}>
                    <Link to={stage.briefingHref}>{stage.title}</Link>
                  </h4>
                  <p className={styles.stageQuestion}>“{stage.question}”</p>
                  <p className={styles.stageSummary}>{stage.summary}</p>

                  <div className={styles.toolChips}>
                    {stage.tools.map((tool) => (
                      <span key={tool} className={styles.toolChip}>
                        {tool}
                      </span>
                    ))}
                  </div>

                  <div className={styles.stageLinks}>
                    <Link to={stage.briefingHref} className={styles.primaryStageLink}>
                      Mission briefing →
                    </Link>
                    {stage.walkthroughHref && (
                      <Link to={stage.walkthroughHref} className={styles.secondaryStageLink}>
                        {stage.walkthroughLabel ?? 'Walkthrough'}
                      </Link>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
