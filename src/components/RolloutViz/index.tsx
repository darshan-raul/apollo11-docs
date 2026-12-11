import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface RolloutPhase extends WalkthroughPhaseBase {
  v1Pods: ('ready' | 'terminating' | 'gone')[];
  v2Pods: ('none' | 'ready' | 'pullfail')[];
  routeTarget: 'v1' | 'both' | 'v2';
}

const SCENARIOS: WalkthroughScenario<RolloutPhase>[] = [
  {
    id: 'clean',
    title: '1. Clean RollingUpdate (v1 -> v2)',
    dotTone: 'ok',
    phases: [
      {
        id: 'r-1',
        label: 'Step 1 · Baseline',
        title: '2/2 v1 Pods Ready — Service/booking serves 100% traffic on v1',
        description:
          'Deployment/booking runs revision 1 cleanly. Every EndpointSlice endpoint points to the two healthy v1 Pods.',
        v1Pods: ['ready', 'ready'],
        v2Pods: ['none', 'none'],
        routeTarget: 'v1',
        stats: [
          {label: 'RS v1', value: '2 Ready', tone: 'ok'},
          {label: 'RS v2', value: '0', tone: 'muted'},
          {label: 'AVAILABLE TRAFFIC', value: '100% Healthy (Zero drops)', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Steady (rev 1)', tone: 'ok'},
        ],
      },
      {
        id: 'r-2',
        label: 'Step 2 · maxSurge +1',
        title: 'New v2 Pod boots & passes /readyz BEFORE any v1 Pod is deleted',
        description:
          'ReplicaSet v2 launches its first Pod (maxSurge: 1). Only once /readyz returns 200 OK does EndpointSlice add it alongside v1.',
        v1Pods: ['ready', 'ready'],
        v2Pods: ['ready', 'none'],
        routeTarget: 'both',
        stats: [
          {label: 'RS v1', value: '2 Ready', tone: 'ok'},
          {label: 'RS v2', value: '1 Ready (/readyz 200)', tone: 'cyan'},
          {label: 'AVAILABLE TRAFFIC', value: '100% Healthy (v1 + v2)', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Progressing (rev 2)', tone: 'cyan'},
        ],
      },
      {
        id: 'r-3',
        label: 'Step 3 · Retire one v1',
        title: 'Three Pods are Ready, so one v1 Pod may go (maxUnavailable: 0)',
        description:
          'With a third Ready Pod in place, scaling v1 from 2 to 1 still leaves 2 Ready. The terminating v1 Pod is marked ready=false in the EndpointSlice first, so new requests stop reaching it while it shuts down.',
        v1Pods: ['terminating', 'ready'],
        v2Pods: ['ready', 'none'],
        routeTarget: 'both',
        stats: [
          {label: 'RS v1', value: '1 Ready + 1 Terminating', tone: 'warn'},
          {label: 'RS v2', value: '1 Ready', tone: 'cyan'},
          {label: 'AVAILABLE TRAFFIC', value: '2 Ready Pods (v1 + v2)', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Progressing (rev 2)', tone: 'cyan'},
        ],
      },
      {
        id: 'r-4',
        label: 'Step 4 · Surge again',
        title: 'v2 scales to 2; the last v1 Pod waits until the new one is Ready',
        description:
          'The controller repeats the same move: surge one v2 Pod, wait for /readyz 200, then retire one v1 Pod. Ready Pods never drop below 2.',
        v1Pods: ['gone', 'ready'],
        v2Pods: ['ready', 'ready'],
        routeTarget: 'both',
        stats: [
          {label: 'RS v1', value: '1 Ready', tone: 'ok'},
          {label: 'RS v2', value: '2 Ready', tone: 'cyan'},
          {label: 'AVAILABLE TRAFFIC', value: '3 Ready Pods (v1 + v2)', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Progressing (rev 2)', tone: 'cyan'},
        ],
      },
      {
        id: 'r-5',
        label: 'Step 5 · Complete',
        title: 'All traffic shifts to v2 -> old v1 ReplicaSet scales cleanly to 0',
        description:
          'v2 reaches 2/2 Ready, v1 drains and scales down to 0, and revision 1 stays stored so kubectl rollout undo can reverse it anytime.',
        v1Pods: ['gone', 'gone'],
        v2Pods: ['ready', 'ready'],
        routeTarget: 'v2',
        stats: [
          {label: 'RS v1', value: '0 (History kept)', tone: 'muted'},
          {label: 'RS v2', value: '2 Ready', tone: 'ok'},
          {label: 'AVAILABLE TRAFFIC', value: '100% Healthy on v2', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Complete (rev 2)', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'broken',
    title: '2. Bad Image (ImagePullBackOff) + Rollback',
    dotTone: 'warn',
    phases: [
      {
        id: 'rb-1',
        label: 'Bad v2 Stalls',
        title: 'v2 hits ImagePullBackOff -> readiness stops Kubernetes from deleting v1!',
        description:
          'Because the surged v2 Pod stays 0/1 Ready, the Deployment controller refuses to terminate healthy v1 Pods—passengers keep getting 200 OK!',
        v1Pods: ['ready', 'ready'],
        v2Pods: ['pullfail', 'none'],
        routeTarget: 'v1',
        stats: [
          {label: 'RS v1', value: '2 Ready (Protected!)', tone: 'ok'},
          {label: 'RS v2', value: '0/1 ImagePullBackOff', tone: 'danger'},
          {label: 'AVAILABLE TRAFFIC', value: '100% Healthy on v1', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Stalled / Halted', tone: 'warn'},
        ],
      },
      {
        id: 'rb-2',
        label: 'rollout undo',
        title: 'kubectl rollout undo cleans up the failed v2 Pod immediately',
        description:
          'Reverting to revision 1 scales the failing v2 ReplicaSet back to 0 cleanly with zero passenger downtime.',
        v1Pods: ['ready', 'ready'],
        v2Pods: ['none', 'none'],
        routeTarget: 'v1',
        stats: [
          {label: 'RS v1', value: '2 Ready (rev 3)', tone: 'ok'},
          {label: 'RS v2', value: '0 (Terminated)', tone: 'muted'},
          {label: 'AVAILABLE TRAFFIC', value: '100% Healthy', tone: 'ok'},
          {label: 'ROLLOUT STATUS', value: 'Rolled back cleanly', tone: 'ok'},
        ],
      },
    ],
  },
];

export default function RolloutViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="ROLLING UPDATE MECHANICS"
      title="How readiness gates protect live traffic during Deployment rollouts & rollbacks"
      subtitle="Toggle between a healthy v1 -> v2 rollout and a stalled ImagePullBackOff image upgrade."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Traffic wires */}
          <path
            d="M 192 104 L 330 82"
            className={
              p.routeTarget === 'v1' || p.routeTarget === 'both'
                ? ws.wireFlowGreen
                : ws.wireIdle
            }
          />
          {(p.routeTarget === 'v1' || p.routeTarget === 'both') && (
            <circle r="4.5" fill="#10b981" className={ws.packetDot}>
              <animateMotion
                dur="1.1s"
                repeatCount="indefinite"
                path="M 192 104 L 330 82"
              />
            </circle>
          )}

          <path
            d="M 192 146 L 330 182"
            className={
              p.routeTarget === 'v2' || p.routeTarget === 'both'
                ? ws.wireFlowCyan
                : ws.wireIdle
            }
          />
          {(p.routeTarget === 'v2' || p.routeTarget === 'both') && (
            <circle r="4.5" fill="#06b6d4" className={ws.packetDot}>
              <animateMotion
                dur="1.1s"
                repeatCount="indefinite"
                path="M 192 146 L 330 182"
              />
            </circle>
          )}

          {/* Left: Service/booking */}
          <g>
            <rect
              x="22"
              y="70"
              width="170"
              height="120"
              rx="12"
              className={`${ws.cardBox} ${ws.cardBoxOk}`}
            />
            <rect x="22" y="70" width="170" height="38" rx="12" className={ws.cardHeader} />
            <text x="107" y="93" textAnchor="middle" className={ws.cardTitle}>
              Service / booking
            </text>
            <text x="107" y="128" textAnchor="middle" className={ws.cardSub}>
              Routes ONLY to
            </text>
            <text
              x="107"
              y="148"
              textAnchor="middle"
              fill="#10b981"
              className={ws.monoSmall}>
              1/1 Ready Pods
            </text>
            <text x="107" y="170" textAnchor="middle" className={ws.cardSub}>
              app: booking
            </text>
          </g>

          {/* Top Right: ReplicaSet v1 */}
          <g>
            <rect
              x="330"
              y="26"
              width="465"
              height="94"
              rx="12"
              className={`${ws.cardBox} ${
                p.v1Pods.every((st) => st === 'gone') ? ws.cardBoxDim : ws.cardBoxOk
              }`}
            />
            <text x="348" y="50" className={ws.cardTitle}>
              ReplicaSet v1 (Known Good)
            </text>
            {p.v1Pods.map((st, idx) => (
              <g key={idx} transform={`translate(${348 + idx * 215}, 64)`}>
                <rect
                  width="195"
                  height="38"
                  rx="8"
                  className={`${ws.pillRect} ${st === 'ready' ? ws.pillOk : ''}`}
                />
                <text
                  x="97"
                  y="23"
                  textAnchor="middle"
                  fill={st === 'ready' ? '#10b981' : st === 'terminating' ? '#f59e0b' : '#94a3b8'}
                  className={ws.monoSmall}>
                  {st === 'ready'
                    ? `booking-v1-${idx + 1} · 1/1 Ready`
                    : st === 'terminating'
                      ? `booking-v1-${idx + 1} · Terminating`
                      : 'Removed'}
                </text>
              </g>
            ))}
          </g>

          {/* Bottom Right: ReplicaSet v2 */}
          <g>
            <rect
              x="330"
              y="138"
              width="465"
              height="96"
              rx="12"
              className={`${ws.cardBox} ${
                p.v2Pods[0] === 'pullfail'
                  ? ws.cardBoxDanger
                  : p.v2Pods[0] === 'ready'
                    ? ws.cardBoxCyan
                    : ws.cardBoxDim
              }`}
            />
            <text x="348" y="162" className={ws.cardTitle}>
              ReplicaSet v2 (New Revision)
            </text>
            {p.v2Pods.map((st, idx) => (
              <g key={idx} transform={`translate(${348 + idx * 215}, 176)`}>
                <rect
                  width="195"
                  height="38"
                  rx="8"
                  className={`${ws.pillRect} ${
                    st === 'ready'
                      ? ws.pillCyan
                      : st === 'pullfail'
                        ? ws.pillDanger
                        : ''
                  }`}
                />
                <text
                  x="97"
                  y="23"
                  textAnchor="middle"
                  fill={
                    st === 'ready'
                      ? '#06b6d4'
                      : st === 'pullfail'
                        ? '#ef4444'
                        : '#94a3b8'
                  }
                  className={ws.monoSmall}>
                  {st === 'ready'
                    ? `booking-v2-${idx + 1} · 1/1 Ready`
                    : st === 'pullfail'
                      ? 'ImagePullBackOff (0/1)'
                      : 'Not created (0)'}
                </text>
              </g>
            ))}
          </g>
        </>
      )}
    />
  );
}
