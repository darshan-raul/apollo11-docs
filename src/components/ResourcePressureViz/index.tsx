import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface PressurePhase extends WalkthroughPhaseBase {
  cpuPct: number;
  cpuThrottled: boolean;
  memPct: number;
  oomKilled: boolean;
  latencyText: string;
}

const SCENARIOS: WalkthroughScenario<PressurePhase>[] = [
  {
    id: 'cpu',
    title: '1. CPU Hits 200m Limit (Throttled)',
    dotTone: 'warn',
    phases: [
      {
        id: 'cpu-1',
        label: 'Normal (80m)',
        title: 'Normal load: 80m / 200m CPU — zero cgroup throttling',
        description:
          'booking uses well under its 20ms-per-100ms CPU budget. Requests finish quickly with 25ms p95 latency.',
        cpuPct: 40,
        cpuThrottled: false,
        memPct: 45,
        oomKilled: false,
        latencyText: '25ms p95 · Running',
        stats: [
          {label: 'CPU / LIMIT', value: '80m / 200m (40%)', tone: 'ok'},
          {label: 'MEMORY / LIMIT', value: '115Mi / 256Mi', tone: 'ok'},
          {label: 'KERNEL ACTION', value: 'None (Healthy)', tone: 'ok'},
          {label: 'RESTARTS', value: '0', tone: 'ok'},
        ],
      },
      {
        id: 'cpu-2',
        label: 'Spike (200m+)',
        title: 'CPU hits 200m cap -> Linux CFS pauses threads, Pod stays Running!',
        description:
          'CPU is compressible: once booking burns its 20ms CPU quota inside a 100ms CFS window, the kernel throttles execution until the next window. Latency rises to 280ms, NOT killed.',
        cpuPct: 100,
        cpuThrottled: true,
        memPct: 52,
        oomKilled: false,
        latencyText: '280ms p95 · THROTTLED',
        stats: [
          {label: 'CPU / LIMIT', value: '200m / 200m (Capped!)', tone: 'warn'},
          {label: 'MEMORY / LIMIT', value: '132Mi / 256Mi', tone: 'ok'},
          {label: 'KERNEL ACTION', value: 'CFS Bandwidth Throttle', tone: 'warn'},
          {label: 'RESTARTS', value: '0 (Alive!)', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'mem',
    title: '2. Memory Hits 128Mi Limit (OOMKilled)',
    dotTone: 'danger',
    phases: [
      {
        id: 'mem-1',
        label: 'Climbing (112Mi)',
        title: 'search allocates 112Mi / 128Mi memory — no throttling yet',
        description:
          'Unlike CPU, RAM cannot be time-sliced or slowed down gently. As search approaches 128Mi, it keeps running right up to the hard ceiling.',
        cpuPct: 35,
        cpuThrottled: false,
        memPct: 88,
        oomKilled: false,
        latencyText: '20ms · Climbing RAM',
        stats: [
          {label: 'CPU / LIMIT', value: '35m / 100m', tone: 'ok'},
          {label: 'MEMORY / LIMIT', value: '112Mi / 128Mi (88%)', tone: 'warn'},
          {label: 'KERNEL ACTION', value: 'Watching RSS page cache', tone: 'warn'},
          {label: 'RESTARTS', value: '0', tone: 'ok'},
        ],
      },
      {
        id: 'mem-2',
        label: '128Mi+ -> Exit 137!',
        title: '1 byte past 128Mi -> Linux OOM killer kills container instantly (Exit 137)',
        description:
          'Memory is incompressible: when the cgroup limit is exceeded, the kernel immediately sends SIGKILL to protect the worker node. kubelet records OOMKilled and RESTARTS increments.',
        cpuPct: 0,
        cpuThrottled: false,
        memPct: 100,
        oomKilled: true,
        latencyText: 'OOMKilled (Exit 137)',
        stats: [
          {label: 'CPU / LIMIT', value: '0m (Terminated)', tone: 'muted'},
          {label: 'MEMORY / LIMIT', value: '128Mi / 128Mi (BREACHED)', tone: 'danger'},
          {label: 'KERNEL ACTION', value: 'OOMKill -> SIGKILL (Exit 137)', tone: 'danger'},
          {label: 'RESTARTS', value: '1 (CrashLoop if repeats)', tone: 'danger'},
        ],
      },
    ],
  },
];

export default function ResourcePressureViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="KERNEL CGROUP ENFORCEMENT"
      title="Compressible CPU (throttled) vs. Incompressible Memory (OOMKilled / Exit 137)"
      subtitle="See how Kubernetes and the Linux kernel react very differently when a container hits its limit."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Left Panel: CPU Gauge */}
          <g>
            <rect
              x="24"
              y="34"
              width="370"
              height="196"
              rx="12"
              className={`${ws.cardBox} ${
                p.cpuThrottled ? ws.cardBoxWarn : ws.cardBoxOk
              }`}
            />
            <rect x="24" y="34" width="370" height="38" rx="12" className={ws.cardHeader} />
            <text x="209" y="58" textAnchor="middle" className={ws.cardTitle}>
              CPU Limit (Compressible · CFS Quota)
            </text>

            <text x="48" y="102" className={ws.cardSub}>
              100ms period CPU share: {p.cpuPct}%
            </text>
            <rect x="48" y="114" width="322" height="24" rx="8" className={ws.barTrack} />
            <rect
              x="48"
              y="114"
              width={(322 * p.cpuPct) / 100}
              height="24"
              rx="8"
              fill={p.cpuThrottled ? '#f59e0b' : '#10b981'}
              className={ws.barFillTransition}
            />

            <rect
              x="48"
              y="156"
              width="322"
              height="54"
              rx="8"
              className={`${ws.pillRect} ${p.cpuThrottled ? ws.pillWarn : ws.pillOk}`}
            />
            <text
              x="209"
              y="180"
              textAnchor="middle"
              fill={p.cpuThrottled ? '#f59e0b' : '#10b981'}
              className={ws.monoLabel}>
              {p.cpuThrottled ? 'THROTTLED: latency jumps, stays alive' : 'Healthy: zero throttling'}
            </text>
            <text x="209" y="198" textAnchor="middle" className={ws.cardSub}>
              {p.latencyText}
            </text>
          </g>

          {/* Right Panel: Memory Gauge */}
          <g>
            <rect
              x="426"
              y="34"
              width="370"
              height="196"
              rx="12"
              className={`${ws.cardBox} ${
                p.oomKilled ? ws.cardBoxDanger : p.memPct > 80 ? ws.cardBoxWarn : ws.cardBoxOk
              }`}
            />
            <rect x="426" y="34" width="370" height="38" rx="12" className={ws.cardHeader} />
            <text x="611" y="58" textAnchor="middle" className={ws.cardTitle}>
              Memory Limit (Incompressible · OOM Killer)
            </text>

            <text x="450" y="102" className={ws.cardSub}>
              Container RSS usage: {p.memPct}% of limit
            </text>
            <rect x="450" y="114" width="322" height="24" rx="8" className={ws.barTrack} />
            <rect
              x="450"
              y="114"
              width={(322 * p.memPct) / 100}
              height="24"
              rx="8"
              fill={p.oomKilled ? '#ef4444' : p.memPct > 80 ? '#f59e0b' : '#06b6d4'}
              className={ws.barFillTransition}
            />

            <rect
              x="450"
              y="156"
              width="322"
              height="54"
              rx="8"
              className={`${ws.pillRect} ${
                p.oomKilled ? ws.pillDanger : p.memPct > 80 ? ws.pillWarn : ws.pillCyan
              }`}
            />
            <text
              x="611"
              y="180"
              textAnchor="middle"
              fill={p.oomKilled ? '#ef4444' : p.memPct > 80 ? '#f59e0b' : '#06b6d4'}
              className={ws.monoLabel}>
              {p.oomKilled
                ? 'OOMKilled! Exit 137 -> Restart container'
                : 'Within limit: Pod runs normally'}
            </text>
            <text x="611" y="198" textAnchor="middle" className={ws.cardSub}>
              {p.oomKilled ? 'RESTARTS: 0 -> 1' : 'Guaranteed QoS (requests == limits)'}
            </text>
          </g>
        </>
      )}
    />
  );
}
