---
title: "Operate alerting: Prometheus rules and Alertmanager in Stage 6"
description: "Task runbook: read Apollo's alert rules, write and unit-test your own, watch it go pending then firing, deliver it to the in-cluster receiver, silence and resolve it, and change Alertmanager routing and inhibition live with a reload."
---

# Operate alerting

*Runbook · Stage 6 alerts (`PrometheusRule/apollo-services`, `deploy/alertmanager`, `deploy/alert-receiver`)*

The [Stage 6 walkthrough](../stage-6.md) fires a prebuilt alert with `slo-lab.sh` and proves delivery with a synthetic rule in `observability-lab.sh`. This page has you write the alert yourself, follow it through every state, and change how Alertmanager routes it. The concepts are in [Queries, alerts and objectives](../learn/observability/queries-alerts-and-objectives.md).

**You will be able to:**

- Write an alert rule, unit-test it with `promtool`, and apply it as a `PrometheusRule`.
- Follow one alert from inactive to pending, firing, delivered, silenced and resolved.
- Use `amtool` without installing it, through the Alertmanager Pod.
- Change Alertmanager routing and inhibition on the live cluster and reload it.

:::caution[Unverified]
The commands on this page were written against the Stage 6 chart and scripts at the pinned commit. They have not yet been run on a live cluster. The timings are estimates built from the rule `for:` values, the 30s evaluation interval and Alertmanager's `group_wait: 5s`.
:::

## Before you start

- **Cluster:** Stage 6 at substage 3 or later (`signals-lab.sh apply 3`, which adds Alertmanager and `alert-receiver`), or a full `apply.sh` install.
- **Run from:** the `Apollo11` repo root, with `export KUBE_CONTEXT=kind-apollo11`.
- **Work folder:** `learner-work/stage6/work/live/` (git-ignored).
- **Tools:** `promtool` comes from the repo's `mise.toml`. `amtool` does not, but the Alertmanager image includes it, so these tasks run it with `kubectl exec`.

```bash
mkdir -p learner-work/stage6/work/live
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 >/dev/null 2>&1 &
kubectl port-forward -n apollo-observability svc/alertmanager 19093:9093 >/dev/null 2>&1 &
kubectl port-forward -n apollo-observability svc/alert-receiver 18090:8080 >/dev/null 2>&1 &
amtool() { kubectl exec -n apollo-observability deploy/alertmanager -- amtool --alertmanager.url=http://127.0.0.1:9093 "$@"; }
alerts() { curl -s localhost:19090/api/v1/alerts | jq -r '.data.alerts[] | "\(.labels.alertname) \(.state)"'; }
last_payload() { curl -s localhost:18090/ | jq -c '.[-1] | {receiver, status, alerts: [.alerts[].labels.alertname]}'; }
```

## Task 1: Read the shipped rules and their health

```bash
kubectl get prometheusrule -n apollo-observability
curl -s localhost:19090/api/v1/rules | jq -r '.data.groups[] | .name as $g | .rules[] | "\($g) \(.type) \(.name) \(.health)"'
curl -s localhost:19090/api/v1/alertmanagers | jq -r '.data.activeAlertmanagers[].url'
amtool config routes show
```

Expected:

```text
apollo-services ...
apollo.availability alerting ApolloServiceDown ok
apollo.availability alerting ApolloServiceFlapping ok
apollo.http alerting ApolloErrorRateHigh ok
apollo.http alerting ApolloBookingLatencyP95High ok
apollo.booking-slo recording apollo:booking_error_ratio:5m ok
...
apollo.booking-slo alerting ApolloBookingErrorBudgetBurn ok
http://10.244.x.x:9093/api/v2/alerts
Routing tree:
└── default-route  receiver: lab
```

- **Health `ok`** means the expression evaluated without error. It says nothing about whether the alert would ever fire.
- **A gap in the shipped rules:** `ApolloServiceDown` is `up == 0`. If a ServiceMonitor is deleted, `up` has no series at all, so the alert never fires. You fix that gap in Task 2.

## Task 2: Write an alert and test it offline

Write `learner-work/stage6/work/live/learner-alerts.yaml` with two alerts for the `search` service:

- `ApolloSearchTargetMissing`: no `up` series exists for `job="search"` for 1 minute. Labels `severity: critical`, `service: search`.
- `ApolloSearchMetricsMissing`: no `http_requests_total` series for `job="search"` for 1 minute. Labels `severity: warning`, `service: search`. This one is the *symptom* you will inhibit in Task 6.

<details>
<summary>Reference answer</summary>

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: learner-alerts
  namespace: apollo-observability                 # ruleNamespaceSelector
  labels:
    app.kubernetes.io/part-of: apollo-airlines    # ruleSelector
spec:
  groups:
    - name: learner.search
      interval: 30s
      rules:
        - alert: ApolloSearchTargetMissing
          expr: absent(up{job="search"})
          for: 1m
          labels: {severity: critical, service: search}
          annotations: {summary: "search is not being scraped at all"}
        - alert: ApolloSearchMetricsMissing
          expr: absent(http_requests_total{job="search"})
          for: 1m
          labels: {severity: warning, service: search}
          annotations: {summary: "no search request metrics are arriving"}
```

</details>

`promtool` reads plain rule files, not Kubernetes objects, so extract `spec` first. A test file finds its `rule_files` **relative to its own folder**, so both files must sit side by side:

```bash
cd learner-work/stage6/work/live
yq '.spec' learner-alerts.yaml > rules.yaml
promtool check rules rules.yaml
cat > rules_test.yaml <<'EOF'
rule_files: [rules.yaml]
evaluation_interval: 30s
tests:
  - interval: 30s
    input_series:
      - series: 'up{job="search"}'
        values: '1 1 1'                        # samples at 0s, 30s, 60s, then none
    alert_rule_test:
      - eval_time: 1m
        alertname: ApolloSearchTargetMissing
        exp_alerts: []
      - eval_time: 9m
        alertname: ApolloSearchTargetMissing
        exp_alerts:
          - exp_labels: {severity: critical, service: search, job: search}
            exp_annotations: {summary: "search is not being scraped at all"}
EOF
promtool test rules rules_test.yaml
cd -
```

Expected:

```text
Checking rules.yaml
  SUCCESS: 2 rules found
Unit Testing:  rules_test.yaml
  SUCCESS
```

- **`job: search` in the expected labels:** `absent()` copies the equality matchers of its selector into its output series.
- **Why 9m:** a unit test has no staleness markers. PromQL keeps returning the last sample (at 60s) for its 5-minute lookback, so `absent()` turns true only after about 6m. Add the 1m `for:` and the alert fires at about 7m. On a live cluster the removed target gets a staleness marker, so the real alert starts much sooner (Task 3).
- **The same check without a workstation tool:** the Prometheus image ships `promtool`. Run `kubectl exec -n apollo-observability prometheus-apollo-0 -c prometheus -- promtool check rules /etc/prometheus/rules/prometheus-apollo-rulefiles-0/<file>` against the rule files the Operator generated.
- **The shipped SLO test** (`test/stage6_slo_rules_test.yaml`) also expects `rules.yaml` beside it. Copy it into the folder holding the extracted rules, as shown in [Queries, alerts and objectives](../learn/observability/queries-alerts-and-objectives.md#unit-testing-rules-offline-with-promtool). Do not run it in place from `test/`.

## Task 3: Apply it and watch it fire

```bash
kubectl apply -f learner-work/stage6/work/live/learner-alerts.yaml
sleep 40
curl -s localhost:19090/api/v1/rules | jq -r '.data.groups[] | select(.name=="learner.search") | .rules[] | "\(.name) \(.health) \(.state)"'
kubectl delete servicemonitor search -n apollo-observability
watch -n 10 'curl -s localhost:19090/api/v1/alerts | jq -r ".data.alerts[] | \"\(.labels.alertname) \(.state)\""'
```

Expected sequence (about 2–3 minutes in total):

```text
ApolloSearchTargetMissing ok inactive
ApolloSearchMetricsMissing ok inactive
# ~30-90 s after the delete: Operator reload, then the next rule evaluation
ApolloSearchTargetMissing pending
ApolloSearchMetricsMissing pending
# 1 minute later (the for: duration)
ApolloSearchTargetMissing firing
ApolloSearchMetricsMissing firing
```

```bash
last_payload
```

```text
{"receiver":"lab","status":"firing","alerts":["ApolloSearchTargetMissing"]}
```

- **Two payloads, not one:** the route groups by `alertname` and `namespace`, so each alert name is its own group and its own webhook call. See both with `curl -s localhost:18090/ | jq -c '.[-2:][] | [.alerts[].labels.alertname]'`.
- **`ApolloServiceDown` stays inactive** the whole time. This is the gap from Task 1.
- **Do not restore the ServiceMonitor yet.** Task 4 needs the alerts to keep firing.

## Task 4: Silence, then resolve

A silence suppresses **notifications** for alerts whose labels match it. Prometheus keeps evaluating, and the alert stays firing. Silence the critical alert:

```bash
amtool silence add alertname=ApolloSearchTargetMissing --duration=10m --author=learner --comment="lab: SM deleted on purpose"
amtool silence query
curl -s localhost:19093/api/v2/alerts | jq -r '.[] | "\(.labels.alertname) \(.status.state) \(.status.silencedBy)"'
```

Expected:

```text
ID          Matchers                                  Ends At    Created By  Comment
3f1e...     alertname="ApolloSearchTargetMissing"     ...        learner     lab: SM deleted on purpose
ApolloSearchTargetMissing suppressed ["3f1e..."]
ApolloSearchMetricsMissing active []
```

- **The receiver gets nothing new for the silenced alert**, but Prometheus still shows it as `firing`.
- **Expiring the silence does not resend at once.** This alert was already delivered before the silence. When the silence ends, Alertmanager waits for `repeat_interval` (1h in Stage 6) before it notifies again about an unchanged group. To see a silence hold back the *first* notification instead, create it while the alert is still `pending`.

Now restore the target and watch the alerts resolve:

```bash
amtool silence expire $(amtool silence query -q)
bash stages/stage6/scripts/signals-lab.sh apply <current-substage> helm
# Helm-mode install instead:
# helm get manifest apollo11 -n apollo-airlines-apps | yq 'select(.kind=="ServiceMonitor" and .metadata.name=="search")' | kubectl apply -f -
sleep 120
alerts
curl -s localhost:18090/ | jq -c '.[] | select(.status=="resolved") | [.alerts[].labels.alertname]' | tail -2
```

Expected: no `ApolloSearch*` lines from `alerts`, and `resolved` payloads for both alert names (`send_resolved: true` in the receiver config).

## Task 5: Change routing live and reload Alertmanager

Stage 6 runs Alertmanager as a plain Deployment, and it reads `ConfigMap/alertmanager-config` from a mounted directory. **Nothing reloads it automatically.** After you change the ConfigMap, wait for the kubelet to update the file (up to about a minute), then call `/-/reload`.

Goal: send `severity="warning"` alerts to a second receiver, `lab-warning`. The test receiver records every POST whatever its path, so you can point the new receiver at the same Service.

```bash
kubectl get cm alertmanager-config -n apollo-observability -o jsonpath='{.data.alertmanager\.yml}' \
  > learner-work/stage6/work/live/alertmanager.yml
cp learner-work/stage6/work/live/alertmanager.yml learner-work/stage6/work/live/alertmanager.orig.yml
```

Edit `learner-work/stage6/work/live/alertmanager.yml` so it reads:

```yaml
route:
  receiver: lab
  group_by: [alertname, namespace]
  group_wait: 5s
  group_interval: 10s
  repeat_interval: 1h
  routes:
    - matchers: ['severity="warning"']
      receiver: lab-warning
receivers:
  - name: lab
    webhook_configs:
      - url: http://alert-receiver:8080/
        send_resolved: true
  - name: lab-warning
    webhook_configs:
      - url: http://alert-receiver:8080/warning
        send_resolved: true
```

Apply, wait for the file to update, validate and reload:

```bash
kubectl create cm alertmanager-config -n apollo-observability \
  --from-file=alertmanager.yml=learner-work/stage6/work/live/alertmanager.yml --dry-run=client -o yaml | kubectl apply -f -
sleep 70
kubectl exec -n apollo-observability deploy/alertmanager -- amtool check-config /etc/alertmanager/alertmanager.yml
kubectl exec -n apollo-observability deploy/alertmanager -- wget -qO- --post-data= http://127.0.0.1:9093/-/reload
kubectl exec -n apollo-observability deploy/alertmanager -- wget -qO- http://127.0.0.1:9093/metrics | grep config_last_reload_successful
amtool config routes test severity=warning service=search
amtool config routes test severity=critical
```

Expected:

```text
Checking '/etc/alertmanager/alertmanager.yml'  SUCCESS
...
alertmanager_config_last_reload_successful 1
lab-warning
lab
```

Repeat Task 3 (delete the search ServiceMonitor). Then:

```bash
curl -s localhost:18090/ | jq -c '.[-3:][] | {receiver, alerts: [.alerts[].labels.alertname]}'
```

Expected: `ApolloSearchMetricsMissing` arrives with `"receiver":"lab-warning"`, and `ApolloSearchTargetMissing` with `"receiver":"lab"`.

## Task 6: Add an inhibition rule

When the target is missing, its metrics are bound to be missing too. The warning only adds noise. Add this to `alertmanager.yml` at the top level:

```yaml
inhibit_rules:
  - source_matchers: ['alertname="ApolloSearchTargetMissing"']
    target_matchers: ['severity="warning"']
    equal: [service]
```

Apply and reload exactly as in Task 5, then trigger Task 3 again:

```bash
curl -s localhost:19093/api/v2/alerts | jq -r '.[] | "\(.labels.alertname) \(.status.state) inhibitedBy=\(.status.inhibitedBy)"'
```

Expected:

```text
ApolloSearchTargetMissing active inhibitedBy=[]
ApolloSearchMetricsMissing suppressed inhibitedBy=["<fingerprint>"]
```

No new `lab-warning` payload arrives. Prometheus still shows both alerts as `firing`: inhibition, like a silence, acts only in Alertmanager.

**Restore** the target (Task 4) and the original routing:

```bash
kubectl create cm alertmanager-config -n apollo-observability \
  --from-file=alertmanager.yml=learner-work/stage6/work/live/alertmanager.orig.yml --dry-run=client -o yaml | kubectl apply -f -
sleep 70
kubectl exec -n apollo-observability deploy/alertmanager -- wget -qO- --post-data= http://127.0.0.1:9093/-/reload
kubectl delete -f learner-work/stage6/work/live/learner-alerts.yaml
```

A Helm upgrade or a re-run of `signals-lab.sh` also puts the original ConfigMap back. You still need the reload, or a `kubectl rollout restart deploy/alertmanager -n apollo-observability`.

## If it fails

| You see | Likely cause | First command |
|---|---|---|
| Your rule is missing from `/api/v1/rules` | `PrometheusRule` not in `apollo-observability`, or missing `app.kubernetes.io/part-of: apollo-airlines` | `kubectl get prometheusrule -n apollo-observability --show-labels` |
| Rule present, `health` is `err` | PromQL error at evaluation | `curl -s localhost:19090/api/v1/rules \| jq '.. \| .lastError? // empty'` |
| Alert stays `pending` | The condition cleared before `for:` ended | Query the `expr` repeatedly in the UI |
| Firing in Prometheus, nothing at the receiver | Silenced, inhibited, still in `group_wait`, or Alertmanager not discovered | `curl -s localhost:19093/api/v2/alerts`; `curl -s localhost:19090/api/v1/alertmanagers` |
| ConfigMap changed, routing unchanged | No reload, or the kubelet had not updated the file yet | `wget -qO- --post-data= http://127.0.0.1:9093/-/reload` in the Pod; compare `curl -s localhost:19093/api/v2/status \| jq -r .config.original` |
| Reload returns an error | Invalid YAML | `amtool check-config /etc/alertmanager/alertmanager.yml` in the Pod |
| Silences vanished | The Alertmanager Pod restarted; silences live on `emptyDir` | `kubectl get pod -n apollo-observability -l app=alertmanager` |
| `promtool test rules` says it cannot find `rules.yaml` | The test file is not next to the rule file | Put both in one folder |

## Check yourself

<details>
<summary>What is the difference between a silence and an inhibition rule?</summary>

A silence is created by hand for a limited time and matches labels. An inhibition rule is configuration: it mutes target alerts automatically while a matching source alert fires and the `equal` labels agree. Both act only in Alertmanager. Prometheus still shows the alerts as firing.
</details>

<details>
<summary>You expire a silence on an alert that was already delivered and is still firing. Why does no new payload arrive?</summary>

Alertmanager records what it last sent for that group. The group's alerts have not changed, so it waits for `repeat_interval` (1h here) before notifying again.
</details>

<details>
<summary>Why does editing <code>alertmanager-config</code> not change routing in Stage 6, while editing a <code>PrometheusRule</code> takes effect by itself?</summary>

The Operator plus the `config-reloader` sidecar reload Prometheus when rules change. Stage 6's Alertmanager is a plain Deployment with no reloader, so it needs a manual `POST /-/reload` or a restart. kube-prometheus-stack runs Alertmanager through the Operator, which adds a reloader.
</details>

<details>
<summary>Why did the promtool test check the alert at 9m rather than 2m?</summary>

In a unit test, a missing sample is not a staleness marker. PromQL keeps returning the last value for up to 5 minutes, so `absent()` only becomes true after that lookback, and `for: 1m` adds another minute.
</details>
