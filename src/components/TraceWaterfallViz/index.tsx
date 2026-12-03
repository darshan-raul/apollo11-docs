import React from 'react';
import WalkthroughFrame, {
  WalkthroughPhaseBase,
  WalkthroughScenario,
  walkthroughStyles as ws,
} from '../WalkthroughFrame';

interface TracePhase extends WalkthroughPhaseBase {
  activeIdx: number; // 0=booking, 1=identity, 2=flight, 3=http201, 4=notification
  brokenOrphan: boolean;
  cursorX: number;
}

const SCENARIOS: WalkthroughScenario<TracePhase>[] = [
  {
    id: 'unified',
    title: '1. context.WithoutCancel (Unified 4-Service Trace)',
    dotTone: 'ok',
    phases: [
      {
        id: 't-1',
        label: '1. booking Root',
        title: 'POST /api/bookings starts root span with trace_id 4bf92f...',
        description:
          'otelgin.Middleware("booking") opens the root server span and propagates traceparent + X-Request-ID downstream.',
        activeIdx: 0,
        brokenOrphan: false,
        cursorX: 255,
        stats: [
          {label: 'TRACE_ID', value: '4bf92f3577b34d...', tone: 'ok'},
          {label: 'ACTIVE SPAN', value: 'booking (root)', tone: 'purple'},
          {label: 'HTTP STATUS', value: 'In progress...', tone: 'muted'},
          {label: 'TEMPO SERVICES', value: '1 / 4', tone: 'cyan'},
        ],
      },
      {
        id: 't-2',
        label: '2. identity Check',
        title: 'booking -> identity carries W3C traceparent',
        description:
          'addTraceparent(req) passes 00-4bf92f... so identity records a child span under the exact same trace_id.',
        activeIdx: 1,
        brokenOrphan: false,
        cursorX: 345,
        stats: [
          {label: 'TRACE_ID', value: '4bf92f3577b34d...', tone: 'ok'},
          {label: 'ACTIVE SPAN', value: 'identity GET /me', tone: 'cyan'},
          {label: 'PROPAGATION', value: 'W3C traceparent', tone: 'ok'},
          {label: 'TEMPO SERVICES', value: '2 / 4', tone: 'cyan'},
        ],
      },
      {
        id: 't-3',
        label: '3. flight Seats',
        title: 'booking -> flight reserves seats & replies 201 Created',
        description:
          'flight decrements seats in flight-db and returns cleanly. booking writes HTTP 201 Created back to the passenger.',
        activeIdx: 2,
        brokenOrphan: false,
        cursorX: 525,
        stats: [
          {label: 'TRACE_ID', value: '4bf92f3577b34d...', tone: 'ok'},
          {label: 'ACTIVE SPAN', value: 'flight seat reserve', tone: 'ok'},
          {label: 'HTTP STATUS', value: '201 Created', tone: 'ok'},
          {label: 'TEMPO SERVICES', value: '3 / 4', tone: 'cyan'},
        ],
      },
      {
        id: 't-4',
        label: '4. Async notify',
        title: 'context.WithoutCancel keeps trace_id alive for async notification!',
        description:
          'Because booking wrapped c.Request.Context() with context.WithoutCancel(...), HTTP 201 cancellation does not abort notification—and all 4 services unite in one Tempo trace.',
        activeIdx: 4,
        brokenOrphan: false,
        cursorX: 720,
        stats: [
          {label: 'TRACE_ID', value: '4bf92f3577b34d...', tone: 'ok'},
          {label: 'ACTIVE SPAN', value: 'notification async', tone: 'ok'},
          {label: 'CONTEXT', value: 'WithoutCancel (Preserved)', tone: 'ok'},
          {label: 'TEMPO SERVICES', value: '4 / 4 Unified!', tone: 'ok'},
        ],
      },
    ],
  },
  {
    id: 'broken',
    title: '2. context.Background() Bug (Orphan Trace)',
    dotTone: 'danger',
    phases: [
      {
        id: 'b-1',
        label: '1–3. Sync Hops OK',
        title: 'booking, identity, and flight share trace_id 4bf92f...',
        description:
          'Synchronous calls reuse the HTTP request context cleanly up until 201 Created.',
        activeIdx: 2,
        brokenOrphan: false,
        cursorX: 525,
        stats: [
          {label: 'TRACE_ID', value: '4bf92f3577b34d...', tone: 'ok'},
          {label: 'ACTIVE SPAN', value: 'booking -> flight', tone: 'ok'},
          {label: 'HTTP STATUS', value: '201 Created', tone: 'ok'},
          {label: 'TEMPO SERVICES', value: '3 / 4', tone: 'cyan'},
        ],
      },
      {
        id: 'b-2',
        label: '4. Orphaned notify!',
        title: 'context.Background() wipes SpanContext -> orphaned trace 99a1c0...',
        description:
          'Without preserving SpanContext, the async goroutine starts a disconnected root trace in Tempo—making email errors invisible from booking traces.',
        activeIdx: 4,
        brokenOrphan: true,
        cursorX: 720,
        stats: [
          {label: 'TRACE_ID', value: '99a1c0... (ORPHANED!)', tone: 'danger'},
          {label: 'ACTIVE SPAN', value: 'notification (new root)', tone: 'danger'},
          {label: 'CONTEXT', value: 'Background() wiped ID', tone: 'danger'},
          {label: 'TEMPO SERVICES', value: 'Split into 2 traces', tone: 'danger'},
        ],
      },
    ],
  },
];

const SPANS = [
  {name: 'booking', op: 'POST /api/bookings', x: 220, w: 360, y: 58, color: '#a855f7'},
  {name: 'identity', op: 'GET /api/users/me', x: 260, w: 120, y: 102, color: '#06b6d4'},
  {name: 'flight', op: 'POST /api/flights', x: 390, w: 155, y: 146, color: '#10b981'},
  {name: 'notification', op: 'POST /api/notify', x: 585, w: 175, y: 190, color: '#3b82f6'},
];

export default function TraceWaterfallViz(): React.JSX.Element {
  return (
    <WalkthroughFrame
      kicker="DISTRIBUTED TRACE WATERFALL"
      title="How W3C traceparent + context.WithoutCancel keep 4 services in one Tempo trace"
      subtitle="Step through synchronous hops, HTTP 201 return, and async notification handoff."
      scenarios={SCENARIOS}
      renderSvg={(p) => (
        <>
          {/* Time axis */}
          <line x1="220" y1="36" x2="790" y2="36" stroke="var(--apollo-border)" strokeWidth="1" />
          <text x="220" y="26" className={ws.cardSub}>0ms (start)</text>
          <text x="580" y="26" textAnchor="middle" className={ws.cardSub}>201 Created</text>
          <text x="790" y="26" textAnchor="end" className={ws.cardSub}>+async flush</text>

          {/* 201 Created divider */}
          <line
            x1="580"
            y1="38"
            x2="580"
            y2="236"
            stroke="#f59e0b"
            strokeWidth="1.5"
            strokeDasharray="4 4"
          />

          {/* Animated cursor line */}
          <line
            x1={p.cursorX}
            y1="38"
            x2={p.cursorX}
            y2="236"
            stroke={p.brokenOrphan ? '#ef4444' : '#a855f7'}
            strokeWidth="2"
            opacity="0.7"
          />

          {SPANS.map((sp, idx) => {
            const isNotify = idx === 3;
            const isOrphanBar = isNotify && p.brokenOrphan;
            const isActive =
              (idx === 0 && p.activeIdx >= 0) ||
              (idx === 1 && p.activeIdx >= 1) ||
              (idx === 2 && p.activeIdx >= 2) ||
              (idx === 3 && p.activeIdx >= 4);
            const barColor = isOrphanBar ? '#ef4444' : sp.color;

            return (
              <g key={sp.name} opacity={isActive ? 1 : 0.28}>
                {/* Left label */}
                <text x="24" y={sp.y + 18} className={ws.cardTitle}>
                  {sp.name}
                </text>
                <text x="24" y={sp.y + 32} className={ws.cardSub}>
                  {sp.op}
                </text>

                {/* Span bar */}
                <rect
                  x={sp.x}
                  y={sp.y + 6}
                  width={sp.w}
                  height="24"
                  rx="6"
                  fill={barColor}
                  opacity="0.22"
                  stroke={barColor}
                  strokeWidth={isActive ? 2 : 1}
                />
                <text
                  x={sp.x + 10}
                  y={sp.y + 22}
                  fill={barColor}
                  className={ws.monoSmall}>
                  {isOrphanBar ? 'trace_id: 99a1c0 (ORPHAN)' : 'trace_id: 4bf92f...'}
                </text>

                {/* Parent-child connector dot */}
                {idx > 0 && !isOrphanBar && (
                  <circle cx={sp.x} cy={sp.y + 18} r="4" fill={barColor} />
                )}
              </g>
            );
          })}
        </>
      )}
    />
  );
}
