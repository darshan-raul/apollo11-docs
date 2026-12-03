import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface StoragePhase extends WalkthroughPhaseBase {
  pvcBound: boolean;
  podNode: 'unscheduled' | 'worker1' | 'blocked';
  worker1Cordoned: boolean;
  pvExists: boolean;
}

const SCENARIOS: WalkthroughScenario<StoragePhase>[] = [
  {
    id: 'wffc',
    title: '1. WaitForFirstConsumer Binding',
    dotTone: 'cyan',
    phases: [
      {
        id: 'st-1',
        label: '1. PVC Pending',
        title: 'WaitForFirstConsumer holds PVC Pending until a Pod needs it',
        description:
          'Unlike Immediate binding, standard StorageClass does NOT pick a random node yet. Waiting avoids creating a local-path directory on a different node than the Pod.',
        pvcBound: false,
        podNode: 'unscheduled',
        worker1Cordoned: false,
        pvExists: false,
        stats: [
          {label: 'PVC STATUS', value: 'Pending (Waiting Pod)', tone: 'warn'},
          {label: 'BOUND NODE', value: 'None yet', tone: 'muted'},
          {label: 'POD STATUS', value: 'Scheduling...', tone: 'warn'},
          {label: 'DATA ACCESS', value: 'Waiting PV creation', tone: 'muted'},
        ],
      },
      {
        id: 'st-2',
        label: '2. Scheduler Picks Worker1',
        title: 'kube-scheduler chooses apollo11-worker -> local-path creates PV there',
        description:
          'kube-scheduler annotates selected-node=apollo11-worker on the PVC, and local-path-provisioner creates the directory right on apollo11-worker.',
        pvcBound: true,
        podNode: 'worker1',
        worker1Cordoned: false,
        pvExists: true,
        stats: [
          {label: 'PVC STATUS', value: 'Bound -> pv-identity', tone: 'ok'},
          {label: 'BOUND NODE', value: 'apollo11-worker', tone: 'cyan'},
          {label: 'POD STATUS', value: '1/1 Running', tone: 'ok'},
          {label: 'DATA ACCESS', value: 'Mounted /pgdata', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'cordon',
    title: '2. Worker1 Cordoned (PV Pinning)',
    dotTone: 'warn',
    phases: [
      {
        id: 'cr-1',
        label: 'Cordoned -> Pending!',
        title: 'PV nodeAffinity pins identity-db-0 to worker1 -> blocked on worker2!',
        description:
          'When apollo11-worker is cordoned/drained, Kubernetes refuses to schedule identity-db-0 onto apollo11-worker2 because its data bytes physically live on worker1.',
        pvcBound: true,
        podNode: 'blocked',
        worker1Cordoned: true,
        pvExists: true,
        stats: [
          {label: 'PVC STATUS', value: 'Bound (nodeAffinity: worker1)', tone: 'cyan'},
          {label: 'BOUND NODE', value: 'apollo11-worker (CORDONED)', tone: 'danger'},
          {label: 'POD STATUS', value: 'Pending (Affinity Conflict)', tone: 'danger'},
          {label: 'DATA ACCESS', value: 'Protected from split-brain', tone: 'ok'},
        ],
      },
      {
        id: 'cr-2',
        label: 'Uncordon -> Recovered',
        title: 'Uncordoning worker1 lets identity-db-0 reattach its existing PGDATA cleanly',
        description:
          'As soon as worker1 accepts scheduling again, identity-db-0 mounts the exact same PersistentVolume with zero lost rows.',
        pvcBound: true,
        podNode: 'worker1',
        worker1Cordoned: false,
        pvExists: true,
        stats: [
          {label: 'PVC STATUS', value: 'Bound -> pv-identity', tone: 'ok'},
          {label: 'BOUND NODE', value: 'apollo11-worker', tone: 'ok'},
          {label: 'POD STATUS', value: '1/1 Ready', tone: 'ok'},
          {label: 'DATA ACCESS', value: 'Existing PGDATA intact', tone: 'ok'},
        ],
      },
    ],
  },
];

export default function StorageBindingViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="STATEFUL STORAGE & NODE PINNING"
      title="How WaitForFirstConsumer binds PVCs and why local-path / EBS PVs pin Pods to one node"
      subtitle="Trace PVC -> StorageClass -> PV -> Worker disk during creation and node maintenance."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Binding wires */}
          <path
            d="M 192 126 L 304 126"
            className={p.pvcBound ? ws.wireFlowCyan : ws.wireIdle}
          />
          {p.pvcBound && (
            <circle r="4.5" fill="#06b6d4" className={ws.packetDot}>
              <animateMotion
                dur="1.2s"
                repeatCount="indefinite"
                path="M 192 126 L 304 126"
              />
            </circle>
          )}

          <path
            d="M 516 100 L 584 84"
            className={p.podNode === 'worker1' ? ws.wireFlowGreen : ws.wireBlocked}
          />
          {p.podNode === 'worker1' && (
            <circle r="4.5" fill="#10b981" className={ws.packetDot}>
              <animateMotion
                dur="1.2s"
                repeatCount="indefinite"
                path="M 516 100 L 584 84"
              />
            </circle>
          )}

          <path
            d="M 516 156 L 584 188"
            className={p.podNode === 'blocked' ? ws.wireBlocked : ws.wireIdle}
          />

          {/* Left: PVC + StorageClass */}
          <g>
            <rect
              x="22"
              y="56"
              width="170"
              height="148"
              rx="12"
              className={`${ws.cardBox} ${p.pvcBound ? ws.cardBoxCyan : ws.cardBoxWarn}`}
            />
            <rect x="22" y="56" width="170" height="38" rx="12" className={ws.cardHeader} />
            <text x="107" y="79" textAnchor="middle" className={ws.cardTitle}>
              PVC + StorageClass
            </text>
            <text x="107" y="114" textAnchor="middle" className={ws.cardSub}>
              pg-data-identity-db-0
            </text>
            <rect
              x="34"
              y="130"
              width="146"
              height="56"
              rx="8"
              className={`${ws.pillRect} ${p.pvcBound ? ws.pillCyan : ws.pillWarn}`}
            />
            <text
              x="107"
              y="153"
              textAnchor="middle"
              fill={p.pvcBound ? '#06b6d4' : '#f59e0b'}
              className={ws.monoSmall}>
              {p.pvcBound ? 'STATUS: Bound' : 'STATUS: Pending'}
            </text>
            <text x="107" y="172" textAnchor="middle" className={ws.cardSub}>
              WaitForFirstConsumer
            </text>
          </g>

          {/* Center: identity-db-0 + PV */}
          <g>
            <rect
              x="304"
              y="56"
              width="212"
              height="148"
              rx="12"
              className={`${ws.cardBox} ${
                p.podNode === 'worker1'
                  ? ws.cardBoxOk
                  : p.podNode === 'blocked'
                    ? ws.cardBoxDanger
                    : ws.cardBoxWarn
              }`}
            />
            <rect x="304" y="56" width="212" height="38" rx="12" className={ws.cardHeader} />
            <text x="410" y="79" textAnchor="middle" className={ws.cardTitle}>
              Pod: identity-db-0
            </text>
            <rect
              x="320"
              y="110"
              width="180"
              height="38"
              rx="8"
              className={`${ws.pillRect} ${p.pvExists ? ws.pillCyan : ''}`}
            />
            <text x="410" y="133" textAnchor="middle" className={ws.monoSmall}>
              {p.pvExists ? 'PV pinned -> worker1' : 'No PV provisioned yet'}
            </text>
            <rect
              x="320"
              y="156"
              width="180"
              height="36"
              rx="8"
              className={`${ws.pillRect} ${
                p.podNode === 'worker1'
                  ? ws.pillOk
                  : p.podNode === 'blocked'
                    ? ws.pillDanger
                    : ws.pillWarn
              }`}
            />
            <text
              x="410"
              y="178"
              textAnchor="middle"
              fill={
                p.podNode === 'worker1'
                  ? '#10b981'
                  : p.podNode === 'blocked'
                    ? '#ef4444'
                    : '#f59e0b'
              }
              className={ws.monoSmall}>
              {p.podNode === 'worker1'
                ? '1/1 Ready (Mounted)'
                : p.podNode === 'blocked'
                  ? 'Pending: Node Affinity'
                  : 'Waiting scheduler...'}
            </text>
          </g>

          {/* Right Top: worker1 */}
          <g>
            <rect
              x="584"
              y="26"
              width="212"
              height="102"
              rx="12"
              className={`${ws.cardBox} ${
                p.worker1Cordoned ? ws.cardBoxDanger : p.pvExists ? ws.cardBoxOk : ''
              }`}
            />
            <rect x="584" y="26" width="212" height="34" rx="12" className={ws.cardHeader} />
            <text x="690" y="48" textAnchor="middle" className={ws.cardTitle}>
              apollo11-worker
            </text>
            <text
              x="690"
              y="82"
              textAnchor="middle"
              fill={p.worker1Cordoned ? '#ef4444' : p.pvExists ? '#10b981' : '#94a3b8'}
              className={ws.monoSmall}>
              {p.worker1Cordoned ? 'CORDONED (SchedulingDisabled)' : p.pvExists ? 'Disk: /pgdata (RWO)' : 'Idle capacity'}
            </text>
            <text x="690" y="106" textAnchor="middle" className={ws.cardSub}>
              ReadWriteOnce node host
            </text>
          </g>

          {/* Right Bottom: worker2 */}
          <g>
            <rect x="584" y="142" width="212" height="96" rx="12" className={ws.cardBox} />
            <rect x="584" y="142" width="212" height="34" rx="12" className={ws.cardHeader} />
            <text x="690" y="164" textAnchor="middle" className={ws.cardTitle}>
              apollo11-worker2
            </text>
            <text x="690" y="198" textAnchor="middle" className={ws.monoSmall}>
              {p.podNode === 'blocked' ? '✕ Cannot attach worker1 PV!' : 'Free CPU, no PGDATA'}
            </text>
            <text x="690" y="218" textAnchor="middle" className={ws.cardSub}>
              Different node filesystem
            </text>
          </g>
        </>
      )}
    />
  );
}
