---
title: "Stage 6 — Mission Operations: Read the Flight Instruments"
sidebar_label: "Mission briefing"
---

# Stage 6 · Mission Operations: observability

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage6` — Helm/dev 212/212, Kustomize/dev 201/201)
- **Prerequisites:** [Stage 5 · Payload Integration](./payload-integration) (Helm/Kustomize packaging, Envoy Gateway)
- **Estimated study time:** 4.5–5.5 hours (7 chapters + Stage 6 walkthrough)
- **Architectural shift:** Uninstrumented services debugged via manual `kubectl logs` → full-stack telemetry in `apollo-observability`: Prometheus + Alertmanager + Blackbox Exporter, Grafana dashboards, OpenTelemetry Collector + Tempo traces, and Alloy + Loki structured logs
:::

## The mission problem

A passenger reports *"booking is slow."* With six microservices and four datastores running across namespaces, tailing one Pod's stdout with `kubectl logs` cannot tell you whether latency spiked across all bookings, whether `booking` itself is CPU-starved, or whether a single downstream call to `identity` or `flight` stalled.

Stage 6 instruments all five backend services without changing their public API: they emit real Prometheus counters and histograms at `/metrics`, propagate W3C `traceparent` headers across service boundaries, export OTLP spans to an OpenTelemetry Collector, and embed `request_id`, `trace_id`, and `span_id` into structured JSON logs. Grafana unifies metrics, logs, and traces behind `grafana.apollo.local` so you can move from a latency spike to the traces in the same time window, and from a trace to its log lines. Exemplars, which would link a metric point straight to one trace, are not enabled.

## What changes in this module

<ArchitectureCanvas
  title="Stage 6: Unified Metrics, Traces & Structured Logs Pipeline"
  subtitle="Every booking carries trace_id and request_id so Grafana can pivot from a Prometheus alert to Tempo spans and Loki JSON logs."
  flow={["5 Instrumented Backends", "Prometheus · OTel · Alloy", "Tempo · Loki · Alertmanager", "Grafana (grafana.apollo.local)"]}
  zones={[
    {
      id: "apps",
      title: "Instrumented Services",
      subtitle: "ns: apollo-airlines-apps",
      tone: "worker",
      items: [
        {
          id: "backends",
          name: "5 Backend Services",
          badge: "OTel + Prom",
          sublabel: "/metrics · OTLP :4317 · JSON logs",
          tone: "workload",
          connectsTo: ["prom", "otel", "alloy"],
          detail: "identity, flight, booking, search, and notification emit RED histograms, propagate W3C traceparent headers, and log structured JSON with trace_id + request_id."
        }
      ]
    },
    {
      id: "collect",
      title: "Collection & Alerting",
      subtitle: "ns: apollo-observability",
      tone: "control",
      items: [
        {
          id: "prom",
          name: "Prometheus + Operator",
          badge: "5 ServiceMonitors",
          sublabel: "Scrapes /metrics + evaluates SLO rules",
          tone: "warn",
          connectsTo: ["am", "graf"],
          detail: "Prometheus Operator v0.93.0 watches ServiceMonitors and PrometheusRules, while Prometheus scrapes /metrics and sends firing alerts to Alertmanager + Blackbox."
        },
        {
          id: "am",
          name: "Alertmanager + Blackbox",
          badge: "Probes & Routes",
          sublabel: "HTTP/HTTPS endpoint checks",
          tone: "danger",
          detail: "Blackbox Exporter probes internal and Envoy HTTPS routes; Alertmanager deduplicates, silences, and routes alerts to receivers."
        },
        {
          id: "otel",
          name: "OTel Collector -> Tempo",
          badge: "Traces",
          sublabel: "OTLP gRPC :4317 -> 1Gi Tempo",
          tone: "control",
          connectsTo: ["graf"],
          detail: "Ingests spans from all 5 services and stores full distributed booking waterfalls in Grafana Tempo."
        },
        {
          id: "alloy",
          name: "Grafana Alloy -> Loki",
          badge: "Logs",
          sublabel: "DaemonSet pods/log -> 1Gi Loki",
          tone: "edge",
          connectsTo: ["graf"],
          detail: "Streams container JSON logs via loki.source.kubernetes into Loki without indexing high-cardinality trace_id as a stream label."
        }
      ]
    },
    {
      id: "ui",
      title: "Correlation Surface",
      subtitle: "Envoy Gateway HTTPS",
      tone: "data",
      items: [
        {
          id: "graf",
          name: "Grafana Dashboards",
          badge: "5 dashboards",
          sublabel: "grafana.apollo.local",
          tone: "data",
          detail: "Wires tracesToLogsV2 (Tempo -> Loki) and derivedFields (Loki -> Tempo) so engineers never troubleshoot blind."
        }
      ]
    }
  ]}
/>

### Observability stack in `apollo-observability`

| Signal | Collection & storage | Role in Apollo Airlines |
|---|---|---|
| **Metrics** | Prometheus Operator v0.93.0 + Prometheus + Alertmanager + Blackbox Exporter | Scrapes 5 `ServiceMonitor`s, evaluates alert rules, and probes internal + Envoy HTTPS endpoints |
| **Traces** | OpenTelemetry Collector (`:4317`) + Grafana Tempo | Captures end-to-end distributed traces spanning `booking` → `identity`, `flight`, and `notification` |
| **Logs** | Grafana Alloy DaemonSet + Grafana Loki | Streams structured JSON logs via `loki.source.kubernetes` (`pods/log` API) carrying `request_id`, `trace_id`, and `span_id` |
| **Correlation UI** | Grafana (`grafana.apollo.local` via Envoy Gateway) | 5 provisioned PromQL/Tempo dashboards. Trace ↔ log links live in the Loki and Tempo datasources (`derivedFields`, `tracesToLogsV2`), not in dashboard panels; metric panels have no trace links or exemplars (`1Gi` PVCs for Prometheus, Grafana, Tempo, and Loki in `values.yaml`) |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Signals and metrics](../learn/observability/signals-and-metrics) | Deploy Stage 6, separate metrics/logs/traces, and avoid label-cardinality explosions (`c.FullPath()`) | 20 min |
| 2 | [How signals leave a service](../learn/observability/instrumenting-services) | Inspect `/metrics`, OTLP traces (`:4317`), W3C `traceparent`, and structured JSON logs live | 20 min |
| 3 | [Discovery and collection](../learn/observability/discovery-and-collection) | Prometheus Operator (`ServiceMonitor` vs. Prometheus), OTel Collector, and Grafana Alloy | 20 min |
| 4 | [Queries, alerts and objectives](../learn/observability/queries-alerts-and-objectives) | PromQL `rate()` and `histogram_quantile()`, Alertmanager, Blackbox probes, and SLOs | 25 min |
| 5 | [Logs](../learn/observability/logs) | Alloy DaemonSet, Loki label cardinality (`trace_id` stays in JSON body), and LogQL | 20 min |
| 6 | [Traces](../learn/observability/traces) | Parent-child spans, `context.WithoutCancel` async propagation, and Tempo waterfalls | 20 min |
| 7 | [Correlating a booking](../learn/observability/correlating-a-booking) | Pivot from Prometheus alert → Tempo trace → Loki JSON logs via shared `trace_id` | 20 min |

## Hands-on walkthrough & lab track

Follow the [Stage 6 walkthrough](../stage-6) from `Apollo11/stages/stage6`.

<LabCard
  title="Stage 6: Author Rules, Deploy Signals & Run Fault Drills"
  badge="AUTHOR + 212 CHECKS"
  directory="Apollo11"
  command="export KUBE_CONTEXT=kind-apollo11 && bash learner-work/stage6/check.sh && bash stages/stage6/scripts/apply.sh --env dev --mode helm && bash stages/stage6/scripts/verify.sh --mode helm --env dev && bash stages/stage6/scripts/trace-test.sh"
  environment="kind-apollo11 (apollo-airlines-apps + apollo-observability)"
  duration="40–45 min"
  verify="check.sh passes, 5 ServiceMonitors UP, 212/212 verify checks pass, and trace-test.sh correlates Tempo spans with Loki logs."
  walkthroughTo="/docs/stage-6"
  walkthroughLabel="Open Stage 6 walkthrough →"
/>

In the walkthrough you will:
- **Author-Before-Bootstrap:** Write a `ServiceMonitor` and `PrometheusRule` in `Apollo11/learner-work/stage6/` and validate them with `promtool test rules` and `bash learner-work/stage6/check.sh`.
- **Build & deploy** the instrumented Apollo services plus `apollo-observability` (Prometheus Operator, Prometheus, Alertmanager, Blackbox Exporter, Grafana, OTel Collector, Tempo, Loki, and Alloy) via Helm (212 checks) or Kustomize (201 checks).
- **Inspect, break & recover** live signal pipelines step by step (`scripts/signals-lab.sh`) and tackle the 4 blind drills in `scripts/fault-drill.sh` (`servicemonitor-namespace-selector`, `notification-bad-redis-url`, `prometheusrule-label`, `otel-collector-endpoint`).

**Operate it yourself:** after the walkthrough, the runbooks [Operate Prometheus](../operate/prometheus.md), [Operate alerting](../operate/alerting.md), [Operate Grafana](../operate/grafana.md) and [Operate the Collector, Loki and Tempo](../operate/otel-loki-tempo.md) have you add a scrape target and `ServiceMonitor`/`PrometheusRule`, run PromQL queries, write and silence an alert (testing routes with `amtool`), build a Booking SLO dashboard with variables, and change the Collector pipeline.

**Start reading:** [Signals and metrics](../learn/observability/signals-and-metrics).
