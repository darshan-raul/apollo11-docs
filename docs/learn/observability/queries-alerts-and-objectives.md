---
title: "Queries, alerts, and objectives"
description: "PromQL patterns, alert rules that notify rather than repair, and SLI/SLO/error budget for booking."
---

# Queries, alerts, and objectives

*Stage 6 · Mission Operations*

:::info[What you will learn]
- Write and dissect the three core RED PromQL queries (**Rate**, **Errors**, **Duration**) against Apollo11's metrics.
- Trace the full alerting pipeline from `PrometheusRule` evaluation (`inactive → pending → firing`) to **Alertmanager** grouping, silencing, and webhook delivery.
- Define Apollo Airlines' **99.5% booking availability SLI, SLO, and error budget** — including why 4xx responses are excluded and why zero traffic must not report 100% availability.
- Explain how **recording rules** and **multi-window burn-rate alerts** (`5m` + `1h` at `14.4×`) eliminate both alert fatigue and slow detection.
:::

## Why Running Pods still break the booking availability SLO

Metrics stored in Prometheus TSDB are passive. At 03:00 UTC, if `flight` scales to zero or starts returning connection errors, `POST /api/bookings` immediately returns HTTP `502 Bad Gateway` to every passenger — even while `booking` Pods stay `1/1 Running` and pass `/healthz/ready` (because `booking-db` is still reachable).

Without structured queries, alerting rules, and a reliability objective:

- Operators either page on raw noise (a single 1-second blip wakes someone up) or miss real passenger impact (Pod health looks green while bookings fail).
- Product and platform teams have no shared, quantitative rule for deciding when to keep shipping features versus pausing releases to pay down reliability debt.

## RED queries, alert state transitions, and multi-window burn rates

### 1. The three core RED PromQL patterns

Every Apollo backend service exposes `http_requests_total` and `http_request_duration_ms_bucket`, enabling the **RED** method (Rate, Errors, Duration):

```promql
# 1. Rate — requests per second to booking by status code over 5m
sum by (status) (rate(http_requests_total{service="booking"}[5m]))

# 2. Error ratio — 5xx fraction per service (clamp_min prevents divide-by-zero)
sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))
  / clamp_min(sum by (service) (rate(http_requests_total[5m])), 0.001)

# 3. Duration — p95 latency in milliseconds across all booking replicas
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_ms_bucket{service="booking"}[5m])))
```

### 2. Alert lifecycle: alerts notify, they do not repair

Prometheus evaluates every `PrometheusRule` group on its `interval` (`30s` in Stage 6). An alerting rule transitions through three states:

<FlowStepper
  title="Prometheus Alert Rule Lifecycle (30s Evaluation Interval)"
  subtitle="Alerts guard against brief flaps with a `for:` duration—and remember, Alertmanager notifies humans, it never self-heals Pods."
  viewBox="0 0 900 280"
  nodes={[
    {id: "inactive", label: "Inactive", sublabel: "expr returns empty vector", x: 34, y: 112, width: 204, height: 60, tone: "data"},
    {id: "pending", label: "Pending", sublabel: "expr true · waiting `for:`", x: 344, y: 112, width: 212, height: 60, tone: "warn"},
    {id: "firing", label: "Firing", sublabel: "Pushed to Alertmanager", x: 656, y: 112, width: 210, height: 60, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "inactive", to: "pending", label: ">= 1 series"},
    {id: "e2", from: "pending", to: "inactive", label: "Clears early", dashed: true},
    {id: "e3", from: "pending", to: "firing", label: "Holds >= `for`"},
    {id: "e4", from: "firing", to: "inactive", label: "Clears -> Resolved", dashed: true}
  ]}
  steps={[
    {
      badge: "State 1 · Inactive",
      title: "PromQL expr evaluates to an empty vector every 30s",
      description: "Normal steady state: error ratio and latency stay below thresholds, so zero alert series match.",
      activeNodes: ["inactive"],
      activeEdges: []
    },
    {
      badge: "State 2 · Pending",
      title: "Condition turns true—timer starts waiting for `for:` duration",
      description: "Prometheus tracks the breach without paging yet. If the spike clears before `for:` elapses, it returns cleanly to Inactive (suppressing noise).",
      activeNodes: ["inactive", "pending"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "State 3 · Firing",
      title: "Condition holds >= `for:` → Prometheus pushes to Alertmanager",
      description: "Alertmanager (alertmanager:9093) deduplicates, groups by [alertname, namespace], applies silences, and routes notifications to receivers.",
      activeNodes: ["pending", "firing"],
      activeEdges: ["e3"]
    },
    {
      badge: "State 4 · Resolved",
      title: "When expr returns empty again, Alertmanager sends Resolved",
      description: "Prometheus and Alertmanager never restart Pods or roll back Deployments—an operator (or external automation) fixes the cause, and recovery emits Resolved.",
      activeNodes: ["firing", "inactive"],
      activeEdges: ["e4"]
    }
  ]}
/>

Once **firing**, Prometheus pushes the alert payload to **Alertmanager** (`alertmanager.apollo-observability:9093`). Alertmanager handles **deduplication**, **grouping** (`group_by: [alertname, namespace]`), **silencing** (temporarily suppressing notifications during maintenance without disabling the rule), and **routing** to receivers (the local `alert-receiver:8080` webhook in Stage 6, or PagerDuty/Slack in production).

Crucially, **neither Prometheus nor Alertmanager repairs workloads**: they never restart Pods, roll back Deployments, or scale replicas. They notify humans (or external automation) with evidence.

### 3. SLI, SLO, error budget, and multi-window burn rate

Apollo Airlines defines a request-based availability objective for booking creation (`POST /api/bookings`):

| Concept | Definition | Apollo11 Stage 6 specification |
|---|---|---|
| **SLI** (Service Level Indicator) | Ratio of bad (or good) events to eligible events | `5xx / (2xx + 5xx)` on `POST /api/bookings`. **4xx responses are excluded** because expired JWTs (`401`), invalid UUIDs (`400`), or sold-out flights (`409`) are caller/business outcomes, not service failures. |
| **SLO** (Service Level Objective) | Target reliability over a rolling compliance window | **99.5%** successful eligible booking creations over **28 days** |
| **Error budget** | Maximum permitted failure fraction | `1 - 0.995 = 0.005` (**0.5%**). Remaining budget = `1 - error_ratio / 0.005`. Can go **negative** if overspent (never clamped to 0). |
| **Burn rate** | Speed of budget consumption relative to the sustainable 28-day rate | `1×` consumes 100% of the budget in 28 days. **`14.4×`** consumes 2% of the 28-day budget in 1 hour (100% in ~46.7 hours). |

<ComparisonView
  title="SLI -> SLO -> Error Budget Engineering Decision Gate"
  subtitle="With SLI = 5xx / (2xx + 5xx) on POST /api/bookings and SLO = 99.5% over 28d, Remaining Error Budget = 1 - (ratio / 0.005) settles release vs. reliability trade-offs objectively."
  left={{
    title: "Remaining Error Budget > 0%",
    badge: "Healthy SLO margin",
    tone: "workload",
    summary: "Real user error ratio over the 28-day window is comfortably below the 0.5% failure allowance.",
    points: [
      {label: "Release gate", value: "Ship planned features at normal rollout velocity"},
      {label: "Experimentation", value: "Safe to run canary tests, upgrades, or non-urgent changes"},
      {label: "Monitoring focus", value: "Watch fast-burn alerts so sudden spikes never exhaust budget silently"},
    ],
    verdict: "Earned headroom fuels rapid feature delivery backed by real user telemetry.",
  }}
  right={{
    title: "Remaining Error Budget <= 0%",
    badge: "Freeze features",
    tone: "danger",
    summary: "Exceeded 0.5% 5xx allowance over the rolling 28-day SLO window.",
    points: [
      {label: "Release gate", value: "Pause non-emergency feature launches immediately"},
      {label: "Engineering focus", value: "Prioritize root-cause bug fixes, DB/lock tuning, and k6 load tests"},
      {label: "Unfreeze criterion", value: "Only once rolling budget recovers positive or post-mortem mitigations land"},
    ],
    verdict: "Turns reliability debates between product and SRE into an agreed numerical rule.",
  }}
/>

#### Why multi-window burn-rate alerting (`5m` AND `1h` at `14.4×`)

Alerting on a static threshold like `error_ratio > 0.05` either pages too late on slow leaks or flaps on brief spikes. Alerting on `apollo:booking_error_ratio:5m > (14.4 * 0.005) and apollo:booking_error_ratio:1h > (14.4 * 0.005)` (which is `> 7.2%` error rate) for `2m` combines two complementary protections:

- **The `1h` window** ensures the incident has consumed enough budget to justify waking an on-call engineer.
- **The `5m` window** ensures the outage is *still active right now*, so the alert resolves within minutes of recovery instead of continuing to fire for an hour after `flight` is restored.

### What `PrometheusRule` and Alertmanager do NOT do

Separating the **control/configuration path** (`PrometheusRule` and `Probe` CRs → Prometheus Operator → `prometheus-apollo` reload) from the **evaluation and notification path** (Prometheus rule engine → Alertmanager `/api/v2/alerts` → webhook `alert-receiver:8080`) clarifies the exact boundary of alerting:

| Component / mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **`PrometheusRule` CR** | Evaluates PromQL expressions on `interval: 30s` and transitions alerts `inactive → pending → firing` | Does **not** restart Pods, scale replicas, roll back Deployments, or repair outages |
| **Alertmanager (`v0.28.1`)** | Deduplicates, groups (`group_by`), silences, and routes alert payloads to receivers (`alert-receiver:8080`) | Does **not** evaluate PromQL expressions or query Prometheus TSDB |
| **Alertmanager Silence** | Suppresses outbound notifications for matching alert labels during a bounded maintenance window | Does **not** disable `PrometheusRule` evaluation in Prometheus (alerts still appear in `/api/v1/alerts`) |
| **`Probe` CR (`blackbox-internal` / `blackbox-edge`)** | Directs Prometheus to scrape Blackbox Exporter (`blackbox:9115`) for synthetic HTTP/TLS checks | Does **not** replace request-based SLOs (`POST /api/bookings` burn rate measures real passenger outcomes) |
| **`scripts/slo-lab.sh`** | Exercises burn-rate transitions (`pending → firing → resolved`) over a 150-second synthetic outage | Does **not** certify a 28-day production SLO compliance report |

## Anatomy of Apollo's PrometheusRule and Alertmanager config

### 0. Schema discovery for `PrometheusRule` and `Probe`

Inspect the CRD field contracts for both rules and synthetic Blackbox probes directly against the API server (and validate custom rule manifests with `kubectl apply --dry-run=server -f <file>`):

```bash
kubectl explain prometheusrule.spec.groups.rules
kubectl explain probe.spec
```

In `stages/stage6/helm/apollo11/templates/observability/blackbox.yaml`, Apollo defines a `Probe` named `blackbox-internal` targeting `http://frontend.apollo-airlines-ui.svc:3000/healthz`, while `scripts/edge-probe.sh` adds `blackbox-edge` to probe `https://frontend.apollo.local` through Envoy Gateway.

### 1. Recording rules and burn-rate alert (`PrometheusRule`)

```yaml
# stages/stage6/helm/apollo11/templates/observability/prometheus/rules.yaml (trimmed)
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: apollo-services
  namespace: apollo-observability
  labels:
    app.kubernetes.io/part-of: apollo-airlines     # Matched by Prometheus.spec.ruleSelector
spec:
  groups:
    - name: apollo.http
      interval: 30s
      rules:
        - alert: ApolloErrorRateHigh
          expr: sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))
            / clamp_min(sum by (service) (rate(http_requests_total[5m])), 0.001) > 0.05
          for: 5m
          labels: { severity: critical, team: platform }
        - alert: ApolloBookingLatencyP95High
          expr: histogram_quantile(0.95, sum by (le) (rate(http_request_duration_ms_bucket{service="booking"}[5m]))) > 500
          for: 5m
          labels: { severity: warning, team: platform, service: booking }

    - name: apollo.booking-slo
      interval: 30s
      rules:
        # Recording rule: precomputes the 5m error ratio every 30s
        - record: apollo:booking_error_ratio:5m
          expr: |
            (sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"5.."}[5m])) or vector(0))
            / sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m]))
            and sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m])) > 0
        # Same pattern for apollo:booking_error_ratio:1h and apollo:booking_error_ratio:28d
        - record: apollo:booking_error_budget_remaining:28d
          expr: 1 - apollo:booking_error_ratio:28d / 0.005
        - alert: ApolloBookingErrorBudgetBurn
          expr: apollo:booking_error_ratio:5m > (14.4 * 0.005)
            and apollo:booking_error_ratio:1h > (14.4 * 0.005)
          for: 2m
          labels: { severity: critical, service: booking }
```

Look closely at two defensive PromQL idioms in `apollo:booking_error_ratio:5m`:

1. **`(... or vector(0))` in the numerator:** When zero 5xx responses have occurred, `rate(...status=~"5..")` returns an **empty vector**, which would make `empty / denominator = empty`. `or vector(0)` turns "no 5xx errors" into `0`, yielding a clean `0.0` error ratio when healthy 2xx traffic exists.
2. **`and sum(rate(...status=~"2..|5..")) > 0` guard:** When there is **zero eligible traffic**, the denominator is `0` (or empty). The `and ... > 0` filter intentionally produces **no series** rather than `NaN` or a misleading `0` (which would falsely claim 100% availability while no passengers could reach the cluster).

### 2. Alertmanager routing config

```yaml
# stages/stage6/helm/apollo11/templates/observability/alerting.yaml (trimmed)
route:
  receiver: lab
  group_by: [alertname, namespace]  # Bundles related alerts into one notification
  group_wait: 5s                    # Wait 5s to batch simultaneous alerts in a new group
  group_interval: 10s               # Minimum wait before sending updates to an existing group
  repeat_interval: 1h               # Re-notify hourly if still firing
receivers:
  - name: lab
    webhook_configs:
      - url: http://alert-receiver:8080/
        send_resolved: true         # Sends a "resolved" webhook when alert returns to inactive
```

## Lab: Burn the booking error budget with slo-lab.sh and test rules offline

Port-forward Prometheus, Alertmanager, and the local webhook receiver in separate terminals:

```bash
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090
kubectl port-forward -n apollo-observability svc/alertmanager 19093:9093
kubectl port-forward -n apollo-observability svc/alert-receiver 18090:8080
```

### 1. Inspect loaded rules and current SLO series

```bash
curl -s http://localhost:19090/api/v1/rules \
  | jq -r '.data.groups[] | select(.name | startswith("apollo.")) | "\(.name): \([.rules[].name] | join(", "))"'
```

Expected output:

```text
apollo.availability: ApolloServiceDown, ApolloServiceFlapping
apollo.http: ApolloErrorRateHigh, ApolloBookingLatencyP95High
apollo.booking-slo: apollo:booking_error_ratio:5m, apollo:booking_error_ratio:1h, apollo:booking_error_ratio:28d, apollo:booking_error_budget_remaining:28d, ApolloBookingErrorBudgetBurn
```

### 2. Break & Recover: run the bounded booking SLO outage drill

`stages/stage6/scripts/slo-lab.sh` proves a baseline booking, scales `flight` to `0` replicas for 150 seconds while sending valid `POST /api/bookings` requests (each returning HTTP `502`), then automatically restores `flight` and proves recovery with a real booking + cancellation:

```bash
cd /home/darshan/projects/Apollo11/stages/stage6
bash scripts/slo-lab.sh
```

While the 150-second outage runs, watch `ApolloBookingErrorBudgetBurn` transition from `pending` → `firing` in Prometheus and observe the webhook payload arrive at `alert-receiver`:

```bash
# Inspect active alert state in Prometheus
curl -s http://localhost:19090/api/v1/alerts \
  | jq '.data.alerts[] | {alert: .labels.alertname, state: .state, activeAt: .activeAt}'

# Inspect delivered webhook payloads (firing, and later resolved)
curl -s http://localhost:18090/ | jq '.[-1] | {status: .status, alerts: [.alerts[].labels.alertname]}'
```

Expected output during the outage (`activeAt` timestamp varies per run):

```json
{"alert": "ApolloBookingErrorBudgetBurn", "state": "firing", "activeAt": "2026-10-24T10:25:12Z"}
```

After `slo-lab.sh` restores `flight` and completes, inspect the recorded ratios:

```bash
curl -sG http://localhost:19090/api/v1/query --data-urlencode 'query=apollo:booking_error_ratio:5m' | jq '.data.result[0].value[1]'
curl -sG http://localhost:19090/api/v1/query --data-urlencode 'query=apollo:booking_error_budget_remaining:28d' | jq '.data.result[0].value[1]'
```

Notice two crucial operational truths:
1. `apollo:booking_error_budget_remaining:28d` goes **negative** (overspent) and stays negative even after `flight` recovers, because historical 5xx failures remain inside the 28-day rolling window.
2. A 150-second local drill validates burn-rate alerting and recovery mechanics, **not** a 28-day production SLO claim.

### 3. Verify recording and alert rules offline (`promtool test rules`)

You do not have to wait for a live 150-second outage to unit-test PromQL edge cases like zero traffic or 401 errors. Stage 6 ships a `promtool test rules` suite (`test/stage6_slo_rules_test.yaml`, which expects `rules.yaml` extracted from `PrometheusRule/apollo-services`'s `.spec` in the same directory) covering 201s preserving budget, 10% 502s burning at 20x, zero traffic emitting `[]`, and 401s emitting `[]`, plus an Author-Before-Bootstrap lab for `flight` in `learner-work/stage6/`:

```bash
cd /home/darshan/projects/Apollo11
# Extract PrometheusRule/apollo-services .spec into rules.yaml beside stage6_slo_rules_test.yaml
d=$(mktemp -d)
helm template apollo11 stages/stage6/helm/apollo11 -s templates/observability/prometheus/rules.yaml \
  | python3 -c 'import pathlib, sys, yaml; spec = next(doc["spec"] for doc in yaml.safe_load_all(sys.stdin) if isinstance(doc, dict) and doc.get("kind") == "PrometheusRule" and doc.get("metadata", {}).get("name") == "apollo-services"); pathlib.Path(sys.argv[1]).write_text(yaml.safe_dump(spec))' "$d/rules.yaml"
cp test/stage6_slo_rules_test.yaml "$d/"
promtool test rules "$d/stage6_slo_rules_test.yaml"
rm -rf "$d"

# Practice authoring flight's ServiceMonitor, PrometheusRule, and rules_test.yaml offline
bash learner-work/stage6/check.sh --solution
```

To test synthetic edge probe failure/recovery alongside end-to-end Alertmanager firing and resolved webhook delivery (`ApolloDeliveryLab`), run `bash stages/stage6/scripts/observability-lab.sh`. To practice diagnosing a detached `PrometheusRule` selector blind, inject `prometheusrule-label`:

```bash
bash stages/stage6/scripts/fault-drill.sh --inject-id prometheusrule-label
# After diagnosing and fixing (or to verify/reset):
bash stages/stage6/scripts/fault-drill.sh --verify
bash stages/stage6/scripts/fault-drill.sh --restore
```

## Diagnosing missing rules, empty ratios, and silent alerts

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `PrometheusRule` exists but rules do not appear in `/api/v1/rules` | Missing label `app.kubernetes.io/part-of: apollo-airlines` or wrong namespace | `kubectl get prometheusrule -n apollo-observability --show-labels` | Match `Prometheus.spec.ruleSelector` and `ruleNamespaceSelector` |
| `apollo:booking_error_ratio:5m` returns empty `[]` | Zero eligible `POST /api/bookings` (`2xx` or `5xx`) in the last 5 minutes | `curl -sG localhost:19090/api/v1/query --data-urlencode 'query=http_requests_total{service="booking",path="/api/bookings"}'` | Expected at zero traffic; generate a valid booking to populate the denominator |
| Alert stays `firing` in Prometheus but nothing hits `alert-receiver:8080` | Active Alertmanager silence, misconfigured `alerting.alertmanagers` in `Prometheus` CR, or `alertmanager` Pod down | `curl -s localhost:19093/api/v2/alerts \| jq '.[].status'` | Check `status.state` (`suppressed` vs `active`), expire silence, or inspect Alertmanager logs |
| `ApolloErrorRateHigh` triggers on 401/404 traffic | Query filtered `status!="200"` instead of `status=~"5.."` | Inspect `expr` in `/api/v1/rules` | Restrict server error ratio numerator to `status=~"5.."` |

## Alerting and SLO misconceptions

- **"Alerts automatically remediate incidents."** Prometheus and Alertmanager only evaluate queries and route notifications; healing is handled by Kubernetes controllers (probes, ReplicaSets, PDBs) or human/runbook intervention.
- **"Healthy Pods guarantee the SLO is being met."** During `slo-lab.sh`, every `booking` Pod remains `1/1 Running` and `/healthz/ready` returns `200`, yet the booking SLO burns at >14.4× because `flight` is unavailable on the request path.
- **"Every non-200 status code is an availability error."** `400`, `401`, `403`, `404`, and `409` (no seats left) are valid service behavior in response to caller input or business state. Counting 4xx against the SLO lets a single misbehaving client exhaust your error budget.
- **"Zero traffic means 100% availability."** Absence of evidence is not evidence of reliability. Apollo's recording rules intentionally omit the series when eligible traffic is zero.

## Self-check questions

<details>
<summary>1. Why does <code>apollo:booking_error_ratio:5m</code> combine <code>or vector(0)</code> in the numerator with <code>and sum(rate(...)) &gt; 0</code> at the end?</summary>

When all bookings succeed (`201`), there are zero `5xx` samples, so `rate(...status=~"5..")` is empty; `or vector(0)` converts that empty vector into `0` so `0 / denominator = 0.0`. Conversely, when there is *no* traffic at all, the denominator is `0` (or empty); `and ... > 0` drops the result so Prometheus emits no sample instead of `NaN` or a false `0.0` (100% availability).
</details>

<details>
<summary>2. Why does <code>ApolloBookingErrorBudgetBurn</code> require <em>both</em> the 5-minute and 1-hour error ratios to exceed <code>14.4 * 0.005</code>?</summary>

Evaluating only the `5m` window causes noisy pages on brief transient blips that consume negligible monthly budget. Evaluating only the `1h` window causes the alert to stay firing for up to an hour *after* the outage is fixed (poor reset time). Requiring both windows to exceed the burn threshold simultaneously confirms the incident is both **significant** (`1h`) and **still ongoing** (`5m`).
</details>

<details>
<summary>3. After <code>slo-lab.sh</code> restores <code>flight</code> and bookings return HTTP 201 again, why does <code>apollo:booking_error_budget_remaining:28d</code> remain negative?</summary>

The remaining budget is computed over a rolling **28-day** window (`1 - apollo:booking_error_ratio:28d / 0.005`). Restoring `flight` stops *new* budget burn (so the `5m` ratio drops back to `0`), but the 150 seconds of 502s already occurred inside the 28-day window and remain part of the cumulative denominator until either enough successful bookings dilute the ratio or 28 days elapse.
</details>

<details>
<summary>4. What is the operational difference between deleting a <code>PrometheusRule</code> alert and creating a 30-minute silence in Alertmanager?</summary>

Deleting the rule disables evaluation completely — you lose visibility into whether the condition is firing in Prometheus and risk forgetting to re-add it. An Alertmanager **silence** keeps the rule evaluating normally in Prometheus (still visible in dashboards and `/api/v1/alerts`), suppresses only the notification route for a bounded expiration window, and automatically resumes alerting if the problem persists after the silence expires.
</details>

## Where this leads

Metrics and SLOs quantify *that* bookings are failing and *how fast* the error budget is burning, but they cannot print the exact error message from inside `booking` or `flight`. Next: [Logs](./logs).

## References

- [Prometheus Querying Basics (PromQL)](https://prometheus.io/docs/prometheus/latest/querying/basics/)
- [Prometheus Alerting Rules & Recording Rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/)
- [Alertmanager Overview (Grouping, Silencing, Routing)](https://prometheus.io/docs/alerting/latest/overview/)
- [Google SRE Workbook: Alerting on SLOs (Multi-Window Burn Rates)](https://sre.google/workbook/alerting-on-slos/)
