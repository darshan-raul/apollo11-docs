import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface SmPhase extends WalkthroughPhaseBase {
  hop1Ok: boolean;
  hop2Ok: boolean;
  hop3Ok: boolean;
  hop4Ok: boolean;
  failHop: number; // 0 = none, 1..4 = failing hop
}

const SCENARIOS: WalkthroughScenario<SmPhase>[] = [
  {
    id: 'up',
    title: '1. All 4 Hops Match (Target UP)',
    dotTone: 'ok',
    phases: [
      {
        id: 'sm-1',
        label: 'Hops 1–2 · Selector',
        title: 'Prometheus matches ServiceMonitor by label app.kubernetes.io/part-of',
        description:
          'Prometheus Operator sees the matching ServiceMonitor label and inspects its spec.selector + namespaceSelector.',
        hop1Ok: true,
        hop2Ok: true,
        hop3Ok: false,
        hop4Ok: false,
        failHop: 0,
        stats: [
          {label: 'HOP 1 (PROM -> SM)', value: 'part-of: apollo-airlines ✓', tone: 'ok'},
          {label: 'HOP 2-3 (SM -> SVC)', value: 'Selecting booking...', tone: 'cyan'},
          {label: 'HOP 4 (PORT)', value: 'Pending check', tone: 'muted'},
          {label: 'ACTIVE TARGETS', value: 'Configuring...', tone: 'cyan'},
        ],
      },
      {
        id: 'sm-2',
        label: 'Hops 3–4 · Scrape UP',
        title: 'Named port "http" matches Service/booking :8082 -> Prometheus scrapes UP!',
        description:
          'All four hops connect: Prometheus Operator writes the scrape config and Prometheus pulls GET /metrics every 30s.',
        hop1Ok: true,
        hop2Ok: true,
        hop3Ok: true,
        hop4Ok: true,
        failHop: 0,
        stats: [
          {label: 'HOP 1 (PROM -> SM)', value: 'Matched ✓', tone: 'ok'},
          {label: 'HOP 2-3 (SM -> SVC)', value: 'app: booking (any ns) ✓', tone: 'ok'},
          {label: 'HOP 4 (PORT)', value: 'port: http (:8082) ✓', tone: 'ok'},
          {label: 'ACTIVE TARGETS', value: '1 UP (/metrics 200)', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'badport',
    title: '2. Wrong Port (8082 instead of http)',
    dotTone: 'danger',
    phases: [
      {
        id: 'bp-1',
        label: 'Silent Drop!',
        title: 'port: 8082 silently drops the target — kubectl apply gives ZERO error!',
        description:
          'ServiceMonitor.endpoints[].port MUST be the Service port name ("http"), not the numeric port 8082. Prometheus quietly scrapes 0 targets.',
        hop1Ok: true,
        hop2Ok: true,
        hop3Ok: true,
        hop4Ok: false,
        failHop: 4,
        stats: [
          {label: 'HOP 1 (PROM -> SM)', value: 'Matched ✓', tone: 'ok'},
          {label: 'HOP 2-3 (SM -> SVC)', value: 'Service found ✓', tone: 'ok'},
          {label: 'HOP 4 (PORT)', value: '8082 ≠ name "http" ✕', tone: 'danger'},
          {label: 'ACTIVE TARGETS', value: '0 Targets (Silent!)', tone: 'danger'},
        ],
      },
    ],
  },
  {
    id: 'badlabel',
    title: '3. Missing ServiceMonitor Label',
    dotTone: 'warn',
    phases: [
      {
        id: 'bl-1',
        label: 'Ignored at Hop 1',
        title: 'Missing app.kubernetes.io/part-of -> Operator ignores ServiceMonitor',
        description:
          'Without the exact label required by Prometheus.spec.serviceMonitorSelector, Prometheus never sees this ServiceMonitor.',
        hop1Ok: false,
        hop2Ok: false,
        hop3Ok: false,
        hop4Ok: false,
        failHop: 1,
        stats: [
          {label: 'HOP 1 (PROM -> SM)', value: 'Label missing ✕', tone: 'danger'},
          {label: 'HOP 2-3 (SM -> SVC)', value: 'Unreached', tone: 'muted'},
          {label: 'HOP 4 (PORT)', value: 'Unreached', tone: 'muted'},
          {label: 'ACTIVE TARGETS', value: '0 Targets (Ignored!)', tone: 'danger'},
        ],
      },
    ],
  },
];

export default function ServiceMonitorViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="PROMETHEUS OPERATOR SELECTOR CHAIN"
      title="The 4-hop chain behind ServiceMonitor discovery (and why mismatches fail silently)"
      subtitle="See how a missing label or integer port number turns scrape targets into zero without any YAML error."
      scenarios={SCENARIOS}
      renderSvg={(p) => {
        const cards = [
          {
            title: '1. Prometheus',
            sub: 'serviceMonitorSelector',
            line: 'part-of: apollo-airlines',
            ok: p.hop1Ok,
            fail: p.failHop === 1,
          },
          {
            title: '2. ServiceMonitor',
            sub: 'selector + any ns',
            line: 'app: booking',
            ok: p.hop2Ok,
            fail: false,
          },
          {
            title: '3. Service / booking',
            sub: 'apollo-airlines-apps',
            line: 'ports: [{name: http, 8082}]',
            ok: p.hop3Ok,
            fail: p.failHop === 4,
          },
          {
            title: '4. Scrape Endpoint',
            sub: 'GET /metrics (30s)',
            line: p.hop4Ok ? 'Target UP (200 OK)' : '0 Targets!',
            ok: p.hop4Ok,
            fail: p.failHop > 0,
          },
        ];

        return (
          <>
            {[0, 1, 2].map((i) => {
              const x1 = 24 + i * 198 + 174;
              const x2 = x1 + 24;
              const wireOk =
                (i === 0 && p.hop2Ok) ||
                (i === 1 && p.hop3Ok) ||
                (i === 2 && p.hop4Ok);
              const wireFail =
                (i === 0 && p.failHop === 1) || (i === 2 && p.failHop === 4);

              return (
                <g key={i}>
                  <path
                    d={`M ${x1} 132 L ${x2} 132`}
                    className={
                      wireOk
                        ? ws.wireFlowGreen
                        : wireFail
                          ? ws.wireBlocked
                          : ws.wireIdle
                    }
                  />
                  {wireOk && (
                    <circle r="4" fill="#10b981" className={ws.packetDot}>
                      <animateMotion
                        dur="0.8s"
                        repeatCount="indefinite"
                        path={`M ${x1} 132 L ${x2} 132`}
                      />
                    </circle>
                  )}
                </g>
              );
            })}

            {cards.map((c, idx) => {
              const x = 24 + idx * 198;
              return (
                <g key={c.title}>
                  <rect
                    x={x}
                    y="56"
                    width="174"
                    height="152"
                    rx="12"
                    className={`${ws.cardBox} ${
                      c.fail ? ws.cardBoxDanger : c.ok ? ws.cardBoxOk : ws.cardBoxDim
                    }`}
                  />
                  <rect
                    x={x}
                    y="56"
                    width="174"
                    height="38"
                    rx="12"
                    className={ws.cardHeader}
                  />
                  <text x={x + 87} y="79" textAnchor="middle" className={ws.cardTitle}>
                    {c.title}
                  </text>
                  <text x={x + 87} y="116" textAnchor="middle" className={ws.cardSub}>
                    {c.sub}
                  </text>
                  <rect
                    x={x + 12}
                    y="136"
                    width="150"
                    height="50"
                    rx="8"
                    className={`${ws.pillRect} ${
                      c.fail ? ws.pillDanger : c.ok ? ws.pillOk : ''
                    }`}
                  />
                  <text
                    x={x + 87}
                    y="165"
                    textAnchor="middle"
                    fill={c.fail ? '#ef4444' : c.ok ? '#10b981' : '#94a3b8'}
                    className={ws.monoSmall}>
                    {c.line}
                  </text>
                </g>
              );
            })}
          </>
        );
      }}
    />
  );
}
