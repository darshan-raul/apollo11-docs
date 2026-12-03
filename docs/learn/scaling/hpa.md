---
title: "Horizontal Pod Autoscaling"
description: "Watch search-hpa scale across worker nodes under load, understand the replica formula, and see why HPA needs requests and probes."
---

# Horizontal Pod Autoscaling

*Stage 7 · Orbital Maneuvering*

Even with Redis caching in front, `search` still parses HTTP, runs TLS/JSON serialization, records metrics, and exports traces. A fare sale can push CPU past one Pod's capacity, while overnight traffic barely needs one replica.

Kubernetes solves that with **`HorizontalPodAutoscaler` (`search-hpa`)**: a control loop that polls CPU usage from `metrics-server` every `15s` and adjusts `Deployment/search`'s replica count automatically.

## Hands-on: Inspect `search-hpa` and watch live scale-out

First make sure Stage 7's baseline is restored (`search-hpa` active, `CACHE_ENABLED=true`):

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage7/scripts/apply.sh --env dev --skip-build

kubectl describe hpa search-hpa -n apollo-airlines-apps | sed -n '/Metrics:/,/Events:/p'
kubectl get deploy search -n apollo-airlines-apps -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
```

Now watch live scaling in two terminals:

```bash
# Terminal 2 — watch replicas and worker placement live
watch -n3 "kubectl get hpa search-hpa -n apollo-airlines-apps; kubectl get pods -n apollo-airlines-apps -l app=search -o wide"

# Terminal 1 — generate HTTP load until HPA scales out, then remove load to watch scale-in
bash stages/stage7/scripts/scaling-lab.sh run
```

`scaling-lab.sh` temporarily lowers `search-hpa`'s target to `10%` and its scale-down window to `30s` so a laptop run scales `1 → 3 → 1` within minutes, deploys `search-load`, waits for scale-out across both worker nodes, deletes `search-load`, and restores everything on exit. (If interrupted, run `bash stages/stage7/scripts/scaling-lab.sh cleanup`.)

## Mental model: The HPA formula and asymmetric behavior

<FlowStepper
  title="HPA Control Loop (Every 15 Seconds)"
  subtitle="kubelet cAdvisor -> metrics-server -> kube-apiserver metrics.k8s.io -> HPA controller -> Deployment/search."
  viewBox="0 0 820 220"
  nodes={[
    {id: "ms", label: "metrics-server", sublabel: "Scrapes kubelets every 15s", x: 95, y: 110, width: 165, height: 64, tone: "edge"},
    {id: "api", label: "metrics.k8s.io", sublabel: "Aggregated API (no etcd)", x: 295, y: 110, width: 170, height: 64, tone: "control"},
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
      title: "metrics-server serves live Pod CPU via metrics.k8s.io",
      description: "metrics-server polls each node's kubelet cAdvisor endpoint in memory—different from Prometheus, which stores long-term history for humans and alerts.",
      activeNodes: ["ms", "api"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Compute",
      title: "desired = ceil(currentReplicas * (currentMetric / desiredMetric))",
      description: "CPU utilization is actual CPU divided by resources.requests.cpu (100m on search), clamped to [minReplicas, maxReplicas].",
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

Three Stage 4/Stage 7 rules govern every scale event:

1. **Requests define the percentage (`usage ÷ request`):** `search` requests `100m` CPU. If 1 replica uses `150m` (`150%` utilization) against a `70%` target, `ceil(1 * (150 / 70)) = 3` replicas. **Without `resources.requests.cpu`, HPA shows `<unknown>/70%` and cannot scale.**
2. **Scale up fast, scale down slow:** `search-hpa` sets `scaleUp.stabilizationWindowSeconds: 0` so spikes add Pods immediately, and `scaleDown.stabilizationWindowSeconds: 300` so quiet dips wait 5 minutes before terminating Pods instead of thrashing.
3. **HPA adds Pods, not nodes:** Default values set `minReplicas: 2, maxReplicas: 10` (`dev`: `1–3`, `prod`: `3–20` at `60%`). If nodes run out of CPU or `maxSkew: 1` (`nodeTaintsPolicy: Honor`) cannot fit another Pod on the two workers, extra replicas stay `Pending`.

<details>
<summary>Under the hood (optional): metrics-server vs. Prometheus, tolerance deadband, and trailing stabilization windows</summary>

1. **10% tolerance deadband:** `kube-controller-manager` ignores small fluctuations when `|actualRatio - 1.0| <= 0.1` (`63%`–`77%` around a `70%` target), preventing constant +/-1 replica churn.
2. **How `stabilizationWindowSeconds: 300` works:** It is a sliding window, not a fixed sleep timer: every 15s during scale-down, the HPA computes desired replicas and picks the **highest** recommendation seen in the last 300 seconds, only scaling down once load stays low for a full 5 minutes.
3. **Why two metric systems:** `metrics-server` powers `kubectl top` and HPA in memory via the lightweight `v1beta1.metrics.k8s.io` `APIService`, whereas Stage 6's Prometheus stores time-series history for Grafana dashboards, SLO burn rates, and alerting.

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
