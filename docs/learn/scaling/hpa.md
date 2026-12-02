---
title: "Horizontal Pod Autoscaling"
description: "The HPA feedback loop, the replica formula, why requests define utilisation, and stabilisation."
---

# Horizontal Pod Autoscaling

*Stage 7 · Orbital Maneuvering*

:::info[What you will learn]
- How the `kube-controller-manager` HPA control loop collects CPU metrics via `metrics-server` (`metrics.k8s.io/v1beta1`) and updates `Deployment.spec.replicas`.
- How to compute `desiredReplicas` from the HPA formula, the 10% deadband tolerance, and why `actual CPU / requested CPU` makes `resources.requests.cpu` mandatory.
- How `behavior.scaleUp` and `behavior.scaleDown.stabilizationWindowSeconds` actually work (a trailing sliding-window maximum, not a fixed sleep).
- How to observe real scale-out and scale-in on Apollo Airlines `search` and diagnose `<unknown>` targets or `Pending` scaled Pods.
:::

## Why manual kubectl scale fails under search traffic spikes

Even with Redis caching enabled, `search` still performs TLS/HTTP parsing, JSON serialization, OpenTelemetry tracing, and Prometheus metric updates on every request. During a fare sale, traffic to `search` can surge 5×–10× in seconds and then drop back to baseline an hour later.

Manually running `kubectl scale deployment/search --replicas=6` fails in both directions: humans react too slowly during spikes (causing latency breaches and dropped requests) and forget to scale back down afterward (wasting cluster CPU and memory). Kubernetes solves this with the **HorizontalPodAutoscaler (HPA)**, a closed-loop controller that continuously reconciles `Deployment.spec.replicas` against observed load.

## How kube-controller-manager, metrics-server, and requests.cpu compute desiredReplicas

The HPA controller runs inside `kube-controller-manager` and executes a reconciliation loop every **15 seconds** by default (`--horizontal-pod-autoscaler-sync-period`).

<FlowStepper
  title="HPA Autoscaling Control Loop (15-Second Tick)"
  subtitle="Trace how cAdvisor CPU samples move through metrics-server and the HPA controller to scale search replicas."
  viewBox="0 0 900 320"
  zones={[
    {id: "met", label: "Metrics Pipeline (Every 15s)", x: 16, y: 20, width: 420, height: 280, tone: "edge"},
    {id: "ctl", label: "Control & Workload Reconciliation", x: 462, y: 20, width: 420, height: 280, tone: "control"}
  ]}
  nodes={[
    {id: "cad", label: "kubelet / cAdvisor", sublabel: "Per-container CPU", x: 34, y: 66, width: 176, height: 56, tone: "workload"},
    {id: "ms", label: "metrics-server", sublabel: "kube-system (:443)", x: 34, y: 204, width: 176, height: 56, tone: "edge"},
    {id: "api", label: "kube-apiserver", sublabel: "metrics.k8s.io/v1beta1", x: 248, y: 135, width: 170, height: 58, tone: "control"},
    {id: "hpa", label: "HPA Controller", sublabel: "ceil(cur * metric/70%)", x: 484, y: 66, width: 184, height: 56, tone: "control"},
    {id: "dep", label: "Deployment/search", sublabel: "PATCH /scale replicas", x: 484, y: 204, width: 184, height: 56, tone: "workload"},
    {id: "pods", label: "ReplicaSet + Pods", sublabel: "Ready + Spread across nodes", x: 702, y: 135, width: 162, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "cad", to: "ms", label: "Scrape 15s"},
    {id: "e2", from: "ms", to: "api", label: "Aggregated API"},
    {id: "e3", from: "api", to: "hpa", label: "Poll every 15s"},
    {id: "e4", from: "hpa", to: "dep", label: "Scale / stabilize"},
    {id: "e5", from: "dep", to: "pods", label: "Create / remove"}
  ]}
  steps={[
    {
      badge: "Step 1 · Collect",
      title: "metrics-server scrapes cAdvisor CPU every 15 seconds",
      description: "Each worker kubelet exposes cAdvisor container CPU usage; metrics-server aggregates those samples in memory.",
      activeNodes: ["cad", "ms"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Aggregate",
      title: "metrics.k8s.io/v1beta1 APIService exposes live metrics",
      description: "metrics-server registers an aggregated APIService on kube-apiserver (never stored in etcd) that serves kubectl top and HPA queries.",
      activeNodes: ["ms", "api"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Compute Ratio",
      title: "HPA compares actual CPU against Pod requests.cpu (70%)",
      description: "HPA polls metrics.k8s.io, checks the ±10% tolerance deadband, computes ceil(current * ratio), and clamps within [minReplicas, maxReplicas].",
      activeNodes: ["api", "hpa"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Patch & Stabilize",
      title: "HPA patches Deployment/search (guarded by scaleDown window)",
      description: "Scale-up reacts quickly via selectPolicy: Max, while scale-down evaluates the trailing 300s stabilizationWindowSeconds to prevent thrashing.",
      activeNodes: ["hpa", "dep"],
      activeEdges: ["e4"]
    },
    {
      badge: "Step 5 · Capacity Live",
      title: "New search Pods schedule across workers and pass /readyz",
      description: "ReplicaSet creates Pods honoring allocatable CPU and topologySpreadConstraints; Envoy sends traffic once readiness succeeds.",
      activeNodes: ["dep", "pods"],
      activeEdges: ["e5"]
    }
  ]}
/>

Notice the separation between **control path** and **data path**:
1. **Control path (metrics & replica reconciliation):**
   - Each node's **kubelet** exposes container CPU/memory usage via cAdvisor.
   - **`metrics-server`** (`registry.k8s.io/metrics-server/metrics-server:v0.8.1`, rendered by `templates/autoscaling/metrics-server-install.yaml` from `bundles/metrics-server-install.yaml` with `--kubelet-insecure-tls` and `--metric-resolution=15s`) scrapes kubelets and registers an **`APIService` (`v1beta1.metrics.k8s.io`)** via API aggregation—not a CRD stored in `etcd`. You can verify that registration directly with `kubectl get apiservice v1beta1.metrics.k8s.io`.
   - The **HPA controller** inside `kube-controller-manager` polls `metrics.k8s.io/v1beta1` for all `Ready` Pods matching `Deployment/search`'s selector, computes `desiredReplicas`, applies `behavior` policies and `[minReplicas, maxReplicas]` bounds, and patches `Deployment/search` via the `/scale` subresource.
   - The **Deployment** and **ReplicaSet** controllers create or terminate Pods, and `kube-scheduler` places new Pods onto eligible worker nodes.
2. **Data path (client traffic):** Envoy Gateway routes requests to `Service/search` (`EndpointSlice` endpoints) only **after** a newly scheduled `search` Pod passes `/healthz/startup` and `/healthz/ready`. Scaling `Deployment.spec.replicas` does not immediately add data-plane capacity until readiness succeeds.

### The scaling formula and 10% tolerance deadband

On each 15-second tick, the HPA computes:

```text
desiredReplicas = ceil( currentReplicas × (currentMetricValue ÷ targetMetricValue) )
```

Before acting, the controller checks the ratio `currentMetricValue / targetMetricValue` against a built-in **tolerance deadband** (default `0.1`, i.e., `±10%`):
- If `0.9 ≤ ratio ≤ 1.1` (for example, `64%` to `76%` against a `70%` target), the HPA **does nothing** to avoid constant churn from minor metric noise.
- Otherwise, it computes `desiredReplicas`, clamps it to `[minReplicas, maxReplicas]`, and filters it through `spec.behavior`.

**Worked example:** `search` has `2` replicas, target is `70%`, and average CPU utilization hits `140%`:

```text
ratio           = 140 / 70 = 2.0  (outside [0.9, 1.1])
desiredReplicas = ceil(2 × 2.0) = 4
```

### Why CPU utilization is relative to `resources.requests.cpu`

HPA CPU utilization is **not** a percentage of node CPU or container `limits.cpu`. It is strictly:

```text
utilization % = (actual Pod CPU usage ÷ Pod requested CPU) × 100
```

In `stages/stage7/helm/apollo11/values.yaml`, `search` uses the `default` tier (`cpu: 100m`, `memory: 128Mi`). Look at how changing only the CPU request alters HPA behavior for the exact same `80m` of actual load against a `70%` target:

| Actual CPU | `requests.cpu` | Computed utilization | HPA reaction (target `70%`) |
|---|---|---|---|
| `80m` | `100m` (Apollo default) | `80%` (`ratio = 1.14`) | Scales **up** (`ceil(2 × 1.14) = 3`) |
| `80m` | `500m` (oversized) | `16%` (`ratio = 0.23`) | Scales **down** toward `minReplicas` |
| `80m` | `50m` (undersized) | `160%` (`ratio = 2.29`) | Scales **up** aggressively (`ceil(2 × 2.29) = 5`) |
| `80m` | *(omitted)* | `<unknown>` | **Blind:** division undefined; `ScalingActive=False`, no scaling occurs |

If *any* container inside a multi-container Pod (including a sidecar) omits `resources.requests.cpu`, the HPA cannot compute Pod CPU utilization and stops scaling that Deployment.

### Stabilization windows: sliding-window max, not a fixed sleep

Traffic rarely falls in a clean step function. If the HPA scaled down on the very first 15-second tick where CPU dipped below `70%`, it would terminate Pods only to recreate them 30 seconds later (**flapping**), paying cold-start latency and dropping connections on every cycle.

Apollo11 configures asymmetric `behavior` in `search-hpa.yaml`: **scale up fast, scale down slowly**.

<TimelineViz
  title="HPA scaleDown Stabilization Window (300s Max-Recommendation Memory)"
  subtitle="To prevent replica flapping between spikes, HPA tracks raw recommendations over a trailing 300s window and takes the MAX — only scaling down once older peaks expire, subject to <=50% per 60s rate limits."
  stages={[
    {
      id: "hpa-t0",
      time: "t = 0s",
      title: "Peak recommendation rec = 6",
      badge: "Desired = 6",
      tone: "warn",
      description: "Trailing 300s window starts at [6]. Desired replicas holds at 6.",
      metrics: [
        {label: "Stabilized Desired", value: "6 replicas", percent: 100, tone: "warn"},
      ],
    },
    {
      id: "hpa-t60",
      time: "t = 60s",
      title: "Traffic eases slightly -> raw rec = 4",
      badge: "Desired stays 6",
      tone: "control",
      description: "Window is [6, 4]. scaleDown picks MAX in trailing 300s -> holds 6 replicas safely.",
      metrics: [
        {label: "Raw vs Stabilized", value: "raw 4 -> held 6", percent: 100, tone: "control"},
      ],
    },
    {
      id: "hpa-t120",
      time: "t = 120s..285s",
      title: "Traffic idle -> raw rec drops to 2",
      badge: "No scale-in yet",
      tone: "control",
      description: "Window is [6, 4, 2, 2, 2]. Because t=0s (rec=6) is still inside 300s, desired remains 6 until t=300s.",
      metrics: [
        {label: "Stabilized Desired", value: "6 (waiting for 300s expiry)", percent: 100, tone: "control"},
      ],
    },
    {
      id: "hpa-t315",
      time: "t = 315s",
      title: "rec = 6 expires -> window is [4, 2, 2, 2]",
      badge: "Drops 6 -> 4",
      tone: "workload",
      description: "Max in trailing 300s drops to 4, so HPA safely scales down from 6 to 4 (within <=50% per 60s rate cap).",
      metrics: [
        {label: "Stabilized Desired", value: "4 replicas", percent: 67, tone: "workload"},
      ],
    },
  ]}
/>

:::warning[Stabilization is a sliding window, not a sleep timer]
`scaleDown.stabilizationWindowSeconds: 300` does **not** mean "sleep 300 seconds and then jump straight to `minReplicas`." On every 15-second tick, the HPA records its raw recommendation and chooses the **highest** recommendation observed within the trailing 300 seconds. As older peaks expire out of the window, the stabilized target steps down smoothly—and is then further capped by the rate-limit policy (`at most 50% of current replicas per 60s`).
:::

## Inside search-hpa.yaml and search's scheduling constraints

### Schema discovery and Author-Before-Bootstrap (`learner-work/stage7/`)

Before inspecting the Helm template, discover the `autoscaling/v2` HPA schema from the API server and compare what `kubectl autoscale --dry-run=client` generates against declarative YAML:

```bash
kubectl api-resources | grep horizontalpodautoscalers
kubectl explain hpa.spec --api-version=autoscaling/v2
kubectl explain hpa.spec.behavior.scaleDown --api-version=autoscaling/v2

# Imperative scaffolding omits spec.behavior — which is why Apollo11 uses declarative YAML
kubectl autoscale deployment search -n apollo-airlines-apps \
  --cpu-percent=70 --min=2 --max=10 --dry-run=client -o yaml
```

To practice authoring the full `autoscaling/v2` contract before deploying Stage 7, copy `learner-work/stage7/starter/search-hpa.yaml` to `learner-work/stage7/work/search-hpa.yaml`, fill in `spec.scaleTargetRef`, `spec.metrics`, and `spec.behavior`, and validate offline against `learner-work/stage7/solution/search-hpa.yaml` with:

```bash
bash learner-work/stage7/check.sh
```

Below is the real Helm template from `stages/stage7/helm/apollo11/templates/autoscaling/search-hpa.yaml`:

```yaml
# Source: stages/stage7/helm/apollo11/templates/autoscaling/search-hpa.yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: search-hpa
  namespace: {{ .Values.namespaces.apps }}        # apollo-airlines-apps
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: search
  minReplicas: {{ .Values.autoscaling.search.minReplicas }} # dev: 1 | default/staging: 2 | prod: 3
  maxReplicas: {{ .Values.autoscaling.search.maxReplicas }} # dev: 3 | default/staging: 10 | prod: 20
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ .Values.autoscaling.search.targetCPU }} # dev/staging: 70 | prod: 60
  behavior:
    scaleDown:
      stabilizationWindowSeconds: 300             # Use highest recommendation in trailing 5 min
      policies:
        - type: Percent
          value: 50                               # Remove at most 50% of current replicas per 60s
          periodSeconds: 60
    scaleUp:
      stabilizationWindowSeconds: 0               # React immediately to CPU spikes (no smoothing)
      policies:
        - type: Percent
          value: 100                              # Double replicas every 30s...
          periodSeconds: 30
        - type: Pods
          value: 4                                # ...or add up to 4 Pods every 30s
          periodSeconds: 30
      selectPolicy: Max                           # Pick whichever policy allows MORE Pods (fast scale-up)
```

### Environment overrides across Apollo11

| Setting | `values-dev.yaml` | `values.yaml` / `values-staging.yaml` | `values-prod.yaml` |
|---|---|---|---|
| `minReplicas` | `1` | `2` | `3` |
| `maxReplicas` | `3` | `10` | `20` |
| `targetCPU` | `70%` | `70%` | `60%` (more headroom for burst absorption) |
| `search` `requests.cpu` | `100m` | `100m` | `100m` |

### What HPA does NOT do

| What HPA does | What HPA does NOT do |
|---|---|
| Polls `metrics.k8s.io/v1beta1` every `15s` and patches `Deployment/search` `/scale` | Does **not** scrape kubelets or store metrics itself (requires `metrics-server` and `APIService v1beta1.metrics.k8s.io`) |
| Adjusts `spec.replicas` within `[minReplicas, maxReplicas]` | Does **not** add worker node CPU/RAM or override `topologySpreadConstraints` (`DoNotSchedule`) / `ResourceQuota` (`Pending` Pods stay `Pending`) |
| Scales Pod count horizontally | Does **not** resize Pod `resources.requests` or `limits` (that is VPA's domain) |
| Divides actual Pod CPU by summed container `resources.requests.cpu` | Cannot compute utilization if **any** container (including a sidecar) omits `resources.requests.cpu` (`<unknown>`) |
| Adds `search` replicas when `search` CPU rises | Does **not** fix downstream `flight` or `flight-db` saturation on uncached queries |
| Smooths sustained surges via `behavior` policies | Does **not** react to sub-second micro-bursts faster than `15s` metrics resolution + `15s` HPA sync + Pod `startupProbe`/`readinessProbe` |

## Observing live scale-out, topology spread, and metrics-server failure

<LabCard
  title="Author HPA Offline & Run Reversible Scale-Out / Scale-In Lab"
  badge="STAGE 7 LAB"
  directory="Apollo11"
  command="bash learner-work/stage7/check.sh && bash stages/stage7/scripts/scaling-lab.sh --context kind-apollo11 run"
  environment="kind-apollo11 (2 worker nodes + metrics-server)"
  duration="15–20 min"
  verify="search scales 1 -> 3 under load and returns to 1 after stabilization window with clean teardown."
  walkthroughTo="/docs/stage-7"
  walkthroughLabel="Open Stage 7 walkthrough →"
/>

### 1. Inspect the active HPA and `metrics-server`

<TerminalOutput
  title="Inspect search Pod CPU and HPA status"
  command={`kubectl --context kind-apollo11 top pods -n apollo-airlines-apps -l app=search
kubectl --context kind-apollo11 get hpa search-hpa -n apollo-airlines-apps`}
  output={`NAME                      CPU(cores)   MEMORY(bytes)
search-6c8f9d7b4f-k2m9p   2m           19Mi

NAME         REFERENCE           TARGETS       MINPODS   MAXPODS   REPLICAS   AGE
search-hpa   Deployment/search   cpu: 2%/70%   1         3         1          14m`}
/>

```text
Metrics:                                               ( current / target )
  resource cpu on pods  (as a percentage of request):  2% (2m) / 70%
Min replicas:                                          1
Max replicas:                                          3
Deployment pods:                                       1 current / 1 desired
Conditions:
  Type            Status  Reason              Message
  ----            ------  ------              -------
  AbleToScale     True    ReadyForNewScale    recommended size matches current size
  ScalingActive   True    ValidMetricFound    the HPA was able to successfully calculate a replica count from cpu resource utilization (percentage of request)
  ScalingLimited  True    TooFewReplicas      the desired replica count is less than the minimum replica count
```

### 2. Trigger observable scale-out and scale-in

Apollo11 provides a reversible lab script (`stages/stage7/scripts/scaling-lab.sh`) that checks for `>= 2` nodes labeled `node-role=worker`, temporarily lowers `targetCPU` to `10%`, `scaleDown.stabilizationWindowSeconds` to `30s`, and `scaleDown.policies[0].periodSeconds` from `60` to `15` (saving original values in annotations), deploys a 4-replica in-cluster `search-load` HTTP generator, observes scale-out and scale-in, and restores the chart policy automatically via `trap`:

```bash
bash stages/stage7/scripts/scaling-lab.sh --context kind-apollo11 run
```

Expected progression:

```text
==> Temporarily tuning the HPA for a short local demonstration
Production values: CPU target=70%, scale-down window=300s
Lab values:        CPU target=10%, scale-down window=30s

==> Starting bounded in-cluster HTTP load
deployment "search-load" successfully rolled out

==> Watching for HPA scale-out
    0s  ready replicas=1  search-hpa   Deployment/search   cpu: 2%/10%    1   3   1   15m
   20s  ready replicas=1  search-hpa   Deployment/search   cpu: 38%/10%   1   3   3   16m
   30s  ready replicas=3  search-hpa   Deployment/search   cpu: 18%/10%   1   3   3   16m

==> Stopping load and watching scale-in to minReplicas=1
    0s  ready replicas=3  search-hpa   Deployment/search   cpu: 14%/10%   1   3   3   16m
   40s  ready replicas=3  search-hpa   Deployment/search   cpu: 2%/10%    1   3   2   17m
   70s  ready replicas=1  search-hpa   Deployment/search   cpu: 2%/10%    1   3   1   17m

==> Cleaning up the load generator and restoring cluster settings
Lab state removed. The chart-defined HPA policy is restored.
```

### 3. Break: blind the HPA by stopping `metrics-server`

Simulate a missing or broken `metrics-server` to observe the exact `APIService` and HPA failure signatures, registering an `EXIT` trap first so an interrupted terminal still restores `metrics-server`:

```bash
trap 'kube scale deployment/metrics-server -n kube-system --replicas=1' EXIT
kube scale deployment/metrics-server -n kube-system --replicas=0
sleep 20
kube get apiservice v1beta1.metrics.k8s.io
kube get hpa search-hpa -n apollo-airlines-apps
kube describe hpa search-hpa -n apollo-airlines-apps | grep -A 6 'Conditions:'
```

Expected output:

```text
NAME                     SERVICE                      AVAILABLE                      AGE
v1beta1.metrics.k8s.io   kube-system/metrics-server   False (MissingEndpoints)       20m

NAME         REFERENCE           TARGETS             MINPODS   MAXPODS   REPLICAS   AGE
search-hpa   Deployment/search   cpu: <unknown>/70%  1         3         1          19m
```

```text
Conditions:
  Type           Status  Reason                   Message
  ----           ------  ------                   -------
  AbleToScale    True    SucceededGetScale        the HPA controller was able to get the target's current scale
  ScalingActive  False   FailedGetResourceMetric  the HPA was unable to compute the replica count: failed to get cpu utilization: unable to get metrics for resource cpu: unable to fetch metrics from resource metrics API: the server is currently unable to handle the request (get pods.metrics.k8s.io)
```

Notice that `AbleToScale` is still `True` (HPA can read `Deployment/search`), while `APIService v1beta1.metrics.k8s.io` flips to `False (MissingEndpoints)` and `ScalingActive` flips to `False` with `FailedGetResourceMetric`—the exact diagnostic distinction between an RBAC/target problem and an aggregated metrics-API outage.

### 4. Recover: restore `metrics-server` and prove `ScalingActive=True`

```bash
kube scale deployment/metrics-server -n kube-system --replicas=1
kube rollout status deployment/metrics-server -n kube-system --timeout=120s
trap - EXIT
sleep 20
kube get apiservice v1beta1.metrics.k8s.io
kube get hpa search-hpa -n apollo-airlines-apps
```

Expected output:

```text
NAME                     SERVICE                      AVAILABLE   AGE
v1beta1.metrics.k8s.io   kube-system/metrics-server   True        22m

NAME         REFERENCE           TARGETS       MINPODS   MAXPODS   REPLICAS   AGE
search-hpa   Deployment/search   cpu: 2%/70%   1         3         1          21m
```

## Diagnosing `<unknown>` targets, `Pending` replicas, and thrashing

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `TARGETS` shows `<unknown>/70%` and `FailedGetResourceMetric` | `metrics-server` is missing, crashing, or failing TLS verification against `kind` kubelets | `kubectl -n kube-system logs -l k8s-app=metrics-server` | Ensure `metrics-server` is running with `--kubelet-insecure-tls` on `kind` |
| `TARGETS` shows `<unknown>/70%` and `FailedComputeMetricsReplicas` | One or more containers in `Deployment/search` omit `resources.requests.cpu` | `kubectl -n apollo-airlines-apps get deploy search -o jsonpath='{.spec.template.spec.containers[*].resources}'` | Define `resources.requests.cpu` on every container in the Pod spec |
| HPA raises `DESIRED` replicas, but Pods stay `Pending` | Worker nodes lack allocatable CPU, or `topologySpreadConstraints` (`DoNotSchedule`) cannot be satisfied | `kubectl -n apollo-airlines-apps describe pod -l app=search \| grep -A 5 Events:` | Add worker capacity or verify `>= 2` workers exist for hostname spread |
| Cached `search` never scales out during `k6/capacity.js` | Efficient Redis hits keep CPU below `70%` of `100m` even at 200 req/s | `kubectl -n apollo-airlines-apps top pods -l app=search` | This is a valid finding, not a broken HPA; report actual CPU vs. target |
| Pods thrash up and down every minute | `scaleDown.stabilizationWindowSeconds` set too low (e.g., `0`) for bursty traffic | `kubectl -n apollo-airlines-apps get hpa search-hpa -o yaml` | Restore `stabilizationWindowSeconds: 300` and rate-limit `scaleDown.policies` |

## HPA assumptions that break autoscaling

- **"HPA CPU percentage is a percentage of the node's CPU."** False. It is `actual Pod CPU ÷ Pod resources.requests.cpu`. Oversizing requests makes the HPA think the Pod is idle and scale down prematurely.
- **"`<unknown>` means the workload is idle and safe to ignore."** False. `<unknown>` means a required input (`metrics-server` data or `requests.cpu`) is missing, so autoscaling is completely disabled.
- **"`stabilizationWindowSeconds: 300` sleeps for 5 minutes before scaling down."** False. It continuously evaluates the maximum recommended replica count over the trailing 300-second window.
- **"HPA scales faster if I lower `minReplicas`."** Lowering `minReplicas` reduces baseline capacity and increases the chance of saturation during the 30–60 seconds it takes metrics to propagate and new Pods to pass readiness probes.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Horizontal Pod Autoscaling"
  questions={[
    {
      question: "A developer adds a sidecar container to Deployment/search without setting resources.requests.cpu on the sidecar. What happens to search-hpa?",
      options: [
        "HPA ignores the sidecar and scales using the main container only.",
        "search-hpa flips to TARGETS: cpu: <unknown>/70% and ScalingActive=False (FailedComputeMetricsReplicas).",
        "metrics-server assigns 100m default automatically."
      ],
      answer: 1,
      explanation: "HPA sums actual CPU across all containers and divides by the sum of all container requests—one missing request blinds the HPA."
    },
    {
      question: "Traffic drops to zero at t = 0s after peaking at 6 replicas. Why are there still 6 replicas of search at t = 180s?",
      options: [
        "HPA only checks metrics every 5 minutes.",
        "scaleDown.stabilizationWindowSeconds is 300, so the 6-replica recommendation remains the highest recommendation inside the trailing 300s window.",
        "metrics-server caches old CPU spikes."
      ],
      answer: 1,
      explanation: "The stabilization window tracks the maximum recommended replica count over the trailing 300 seconds to prevent thrashing."
    },
    {
      question: "Why does scaling-lab.sh require at least 2 worker nodes labeled node-role=worker?",
      options: [
        "metrics-server refuses to run on 1 worker.",
        "search uses topologySpreadConstraints with maxSkew: 1, whenUnsatisfiable: DoNotSchedule, and nodeTaintsPolicy: Honor.",
        "HPA requires 1 node per replica."
      ],
      answer: 1,
      explanation: "With maxSkew: 1 and DoNotSchedule, spreading beyond 1 replica requires at least 2 eligible worker nodes."
    }
  ]}
/>

## Where this leads

The HPA scales *how many* Pods run, but every calculation depends on `resources.requests.cpu` being accurate. Next, [VPA and capacity planning](./vpa-and-capacity.md) shows how the Vertical Pod Autoscaler recommends right-sized requests in `Off` mode without fighting the HPA, and why real node capacity bounds both controllers.

### Further reading

- [Kubernetes Docs: Horizontal Pod Autoscaling](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/)
- [Kubernetes Docs: HPA Algorithm Details](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/#algorithm-details)
- [Stage 7 HPA Manifest (`stages/stage7/helm/apollo11/templates/autoscaling/search-hpa.yaml`)](https://github.com/darshan-raul/Apollo11)
