import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface SpreadPhase extends WalkthroughPhaseBase {
  cpCounted: boolean;
  worker1Count: number;
  worker2Count: number | 'DOWN';
  pendingPod: boolean;
  mathExpr: string;
}

const SCENARIOS: WalkthroughScenario<SpreadPhase>[] = [
  {
    id: 'ignore',
    title: '1. nodeTaintsPolicy: Ignore (Stuck Pending)',
    dotTone: 'danger',
    phases: [
      {
        id: 'ig-1',
        label: '2 Replicas',
        title: '2 search Pods running cleanly (1 on worker, 1 on worker2)',
        description:
          'Skew across the 3 domains is [worker=1, worker2=1, control-plane=0] -> skew = 1 - 0 = 1 <= maxSkew (1).',
        cpCounted: true,
        worker1Count: 1,
        worker2Count: 1,
        pendingPod: false,
        mathExpr: 'skew = 1 - 0 = 1 <= 1 (OK)',
        stats: [
          {label: 'CONTROL-PLANE', value: 'Counted as 0! (Ignore)', tone: 'warn'},
          {label: 'WORKER / WORKER2', value: '1 Pod / 1 Pod', tone: 'ok'},
          {label: 'COMPUTED SKEW', value: '1 - 0 = 1 (<= maxSkew)', tone: 'ok'},
          {label: 'SCHEDULER', value: '2/2 Scheduled', tone: 'ok'},
        ],
      },
      {
        id: 'ig-2',
        label: 'HPA Scales to 3 -> PENDING!',
        title: 'Putting a 2nd Pod on worker makes skew = 2 - 0 = 2 -> Stuck Pending!',
        description:
          'Because control-plane has a NoSchedule taint, it holds 0 search Pods forever—yet Ignore counts it anyway, blocking the 3rd Pod despite free worker CPU!',
        cpCounted: true,
        worker1Count: 1,
        worker2Count: 1,
        pendingPod: true,
        mathExpr: 'skew = 2 - 0 = 2 > maxSkew 1 -> BLOCKED',
        stats: [
          {label: 'CONTROL-PLANE', value: 'Counted as 0 (Tainted!)', tone: 'danger'},
          {label: 'WORKER / WORKER2', value: '1 Pod / 1 Pod + 1 Pending', tone: 'danger'},
          {label: 'COMPUTED SKEW', value: '2 - 0 = 2 (> 1)', tone: 'danger'},
          {label: 'SCHEDULER', value: 'Pending (DoNotSchedule)', tone: 'danger'},
        ],
      },
    ],
  },
  {
    id: 'honor',
    title: '2. nodeTaintsPolicy: Honor (Scales Cleanly)',
    dotTone: 'ok',
    phases: [
      {
        id: 'hn-1',
        label: 'Exclude Tainted Node',
        title: 'Honor excludes untolerated control-plane from skew domains',
        description:
          'Only eligible domains ([worker=2, worker2=1]) enter skew math -> skew = 2 - 1 = 1 <= 1 -> 3rd Pod schedules cleanly!',
        cpCounted: false,
        worker1Count: 2,
        worker2Count: 1,
        pendingPod: false,
        mathExpr: 'skew = 2 - 1 = 1 <= 1 (ALLOWED)',
        stats: [
          {label: 'CONTROL-PLANE', value: 'Excluded cleanly (Honor)', tone: 'ok'},
          {label: 'WORKER / WORKER2', value: '2 Pods / 1 Pod', tone: 'ok'},
          {label: 'COMPUTED SKEW', value: '2 - 1 = 1 (<= maxSkew)', tone: 'ok'},
          {label: 'SCHEDULER', value: '3/3 Scheduled Cleanly!', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'down',
    title: '3. Worker2 Down: ScheduleAnyway vs DoNotSchedule',
    dotTone: 'warn',
    phases: [
      {
        id: 'dn-1',
        label: 'booking vs search',
        title: 'ScheduleAnyway co-locates booking (2/2 Ready); DoNotSchedule stalls search',
        description:
          'When worker2 goes offline, booking uses ScheduleAnyway so its 2nd replica lands on worker; search uses DoNotSchedule so strict spread keeps Pod 2 Pending until worker2 returns.',
        cpCounted: false,
        worker1Count: 1,
        worker2Count: 'DOWN',
        pendingPod: true,
        mathExpr: 'DoNotSchedule: [worker=2, worker2=DOWN] -> Pending',
        stats: [
          {label: 'BOOKING (ScheduleAnyway)', value: '2/2 on worker', tone: 'ok'},
          {label: 'SEARCH (DoNotSchedule)', value: '1 Ready + 1 Pending', tone: 'warn'},
          {label: 'WORKER2', value: 'NotReady / Offline', tone: 'danger'},
          {label: 'TAKEAWAY', value: 'Soft keeps capacity; Hard keeps spread', tone: 'cyan'},
        ],
      },
    ],
  },
];

export default function TopologySpreadViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="SCHEDULER SKEW MATH"
      title="Why nodeTaintsPolicy: Honor unlocks HPA scale-out on Apollo's 3-node cluster"
      subtitle="See how kube-scheduler counts topology domains across control-plane, worker, and worker2."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Math banner */}
          <rect x="24" y="14" width="772" height="32" rx="8" className={ws.pillRect} />
          <text
            x="410"
            y="34"
            textAnchor="middle"
            fill={p.pendingPod ? '#ef4444' : '#10b981'}
            className={ws.monoLabel}>
            {p.mathExpr}
          </text>

          {/* Node 1: control-plane */}
          <g>
            <rect
              x="24"
              y="62"
              width="230"
              height="168"
              rx="12"
              className={`${ws.cardBox} ${
                p.cpCounted ? ws.cardBoxWarn : ws.cardBoxDim
              }`}
            />
            <rect x="24" y="62" width="230" height="38" rx="12" className={ws.cardHeader} />
            <text x="139" y="85" textAnchor="middle" className={ws.cardTitle}>
              apollo11-control-plane
            </text>
            <text x="139" y="120" textAnchor="middle" className={ws.cardSub}>
              Taint: NoSchedule
            </text>
            <rect
              x="44"
              y="140"
              width="190"
              height="68"
              rx="8"
              className={`${ws.pillRect} ${p.cpCounted ? ws.pillWarn : ''}`}
            />
            <text x="139" y="168" textAnchor="middle" className={ws.monoLabel}>
              {p.cpCounted ? 'Count: 0 Pods (IN MATH!)' : 'Excluded from math'}
            </text>
            <text x="139" y="188" textAnchor="middle" className={ws.cardSub}>
              {p.cpCounted ? 'nodeTaintsPolicy: Ignore' : 'nodeTaintsPolicy: Honor'}
            </text>
          </g>

          {/* Node 2: worker */}
          <g>
            <rect
              x="295"
              y="62"
              width="230"
              height="168"
              rx="12"
              className={`${ws.cardBox} ${ws.cardBoxOk}`}
            />
            <rect x="295" y="62" width="230" height="38" rx="12" className={ws.cardHeader} />
            <text x="410" y="85" textAnchor="middle" className={ws.cardTitle}>
              apollo11-worker
            </text>
            <text x="410" y="120" textAnchor="middle" className={ws.cardSub}>
              Eligible worker node
            </text>
            {[0, 1].map((idx) => (
              <rect
                key={idx}
                x="315"
                y={134 + idx * 42}
                width="190"
                height="34"
                rx="8"
                className={`${ws.pillRect} ${
                  idx < p.worker1Count
                    ? ws.pillOk
                    : p.pendingPod && idx === 1
                      ? ws.pillDanger
                      : ''
                }`}
              />
            ))}
            <text x="410" y="155" textAnchor="middle" fill="#10b981" className={ws.monoSmall}>
              search-1 · Running
            </text>
            <text
              x="410"
              y="197"
              textAnchor="middle"
              fill={
                p.worker1Count >= 2
                  ? '#10b981'
                  : p.pendingPod
                    ? '#ef4444'
                    : '#94a3b8'
              }
              className={ws.monoSmall}>
              {p.worker1Count >= 2
                ? 'search-3 · Running!'
                : p.pendingPod
                  ? '3rd Pod -> STUCK PENDING!'
                  : '(empty slot)'}
            </text>
          </g>

          {/* Node 3: worker2 */}
          <g>
            <rect
              x="566"
              y="62"
              width="230"
              height="168"
              rx="12"
              className={`${ws.cardBox} ${
                p.worker2Count === 'DOWN' ? ws.cardBoxDanger : ws.cardBoxOk
              }`}
            />
            <rect x="566" y="62" width="230" height="38" rx="12" className={ws.cardHeader} />
            <text x="681" y="85" textAnchor="middle" className={ws.cardTitle}>
              apollo11-worker2
            </text>
            <text x="681" y="120" textAnchor="middle" className={ws.cardSub}>
              {p.worker2Count === 'DOWN' ? 'NotReady (Offline)' : 'Eligible worker node'}
            </text>
            <rect
              x="586"
              y="134"
              width="190"
              height="76"
              rx="8"
              className={`${ws.pillRect} ${
                p.worker2Count === 'DOWN' ? ws.pillDanger : ws.pillOk
              }`}
            />
            <text
              x="681"
              y="176"
              textAnchor="middle"
              fill={p.worker2Count === 'DOWN' ? '#ef4444' : '#10b981'}
              className={ws.monoSmall}>
              {p.worker2Count === 'DOWN' ? 'NODE DOWN' : 'search-2 · Running'}
            </text>
          </g>
        </>
      )}
    />
  );
}
