---
title: "VPA and capacity planning"
description: "VPA recommendation mode, the HPA/VPA conflict, and why capacity limits both."
---

# VPA and capacity planning

*Stage 7 · Orbital Maneuvering*

:::info[What you will learn]
- How the Vertical Pod Autoscaler (VPA) recommender computes `lowerBound`, `target`, `uncappedTarget`, and `upperBound` from observed container usage.
- Why Apollo11 configures `spec.updatePolicy.updateMode: "Off"` and omits the VPA admission webhook.
- The exact feedback-loop oscillation that occurs when HPA on CPU and VPA `Auto` on CPU target the same Deployment.
- Why autoscalers cannot invent hardware, how capacity boundaries surface as `Pending` Pods, and how to run the Stage 7 staging VPA exercise.
:::

## Why guessing requests.cpu breaks both QoS and HPA

In [Horizontal Pod Autoscaling](./hpa.md), you saw that every HPA decision depends on `resources.requests.cpu`:

```text
utilization % = (actual Pod CPU ÷ Pod resources.requests.cpu) × 100
```

That creates a sizing dilemma. If you guess `requests.cpu` too high (for example, `500m` when `search` uses `40m`), the scheduler wastes node capacity and `search-hpa` calculates `8%` utilization, refusing to scale out under load. If you guess too low (for example, `20m` with Guaranteed QoS `limits.cpu == requests.cpu`), the Linux CFS bandwidth controller throttles `search` under normal traffic and `search-hpa` scales out prematurely.

You need data-driven right-sizing for each Pod's CPU and memory requests—without introducing a second controller that fights the HPA or unexpectedly evicts live Pods.

## How vpa-recommender computes bounds without mutating search

Upstream Kubernetes VPA (`kubernetes/autoscaler`, bundled at `v1.7.0` in `stages/stage7/helm/apollo11/templates/autoscaling/vpa-install.yaml`) consists of three components:

1. **`vpa-recommender`:** Watches Pod metrics (via `metrics-server` and OOM events), builds exponentially decaying histograms of CPU and memory usage, and writes recommendations to `VerticalPodAutoscaler.status.recommendation`.
2. **`vpa-updater`:** Inspects running Pods against recommendations and evicts Pods whose requests drift outside `[lowerBound, upperBound]`—**only** when `updateMode` is `Auto` or `Recreate` (it is a no-op for `Off`).
3. **`vpa-admission-controller`:** A mutating webhook that rewrites Pod `resources.requests` on creation. Apollo11 **intentionally omits** this webhook because `search-vpa` runs in `Off` mode; omitting an unused mutating webhook removes TLS certificate maintenance and a cluster-wide Pod-creation failure mode.

<FlowStepper
  title="Safe VPA Loop: updateMode: Off Feeds Helm Right-Sizing and HPA"
  subtitle="Using VPA in recommendation-only mode gives accurate per-Pod requests.cpu so HPA's percentage utilization denominator stops lying."
  viewBox="0 0 780 220"
  nodes={[
    {id: "pods", label: "search Pods", sublabel: "Actual CPU & RAM -> metrics-server", x: 95, y: 110, width: 155, height: 64, tone: "workload"},
    {id: "rec", label: "vpa-recommender", sublabel: "kube-system (updateMode: Off)", x: 300, y: 110, width: 170, height: 64, tone: "control"},
    {id: "helm", label: "Helm values.yaml", sublabel: "Operator reviews bounds -> upgrade", x: 515, y: 110, width: 170, height: 64, tone: "data"},
    {id: "hpa", label: "HPA/search-hpa", sublabel: "Accurate CPU% denominator", x: 695, y: 110, width: 135, height: 64, tone: "edge"},
  ]}
  edges={[
    {id: "e1", from: "pods", to: "rec", label: "Live usage", tone: "workload"},
    {id: "e2", from: "rec", to: "helm", label: "VPA/search-vpa bounds", tone: "control"},
    {id: "e3", from: "helm", to: "hpa", label: "Accurate requests.cpu", tone: "data"},
  ]}
  steps={[
    {
      title: "1. metrics-server collects real CPU and memory from search Pods",
      badge: "Telemetry input",
      description: "Live usage shows whether search Pods are starving on CPU or over-requesting idle memory.",
      activeNodes: ["pods"],
      activeEdges: ["e1"],
    },
    {
      title: "2. vpa-recommender computes bounds without evicting Pods (Off mode)",
      badge: "updateMode: Off",
      description: "VPA/search-vpa writes target, lowerBound, and upperBound into status.recommendation with zero disruptive Pod restarts.",
      activeNodes: ["pods", "rec"],
      activeEdges: ["e1"],
    },
    {
      title: "3. Operator updates Helm values.yaml and runs helm upgrade",
      badge: "GitOps right-sizing",
      description: "Operator adjusts tiers.default.cpu / memory in Git, keeping declared requests synchronized cleanly in version control.",
      activeNodes: ["rec", "helm"],
      activeEdges: ["e2"],
    },
    {
      title: "4. Deployment/search runs accurate requests.cpu -> reliable HPA math",
      badge: "HPA stabilized",
      description: "Because HPA compares live CPU against spec.containers[].resources.requests.cpu, accurate requests prevent premature or blind scaling.",
      activeNodes: ["helm", "hpa"],
      activeEdges: ["e3"],
    },
  ]}
/>

### Reading the four VPA recommendation fields

| Field | What the recommender calculates | How an operator uses it |
|---|---|---|
| `lowerBound` | Minimum request below which the Pod risks CPU starvation or OOMKill | Lower sanity bound; in `Auto` mode, dropping below this triggers eviction |
| `target` | Recommended steady-state `resources.requests`, clamped to `[minAllowed, maxAllowed]` | Primary candidate value for `tiers.default` in `values.yaml` |
| `uncappedTarget` | Raw recommended request **ignoring** `minAllowed` / `maxAllowed` | Reveals whether your `resourcePolicy` bounds are clipping real demand |
| `upperBound` | High-percentile headroom bound for spikes | Upper sanity bound; in `Auto` mode, exceeding this triggers eviction |

### VPA update modes

| `spec.updatePolicy.updateMode` | Behavior | Operational risk |
|---|---|---|
| **`"Off"`** (Apollo11) | Publishes `status.recommendation` only; never mutates or evicts Pods | Zero runtime disruption; safe alongside HPA on CPU |
| `"Initial"` | Mutates requests only at Pod creation time (requires admission webhook); never evicts running Pods | Low disruption, but stale until next rollout; still shifts HPA denominator on new Pods |
| `"Recreate"` / `"Auto"` | Evicts running Pods so the admission webhook can recreate them with new requests | Causes Pod restarts (respecting PDBs) and **oscillates with HPA on CPU** |

### Why HPA on CPU + VPA `Auto` on CPU conflict

Running both controllers in automatic mode on the **same metric (CPU)** creates a closed-loop oscillation because VPA mutates the exact denominator (`requests.cpu`) that HPA uses to compute utilization:

<TimelineViz
  title="Why Mixing HPA (CPU%) and VPA (updateMode: Auto) Causes Scaling Thrash"
  subtitle="When HPA adds replicas, per-Pod CPU drops; VPA Auto shrinks requests in response, making HPA's percentage jump again in an oscillation loop."
  stages={[
    {
      id: "hv-1",
      time: "Step 1",
      title: "Spike drives per-Pod CPU to 140% of 100m request",
      badge: "140% CPU",
      tone: "danger",
      description: "Two search Pods each consume ~140m CPU against a 100m request, exceeding HPA's 70% target.",
      metrics: [
        {label: "Per-Pod Utilization", value: "140m / 100m (140%)", percent: 100, tone: "danger"},
      ],
    },
    {
      id: "hv-2",
      time: "Step 2",
      title: "HPA scales out 2 -> 4 replicas; per-Pod load halves",
      badge: "HPA 2 -> 4",
      tone: "control",
      description: "Traffic spreads evenly across 4 Pods, lowering each Pod's raw consumption to 35m (35% of 100m).",
      metrics: [
        {label: "Per-Pod Utilization", value: "35m / 100m (35%)", percent: 35, tone: "workload"},
      ],
    },
    {
      id: "hv-3",
      time: "Step 3",
      title: "VPA Auto sees 35m usage and evicts + shrinks request 100m -> 50m",
      badge: "VPA mutates req",
      tone: "warn",
      description: "VPA Auto treats per-Pod 35m as over-provisioning and lowers CPU request to 50m by recreating Pods.",
      metrics: [
        {label: "Same 35m / New 50m Request", value: "70%!", percent: 70, tone: "warn"},
      ],
    },
    {
      id: "hv-4",
      time: "Step 4",
      title: "Utilization jumps back >= 70% -> HPA scales out AGAIN on flat traffic!",
      badge: "Thrash loop",
      tone: "danger",
      description: "Unchanged total traffic triggers another HPA scale-out because shrinking requests shrank HPA's denominator. Never pair VPA Auto CPU with HPA CPU%.",
      metrics: [
        {label: "False Utilization Trigger", value: "> 70% again", percent: 90, tone: "danger"},
      ],
    },
  ]}
/>

The reverse loop also happens: if VPA raises `requests.cpu` during a spike, HPA sees utilization (`actual / request`) drop and scales replicas *in*, concentrating traffic onto fewer Pods so VPA raises requests even higher.

**The production rule:** never run VPA `Auto`/`Recreate` on CPU alongside an HPA targeting CPU. Either:
1. Run **VPA in `Off` mode** to guide human/GitOps right-sizing while HPA scales replicas (Apollo11's pattern), or
2. Scale HPA on a **custom/external metric** (such as requests per second or queue depth) while VPA manages CPU/memory requests independently.

### What VPA and Cluster Autoscaler do NOT do

Separating the **control path** (`metrics-server` → `vpa-recommender` → `VerticalPodAutoscaler.status.recommendation`, reviewed by an operator and applied via Helm) from **Pod execution and node capacity** clarifies what VPA and node autoscaling cannot solve:

| Component / mode | What it DOES | What it does NOT do |
|---|---|---|
| **VPA (`updateMode: "Off"`)** | Computes `lowerBound`, `target`, `uncappedTarget`, and `upperBound` in `status.recommendation` | Does **not** mutate or evict running Pods (`vpa-updater` is a no-op; `vpa-admission-controller` is omitted) |
| **VPA (any mode)** | Recommends (or sizes) per-container CPU and memory requests | Does **not** scale replica counts horizontally across nodes (that is HPA's job) |
| **Short local VPA runs** | Proves recommendation math and `minAllowed`/`maxAllowed` clamping mechanics | Does **not** extrapolate unseen diurnal peaks, memory leaks, or production payload distributions |
| **Cluster Autoscaler (Stage 9 — Planned)** | Provisions new worker nodes when `Pending` Pods fail due to insufficient node capacity | Does **not** rescue `Pending` Pods blocked by `ResourceQuota`, unsatisfiable `nodeAffinity`, missing tolerations, `DoNotSchedule` spread constraints without eligible domains, or node-group `maxSize` limits |

### Capacity is the real ceiling

Neither HPA nor VPA creates physical CPU cores or RAM. Autoscalers operate strictly at the **Pod scheduling layer**:

<ComparisonView
  title="HPA Replica Scaling Stops at the Cluster Capacity Ceiling"
  subtitle="HPA only changes spec.replicas; kube-scheduler and Cluster Autoscaler determine whether new Pods actually leave Pending."
  left={{
    title: "Node Headroom & Spread Constraints Pass",
    badge: "Scheduled -> Ready",
    tone: "workload",
    summary: "Existing worker nodes have unreserved allocatable CPU/RAM, topology spread allows placement, and namespace quota is open.",
    points: [
      {label: "kube-scheduler", value: "Binds newly added HPA Pods to healthy worker nodes"},
      {label: "EndpointSlices", value: "New Pods pass readiness probes and immediately relieve CPU load"},
    ],
    verdict: "Pod horizontal scaling completes locally within seconds.",
  }}
  right={{
    title: "Insufficient CPU / Spread Skew Reached",
    badge: "Pending",
    tone: "warn",
    summary: "HPA raised spec.replicas cleanly, but kube-scheduler has zero feasible nodes to bind them onto.",
    points: [
      {label: "Pod status", value: "Stuck Pending (Insufficient cpu or topologySpreadConstraints skew)"},
      {label: "Cloud resolution (Stage 9)", value: "Cluster Autoscaler watches unschedulable Pending Pods and provisions a new EC2 worker node"},
      {label: "Once node joins", value: "Scheduler binds Pending Pods and new replicas become Ready"},
    ],
    verdict: "HPA scales Pods inside nodes; Cluster Autoscaler scales nodes when the cluster fills up.",
  }}
/>

On a fixed local `kind` cluster (or a cloud cluster at its node-group `maxSize`), once allocatable CPU is exhausted—or a scheduling constraint like `topologySpreadConstraints` (`whenUnsatisfiable: DoNotSchedule`) or a `ResourceQuota` is hit—additional replicas sit in `Pending` indefinitely. Even a cloud node autoscaler cannot rescue a Pod whose own constraints (unsatisfiable `nodeAffinity`, missing taint toleration, or namespace quota) forbid placement.

## Inside search-vpa.yaml and environment toggles

### 0. Schema discovery (`autoscaling.k8s.io/v1`)

Inspect the `VerticalPodAutoscaler` CRD registration and field contracts directly against the API server before reviewing Apollo's template:

```bash
kubectl api-resources | grep verticalpodautoscalers
kubectl explain verticalpodautoscalers.spec --api-version=autoscaling.k8s.io/v1
kubectl explain vpa.spec.resourcePolicy.containerPolicies --api-version=autoscaling.k8s.io/v1
kubectl explain vpa.status.recommendation.containerRecommendations --api-version=autoscaling.k8s.io/v1
```

Below is the real Helm template from `stages/stage7/helm/apollo11/templates/autoscaling/search-vpa.yaml`:

```yaml
# Source: stages/stage7/helm/apollo11/templates/autoscaling/search-vpa.yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: search-vpa
  namespace: {{ .Values.namespaces.apps }}        # apollo-airlines-apps
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: search
  updatePolicy:
    updateMode: "Off"                             # Recommend only: never evict or fight search-hpa
  resourcePolicy:
    containerPolicies:
      - containerName: search
        minAllowed:
          cpu: {{ .Values.vpa.search.minAllowed.cpu }}       # 50m floor
          memory: {{ .Values.vpa.search.minAllowed.memory }} # 64Mi floor
        maxAllowed:
          cpu: {{ .Values.vpa.search.maxAllowed.cpu }}       # 1 core ceiling
          memory: {{ .Values.vpa.search.maxAllowed.memory }} # 512Mi ceiling
        controlledResources: ["cpu", "memory"]
```

### Environment behavior across Apollo11

| Environment | `vpa.search.enabled` | Rationale |
|---|---|---|
| `values-dev.yaml` | `false` | Local iteration lacks representative traffic history; skips `vpa-recommender`/`vpa-updater` overhead |
| `values-staging.yaml` | `true` (`updateMode: "Off"`) | Collects recommendations under load tests (`k6/capacity.js`) before promoting changes |
| `values-prod.yaml` | `true` (`updateMode: "Off"`) | Observes real passenger traffic alongside `search-hpa` (`minReplicas: 3`, `maxReplicas: 20`, `targetCPU: 60`) |

## Collecting staging VPA recommendations and proving request sensitivity

Because `values-dev.yaml` intentionally disables VPA, this exercise uses the `staging` Helm environment as specified in `stages/stage7/PERFORMANCE.md` (you can alternatively enable VPA on dev with `bash stages/stage7/scripts/apply.sh --mode helm --env dev --with-vpa`). Note per `stages/stage7/README.md` that Helm/staging live VPA was verified at `211/211` checks on `2026-08-25` (before the `2026-10-22` image upgrade), while current staging manifests validate statically.

### 1. Deploy staging and inspect `search-vpa`

```bash
export KUBE_CONTEXT=kind-apollo11
kube() { kubectl --context "$KUBE_CONTEXT" "$@"; }

# Tear down dev (if running) and install staging with VPA enabled
bash stages/stage7/scripts/teardown.sh --mode helm --env dev --purge
bash stages/stage7/scripts/apply.sh --mode helm --env staging

# Verify recommender and updater are running (admission-controller is intentionally absent)
kube get pods -n kube-system -l 'app in (vpa-recommender,vpa-updater)'
kube get vpa search-vpa -n apollo-airlines-apps
```

Expected output:

```text
NAME                               READY   STATUS    RESTARTS   AGE
vpa-recommender-5d7c89f9c4-7x2kp   1/1     Running   0          45s
vpa-updater-6f4b8c9d7e-m9q4l       1/1     Running   0          45s

NAME         MODE   CPU   MEM         PROVIDED   AGE
search-vpa   Off    50m   104857600   True       45s
```

### 2. Generate representative load and read the recommendation

Run `stages/stage7/k6/capacity.js`—a **14-minute** `ramping-arrival-rate` test (`10 → 50 → 100 → 200 → 10 req/s`)—through Envoy Gateway so `vpa-recommender` observes real CPU and memory usage. Per `stages/stage7/PERFORMANCE.md` and Apollo11's `2026-10-22` validation on a 6-core/16 GiB host, if `dropped_iterations > 0` trips the threshold on a local workstation, that identifies the local host's capacity ceiling rather than a broken VPA or HPA:

```bash
kube -n apollo-airlines-apps get secret apollo-edge-tls \
  -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-edge.crt

SSL_CERT_FILE=/tmp/apollo-edge.crt BASE_URL=https://search.apollo.local \
  k6 run --summary-export capacity.json stages/stage7/k6/capacity.js
```

Inspect the published bounds and confirm zero VPA evictions occurred:

```bash
kube describe vpa search-vpa -n apollo-airlines-apps | sed -n '/Recommendation:/,/Conditions:/p'
kube top pods -n apollo-airlines-apps -l app=search
kube get events -n apollo-airlines-apps --field-selector reason=EvictedByVPA
```

Expected output:

```text
  Recommendation:
    Container Recommendations:
      Container Name:  search
      Lower Bound:
        Cpu:     50m
        Memory:  64Mi
      Target:
        Cpu:     50m
        Memory:  104857600
      Uncapped Target:
        Cpu:     25m
        Memory:  104857600
      Upper Bound:
        Cpu:     120m
        Memory:  160Mi
```

```text
No resources found in apollo-airlines-apps namespace.
```

Look closely at `Uncapped Target: Cpu: 25m` vs. `Target: Cpu: 50m`: `search-vpa`'s `minAllowed.cpu: 50m` clamped the raw `25m` recommendation up to `50m`. Meanwhile, `search` currently requests `100m` (`tiers.default.cpu`).

### 3. Break / Experiment: see how changing `requests.cpu` shifts HPA's denominator

Before changing `requests.cpu` in `values.yaml`, observe what happens if you over-provision `search` to `500m` (simulating a bad manual guess) or push beyond node capacity. Pass `-n apollo-airlines-apps --reuse-values` so Helm preserves the `*bundleInstall=false` flags set by `stages/stage7/scripts/apply.sh` and does not attempt to adopt pre-installed CRD bundles:

```bash
# Test an oversized CPU request via helm upgrade in the release namespace
helm --kube-context "$KUBE_CONTEXT" upgrade apollo11 stages/stage7/helm/apollo11 \
  -n apollo-airlines-apps --reuse-values \
  --set tiers.default.cpu=500m --wait

kube get hpa search-hpa -n apollo-airlines-apps
kube describe nodes | grep -A 5 'Allocated resources:'
```

Expected effect:
- Under the exact same traffic, `search-hpa` reports ~5× **lower** CPU utilization (`actual / 500m` instead of `actual / 100m`), masking real load and preventing scale-out.
- Because `tiers.default` also feeds `flight`, total cluster CPU requests jump sharply—bringing worker nodes much closer to `Insufficient cpu` during a surge.

### 4. Recover: restore staging defaults and verify

```bash
helm --kube-context "$KUBE_CONTEXT" upgrade apollo11 stages/stage7/helm/apollo11 \
  -n apollo-airlines-apps --reuse-values \
  --set tiers.default.cpu=100m --wait

kube get deploy search -n apollo-airlines-apps \
  -o jsonpath='{.spec.template.spec.containers[0].resources}' ; echo
kube get hpa search-hpa -n apollo-airlines-apps
```

Expected output:

```json
{"limits":{"cpu":"100m","memory":"128Mi"},"requests":{"cpu":"100m","memory":"128Mi"}}
```

```text
NAME         REFERENCE           TARGETS       MINPODS   MAXPODS   REPLICAS   AGE
search-hpa   Deployment/search   cpu: 3%/70%   2         10        2          18m
```

When you finish the staging exercise, remove the exported certificate and purge the staging release cleanly:

```bash
rm -f /tmp/apollo-edge.crt
bash stages/stage7/scripts/teardown.sh --mode helm --env staging --purge
```

## Diagnosing missing VPA recommendations, clamping, and node exhaustion

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `kubectl get vpa search-vpa` returns `NotFound` | Installed `values-dev.yaml`, which sets `vpa.search.enabled: false` | `helm get values apollo11 -n apollo-airlines-apps` | Deploy with `--env staging` or `--env dev --with-vpa` |
| `PROVIDED` column stays `False` or `Recommendation` is empty | `vpa-recommender` has not yet collected enough `metrics-server` samples, or `metrics-server` is down | `kubectl -n kube-system logs -l app=vpa-recommender --tail=30` | Wait 1–2 minutes after sending traffic; verify `kubectl top pods` works |
| `Target` equals `minAllowed` while `Uncapped Target` is lower | `resourcePolicy.containerPolicies[].minAllowed` is clamping the recommendation | `kubectl -n apollo-airlines-apps describe vpa search-vpa` | Expected behavior; decide whether `50m` floor is still appropriate for startup/burst headroom |
| Replicas jump and Pods restart repeatedly after switching VPA to `Auto` | HPA on CPU and VPA `Auto` on CPU are oscillating on `requests.cpu` | `kubectl -n apollo-airlines-apps get events --sort-by=.lastTimestamp` | Revert `spec.updatePolicy.updateMode` to `"Off"` |
| Scaled-out Pods remain `Pending` with `0/3 nodes are available: 2 Insufficient cpu` | Worker nodes have no remaining allocatable CPU | `kubectl describe nodes \| grep -A 5 'Allocated resources:'` | Right-size oversized requests using VPA `Off` data, or add worker nodes |

## VPA and autoscaling misconceptions

- **"VPA automatically resizes my Pods once installed."** False in `Off` mode. `updateMode: "Off"` only publishes `status.recommendation`; an engineer (or GitOps PR) must apply changes.
- **"Running HPA and VPA on the same Deployment is always forbidden."** False. Running HPA on CPU alongside VPA in `Off` mode is a standard production pattern. The conflict only occurs when VPA automatically mutates the same resource metric HPA scales on.
- **"A 10-minute local `kind` load test gives me production VPA numbers."** False. VPA recommendations reflect only the traffic observed so far; 10 minutes of synthetic local traffic misses diurnal peaks, memory growth over days, and real production payload variance.
- **"Autoscaling removes the need for capacity planning."** False. HPA and VPA only allocate within existing node capacity (or cloud node-group limits). Capacity planning sets node sizes, headroom for failover, and `maxReplicas` ceilings.

## Check your understanding

<details>
<summary>1. In <code>search-vpa.yaml</code>, why is <code>spec.updatePolicy.updateMode</code> set to <code>"Off"</code> rather than <code>"Auto"</code>?</summary>

`search` already has `search-hpa` scaling replicas on CPU utilization (`actual CPU / requested CPU`). In `Auto` mode, VPA would evict `search` Pods and rewrite `resources.requests.cpu`, directly mutating the HPA's denominator and causing the two controllers to oscillate against each other. `Off` mode provides data-driven sizing recommendations without mutating Pods.
</details>

<details>
<summary>2. <code>kubectl describe vpa search-vpa</code> shows <code>Uncapped Target: Cpu: 22m</code> and <code>Target: Cpu: 50m</code>. Why are they different, and should you immediately drop <code>search</code>'s CPU request to <code>22m</code>?</summary>

They differ because `search-vpa.yaml` sets `resourcePolicy.containerPolicies[0].minAllowed.cpu: 50m`, which clamps `target` to `50m` while `uncappedTarget` shows the raw `22m` estimate. You should not blindly drop to `22m` based on a brief local run: with Guaranteed QoS (`limits.cpu == requests.cpu`), `22m` would severely throttle Go runtime startup, TLS/JSON bursts, and cache-miss spikes, and would also make `search-hpa` scale out on trivial load.
</details>

<details>
<summary>3. Why does <code>stages/stage7/helm/apollo11/templates/autoscaling/vpa-install.yaml</code> omit the VPA admission controller?</summary>

The VPA admission controller is a mutating webhook that intercepts Pod creation to inject recommended resource requests. Because Apollo11 only uses VPA in `Off` mode (never mutating Pods), deploying the admission webhook would add TLS certificate management and a Pod-creation failure point for zero benefit.
</details>

<details>
<summary>4. During a surge, <code>search-hpa</code> scales <code>Deployment/search</code> from 2 to 6 replicas, but 2 of the new Pods stay <code>Pending</code> with <code>Insufficient cpu</code>. Will lowering <code>targetCPU</code> from 70% to 50% help?</summary>

No—it will make the problem worse. Lowering `targetCPU` asks the HPA for *even more* replicas, which still cannot be scheduled because the cluster's worker nodes have no remaining allocatable CPU. To resolve `Pending` Pods, you must either free allocatable CPU (by right-sizing oversized requests across workloads) or add node capacity (Cluster Autoscaler in Stage 9 cloud environments).
</details>

## Where this leads

You have now completed the full local Kubernetes progression—from containers and workloads through networking, storage, reliability, delivery, observability, and scaling. The remaining curriculum tracks (currently **Planned / Conceptual** in Apollo11) build on this foundation:

- **Stage 8 (Security — Planned):** [Identity and authorization](../security/identity-and-authorization.md), Pod Security Admission, NetworkPolicy enforcement with Calico, and supply-chain verification.
- **Stage 9 (Cloud — Planned):** [Topology, scaling, and upgrades](../cloud/topology-scaling-and-upgrades.md) on managed cloud infrastructure, where node autoscaling extends Pod autoscaling beyond a fixed local cluster.
- **Related prerequisite review:** [Requests, limits, and pressure](../reliability/requests-limits-and-pressure.md) for how CPU throttling, memory OOMKills, and node-pressure eviction interact with the requests VPA recommends.

### Further reading

- [Kubernetes Autoscaler: Vertical Pod Autoscaler Documentation](https://github.com/kubernetes/autoscaler/tree/master/vertical-pod-autoscaler)
- [Kubernetes Docs: HPA and VPA Interaction](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/)
- [Stage 7 VPA Manifest (`stages/stage7/helm/apollo11/templates/autoscaling/search-vpa.yaml`)](https://github.com/darshan-raul/Apollo11)
