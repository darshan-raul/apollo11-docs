---
title: "Horizontal Pod Autoscaling"
description: "Watch search-hpa scale across worker nodes under load, understand the replica formula, and see why HPA needs requests and probes."
---

# Horizontal Pod Autoscaling

*Stage 7 · Orbital Maneuvering*

Even with Redis caching in front, `search` still parses HTTP, runs TLS/JSON serialization, records metrics, and exports traces. A fare sale can push CPU past one Pod's capacity, while overnight traffic barely needs one replica.

Kubernetes solves that with **`HorizontalPodAutoscaler` (`search-hpa`)**: a control loop that polls CPU usage from `metrics-server` every `15s` and adjusts `Deployment/search`'s replica count automatically.

## Mental model: The HPA control loop, formula, and guards

<FlowStepper
  title="HPA Control Loop (Every 15 Seconds)"
  subtitle="cAdvisor -> kubelet /metrics/resource -> metrics-server -> metrics.k8s.io -> HPA controller -> Deployment/search."
  viewBox="0 0 820 220"
  nodes={[
    {id: "ms", label: "metrics-server", sublabel: "Scrapes /metrics/resource 15s", x: 95, y: 110, width: 165, height: 64, tone: "edge"},
    {id: "api", label: "metrics.k8s.io", sublabel: "Aggregated API (no TSDB)", x: 295, y: 110, width: 170, height: 64, tone: "control"},
    {id: "hpa", label: "HPA Controller", sublabel: "ceil(cur * util / target)", x: 505, y: 110, width: 175, height: 64, tone: "control"},
    {id: "dep", label: "search Pods", sublabel: "Ready + spread across workers", x: 705, y: 110, width: 165, height: 64, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "ms", to: "api", label: "Expose"},
    {id: "e2", from: "api", to: "hpa", label: "Poll 15s"},
    {id: "e3", from: "hpa", to: "dep", label: "PATCH /scale"}
  ]}
  steps={[
    {
      badge: "Step 1 · Collect",
      title: "metrics-server polls kubelet /metrics/resource into metrics.k8s.io",
      description: "metrics-server reads each node's kubelet resource-metrics endpoint (/metrics/resource, backed by cAdvisor) into memory—unlike Prometheus, which retains long-term history for humans and alerts.",
      activeNodes: ["ms", "api"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Compute",
      title: "desired = ceil(currentReplicas * (currentMetric / desiredMetric))",
      description: "CPU utilization is actual CPU divided by resources.requests.cpu (100m on search), gated by a 0.9..1.1 tolerance band and clamped to [minReplicas, maxReplicas].",
      activeNodes: ["api", "hpa"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Place & Wait",
      title: "New Pods spread across workers and take traffic after /healthz/ready",
      description: "Stage 4's topologySpreadConstraints (nodeTaintsPolicy: Honor) and readiness probes ensure scaled Pods spread cleanly and only take requests when ready.",
      activeNodes: ["hpa", "dep"],
      activeEdges: ["e3"]
    }
  ]}
/>

Five rules govern every `search-hpa` decision:

1. **Requests define the percentage (`usage ÷ request`):** `search` requests `100m` CPU. If 1 replica uses `150m` (`150%` utilization) against a `70%` target, `ceil(1 * (150 / 70)) = 3` replicas. **Without `resources.requests.cpu`, HPA shows `<unknown>/70%` and cannot scale.**
2. **10% tolerance deadband (`0.9..1.1`):** Before changing replicas, `kube-controller-manager` computes `usageRatio = currentMetric / desiredMetric`. If `usageRatio` sits inside `0.9..1.1` (`63%`–`77%` around a `70%` target), HPA takes **no action**, preventing +/-1 Pod thrashing from normal metric jitter. (The 10% is the cluster-wide `--horizontal-pod-autoscaler-tolerance` default; kind does not change it.)
3. **Multi-metric max selection:** When `spec.metrics[]` declares multiple metrics (for example, CPU plus memory or a custom RPS metric), HPA runs the replica formula **independently for each metric** and picks the **highest (`max`)** `desiredReplicas` so no resource bottleneck is left short.
4. **Scale up fast, scale down slow (sliding stabilization window):** `scaleUp.stabilizationWindowSeconds: 0` adds Pods immediately on spikes. `scaleDown.stabilizationWindowSeconds: 300` is a **sliding window**, not a fixed sleep: every `15s`, HPA keeps the **highest** recommendation seen across the past 300 seconds, scaling in only after load stays low for a full 5 minutes.
5. **HPA adds Pods, not nodes:** Default values set `minReplicas: 2, maxReplicas: 10` (`dev`: `1–3`, `prod`: `3–20` at `60%`). If nodes run out of CPU or `maxSkew: 1` (`nodeTaintsPolicy: Honor`) cannot fit another Pod on the two workers, extra replicas stay `Pending`.

### Production HPA tuning: `behavior.policies`, `ContainerResource`, & KEDA

- **`behavior.scaleUp` / `scaleDown.policies`:** Alongside `stabilizationWindowSeconds`, `behavior` lets you rate-limit scaling steps using multiple `policies` (`type: Percent` or `type: Pods` per `periodSeconds`, choosing the fastest `selectPolicy: Max`, slowest `Min`, or `Disabled` to block automatic scale-in).
- **`type: ContainerResource` vs. `Resource`:** Target `type: ContainerResource` (`containerName: search`) whenever Pods run sidecars (Envoy proxies, log agents), so sidecar CPU doesn't dilute the app's utilization percentage.
- **Initialization & readiness grace periods:** `kube-controller-manager` ignores startup CPU spikes on fresh Pods during `--horizontal-pod-autoscaler-cpu-initialization-period` (default `5m`) while a Pod is not yet Ready, and waits `--horizontal-pod-autoscaler-initial-readiness-delay` (`30s`) before counting newly Ready Pods in scale-down math.
- **Queue-driven autoscaling with KEDA:** CPU utilization lags behind async backlog spikes—for Apollo's `notification` consumer, **KEDA** (`ScaledObject` watching `LLEN notifications:queue` in Redis) can scale replicas directly on queue depth and even scale to zero (`minReplicaCount: 0`) when the queue is empty.

## Hands-on: Inspect `search-hpa` and watch live scale-out

First make sure Stage 7's baseline is restored (`search-hpa` active, `CACHE_ENABLED=true`):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage7/scripts/apply.sh --env dev --skip-build

kubectl describe hpa search-hpa -n apollo-airlines-apps | sed -n '/Metrics:/,$p'   # keep the Events block: it records every rescale
kubectl get hpa search-hpa -n apollo-airlines-apps -o yaml
kubectl get deploy search -n apollo-airlines-apps -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
```

Inspect `.status.conditions` in the `kubectl get hpa ... -o yaml` output whenever scaling behaves unexpectedly. Each condition carries a **reason** that names the cause:
- **`AbleToScale`:** Can the HPA controller read and update the `Deployment` scale subresource? `ReadyForNewScale` (yes), `ScaleDownStabilized` (the scale-down window is holding a higher recent recommendation), `FailedGetScale` (`scaleTargetRef` points at nothing).
- **`ScalingActive`:** Is the metric source healthy? `ValidMetricFound`, or `False` with `FailedGetResourceMetric` when `metrics-server` is down or `resources.requests.cpu` is missing (the message names which).
- **`ScalingLimited`:** Did `minReplicas`, `maxReplicas`, or `behavior` policies clamp the desired count? Reasons: `DesiredWithinRange` (no clamp), `TooManyReplicas` (pinned at max: passengers feel it), `TooFewReplicas`, `ScaleUpLimit`.

The **Events** answer "when and why did it last scale?". A real decision log line from a Stage 7 capacity run:

```text
Normal  SuccessfulRescale  6m17s  horizontal-pod-autoscaler  New size: 3; reason: cpu resource utilization (percentage of request) above target
```

```bash
kubectl get events -n apollo-airlines-apps --sort-by=.lastTimestamp \
  --field-selector involvedObject.kind=HorizontalPodAutoscaler,involvedObject.name=search-hpa
```

[Operate: HPA and VPA, Task 1](../../operate/hpa-and-vpa.md#task-1-read-a-healthy-hpa) walks through a full annotated `kubectl describe hpa` and `kubectl get hpa` columns.

### Debugging `<unknown>` targets and `metrics-server`

If `search-hpa` shows `<unknown>/70%`, check both the Pod `requests.cpu` denominator and `metrics-server`:

```bash
kubectl get apiservice v1beta1.metrics.k8s.io
kubectl describe apiservice v1beta1.metrics.k8s.io
kubectl logs -n kube-system deploy/metrics-server --tail=40
kubectl get deploy metrics-server -n kube-system -o jsonpath='{.spec.template.spec.containers[0].args}{"\n"}'
```

`metrics-server` in `kind` requires `--kubelet-insecure-tls` because kind kubelets present self-signed certificates without node `InternalIP` SANs. Without that flag, metrics-server's scrapes of the kubelets fail with `x509` errors in its logs. It never becomes Ready, so `v1beta1.metrics.k8s.io` reports `Available=False`, `kubectl top` errors out, and the HPA reports `<unknown>`. The other hop, from the API server to metrics-server, is not the problem: the bundled `APIService` already sets `insecureSkipTLSVerify: true`.

[Operate: HPA and VPA, Tasks 3–4](../../operate/hpa-and-vpa.md#task-3-break-and-fix-metrics-server-down) break both causes on purpose and show the exact condition messages.

Now watch live scaling in two terminals:

```bash
# Terminal 2 — watch replicas and worker placement live
watch -n3 "kubectl get hpa search-hpa -n apollo-airlines-apps; kubectl get pods -n apollo-airlines-apps -l app=search -o wide"

# Terminal 1 — generate HTTP load until HPA scales out, then remove load to watch scale-in
bash stages/stage7/scripts/scaling-lab.sh run
```

`scaling-lab.sh` temporarily lowers `search-hpa`'s target to `10%` and its scale-down window to `30s` so a laptop run scales `1 → 3 → 1` within minutes, deploys `search-load` (in-cluster `wget` loops, not k6), waits until ready replicas exceed `minReplicas`, prints where they landed (it does not assert the spread; read the `NODE` column), deletes `search-load`, and restores everything on exit. (If interrupted, run `bash stages/stage7/scripts/scaling-lab.sh cleanup`.)

### Who owns `spec.replicas`

Once `search-hpa` exists, the HPA owns `Deployment/search` `spec.replicas`, alongside whoever applies the chart. At the course pin, `templates/apps/search.yaml` always renders `replicas: {{ $appCfg.replicas }}`. As a result:

| Deploy path | What happens to replicas on deploy |
|---|---|
| `kubectl scale deploy/search` | Undone at the HPA's next 15 s sync. To pin replicas for a benchmark, pause the HPA (the [baseline](./measurement-baseline) deletes it, and `apply.sh` restores it). |
| `helm upgrade` (and `apply.sh`) | Reset to `apps.search.replicas` (dev 1, default 2, prod 3); the HPA raises them again within about 15 s. Change the HPA itself through `values-<env>.yaml` and `apply.sh`, previewing with `helm template ... --show-only templates/autoscaling/search-hpa.yaml \| kubectl diff -f -` (`kubectl edit hpa` is reverted at the next deploy). |
| Argo CD (Stage 5) | Left alone: the Applications set `ignoreDifferences: /spec/replicas` for `search` (see [GitOps and ownership](../delivery/gitops-and-ownership)). |

The usual chart pattern is to omit `replicas` while an HPA is enabled. Post-pin Apollo11 omits `replicas:` on `search` when HPA is enabled (not yet run live; the first upgrade onto that chart removes the field, dropping `search` once to 1 until the HPA rescales it, while Kustomize overlays still set it). Until then, see [Operate: HPA and VPA, Task 8](../../operate/hpa-and-vpa.md#task-8-avoid-the-helm-replicas-reset) for safe ways to deploy during a peak.

<details>
<summary>Under the hood (optional): metrics-server vs. Prometheus</summary>

`metrics-server` powers `kubectl top` and HPA in memory via the lightweight `v1beta1.metrics.k8s.io` `APIService`, whereas Stage 6's Prometheus stores time-series history for Grafana dashboards, SLO burn rates, and alerting.

</details>

<details>
<summary>Under the hood (optional): more than one metric, and metrics other than CPU</summary>

`spec.metrics` is a list. With two entries, the HPA computes a replica count for each and uses the larger one:

```yaml
metrics:
  - type: Resource
    resource: {name: cpu, target: {type: Utilization, averageUtilization: 70}}
  - type: Resource
    resource: {name: memory, target: {type: Utilization, averageUtilization: 80}}
```

CPU and memory come from `metrics.k8s.io` (metrics-server). Other metric types read other APIs, which Apollo does not install:

| Type | Example for search | Served by | Without it |
|---|---|---|---|
| `Pods` | Average requests/s per Pod: `{metric: {name: http_requests_per_second}, target: {type: AverageValue, averageValue: "20"}}` | `custom.metrics.k8s.io`, for example prometheus-adapter mapping `sum(rate(http_requests_total{service="search"}[1m])) by (pod)` | `<unknown>`, `FailedGetPodsMetric` |
| `Object` | A value for one object, such as requests/s on an HTTPRoute | `custom.metrics.k8s.io` | `FailedGetObjectMetric` |
| `External` | A value outside the cluster, such as a queue length | `external.metrics.k8s.io` (adapter or KEDA) | `FailedGetExternalMetric` |

Why this matters for search: once the cache is on, most requests cost little CPU, so a CPU target can lag behind real traffic. Requests per second per Pod tracks load directly. Search already exports `http_requests_total`. The first debugging step for any of these types is `kubectl get --raw /apis/custom.metrics.k8s.io/v1beta1 | jq '.resources[].name'`. The planned Stage 11 KEDA track covers event-driven scaling.

</details>

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "A Deployment requests 100m CPU per Pod, targets 50% CPU utilization, and its single replica is using 150m CPU. What desired replica count does HPA compute?",
      options: [
        "2 replicas",
        "3 replicas (ceil(1 * (150 / 50)) = 3)",
        "5 replicas"
      ],
      answer: 1,
      explanation: "Current utilization is 150m / 100m = 150%, so ceil(1 * 150 / 50) = 3 replicas (subject to maxReplicas)."
    },
    {
      question: "Why does search-hpa report <unknown>/70% if resources.requests.cpu is omitted on the container?",
      options: [
        "metrics-server only tracks nodes with requests.",
        "Resource utilization percentage requires a request denominator (actual CPU / requested CPU).",
        "HPA requires a VPA CRD before reading CPU."
      ],
      answer: 1,
      explanation: "Stage 4's requests.cpu is mandatory for percentage-based CPU autoscaling."
    },
    {
      question: "Why is scaleDown.stabilizationWindowSeconds set to 300 while scaleUp is 0?",
      options: [
        "Traffic spikes need immediate capacity, whereas brief dips shouldn't thrash Pods down and up again.",
        "Kubernetes takes 300 seconds to pull images.",
        "Envoy Gateway caches DNS for 300 seconds."
      ],
      answer: 0,
      explanation: "Asymmetric stabilization adds capacity fast for passengers and removes excess Pods cautiously."
    }
  ]}
/>

**Practise it:** [Operate: HPA and VPA](../../operate/hpa-and-vpa.md) has a safe values-driven HPA change, a second-metric authoring exercise, a capacity worksheet, and HPA/metrics drills.

**Next chapter:** [VPA and capacity planning](./vpa-and-capacity)
