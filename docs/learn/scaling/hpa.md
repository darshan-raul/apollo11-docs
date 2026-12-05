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
  subtitle="cAdvisor -> kubelet /stats/summary -> metrics-server -> metrics.k8s.io -> HPA controller -> Deployment/search."
  viewBox="0 0 820 220"
  nodes={[
    {id: "ms", label: "metrics-server", sublabel: "Scrapes /stats/summary 15s", x: 95, y: 110, width: 165, height: 64, tone: "edge"},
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
      title: "metrics-server polls kubelet /stats/summary into metrics.k8s.io",
      description: "metrics-server reads cAdvisor stats from each node's kubelet Summary API (/stats/summary) into memory—unlike Prometheus, which retains long-term history for humans and alerts.",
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
2. **10% tolerance deadband (`0.9..1.1`):** Before changing replicas, `kube-controller-manager` computes `usageRatio = currentMetric / desiredMetric`. If `usageRatio` sits inside `0.9..1.1` (`63%`–`77%` around a `70%` target), HPA takes **no action**, preventing +/-1 Pod thrashing from normal metric jitter.
3. **Multi-metric max selection:** When `spec.metrics[]` declares multiple metrics (for example, CPU plus memory or a custom RPS metric), HPA runs the replica formula **independently for each metric** and picks the **highest (`max`)** `desiredReplicas` so no resource bottleneck is left short.
4. **Scale up fast, scale down slow (sliding stabilization window):** `scaleUp.stabilizationWindowSeconds: 0` adds Pods immediately on spikes. `scaleDown.stabilizationWindowSeconds: 300` is a **sliding window**, not a fixed sleep: every `15s`, HPA keeps the **highest** recommendation seen across the past 300 seconds, scaling in only after load stays low for a full 5 minutes.
5. **HPA adds Pods, not nodes:** Default values set `minReplicas: 2, maxReplicas: 10` (`dev`: `1–3`, `prod`: `3–20` at `60%`). If nodes run out of CPU or `maxSkew: 1` (`nodeTaintsPolicy: Honor`) cannot fit another Pod on the two workers, extra replicas stay `Pending`.

## Hands-on: Inspect `search-hpa` and watch live scale-out

First make sure Stage 7's baseline is restored (`search-hpa` active, `CACHE_ENABLED=true`):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage7/scripts/apply.sh --env dev --skip-build

kubectl describe hpa search-hpa -n apollo-airlines-apps | sed -n '/Metrics:/,/Events:/p'
kubectl get hpa search-hpa -n apollo-airlines-apps -o yaml
kubectl get deploy search -n apollo-airlines-apps -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
```

Inspect `.status.conditions` in the `kubectl get hpa ... -o yaml` output whenever scaling behaves unexpectedly:
- **`AbleToScale`:** Can the HPA controller fetch the `Deployment` scale subresource?
- **`ScalingActive`:** Is the metric source healthy? (`False` with `FailedGetResourceMetric` when `metrics-server` is down or `resources.requests.cpu` is missing.)
- **`ScalingLimited`:** Did `minReplicas`, `maxReplicas`, or `behavior` policies clamp the desired count?

### Debugging `<unknown>` targets and `metrics-server`

If `search-hpa` shows `<unknown>/70%`, check both the Pod `requests.cpu` denominator and `metrics-server`:

```bash
kubectl get apiservice v1beta1.metrics.k8s.io
kubectl describe apiservice v1beta1.metrics.k8s.io
kubectl logs -n kube-system deploy/metrics-server --tail=40
kubectl get deploy metrics-server -n kube-system -o jsonpath='{.spec.template.spec.containers[0].args}{"\n"}'
```

`metrics-server` in `kind` requires `--kubelet-insecure-tls` because kind kubelets present self-signed certificates without node `InternalIP` SANs. Without that flag, `v1beta1.metrics.k8s.io` fails TLS verification, `kubectl top` errors out, and HPA reports `<unknown>`.

Now watch live scaling in two terminals:

```bash
# Terminal 2 — watch replicas and worker placement live
watch -n3 "kubectl get hpa search-hpa -n apollo-airlines-apps; kubectl get pods -n apollo-airlines-apps -l app=search -o wide"

# Terminal 1 — generate HTTP load until HPA scales out, then remove load to watch scale-in
bash stages/stage7/scripts/scaling-lab.sh run
```

`scaling-lab.sh` temporarily lowers `search-hpa`'s target to `10%` and its scale-down window to `30s` so a laptop run scales `1 → 3 → 1` within minutes, deploys `search-load`, waits for scale-out across both worker nodes, deletes `search-load`, and restores everything on exit. (If interrupted, run `bash stages/stage7/scripts/scaling-lab.sh cleanup`.)

<details>
<summary>Under the hood (optional): metrics-server vs. Prometheus</summary>

`metrics-server` powers `kubectl top` and HPA in memory via the lightweight `v1beta1.metrics.k8s.io` `APIService`, whereas Stage 6's Prometheus stores time-series history for Grafana dashboards, SLO burn rates, and alerting.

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

**Next chapter:** [VPA and capacity planning](./vpa-and-capacity)
