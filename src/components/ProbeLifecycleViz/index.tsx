import React, {useEffect, useState} from 'react';
import styles from './styles.module.css';

type ProbeState = 'held' | 'checking' | 'pass' | 'warn' | 'fail';

interface ProbePhase {
  id: string;
  label: string;
  title: string;
  description: string;
  startup: ProbeState;
  startupLabel: string;
  readiness: ProbeState;
  readinessLabel: string;
  liveness: ProbeState;
  livenessLabel: string;
  inEndpoints: boolean;
  restarting: boolean;
  readyCol: string;
  statusCol: string;
  restartsCol: number;
  endpointsCol: string;
  statusTone: 'ok' | 'warn' | 'danger';
}

interface ProbeScenario {
  id: string;
  title: string;
  dotTone: 'startup' | 'warn' | 'danger';
  phases: ProbePhase[];
}

const SCENARIOS: ProbeScenario[] = [
  {
    id: 'boot',
    title: '1. Slow Boot (startupProbe)',
    dotTone: 'startup',
    phases: [
      {
        id: 'boot-1',
        label: '0s · Starting',
        title: 'startupProbe runs alone while the container boots',
        description:
          'startupProbe asks "has the process finished booting?". While it is checking, kubelet holds off both readinessProbe and livenessProbe so a slow start is never killed early.',
        startup: 'checking',
        startupLabel: '1/6 (booting)',
        readiness: 'held',
        readinessLabel: 'HELD',
        liveness: 'held',
        livenessLabel: 'HELD',
        inEndpoints: false,
        restarting: false,
        readyCol: '0/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'Not added yet',
        statusTone: 'warn',
      },
      {
        id: 'boot-2',
        label: '10s · Startup 200',
        title: '/healthz/startup returns 200 -> unlocks readiness & liveness',
        description:
          'Once startupProbe succeeds once, it retires for the life of this container and hands over control to readinessProbe (every 5s) and livenessProbe (every 10s).',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'checking',
        readinessLabel: 'Checking...',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: false,
        restarting: false,
        readyCol: '0/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'Waiting ready',
        statusTone: 'warn',
      },
      {
        id: 'boot-3',
        label: '15s · Live Traffic',
        title: 'readinessProbe passes -> EndpointSlice adds Pod to Envoy',
        description:
          'booking reports 200 OK on /healthz/ready (own DB healthy). Kubernetes adds its Pod IP to Service/booking EndpointSlice and passenger traffic begins flowing.',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'pass',
        readinessLabel: '200 OK',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: true,
        restarting: false,
        readyCol: '1/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'In Traffic',
        statusTone: 'ok',
      },
    ],
  },
  {
    id: 'db-down',
    title: '2. booking-db Down (Readiness)',
    dotTone: 'warn',
    phases: [
      {
        id: 'db-1',
        label: 'Healthy',
        title: 'Normal serving: readinessProbe & livenessProbe both green',
        description:
          'Envoy Gateway routes requests to booking while kubelet polls /healthz/ready (5s) and /healthz/live (10s).',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'pass',
        readinessLabel: '200 OK',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: true,
        restarting: false,
        readyCol: '1/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'In Traffic',
        statusTone: 'ok',
      },
      {
        id: 'db-2',
        label: 'Fail 1–2/3',
        title: 'booking-db stops -> /healthz/ready returns 503 (threshold 2/3)',
        description:
          'Because failureThreshold is 3, kubelet waits through transient blips before removing the Pod. Meanwhile livenessProbe (/healthz/live) still returns 200 OK!',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'warn',
        readinessLabel: '503 (2/3)',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: true,
        restarting: false,
        readyCol: '1/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'Grace window',
        statusTone: 'warn',
      },
      {
        id: 'db-3',
        label: '3/3 Unready',
        title: '3 failures -> Removed from EndpointSlice with ZERO restarts',
        description:
          'booking flips to 0/1 READY (RESTARTS stays 0!). New traffic stops hitting this Pod, yet kubelet does NOT kill it because restarting booking cannot fix booking-db.',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'fail',
        readinessLabel: '503 (3/3)',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: false,
        restarting: false,
        readyCol: '0/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'REMOVED',
        statusTone: 'danger',
      },
      {
        id: 'db-4',
        label: 'DB Recovers',
        title: 'booking-db returns -> Pod rejoins traffic cleanly',
        description:
          'As soon as /healthz/ready succeeds again, kubelet marks the Pod 1/1 Ready and Service/booking puts its IP right back into the EndpointSlice.',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'pass',
        readinessLabel: '200 OK',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: true,
        restarting: false,
        readyCol: '1/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'In Traffic',
        statusTone: 'ok',
      },
    ],
  },
  {
    id: 'wedged',
    title: '3. Process Wedged (Liveness)',
    dotTone: 'danger',
    phases: [
      {
        id: 'live-1',
        label: 'Deadlock',
        title: 'Process deadlocks -> /healthz/live times out (1/3)',
        description:
          'If the Go process hangs internally (goroutine deadlock), readiness stops serving AND livenessProbe starts counting consecutive failures toward failureThreshold: 3.',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'fail',
        readinessLabel: 'TIMEOUT',
        liveness: 'warn',
        livenessLabel: 'FAIL (1/3)',
        inEndpoints: false,
        restarting: false,
        readyCol: '0/1',
        statusCol: 'Running',
        restartsCol: 0,
        endpointsCol: 'REMOVED',
        statusTone: 'warn',
      },
      {
        id: 'live-2',
        label: '3/3 Killed',
        title: '3 liveness failures -> kubelet restarts container (RESTARTS: 1)',
        description:
          'After 3 × 10s failures, kubelet sends SIGTERM/SIGKILL and recreates a fresh container inside the same Pod sandbox. RESTARTS increments from 0 to 1.',
        startup: 'held',
        startupLabel: 'RESET',
        readiness: 'held',
        readinessLabel: 'STOPPED',
        liveness: 'fail',
        livenessLabel: '3/3 -> KILL',
        inEndpoints: false,
        restarting: true,
        readyCol: '0/1',
        statusCol: 'Restarting',
        restartsCol: 1,
        endpointsCol: 'REMOVED',
        statusTone: 'danger',
      },
      {
        id: 'live-3',
        label: 'Re-booted',
        title: 'Fresh container boots back through startup -> ready',
        description:
          'The restarted container passes startupProbe, then readinessProbe, and rejoins traffic cleanly—with RESTARTS recorded as 1.',
        startup: 'pass',
        startupLabel: '200 DONE',
        readiness: 'pass',
        readinessLabel: '200 OK',
        liveness: 'pass',
        livenessLabel: '200 OK',
        inEndpoints: true,
        restarting: false,
        readyCol: '1/1',
        statusCol: 'Running',
        restartsCol: 1,
        endpointsCol: 'In Traffic',
        statusTone: 'ok',
      },
    ],
  },
];

function stateColor(state: ProbeState): string {
  switch (state) {
    case 'pass':
      return '#10b981';
    case 'checking':
      return '#a855f7';
    case 'warn':
      return '#f59e0b';
    case 'fail':
      return '#ef4444';
    default:
      return '#94a3b8';
  }
}

function rowStyle(state: ProbeState): string {
  switch (state) {
    case 'pass':
      return `${styles.probeRowRect} ${styles.probeRowPass}`;
    case 'checking':
      return `${styles.probeRowRect} ${styles.probeRowStartup}`;
    case 'warn':
      return `${styles.probeRowRect} ${styles.probeRowWarn}`;
    case 'fail':
      return `${styles.probeRowRect} ${styles.probeRowFail}`;
    default:
      return styles.probeRowRect;
  }
}

function wireClass(state: ProbeState): string {
  switch (state) {
    case 'pass':
      return styles.wireFlowGreen;
    case 'checking':
      return styles.wireFlowPurple;
    case 'warn':
      return styles.wireFlowAmber;
    case 'fail':
      return styles.wireFlowRed;
    default:
      return styles.wireIdle;
  }
}

export default function ProbeLifecycleViz(): React.JSX.Element {
  const [scenarioIdx, setScenarioIdx] = useState(0);
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [playing, setPlaying] = useState(true);

  const scenario = SCENARIOS[scenarioIdx];
  const phase = scenario.phases[phaseIdx] ?? scenario.phases[0];

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setPhaseIdx((prev) => (prev + 1) % scenario.phases.length);
    }, 2600);
    return () => window.clearInterval(timer);
  }, [playing, scenario.phases.length, scenarioIdx]);

  const selectScenario = (nextIdx: number) => {
    setScenarioIdx(nextIdx);
    setPhaseIdx(0);
    setPlaying(true);
  };

  return (
    <section
      className={styles.wrapper}
      aria-label="Interactive Kubernetes probe lifecycle animation">
      <div className={styles.toolbar}>
        <div>
          <span className={styles.kicker}>LIVE PROBE SIMULATION</span>
          <h4 className={styles.title}>
            How startup, readiness, and liveness react in real time
          </h4>
          <p className={styles.subtitle}>
            Switch scenarios to watch kubelet probes, EndpointSlice routing, and
            Pod restarts behave differently.
          </p>
        </div>

        <div className={styles.controls}>
          <span className={styles.counter}>
            {phaseIdx + 1} / {scenario.phases.length}
          </span>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={() => {
              setPlaying(false);
              setPhaseIdx(
                (prev) =>
                  (prev - 1 + scenario.phases.length) % scenario.phases.length,
              );
            }}>
            ← Prev
          </button>
          <button
            type="button"
            className={`${styles.ctrlBtn} ${styles.ctrlPrimary}`}
            onClick={() => setPlaying((p) => !p)}>
            {playing ? '⏸ Pause' : '▶ Play'}
          </button>
          <button
            type="button"
            className={styles.ctrlBtn}
            onClick={() => {
              setPlaying(false);
              setPhaseIdx((prev) => (prev + 1) % scenario.phases.length);
            }}>
            Next →
          </button>
        </div>
      </div>

      <div className={styles.scenarioBar} role="tablist" aria-label="Scenarios">
        {SCENARIOS.map((sc, idx) => (
          <button
            key={sc.id}
            type="button"
            role="tab"
            aria-selected={idx === scenarioIdx}
            onClick={() => selectScenario(idx)}
            className={[
              styles.scenarioTab,
              idx === scenarioIdx ? styles.scenarioTabActive : '',
            ]
              .filter(Boolean)
              .join(' ')}>
            <span
              className={`${styles.scenarioDot} ${styles[`dot_${sc.dotTone}`]}`}
            />
            <span>{sc.title}</span>
          </button>
        ))}
      </div>

      <div className={styles.svgStage}>
        <svg
          className={styles.svg}
          viewBox="0 0 820 264"
          role="img"
          aria-label={`${scenario.title}: ${phase.title}`}>
          {/* Traffic wire: Service/Envoy -> booking Pod */}
          <path
            d="M 192 148 L 304 148"
            className={
              phase.inEndpoints ? styles.wireFlowGreen : styles.wireBlocked
            }
          />
          {phase.inEndpoints ? (
            <>
              <circle r="4.5" fill="#10b981" className={styles.packetDot}>
                <animateMotion
                  dur="1.25s"
                  repeatCount="indefinite"
                  path="M 192 148 L 304 148"
                />
              </circle>
              <circle r="4.5" fill="#10b981" className={styles.packetDot}>
                <animateMotion
                  dur="1.25s"
                  begin="0.62s"
                  repeatCount="indefinite"
                  path="M 192 148 L 304 148"
                />
              </circle>
              <g transform="translate(214, 121)">
                <rect width="70" height="20" rx="5" className={styles.wireBadgeBg} />
                <text
                  x="35"
                  y="13.5"
                  textAnchor="middle"
                  fill="#10b981"
                  className={styles.wireBadgeText}>
                  HTTP Traffic
                </text>
              </g>
            </>
          ) : (
            <g transform="translate(210, 121)">
              <rect width="78" height="20" rx="5" className={styles.wireBadgeBg} />
              <text
                x="39"
                y="13.5"
                textAnchor="middle"
                fill="#ef4444"
                className={styles.wireBadgeText}>
                × NO ROUTE
              </text>
            </g>
          )}

          {/* Probe wires: kubelet (x=628) -> booking Pod (x=520) */}
          {/* 1. Startup wire (y=102) */}
          <path d="M 628 102 L 520 102" className={wireClass(phase.startup)} />
          {phase.startup === 'checking' && (
            <circle r="4" fill="#a855f7" className={styles.packetDot}>
              <animateMotion
                dur="1.15s"
                repeatCount="indefinite"
                path="M 628 102 L 520 102"
              />
            </circle>
          )}
          <text
            x="574"
            y="94"
            textAnchor="middle"
            fill={stateColor(phase.startup)}
            className={styles.wireBadgeText}>
            startup
          </text>

          {/* 2. Readiness wire (y=148) */}
          <path
            d="M 628 148 L 520 148"
            className={wireClass(phase.readiness)}
          />
          {(phase.readiness === 'pass' ||
            phase.readiness === 'warn' ||
            phase.readiness === 'fail' ||
            phase.readiness === 'checking') && (
            <circle
              r="4"
              fill={stateColor(phase.readiness)}
              className={styles.packetDot}>
              <animateMotion
                dur="1.15s"
                begin="0.2s"
                repeatCount="indefinite"
                path="M 628 148 L 520 148"
              />
            </circle>
          )}
          <text
            x="574"
            y="140"
            textAnchor="middle"
            fill={stateColor(phase.readiness)}
            className={styles.wireBadgeText}>
            readiness (5s)
          </text>

          {/* 3. Liveness wire (y=194) */}
          <path
            d="M 628 194 L 520 194"
            className={wireClass(phase.liveness)}
          />
          {(phase.liveness === 'pass' ||
            phase.liveness === 'warn' ||
            phase.liveness === 'fail') && (
            <circle
              r="4"
              fill={stateColor(phase.liveness)}
              className={styles.packetDot}>
              <animateMotion
                dur="1.35s"
                begin="0.4s"
                repeatCount="indefinite"
                path="M 628 194 L 520 194"
              />
            </circle>
          )}
          <text
            x="574"
            y="186"
            textAnchor="middle"
            fill={stateColor(phase.liveness)}
            className={styles.wireBadgeText}>
            liveness (10s)
          </text>

          {/* Actor 1: Service / Envoy */}
          <g>
            <rect
              x="22"
              y="84"
              width="170"
              height="128"
              rx="12"
              className={`${styles.cardBox} ${
                phase.inEndpoints ? styles.cardBoxActive : styles.cardBoxDanger
              }`}
            />
            <rect
              x="22"
              y="84"
              width="170"
              height="36"
              rx="12"
              className={styles.cardHeader}
            />
            <text x="107" y="106" textAnchor="middle" className={styles.cardTitle}>
              Service / Envoy
            </text>
            <text x="107" y="142" textAnchor="middle" className={styles.cardSub}>
              EndpointSlice
            </text>
            <rect
              x="38"
              y="156"
              width="138"
              height="34"
              rx="8"
              className={
                phase.inEndpoints
                  ? `${styles.probeRowRect} ${styles.probeRowPass}`
                  : `${styles.probeRowRect} ${styles.probeRowFail}`
              }
            />
            <text
              x="107"
              y="177"
              textAnchor="middle"
              fill={phase.inEndpoints ? '#10b981' : '#ef4444'}
              className={styles.probeStatusText}>
              {phase.inEndpoints ? '✓ Endpoint ACTIVE' : '✕ Endpoint REMOVED'}
            </text>
          </g>

          {/* Actor 2: booking Pod */}
          <g>
            <rect
              x="304"
              y="28"
              width="216"
              height="204"
              rx="12"
              className={`${styles.cardBox} ${
                phase.restarting
                  ? styles.cardBoxDanger
                  : phase.inEndpoints
                    ? styles.cardBoxActive
                    : styles.cardBoxWarn
              }`}
            />
            <rect
              x="304"
              y="28"
              width="216"
              height="42"
              rx="12"
              className={styles.cardHeader}
            />
            <text x="320" y="48" className={styles.cardTitle}>
              Pod: booking
            </text>
            <text x="320" y="62" className={styles.cardSub}>
              {phase.restarting
                ? 'SIGTERM -> Container Restarting!'
                : 'apollo-airlines-apps (:8082)'}
            </text>

            {/* Row: Startup */}
            <rect
              x="316"
              y="84"
              width="192"
              height="36"
              rx="8"
              className={rowStyle(phase.startup)}
            />
            <text x="326" y="106" className={styles.probeEndpoint}>
              /healthz/startup
            </text>
            <text
              x="498"
              y="106"
              textAnchor="end"
              fill={stateColor(phase.startup)}
              className={styles.probeStatusText}>
              {phase.startupLabel}
            </text>

            {/* Row: Readiness */}
            <rect
              x="316"
              y="130"
              width="192"
              height="36"
              rx="8"
              className={rowStyle(phase.readiness)}
            />
            <text x="326" y="152" className={styles.probeEndpoint}>
              /healthz/ready
            </text>
            <text
              x="498"
              y="152"
              textAnchor="end"
              fill={stateColor(phase.readiness)}
              className={styles.probeStatusText}>
              {phase.readinessLabel}
            </text>

            {/* Row: Liveness */}
            <rect
              x="316"
              y="176"
              width="192"
              height="36"
              rx="8"
              className={rowStyle(phase.liveness)}
            />
            <text x="326" y="198" className={styles.probeEndpoint}>
              /healthz/live
            </text>
            <text
              x="498"
              y="198"
              textAnchor="end"
              fill={stateColor(phase.liveness)}
              className={styles.probeStatusText}>
              {phase.livenessLabel}
            </text>
          </g>

          {/* Actor 3: kubelet */}
          <g>
            <rect
              x="628"
              y="56"
              width="170"
              height="168"
              rx="12"
              className={styles.cardBox}
            />
            <rect
              x="628"
              y="56"
              width="170"
              height="38"
              rx="12"
              className={styles.cardHeader}
            />
            <text x="713" y="79" textAnchor="middle" className={styles.cardTitle}>
              kubelet (Node)
            </text>
            <text x="713" y="114" textAnchor="middle" className={styles.cardSub}>
              {phase.startup === 'checking'
                ? 'Holds ready/live probes'
                : phase.restarting
                  ? 'Kills & recreates container'
                  : 'Polls HTTP endpoints'}
            </text>
            <rect
              x="642"
              y="132"
              width="142"
              height="72"
              rx="8"
              className={styles.probeRowRect}
            />
            <text x="713" y="152" textAnchor="middle" className={styles.cardSub}>
              Action on failure:
            </text>
            <text
              x="713"
              y="170"
              textAnchor="middle"
              fill="#f59e0b"
              className={styles.wireBadgeText}>
              Ready fail → Drop IP
            </text>
            <text
              x="713"
              y="188"
              textAnchor="middle"
              fill="#ef4444"
              className={styles.wireBadgeText}>
              Live fail → Restart
            </text>
          </g>
        </svg>
      </div>

      {/* Phase timeline pills */}
      <div className={styles.phaseTrack} role="tablist" aria-label="Phase steps">
        {scenario.phases.map((p, idx) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={idx === phaseIdx}
            onClick={() => {
              setPlaying(false);
              setPhaseIdx(idx);
            }}
            className={[
              styles.phasePill,
              idx === phaseIdx ? styles.phasePillActive : '',
            ]
              .filter(Boolean)
              .join(' ')}>
            {p.label}
          </button>
        ))}
      </div>

      {/* Live kubectl-style readout + explanation */}
      <div className={styles.telemetry}>
        <div className={styles.kubectlRow}>
          <div className={styles.statCell}>
            <span className={styles.statLabel}>READY</span>
            <span
              className={`${styles.statValue} ${
                phase.readyCol === '1/1' ? styles.tone_ok : styles.tone_warn
              }`}>
              {phase.readyCol}
            </span>
          </div>
          <div className={styles.statCell}>
            <span className={styles.statLabel}>STATUS</span>
            <span
              className={`${styles.statValue} ${
                phase.restarting ? styles.tone_danger : styles.tone_ok
              }`}>
              {phase.statusCol}
            </span>
          </div>
          <div className={styles.statCell}>
            <span className={styles.statLabel}>RESTARTS</span>
            <span
              className={`${styles.statValue} ${
                phase.restartsCol > 0 ? styles.tone_danger : styles.tone_ok
              }`}>
              {phase.restartsCol}
            </span>
          </div>
          <div className={styles.statCell}>
            <span className={styles.statLabel}>ENDPOINTSLICE</span>
            <span
              className={`${styles.statValue} ${
                phase.inEndpoints ? styles.tone_ok : styles.tone_danger
              }`}>
              {phase.endpointsCol}
            </span>
          </div>
        </div>
        <h5 className={styles.captionTitle}>{phase.title}</h5>
        <p className={styles.captionDesc}>{phase.description}</p>
      </div>
    </section>
  );
}
