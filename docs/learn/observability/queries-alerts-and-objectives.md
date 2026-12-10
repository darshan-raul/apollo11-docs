---
title: "Queries, alerts and objectives"
description: "Understand PromQL evaluation mechanics, SLO burn-rate alerts, Alertmanager routing/timers/inhibition/gossip, and Blackbox multi-target TLS probing."
---

# Queries, alerts and objectives

*Stage 6 · Mission Operations*

:::info[What you will build and learn]
- Understand **PromQL evaluation mechanics** (instant vs. range vectors vs. scalars, `5m` lookback, `on()`/`ignoring()`/`group_left`, `rate()` extrapolation, subqueries, and the `Inactive → Pending → Firing` alert state machine).
- Build PromQL expressions from scratch: **`rate()` vs. `irate()` vs. `increase()`**, **`sum by (...)` vs. `without (...)`**, **`topk()`/`bottomk()`/`count()`/`avg()`/`min()`/`max()`**, **`absent()`/`absent_over_time()`**, **`offset`**, and preserving **`le`** in **`histogram_quantile()`**.
- Query live Prometheus targets (`/api/v1/query` and `/api/v1/query_range`) and unit-test rules offline with **`promtool check rules`** and **`promtool test rules`**.
- Read Apollo's **99.5% booking SLO** recording rules and multi-window burn-rate alert in `prometheus/rules.yaml`.
- Understand **Alertmanager internals** (fingerprinting, routing tree, all 3 timers, `inhibit_rules`, HA gossip mesh, `amtool`) and **Blackbox multi-target TLS/SNI/`Host` probing** before operating them live.
:::

Having `/metrics` scraped means nothing if you don't know how to ask questions of the time-series data. Let's cover PromQL's evaluation model first, then build the exact expressions Apollo's dashboards and SLO alerts rely on.

## How PromQL evaluates expressions

Before writing queries, keep three PromQL evaluation rules straight:

| Concept | What it means in Prometheus | Why it matters in Stage 6 |
|---|---|---|
| **Instant vector** | One latest sample per matching series at evaluation timestamp `t` (searching back up to Prometheus's **5m lookback delta** unless marked stale) | Can be graphed directly and compared with arithmetic (`>`, `/`) |
| **Range vector (`[5m]`)** | A slice of all raw `(timestamp, value)` samples per series across `[t - 5m, t]` | Cannot be graphed directly; must feed range functions (`rate()`, `increase()`) |
| **Scalar** | A bare floating-point number without labels (e.g., `0.995` or `0`) | Set operators like `or` need vectors on both sides—so Apollo writes `or vector(0)` to convert scalar `0` into a label-less instant vector |

### Vector matching, `rate()` extrapolation, and subqueries

- **Vector matching (`on(...)` / `ignoring(...)` and `group_left` / `group_right`):** Binary operators (`/`, `*`) match left- and right-hand series with identical label sets. When label sets differ, specify `on(service)` or `ignoring(pod)` to control pairing; when enriching many series (per-Pod metrics) with a single metadata/info series, add `group_left` (many-to-one) or `group_right` (one-to-many).
- **`rate()` and `increase()` extrapolation nuances:** Both require **at least 2 samples** in the window (always choose a range `>= 2×` your `scrape_interval`, such as `[2m]` for `30s` scrapes), handle Pod counter resets automatically, and **extrapolate** across window boundaries—so `increase()` can output fractional values (e.g., `1.33`) even for integer counters.
- **Subqueries (`[30m:1m]`):** Evaluates an instant-vector expression repeatedly at a resolution step (`1m`) over a lookback window (`30m`) to produce a range vector (e.g., `max_over_time(rate(http_requests_total[5m])[30m:1m])`).

## PromQL fundamentals in four building blocks

1. **Metric selector (Instant vector):**
   `http_requests_total{service="booking"}`
   Returns the latest cumulative total for each matching label set (`status="200"`, `status="502"`, …). Because **counters only go up** (resetting to `0` on Pod restart), querying a raw counter shows an ever-growing number, not current traffic.

2. **Range vector + `rate()`, `irate()`, and `increase()`:**
   `rate(http_requests_total{service="booking"}[2m])`
   Adding `[2m]` selects all samples from the last 2 minutes; `rate()` converts that cumulative counter into **requests per second** averaged across the window and automatically handles Pod counter resets!
   - Use **`irate(...[2m])`** (instant rate from only the last two samples) for spiky interactive dashboards—never for alerting, because a brief spike triggers false pages.
   - Use **`increase(...[1h])`** when you want total count over a window instead of per-second rate (e.g., `sum by (service) (increase(http_requests_total{status=~"5.."}[1h]))`).
   - *(Contrast with gauges like `process_resident_memory_bytes`, which go up and down naturally and do not use `rate()`.)*

3. **Label aggregation (`sum by (...)` vs. `without (...)` + regex):**
   `sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))`
   Sums across Pods/routes per service (keeping only `service`) and filters with regex `=~"5.."` for server failures. Use **`without (...)`** when you want to drop specific high-detail labels (`pod`, `instance`) while preserving everything else: `sum without (pod, instance) (rate(http_requests_total[5m]))`.

4. **Histograms & `histogram_quantile()` (keep `le`!):**
   `histogram_quantile(0.95, sum by (le, service) (rate(http_request_duration_ms_bucket[5m])))`
   Prometheus histograms store cumulative counts inside buckets labeled `le` ("less than or equal": `50`, `100`, `250`, `+Inf`). **Critical rule:** whenever you aggregate buckets with `sum`, you **must include `le` in `sum by (le, ...)`**—dropping `le` erases the bucket boundaries and breaks `histogram_quantile()`. Notice two practical traps: `histogram_quantile()` linearly interpolates across bucket bounds (so align SLO thresholds with exact `le` boundaries), and if more than `5%` of requests exceed your highest finite bucket (`le="5000"`), `p95` silently caps at `5000` (returning the upper bound, not true latency).

### Aggregators, missing targets (`absent()`), and `offset`

| Operator | Example | What it solves |
|---|---|---|
| **`count()`, `avg()`, `min()`, `max()`** | `count(up{namespace=~"apollo-airlines-(.*-)?apps"} == 1)` | Count matching series or compute fleet averages/extremes (`avg by (service) (...)`, `min(...)`, `max(...)`) |
| **`topk()` / `bottomk()`** | `topk(3, sum by (service) (rate(http_requests_total[5m])))` | Return only the top or bottom `k` series by current value (useful in noisy fleets) |
| **`absent()` / `absent_over_time()`** | `absent(up{job="booking"})` or `absent_over_time(up{job="booking"}[15m])` | Catch **missing** targets—when a broken `ServiceMonitor` drops a target, Prometheus writes **zero series** so `up == 0` stays empty and never fires; `absent*()` returns `1` when no series exist |
| **`changes()` / `resets()`** | `changes(up{job="booking"}[10m]) > 6` | Detect flapping endpoints (`ApolloServiceFlapping`) or unexpected counter resets; pair flapping alerts with `keep_firing_for` on the rule so resolved-then-retripped alerts don't spam responders |
| **`offset`** | `rate(http_requests_total[5m] offset 1d)` | Shift the evaluation window backward (`1h`, `1d`, `7d`) to compare live traffic against yesterday's baseline |

Run instant (`/api/v1/query`) and time-range (`/api/v1/query_range`) queries live against Prometheus:

```bash
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
sleep 2

# Instant query: current requests/sec per service
curl -sG localhost:19090/api/v1/query \
  --data-urlencode 'query=sum by (service) (rate(http_requests_total[2m]))' \
  | jq -r '.data.result[] | "\(.metric.service) \(.value[1])"'

# Range query: 30s steps over the last 15 minutes
curl -sG localhost:19090/api/v1/query_range \
  --data-urlencode 'query=sum by (service) (rate(http_requests_total[2m]))' \
  --data-urlencode "start=$(date -u -d '15 minutes ago' +%s)" \
  --data-urlencode "end=$(date -u +%s)" \
  --data-urlencode 'step=30s' \
  | jq -r '.data.result[] | "\(.metric.service): \(.values | length) points"'
```

## Reading Apollo's 99.5% booking SLO (`prometheus/rules.yaml`)

Instead of eyeballing raw numbers, `stages/stage6/helm/apollo11/templates/observability/prometheus/rules.yaml` defines a **99.5% Service Level Objective (SLO)** for `POST /api/bookings` (`0.5%` = `0.005` error budget over 28 days):

```yaml
# prometheus/rules.yaml (group apollo.booking-slo, trimmed)
- record: apollo:booking_error_ratio:5m     # Also :1h and :28d recording rules
  expr: |
    (sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"5.."}[5m])) or vector(0))
    / sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m]))
    and sum(rate(http_requests_total{service="booking",method="POST",path="/api/bookings",status=~"2..|5.."}[5m])) > 0
- record: apollo:booking_error_budget_remaining:28d
  expr: 1 - apollo:booking_error_ratio:28d / 0.005
- alert: ApolloBookingErrorBudgetBurn
  expr: apollo:booking_error_ratio:5m > (14.4 * 0.005) and apollo:booking_error_ratio:1h > (14.4 * 0.005)
  for: 2m
```

Look closely at three subtle design details in that YAML:
- **Only `2xx` and `5xx` are eligible:** `4xx` responses (a wrong password `401` or sold-out flight `409`) mean `booking` validated input accurately—they must **not** burn reliability error budget.
- **Why `and ... > 0` at the end:** When zero traffic arrives, dividing `0 / 0` yields `NaN`. Clamping "no traffic" to `100%` healthy would hide a complete DNS/Gateway outage where zero requests reach `booking`. Leaving it empty signals missing traffic.
- **Multi-window burn-rate alerting (`14.4 × 0.005`):** *Burn rate* is the observed error ratio divided by the allowed one (`0.005`); burn rate 1 spends exactly the whole budget over the SLO window. `14.4` is the textbook page threshold for a 30-day window: it is the rate that spends 2% of the budget in one hour (`0.02 × 720 h / 1 h = 14.4`). Apollo's window is 28 days, so at `14.4×` the budget is gone in `28 / 14.4 ≈ 1.9` days (the 28-day equivalent of "2% per hour" would be `13.44`; the lab keeps the familiar constant). Checking **both** `5m` (fast detection) and `1h` (sustained confirmation) for `for: 2m` catches real incidents quickly without paging on a brief 10-second hiccup. *(Note two practical points: recording rules follow Prometheus's `level:metric:operations` convention—`apollo:booking_error_ratio:5m`—to pre-compute expensive fan-outs, and in `slo-lab.sh` a 150-second outage triggers the `1h` gate on a fresh cluster only because there is no prior healthy hour of traffic diluting the `1h` ratio.)*

Apollo implements only this fast, paging pair. A complete multi-window, multi-burn-rate policy (Google SRE Workbook) adds slower pairs that open tickets instead of paging:

| Severity | Long window | Short window | Burn rate | Budget spent when it fires |
|---|---|---|---|---|
| Page | 1h | 5m | 14.4 | 2% |
| Page | 6h | 30m | 6 | 5% |
| Ticket | 3d | 6h | 1 | 10% |

Each slower pair needs its own recordings (for example `apollo:booking_error_ratio:30m`, `:6h`, `:3d`). Computing `:28d` directly from raw counters every 30s, as the lab does, is expensive at production scale; teams usually derive long windows from shorter recordings. A **latency SLO** uses the same machinery with "requests faster than a bucket bound" as the good events: `sum(rate(http_request_duration_ms_bucket{service="booking",le="250"}[5m])) / sum(rate(http_request_duration_ms_count{service="booking"}[5m]))`. Apollo only has a threshold alert (`ApolloBookingLatencyP95High`), not a latency SLO.

### How Prometheus evaluates an alert rule (`Inactive → Pending → Firing`)

Every `evaluation_interval` (`30s`), each alerting rule walks a 3-state machine:
1. **`Inactive`:** `expr` returns zero series—no problem.
2. **`Pending`:** `expr` evaluates true, so Prometheus starts counting the `for:` timer (`for: 2m` above) without notifying Alertmanager yet. If `expr` clears before `for:` completes, the alert returns to `Inactive` without paging.
3. **`Firing`:** `expr` remained true across the entire `for:` duration; Prometheus sends the alert to Alertmanager and re-sends it while it stays firing (at most once per `--rules.alert.resend-delay`, default `1m`), then sends it once more as resolved when the condition clears.

## Unit-testing rules offline with `promtool`

`promtool` validates Prometheus rule syntax and simulates time-series inputs without waiting for live cluster traffic. Because `promtool` expects a plain rule file (`groups: [...]`) rather than a Kubernetes `PrometheusRule` CRD (`apiVersion`/`kind`/`metadata`), extract `.spec` first:

```bash
# 1a. Offline extraction (works without a running cluster) via Helm template:
helm template apollo11 stages/stage6/helm/apollo11 \
  --show-only templates/observability/prometheus/rules.yaml \
  | python3 -c 'import sys, yaml; d = yaml.safe_load(sys.stdin); print(yaml.safe_dump({"groups": d["spec"]["groups"]}, sort_keys=False))' \
  > /tmp/rules.yaml

# 1b. Or extract .spec from the live cluster PrometheusRule:
kubectl get prometheusrule apollo-services -n apollo-observability -o json \
  | jq '{groups: .spec.groups}' > /tmp/rules.yaml

# 2. Lint rule syntax and PromQL expressions
promtool check rules /tmp/rules.yaml
# Expected: Checking /tmp/rules.yaml
#             SUCCESS: 9 rules found
```

Next, copy `test/stage6_slo_rules_test.yaml` beside `/tmp/rules.yaml` and run `promtool test rules`. Each test block feeds synthetic counter increments (`'0+90x10'` means start at `0`, add `90` per `interval: 1m` for `10` steps) and asserts both recording rules (`promql_expr_test`) and firing alerts (`alert_rule_test`):

```yaml
# test/stage6_slo_rules_test.yaml (excerpt)
rule_files: [rules.yaml]
evaluation_interval: 30s
fuzzy_compare: true
tests:
  - name: ten percent server errors consume twenty times the allowed budget
    interval: 1m
    input_series:
      - series: 'http_requests_total{service="booking",method="POST",path="/api/bookings",status="201"}'
        values: '0+90x10'
      - series: 'http_requests_total{service="booking",method="POST",path="/api/bookings",status="502"}'
        values: '0+10x10'
      - series: 'http_requests_total{service="booking",method="POST",path="/api/bookings",status="401"}'
        values: '0+1000x10'              # 4xx must be excluded from error budget burn
    promql_expr_test:
      - expr: apollo:booking_error_ratio:5m
        eval_time: 10m
        exp_samples: [{labels: 'apollo:booking_error_ratio:5m', value: 0.1}]
    alert_rule_test:
      - eval_time: 10m
        alertname: ApolloBookingErrorBudgetBurn
        exp_alerts:
          - exp_labels: {severity: critical, service: booking}
            exp_annotations:
              summary: Booking creation consumes the 99.5 percent error budget at more than 14.4 times the allowed rate
```

```bash
cp test/stage6_slo_rules_test.yaml /tmp/stage6_slo_rules_test.yaml
promtool test rules /tmp/stage6_slo_rules_test.yaml
# Expected: Unit Testing:  /tmp/stage6_slo_rules_test.yaml
#             SUCCESS

# Also run the offline authoring lab in learner-work/stage6/
bash learner-work/stage6/check.sh --solution
```

## Roles & negative boundaries: Prometheus vs. Alertmanager vs. Blackbox

| Component | What it does | What it does **NOT** do |
|---|---|---|
| **Prometheus** | Evaluates recording rules and alerts every `30s`; pushes firing alerts to Alertmanager | Never restarts failing Pods or patches Deployments |
| **Alertmanager** | Deduplicates, groups, silences, and routes notifications to receivers (`alert-receiver`) | Never runs `kubectl` or remediates outages |
| **Blackbox Exporter** | Probes `http://frontend.apollo-airlines-ui.svc:3000/healthz` (`blackbox-internal`) and `https://<gateway-ip>/healthz` with `Host: frontend.apollo.local` (`blackbox-edge`) | Only verifies reachability, HTTP status, & TLS cert expiry—not internal app logic |

## Alertmanager internals: deduplication, routing, timers, and inhibition

Before interacting with Alertmanager's UI or `/api/v2`, understand how it transforms raw firing alerts into quiet, actionable pages:

- **Deduplication & fingerprinting:** Alertmanager computes a unique fingerprint from each alert's **exact label set** (`alertname`, `service`, `namespace`, `severity`, etc.). Duplicate payloads sent by multiple Prometheus replicas or repeated `30s` evaluations merge into one alert instance.
- **Hierarchical routing tree (`route`):** Every alert enters the root `route` (which defines the default `receiver`, `group_by`, and timers) and walks child `routes` top-down against `matchers`. With `continue: false` (default), routing stops at the first matching child; setting `continue: true` lets Alertmanager keep evaluating sibling routes to notify multiple teams.
- **Why all three timers exist:**
  - `group_wait` (`5s` in Stage 6): waits briefly after the first alert in a new group arrives so a simultaneous failure storm batches into **one** initial payload.
  - `group_interval` (`10s`): waits before sending an updated payload when **new** alerts join an already-notified group.
  - `repeat_interval` (`1h`): waits before re-paging when a group's alert state has not changed and remains un-silenced.
- **Inhibition (`inhibit_rules`):** Suppresses noisy symptom alerts (`target_matchers`, e.g., `severity="warning"`) whenever a root-cause alert (`source_matchers`, e.g., `alertname="NodeDown"`) is actively firing and all labels listed in `equal` (`[namespace]` or `[node]`) match—no manual silence required.
- **HA gossip mesh (`--cluster.listen-address`):** In multi-replica HA setups, Alertmanager Peers exchange silences and notification logs over a gossip mesh (`--cluster.listen-address`) so Prometheus pushes to all replicas while only one replica fires each notification. *(Stage 6 runs one Alertmanager replica backed by `emptyDir: {}`.)*

## Operating Alertmanager: routing, silences, and webhook inspection

Alertmanager (`alerting.yaml`) reads `ConfigMap/alertmanager-config` and ships notifications to the in-cluster `alert-receiver` webhook:

```yaml
# ConfigMap/alertmanager-config (alertmanager.yml — Stage 6 single-receiver lab config)
route:
  receiver: lab
  group_by: [alertname, namespace]
  group_wait: 5s              # Wait briefly to batch simultaneous alerts into one payload
  group_interval: 10s         # Wait before sending newly added alerts in an existing group
  repeat_interval: 1h         # Re-notify if an un-silenced alert stays firing
receivers:
  - name: lab
    webhook_configs:
      - url: http://alert-receiver:8080/
        send_resolved: true
```

In multi-team production clusters, you extend `route` with child `routes:` (using `matchers` and `continue: true` to fan out) and `inhibit_rules:` to mute symptom alerts while a root cause fires:

```yaml
# Extended Alertmanager routing + inhibition example
route:
  receiver: platform-default
  group_by: [alertname, namespace]
  routes:
    - matchers: ['team="payments"']
      receiver: payments-oncall
      continue: true                  # Keep evaluating sibling routes below
    - matchers: ['severity="critical"']
      receiver: pager-critical
inhibit_rules:
  - source_matchers: ['alertname="ApolloServiceDown"']
    target_matchers: ['severity="warning"']
    equal: [namespace]                # Suppress warning symptoms in the same namespace
```

### Verify Prometheus → Alertmanager → `alert-receiver`

1. Confirm Prometheus sees the active Alertmanager endpoint (using the `svc/prometheus` port-forward on `19090` from above, or start it if needed):
   ```bash
   kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
   sleep 2
   curl -s localhost:19090/api/v1/alertmanagers | jq '.data.activeAlertmanagers[].url'
   # Expected: "http://10.x.x.x:9093/api/v2/alerts"
   ```
2. Port-forward Alertmanager (`19093`) and the local webhook receiver (`18090`):
   ```bash
   kubectl port-forward -n apollo-observability svc/alertmanager 19093:9093 >/dev/null 2>&1 &
   kubectl port-forward -n apollo-observability svc/alert-receiver 18090:8080 >/dev/null 2>&1 &
   sleep 2
   ```
3. Inspect active alerts and delivered webhook JSON payloads (`alert-receiver` holds the last 100 payloads in memory):
   ```bash
   curl -s localhost:19093/api/v2/alerts | jq '.[] | {alertname: .labels.alertname, state: .status.state}'
   curl -fsS http://localhost:18090/ | jq 'if length == 0 then "no payloads yet" else (.[-1] | {status, alerts: [.alerts[].labels.alertname]}) end'
   ```

### Silencing an alert (UI and HTTP API / `amtool`)

- **Via Alertmanager UI (`http://localhost:19093`):**
  1. Open **Alerts** and toggle the **Active**, **Silenced**, and **Inhibited** filter chips to see current alert state.
  2. Click **Silence** on a firing alert (or open **Silences → New Silence**), set a matcher such as `alertname="ApolloBookingErrorBudgetBurn"`, pick a short duration (e.g., `5m`), enter an author/comment, and click **Create**.
  3. Confirm the alert shifts from **Active** to **Silenced** and no new payload reaches `alert-receiver`. Prometheus still shows it as firing. Clicking **Expire** does not always resend at once: if the alert was delivered before the silence, Alertmanager waits for `repeat_interval` (1h) because the group has not changed.
- **Via HTTP API (`/api/v2/silences`) or `amtool`:**

`amtool` is not installed by the repo's `mise.toml`, but the Alertmanager image includes it. Run it in the Pod, or install it from the Alertmanager release archive to use the port-forward:

```bash
# In the Pod (no local install needed)
kubectl exec -n apollo-observability deploy/alertmanager -- amtool --alertmanager.url=http://127.0.0.1:9093 alert query
kubectl exec -n apollo-observability deploy/alertmanager -- amtool --alertmanager.url=http://127.0.0.1:9093 silence query
kubectl exec -n apollo-observability deploy/alertmanager -- amtool --alertmanager.url=http://127.0.0.1:9093 silence add \
  alertname="ApolloBookingErrorBudgetBurn" --duration=5m --author=operator --comment="Investigating flight outage"

# Validate the live config and simulate how labels route
kubectl exec -n apollo-observability deploy/alertmanager -- amtool check-config /etc/alertmanager/alertmanager.yml
kubectl exec -n apollo-observability deploy/alertmanager -- amtool config routes test --config.file=/etc/alertmanager/alertmanager.yml severity=critical

# With a local amtool binary instead, against the port-forward and a copied config
amtool --alertmanager.url=http://localhost:19093 alert query
amtool --alertmanager.url=http://localhost:19093 silence query
amtool --alertmanager.url=http://localhost:19093 silence add \
  alertname="ApolloBookingErrorBudgetBurn" \
  --duration=5m --author=operator --comment="Investigating flight outage"
kubectl get cm alertmanager-config -n apollo-observability -o jsonpath='{.data.alertmanager\.yml}' > /tmp/alertmanager.yml
amtool check-config /tmp/alertmanager.yml
amtool config routes test --config.file=/tmp/alertmanager.yml severity=critical
# Expected: lab   (the single receiver in Stage 6's config)

# Create a 5-minute silence via POST /api/v2/silences
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
END=$(date -u -d '+5 minutes' +%Y-%m-%dT%H:%M:%SZ)
curl -sX POST localhost:19093/api/v2/silences \
  -H 'Content-Type: application/json' \
  -d "{\"matchers\":[{\"name\":\"alertname\",\"value\":\"ApolloBookingErrorBudgetBurn\",\"isRegex\":false}],\"startsAt\":\"$START\",\"endsAt\":\"$END\",\"createdBy\":\"operator\",\"comment\":\"Investigating flight outage\"}"
```

*(Caveats: Alertmanager mounts `--storage.path=/data` on an ephemeral `emptyDir: {}` volume, so active silences reset if the `alertmanager` Pod restarts. It also runs without a config reloader. After you change `ConfigMap/alertmanager-config`, wait for the kubelet to update the file, then run `kubectl exec -n apollo-observability deploy/alertmanager -- wget -qO- --post-data= http://127.0.0.1:9093/-/reload`. [Operate alerting](../../operate/alerting.md) changes routing and inhibition this way, and writes, fires and silences an alert of your own.)*

- **`amtool` without a local install:** the commands above assume `amtool` on your workstation (it is not in the lab's `mise.toml`). The Alertmanager image ships it, so `kubectl -n apollo-observability exec deploy/alertmanager -- amtool --alertmanager.url=http://localhost:9093 alert query` works with nothing installed.
- **Changing routing:** Apollo's Alertmanager is a plain Deployment reading `ConfigMap/alertmanager-config`, with **no config-reloader**. After the ConfigMap changes and the kubelet refreshes the mounted file (about a minute), send `POST /-/reload`; a chart re-apply overwrites any `kubectl` edit. [Operate alerting](../../operate/alerting.md#task-5-change-routing-live-and-reload-alertmanager) walks a routing and inhibition change end to end and proves it with a payload.

## Blackbox Exporter mechanics: multi-target probing & TLS/SNI

- **Whitebox (`/metrics`) vs. Blackbox (synthetic edge):** Whitebox metrics measure internal Pod health (`http_requests_total`, Go heap) from inside the container. Blackbox probes endpoints externally like a passenger (DNS → TCP → TLS → HTTP)—catching Envoy Gateway, DNS, or TLS certificate failures even when application Pods report Ready.
- **Multi-target exporter pattern:** Blackbox Exporter (`blackbox.yaml`) is stateless and stores no target URLs of its own. Prometheus discovers targets via `kind: Probe` (`monitoring.coreos.com/v1`), relabels each target URL into the `?target=` query parameter (`__param_target`), and scrapes `blackbox.apollo-observability.svc:9115/probe?target=...&module=...`.
- **TLS / SNI / `Host` header mechanics:** When `blackbox-edge` probes Envoy Gateway's LoadBalancer IP (`https://<gateway-ip>/healthz`) directly over TCP, there is no hostname in the IP address. The `https_apollo` module therefore sets `tls_config.server_name: frontend.apollo.local` (SNI in the TLS `ClientHello` so Envoy selects the right certificate), `tls_config.ca_file: /trust/ca.crt` (trusts the cluster CA), and `headers.Host: frontend.apollo.local` (routes HTTP traffic to the matching `HTTPRoute`).

## Operating Blackbox Exporter: internal & TLS edge probes

Blackbox Exporter (`blackbox.yaml`) exposes `/probe` on port `9115` with two modules in `ConfigMap/blackbox-config`:

```yaml
# ConfigMap/blackbox-config (blackbox.yml)
modules:
  http_2xx:
    prober: http
    timeout: 5s
    http: {preferred_ip_protocol: ip4}
  https_apollo:
    prober: http
    timeout: 5s
    http:
      preferred_ip_protocol: ip4
      valid_status_codes: [200]
      fail_if_not_ssl: true
      tls_config:
        ca_file: /trust/ca.crt              # Populated by edge-probe.sh (ConfigMap/blackbox-trust)
        server_name: frontend.apollo.local
      headers:
        Host: frontend.apollo.local         # Required when probing Envoy LoadBalancer IP directly
```

Prometheus discovers probes via `kind: Probe` (`monitoring.coreos.com/v1`): `blackbox-internal` is installed with the chart, and `bash stages/stage6/scripts/edge-probe.sh` creates `blackbox-edge` pointing at Envoy Gateway's LoadBalancer IP:

```yaml
# blackbox-internal Probe (blackbox.yaml)
apiVersion: monitoring.coreos.com/v1
kind: Probe
metadata:
  name: blackbox-internal
  namespace: apollo-observability
  labels: {app.kubernetes.io/part-of: apollo-airlines}
spec:
  interval: 15s
  module: http_2xx
  prober:
    url: blackbox.apollo-observability.svc:9115
  targets:
    staticConfig:
      static:
        - http://frontend.apollo-airlines-ui.svc:3000/healthz
```

### Direct `/probe` debugging and PromQL checks

```bash
# Port-forward Blackbox Exporter and run an on-demand probe with &debug=true
kubectl port-forward -n apollo-observability svc/blackbox 19115:9115 >/dev/null 2>&1 &
sleep 2
curl -s "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx" | grep -E '^probe_(success|http_status_code)'
# Expected:
#   probe_http_status_code 200
#   probe_success 1

# Append &debug=true to inspect DNS resolution, TCP connect, TLS handshake, and HTTP headers
curl -s "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx&debug=true" | head -n 25
```

In Prometheus, verify both `blackbox-internal` and `blackbox-edge` via PromQL:
- `probe_success` — both `job="probe/apollo-observability/blackbox-internal"` and `job="probe/apollo-observability/blackbox-edge"` must equal `1`.
- `probe_http_status_code` — confirms `200` (not a `404` or `502` from Envoy).
- `probe_ssl_earliest_cert_expiry - time()` — seconds remaining before the edge TLS certificate expires.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: queries, alerts, and objectives"
  questions={[
    {
      question: "Why does histogram_quantile(0.95, ...) fail if you write sum by (service) (rate(http_request_duration_ms_bucket[5m]))?",
      options: [
        "rate() cannot run on buckets.",
        "Dropping the 'le' label merges all bucket boundaries together; you must keep 'le' in sum by (le, service).",
        "0.95 requires Prometheus v3."
      ],
      answer: 1,
      explanation: "histogram_quantile needs each 'le' upper-bound series preserved to interpolate percentiles."
    },
    {
      question: "Why does Apollo's booking SLO exclude 4xx responses (401, 409) when calculating error budget burn?",
      options: [
        "Prometheus cannot match 4xx labels.",
        "4xx are expected client/business rejections (wrong password, sold-out flight); only 5xx server failures spend service reliability budget.",
        "4xx responses go to Tempo only."
      ],
      answer: 1,
      explanation: "Availability SLOs measure server reliability (2xx vs 5xx), not client validation errors."
    },
    {
      question: "ApolloBookingErrorBudgetBurn requires BOTH 5m and 1h ratios above 14.4 × 0.005 (for: 2m). Why check two windows?",
      options: [
        "So a short multi-second blip doesn't page on-call, while a fast real outage still triggers quickly.",
        "Because 1h windows disable 5m windows.",
        "To let Alertmanager restart booking Pods."
      ],
      answer: 0,
      explanation: "Multi-window burn-rate alerts balance fast reaction time with low false-positive noise."
    },
    {
      question: "If Envoy Gateway's TLS Secret breaks so passengers see TLS errors while booking Pods stay Ready, which tool catches it?",
      options: [
        "booking's internal /metrics.",
        "Blackbox Exporter running synthetic HTTPS edge probes (`probe_success == 0`).",
        "kube-scheduler events."
      ],
      answer: 1,
      explanation: "Internal Pod metrics never see edge routing or TLS failures; Blackbox probes test the external path."
    }
  ]}
/>

**Practise it:** write PromQL without a script (nine questions with answers) in [Operate Prometheus](../../operate/prometheus.md#nine-question-promql-workout), turn the SLO recordings into a dashboard in [Operate Grafana](../../operate/grafana.md#task-3-build-the-booking-slo-dashboard), and change alert routing in [Operate alerting](../../operate/alerting.md#task-5-change-routing-live-and-reload-alertmanager).

Next: [Logs](./logs) shows how Grafana Alloy ships JSON logs into Loki—and why `trace_id` stays out of Loki stream labels.
