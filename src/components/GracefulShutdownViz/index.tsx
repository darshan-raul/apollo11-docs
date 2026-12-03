import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface ShutdownPhase extends WalkthroughPhaseBase {
  envoySending: boolean;
  envoyDropped: boolean;
  endpointRemoved: boolean;
  preStopActive: boolean;
  sigtermSent: boolean;
  podClosed: boolean;
  graceClockPct: number;
}

const SCENARIOS: WalkthroughScenario<ShutdownPhase>[] = [
  {
    id: 'race',
    title: '1. Without preStop (502 Race)',
    dotTone: 'danger',
    phases: [
      {
        id: 'race-1',
        label: 't=0s · kubectl delete',
        title: 'Two async clocks start at once — with zero preStop buffer',
        description:
          'When kubectl delete fires, the control plane starts removing the Pod IP from EndpointSlice (takes 1–2s to reach Envoy) WHILE kubelet immediately sends SIGTERM on the node.',
        envoySending: true,
        envoyDropped: false,
        endpointRemoved: false,
        preStopActive: false,
        sigtermSent: true,
        podClosed: false,
        graceClockPct: 10,
        stats: [
          {label: 'CLOCK', value: '0s / 30s', tone: 'warn'},
          {label: 'ENDPOINTSLICE', value: 'Still updating (~1.5s)', tone: 'warn'},
          {label: 'CONTAINER', value: 'SIGTERM -> Closing port', tone: 'danger'},
          {label: 'DROPPED REQS', value: '0 (about to hit)', tone: 'warn'},
        ],
      },
      {
        id: 'race-2',
        label: 't=0.5s · 502 Collision',
        title: 'Envoy still sends a packet — booking already closed port 8082!',
        description:
          'Because the Go server exited immediately on SIGTERM before Envoy updated its endpoints, requests arriving during the 1–2s routing lag hit a closed socket and fail with 502 Bad Gateway.',
        envoySending: false,
        envoyDropped: true,
        endpointRemoved: false,
        preStopActive: false,
        sigtermSent: true,
        podClosed: true,
        graceClockPct: 35,
        stats: [
          {label: 'CLOCK', value: '0.5s / 30s', tone: 'danger'},
          {label: 'ENDPOINTSLICE', value: 'Still has old IP!', tone: 'danger'},
          {label: 'CONTAINER', value: 'Socket CLOSED (Exit 0)', tone: 'danger'},
          {label: 'DROPPED REQS', value: '502 Connection Refused', tone: 'danger'},
        ],
      },
    ],
  },
  {
    id: 'safe',
    title: '2. With preStop: sleep 5 (Zero Drops)',
    dotTone: 'ok',
    phases: [
      {
        id: 'safe-1',
        label: 't=0s · preStop Hold',
        title: 'preStop: sleep 5 keeps container serving while EndpointSlice updates',
        description:
          'kubelet executes preStop BEFORE sending SIGTERM. For 5 seconds, booking keeps port 8082 open and serves any straggling packets while Envoy removes its IP.',
        envoySending: true,
        envoyDropped: false,
        endpointRemoved: false,
        preStopActive: true,
        sigtermSent: false,
        podClosed: false,
        graceClockPct: 17,
        stats: [
          {label: 'CLOCK', value: '0–2s / 30s (inside grace)', tone: 'purple'},
          {label: 'ENDPOINTSLICE', value: 'Removing Pod IP...', tone: 'warn'},
          {label: 'CONTAINER', value: 'preStop running (OPEN)', tone: 'ok'},
          {label: 'DROPPED REQS', value: '0 (served cleanly)', tone: 'ok'},
        ],
      },
      {
        id: 'safe-2',
        label: 't=2s · Route Removed',
        title: 'Envoy finishes dropping Pod IP well inside the 5s window',
        description:
          'New traffic shifts exclusively to healthy sibling booking Pods. preStop continues sleeping until 5s so no late proxy node routes stale traffic here.',
        envoySending: false,
        envoyDropped: false,
        endpointRemoved: true,
        preStopActive: true,
        sigtermSent: false,
        podClosed: false,
        graceClockPct: 35,
        stats: [
          {label: 'CLOCK', value: '2–5s / 30s', tone: 'ok'},
          {label: 'ENDPOINTSLICE', value: 'REMOVED from Envoy', tone: 'ok'},
          {label: 'CONTAINER', value: 'Finishing in-flight', tone: 'ok'},
          {label: 'DROPPED REQS', value: '0', tone: 'ok'},
        ],
      },
      {
        id: 'safe-3',
        label: 't=5s · Clean SIGTERM',
        title: 'preStop ends -> kubelet sends SIGTERM (25s budget left to drain)',
        description:
          'srv.Shutdown() drains active connections, closes PostgreSQL pools cleanly, and exits 0 with zero failed passenger requests.',
        envoySending: false,
        envoyDropped: false,
        endpointRemoved: true,
        preStopActive: false,
        sigtermSent: true,
        podClosed: true,
        graceClockPct: 75,
        stats: [
          {label: 'CLOCK', value: '5s+ / 30s (25s drain left)', tone: 'ok'},
          {label: 'ENDPOINTSLICE', value: 'REMOVED', tone: 'ok'},
          {label: 'CONTAINER', value: 'Drained -> Exit 0', tone: 'ok'},
          {label: 'DROPPED REQS', value: '0 (Zero Downtime)', tone: 'ok'},
        ],
      },
    ],
  },
];

export default function GracefulShutdownViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="LIVE RACE SIMULATION"
      title="Pod termination race: why preStop: sleep 5 runs inside terminationGracePeriodSeconds"
      subtitle="Compare dropping sockets during Envoy's update lag vs. draining cleanly with preStop + SIGTERM."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Clock bar at top */}
          <g transform="translate(24, 16)">
            <text x="0" y="12" className={ws.cardSub}>
              terminationGracePeriodSeconds: 30s budget
            </text>
            <rect
              x="295"
              y="2"
              width="495"
              height="12"
              rx="6"
              className={ws.barTrack}
            />
            <rect
              x="295"
              y="2"
              width={(495 * p.graceClockPct) / 100}
              height="12"
              rx="6"
              fill={p.envoyDropped ? '#ef4444' : p.preStopActive ? '#a855f7' : '#10b981'}
              className={ws.barFillTransition}
            />
          </g>

          {/* Wire 1: Envoy -> booking Pod */}
          <path
            d="M 205 142 L 325 142"
            className={
              p.envoySending
                ? ws.wireFlowGreen
                : p.envoyDropped
                  ? ws.wireFlowRed
                  : ws.wireIdle
            }
          />
          {p.envoySending && (
            <circle r="4.5" fill="#10b981" className={ws.packetDot}>
              <animateMotion
                dur="1.1s"
                repeatCount="indefinite"
                path="M 205 142 L 325 142"
              />
            </circle>
          )}
          {p.envoyDropped && (
            <>
              <circle r="5" fill="#ef4444" className={ws.packetDot}>
                <animateMotion
                  dur="0.9s"
                  repeatCount="indefinite"
                  path="M 205 142 L 315 142"
                />
              </circle>
              <g transform="translate(222, 114)">
                <rect width="84" height="20" rx="5" className={ws.badgeBg} />
                <text
                  x="42"
                  y="13.5"
                  textAnchor="middle"
                  fill="#ef4444"
                  className={ws.monoSmall}>
                  502 FAILED
                </text>
              </g>
            </>
          )}
          {p.endpointRemoved && (
            <g transform="translate(220, 114)">
              <rect width="88" height="20" rx="5" className={ws.badgeBg} />
              <text
                x="44"
                y="13.5"
                textAnchor="middle"
                fill="#10b981"
                className={ws.monoSmall}>
                Route Removed
              </text>
            </g>
          )}

          {/* Wire 2: kubelet -> booking Pod */}
          <path
            d="M 615 142 L 525 142"
            className={
              p.preStopActive
                ? ws.wireFlowPurple
                : p.sigtermSent
                  ? ws.wireFlowAmber
                  : ws.wireIdle
            }
          />
          {(p.preStopActive || p.sigtermSent) && (
            <circle
              r="4.5"
              fill={p.preStopActive ? '#a855f7' : '#f59e0b'}
              className={ws.packetDot}>
              <animateMotion
                dur="1.15s"
                repeatCount="indefinite"
                path="M 615 142 L 525 142"
              />
            </circle>
          )}
          <g transform="translate(534, 114)">
            <rect width="74" height="20" rx="5" className={ws.badgeBg} />
            <text
              x="37"
              y="13.5"
              textAnchor="middle"
              fill={p.preStopActive ? '#a855f7' : p.sigtermSent ? '#f59e0b' : '#94a3b8'}
              className={ws.monoSmall}>
              {p.preStopActive ? 'preStop' : p.sigtermSent ? 'SIGTERM' : 'idle'}
            </text>
          </g>

          {/* Left Card: Envoy / EndpointSlice */}
          <g>
            <rect
              x="24"
              y="76"
              width="180"
              height="136"
              rx="12"
              className={`${ws.cardBox} ${
                p.envoyDropped
                  ? ws.cardBoxDanger
                  : p.endpointRemoved
                    ? ws.cardBoxOk
                    : ws.cardBoxWarn
              }`}
            />
            <rect x="24" y="76" width="180" height="38" rx="12" className={ws.cardHeader} />
            <text x="114" y="99" textAnchor="middle" className={ws.cardTitle}>
              Envoy / kube-proxy
            </text>
            <text x="114" y="134" textAnchor="middle" className={ws.cardSub}>
              EndpointSlice sync
            </text>
            <rect
              x="38"
              y="150"
              width="152"
              height="38"
              rx="8"
              className={`${ws.pillRect} ${
                p.endpointRemoved
                  ? ws.pillOk
                  : p.envoyDropped
                    ? ws.pillDanger
                    : ws.pillWarn
              }`}
            />
            <text
              x="114"
              y="173"
              textAnchor="middle"
              fill={p.endpointRemoved ? '#10b981' : p.envoyDropped ? '#ef4444' : '#f59e0b'}
              className={ws.monoSmall}>
              {p.endpointRemoved ? '✓ IP Removed cleanly' : 'Routing lag (~1–2s)'}
            </text>
          </g>

          {/* Center Card: booking Pod */}
          <g>
            <rect
              x="325"
              y="56"
              width="200"
              height="174"
              rx="12"
              className={`${ws.cardBox} ${
                p.envoyDropped
                  ? ws.cardBoxDanger
                  : p.preStopActive
                    ? ws.cardBoxPurple
                    : p.podClosed
                      ? ws.cardBoxOk
                      : ws.cardBoxWarn
              }`}
            />
            <rect x="325" y="56" width="200" height="40" rx="12" className={ws.cardHeader} />
            <text x="425" y="80" textAnchor="middle" className={ws.cardTitle}>
              Pod: booking (:8082)
            </text>

            <rect
              x="339"
              y="112"
              width="172"
              height="42"
              rx="8"
              className={`${ws.pillRect} ${
                p.preStopActive ? ws.pillPurple : ws.pillRect
              }`}
            />
            <text x="425" y="130" textAnchor="middle" className={ws.monoLabel}>
              1. preStop Hook
            </text>
            <text
              x="425"
              y="146"
              textAnchor="middle"
              fill={p.preStopActive ? '#a855f7' : '#94a3b8'}
              className={ws.monoSmall}>
              {p.preStopActive ? 'sleep 5 (serving OK!)' : 'none / complete'}
            </text>

            <rect
              x="339"
              y="166"
              width="172"
              height="46"
              rx="8"
              className={`${ws.pillRect} ${
                p.envoyDropped
                  ? ws.pillDanger
                  : p.podClosed
                    ? ws.pillOk
                    : p.sigtermSent
                      ? ws.pillWarn
                      : ws.pillRect
              }`}
            />
            <text x="425" y="185" textAnchor="middle" className={ws.monoLabel}>
              2. App Socket (:8082)
            </text>
            <text
              x="425"
              y="202"
              textAnchor="middle"
              fill={p.envoyDropped ? '#ef4444' : p.podClosed ? '#10b981' : '#f59e0b'}
              className={ws.monoSmall}>
              {p.envoyDropped
                ? 'CLOSED TOO EARLY!'
                : p.podClosed
                  ? 'Drained -> Exit 0'
                  : 'Open & accepting'}
            </text>
          </g>

          {/* Right Card: kubelet */}
          <g>
            <rect x="615" y="76" width="180" height="136" rx="12" className={ws.cardBox} />
            <rect x="615" y="76" width="180" height="38" rx="12" className={ws.cardHeader} />
            <text x="705" y="99" textAnchor="middle" className={ws.cardTitle}>
              kubelet (Node)
            </text>
            <text x="705" y="136" textAnchor="middle" className={ws.cardSub}>
              Shutdown sequence
            </text>
            <rect x="629" y="150" width="152" height="38" rx="8" className={ws.pillRect} />
            <text
              x="705"
              y="173"
              textAnchor="middle"
              fill={p.preStopActive ? '#a855f7' : '#f59e0b'}
              className={ws.monoSmall}>
              {p.preStopActive
                ? 'Waiting preStop 5s...'
                : p.sigtermSent
                  ? 'SIGTERM delivered'
                  : 'Watching'}
            </text>
          </g>
        </>
      )}
    />
  );
}
