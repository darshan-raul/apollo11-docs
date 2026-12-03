import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface ClaimFlowPhase extends WalkthroughPhaseBase {
  step: 1 | 2 | 3;
  scName: string;
  provisioner: string;
  pvDetail: string;
  diskLabel: string;
}

const SCENARIOS: WalkthroughScenario<ClaimFlowPhase>[] = [
  {
    id: 'kind',
    title: '1. Local kind (rancher.io/local-path)',
    dotTone: 'cyan',
    phases: [
      {
        id: 'k-1',
        label: '1. App asks (PVC)',
        title: 'StatefulSet creates a namespaced PVC asking for 1Gi ReadWriteOnce',
        description:
          'Application YAML only describes WHAT it needs ("1Gi of ReadWriteOnce storage"), never HOW or WHERE disks live on the cluster.',
        step: 1,
        scName: 'SC: standard',
        provisioner: 'rancher.io/local-path',
        pvDetail: 'Waiting to provision...',
        diskLabel: 'Worker host dir',
        stats: [
          {label: 'APP YAML (PVC)', value: '1Gi · ReadWriteOnce', tone: 'purple'},
          {label: 'SCOPE', value: 'Namespaced (apollo-airlines-apps)', tone: 'cyan'},
          {label: 'PROVISIONER (SC)', value: 'standard (standby)', tone: 'muted'},
          {label: 'BACKING PV', value: 'Not created yet', tone: 'muted'},
        ],
      },
      {
        id: 'k-2',
        label: '2. SC provisions PV',
        title: 'StorageClass invokes rancher.io/local-path to carve a cluster-wide PV',
        description:
          'A cluster admin pre-created StorageClass/standard once. When triggered, local-path-provisioner allocates a directory on the worker node and creates a 1:1 PersistentVolume object.',
        step: 2,
        scName: 'SC: standard',
        provisioner: 'rancher.io/local-path',
        pvDetail: 'PV created (1:1 to PVC)',
        diskLabel: '/var/local-path/.../pgdata',
        stats: [
          {label: 'APP YAML (PVC)', value: 'Binding to PV...', tone: 'cyan'},
          {label: 'PROVISIONER (SC)', value: 'rancher.io/local-path ACTIVE', tone: 'cyan'},
          {label: 'BACKING PV', value: 'Cluster-wide PV created', tone: 'cyan'},
          {label: 'PORTABILITY', value: 'App YAML untouched', tone: 'ok'},
        ],
      },
      {
        id: 'k-3',
        label: '3. Bound & Mounted',
        title: 'PVC <-> PV bound 1:1 — identity-db-0 writes Postgres bytes to disk',
        description:
          'Even if identity-db-0 restarts later, Kubernetes keeps reattaching this exact PVC -> PV pair so PostgreSQL keeps its committed rows.',
        step: 3,
        scName: 'SC: standard',
        provisioner: 'rancher.io/local-path',
        pvDetail: 'Bound 1:1 -> local-path',
        diskLabel: 'PG_VERSION · base · pg_wal',
        stats: [
          {label: 'APP YAML (PVC)', value: 'Bound (1Gi RWO)', tone: 'ok'},
          {label: 'PROVISIONER (SC)', value: 'standard (Done)', tone: 'ok'},
          {label: 'BACKING PV', value: 'Bound -> local-path dir', tone: 'ok'},
          {label: 'PORTABILITY', value: 'Same PVC works on cloud!', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'eks',
    title: '2. Cloud AWS EKS (ebs.csi.aws.com)',
    dotTone: 'ok',
    phases: [
      {
        id: 'e-1',
        label: 'Same PVC YAML!',
        title: 'The exact same StatefulSet PVC YAML requests 1Gi ReadWriteOnce',
        description:
          'Developers change ZERO lines in identity-db-sts.yaml when moving from kind to AWS—only the cluster-wide StorageClass recipe underneath swaps.',
        step: 1,
        scName: 'SC: gp3 (default)',
        provisioner: 'ebs.csi.aws.com',
        pvDetail: 'Waiting EBS CSI...',
        diskLabel: 'AWS EBS volume',
        stats: [
          {label: 'APP YAML (PVC)', value: 'Identical 1Gi RWO YAML!', tone: 'purple'},
          {label: 'PROVISIONER (SC)', value: 'ebs.csi.aws.com', tone: 'cyan'},
          {label: 'BACKING PV', value: 'Pending AWS CreateVolume', tone: 'warn'},
          {label: 'PORTABILITY', value: 'Zero app edits needed', tone: 'ok'},
        ],
      },
      {
        id: 'e-2',
        label: 'EBS PV Bound',
        title: 'AWS EBS CSI provisions a real gp3 volume (vol-0a1b2c) and binds 1:1',
        description:
          'ebs.csi.aws.com creates a cloud block disk in the EC2 worker Availability Zone, attaches it via EC2 AttachVolume, and binds the PV to your PVC.',
        step: 3,
        scName: 'SC: gp3 (default)',
        provisioner: 'ebs.csi.aws.com',
        pvDetail: 'Bound 1:1 -> vol-0a1b2c',
        diskLabel: 'AWS EBS gp3 (AZ-a)',
        stats: [
          {label: 'APP YAML (PVC)', value: 'Bound (1Gi RWO)', tone: 'ok'},
          {label: 'PROVISIONER (SC)', value: 'ebs.csi.aws.com ACTIVE', tone: 'ok'},
          {label: 'BACKING PV', value: 'vol-0a1b2c (EBS gp3)', tone: 'ok'},
          {label: 'PORTABILITY', value: 'Clean abstraction!', tone: 'ok'},
        ],
      },
    ],
  },
];

export default function StorageClaimFlowViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="ABSTRACTION IN ACTION · ASK vs. PROVIDE"
      title="How PVC, StorageClass, and PV separate app requests from real storage backends"
      subtitle="See how identical app YAML (PVC) gets fulfilled automatically on local kind vs. cloud AWS EBS."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Scope Divider */}
          <rect
            x="20"
            y="18"
            width="235"
            height="226"
            rx="12"
            fill="rgba(168, 85, 247, 0.05)"
            stroke="rgba(168, 85, 247, 0.3)"
            strokeDasharray="5 4"
          />
          <text x="137" y="38" textAnchor="middle" fill="#a855f7" className={ws.monoSmall}>
            NAMESPACED · APP ASKS
          </text>

          <rect
            x="275"
            y="18"
            width="525"
            height="226"
            rx="12"
            fill="rgba(6, 182, 212, 0.05)"
            stroke="rgba(6, 182, 212, 0.3)"
            strokeDasharray="5 4"
          />
          <text x="537" y="38" textAnchor="middle" fill="#06b6d4" className={ws.monoSmall}>
            CLUSTER-WIDE · PLATFORM PROVIDES
          </text>

          {/* Animated connecting wires */}
          <path
            d="M 238 140 L 298 140"
            className={p.step >= 2 ? ws.wireFlowCyan : ws.wireFlowPurple}
          />
          <circle
            r="4.5"
            fill={p.step >= 2 ? '#06b6d4' : '#a855f7'}
            className={ws.packetDot}>
            <animateMotion
              dur="1.15s"
              repeatCount="indefinite"
              path="M 238 140 L 298 140"
            />
          </circle>

          <path
            d="M 508 140 L 568 140"
            className={
              p.step === 3
                ? ws.wireFlowGreen
                : p.step === 2
                  ? ws.wireFlowCyan
                  : ws.wireIdle
            }
          />
          {p.step >= 2 && (
            <circle
              r="4.5"
              fill={p.step === 3 ? '#10b981' : '#06b6d4'}
              className={ws.packetDot}>
              <animateMotion
                dur="1.15s"
                begin="0.2s"
                repeatCount="indefinite"
                path="M 508 140 L 568 140"
              />
            </circle>
          )}

          {/* Column 1: StatefulSet -> PVC */}
          <g>
            <rect
              x="36"
              y="62"
              width="202"
              height="160"
              rx="12"
              className={`${ws.cardBox} ${
                p.step === 3 ? ws.cardBoxOk : ws.cardBoxPurple
              }`}
            />
            <rect x="36" y="62" width="202" height="36" rx="12" className={ws.cardHeader} />
            <text x="137" y="84" textAnchor="middle" className={ws.cardTitle}>
              PersistentVolumeClaim
            </text>
            <text x="137" y="114" textAnchor="middle" className={ws.cardSub}>
              Created by StatefulSet
            </text>
            <rect
              x="50"
              y="128"
              width="174"
              height="76"
              rx="8"
              className={`${ws.pillRect} ${
                p.step === 3 ? ws.pillOk : ws.pillPurple
              }`}
            />
            <text
              x="137"
              y="152"
              textAnchor="middle"
              fill={p.step === 3 ? '#10b981' : '#a855f7'}
              className={ws.monoLabel}>
              &quot;Give me 1Gi RWO&quot;
            </text>
            <text x="137" y="172" textAnchor="middle" className={ws.cardSub}>
              pg-data-identity-db-0
            </text>
            <text
              x="137"
              y="191"
              textAnchor="middle"
              fill={p.step === 3 ? '#10b981' : '#a855f7'}
              className={ws.monoSmall}>
              {p.step === 3 ? '✓ Bound 1:1 to PV' : 'Requesting volume...'}
            </text>
          </g>

          {/* Column 2: StorageClass */}
          <g>
            <rect
              x="298"
              y="62"
              width="210"
              height="160"
              rx="12"
              className={`${ws.cardBox} ${
                p.step === 2
                  ? ws.cardBoxCyan
                  : p.step === 3
                    ? ws.cardBoxOk
                    : ws.cardBoxDim
              }`}
            />
            <rect x="298" y="62" width="210" height="36" rx="12" className={ws.cardHeader} />
            <text x="403" y="84" textAnchor="middle" className={ws.cardTitle}>
              StorageClass (Recipe)
            </text>
            <text x="403" y="114" textAnchor="middle" className={ws.cardSub}>
              Created once by Admin
            </text>
            <rect
              x="312"
              y="128"
              width="182"
              height="76"
              rx="8"
              className={`${ws.pillRect} ${
                p.step === 2 ? ws.pillCyan : p.step === 3 ? ws.pillOk : ''
              }`}
            />
            <text x="403" y="152" textAnchor="middle" className={ws.monoLabel}>
              {p.scName}
            </text>
            <text
              x="403"
              y="172"
              textAnchor="middle"
              fill={p.step >= 2 ? '#06b6d4' : '#94a3b8'}
              className={ws.monoSmall}>
              {p.provisioner}
            </text>
            <text x="403" y="191" textAnchor="middle" className={ws.cardSub}>
              {p.step >= 2 ? 'Provisioning PV...' : 'Dynamic recipe'}
            </text>
          </g>

          {/* Column 3: PersistentVolume + Disk */}
          <g>
            <rect
              x="568"
              y="62"
              width="214"
              height="160"
              rx="12"
              className={`${ws.cardBox} ${
                p.step === 3
                  ? ws.cardBoxOk
                  : p.step === 2
                    ? ws.cardBoxCyan
                    : ws.cardBoxDim
              }`}
            />
            <rect x="568" y="62" width="214" height="36" rx="12" className={ws.cardHeader} />
            <text x="675" y="84" textAnchor="middle" className={ws.cardTitle}>
              PersistentVolume (PV)
            </text>
            <text x="675" y="114" textAnchor="middle" className={ws.cardSub}>
              Actual Backing Storage
            </text>
            <rect
              x="582"
              y="128"
              width="186"
              height="76"
              rx="8"
              className={`${ws.pillRect} ${
                p.step === 3 ? ws.pillOk : p.step === 2 ? ws.pillCyan : ''
              }`}
            />
            <text
              x="675"
              y="152"
              textAnchor="middle"
              fill={p.step === 3 ? '#10b981' : p.step === 2 ? '#06b6d4' : '#94a3b8'}
              className={ws.monoLabel}>
              {p.pvDetail}
            </text>
            <text x="675" y="173" textAnchor="middle" className={ws.monoSmall}>
              {p.diskLabel}
            </text>
            <text x="675" y="192" textAnchor="middle" className={ws.cardSub}>
              {p.step === 3 ? 'Ready for Pod mount' : 'Auto-created on demand'}
            </text>
          </g>
        </>
      )}
    />
  );
}
