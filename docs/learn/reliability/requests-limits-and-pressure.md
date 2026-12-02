---
title: "Requests, limits, and pressure"
description: "Requests drive scheduling and HPA; limits drive runtime enforcement; QoS and priority shape eviction."
---

# Requests, limits, and pressure

*Stage 4 · Flight Control*

:::info[What you will learn]
- Separate the control-plane role of `resources.requests` (scheduling and HPA math) from the kernel cgroup role of `resources.limits` (CPU throttling vs. memory OOMKill).
- Predict how Kubernetes assigns `Guaranteed`, `Burstable`, and `BestEffort` QoS classes—and why QoS is **not** a strict eviction ladder.
- Understand how `LimitRange` and `ResourceQuota` enforce namespace-level guardrails in Apollo Airlines.
- Inspect node allocations, QoS classes, and trigger a safe, reversible `OOMKilled` (`Exit Code 137`) experiment.
:::

## Why unbudgeted Pods cause OOMKills and broken scheduling

Every Pod scheduled onto a worker node shares that node's physical CPU cores and RAM. Without resource contracts, two failure modes break Apollo Airlines in production:

1. **Noisy-neighbor starvation:** A runaway memory leak in `notification` consumes all free RAM on `apollo11-worker`, forcing the Linux kernel OOM killer to terminate `booking-db` or `booking` on the same host.
2. **Blind scheduling and broken autoscaling:** Without `requests`, `kube-scheduler` treats every Pod as consuming `0` CPU and `0` memory, packing dozens of Pods onto one node until the node locks up. Worse, the HorizontalPodAutoscaler (Stage 7) computes utilization as `currentUsage / request`, so a missing CPU request leaves HPA stuck at `<unknown>`.

Kubernetes splits resource governance into two distinct layers: **placement accounting (`requests`)** and **runtime kernel enforcement (`limits`)**.

## How kube-scheduler requests differ from Linux cgroup limits

| Dimension | `resources.requests` | `resources.limits` |
|---|---|---|
| **Primary consumer** | `kube-scheduler` (placement) and `HPA` (utilization denominator) | Linux kernel `cgroups` (v1/v2) configured by the kubelet/container runtime |
| **Enforced when** | Before the Pod starts (scheduling time) and during CPU contention (`cpu.weight` / `cpu.shares`) | Continuously at runtime |
| **CPU behavior at boundary** | Guarantees minimum proportional CPU share under contention; does **not** cap burst CPU if the node has idle cycles | Hard cap via CFS bandwidth control (`cpu.max` in cgroup v2). Process is **throttled** (paused until the next 100ms quota period), never killed |
| **Memory behavior at boundary** | Used by scheduler and kubelet eviction scoring; does **not** pre-allocate physical RAM | Hard cap (`memory.max` in cgroup v2). Exceeding it triggers the kernel **OOM killer** immediately (`Exit Code 137`, `Reason: OOMKilled`) |

### Why a node can be "full" while CPU is 95% idle

`kube-scheduler` does **not** inspect live CPU or memory usage (`kubectl top`) when placing Pods. It sums the `requests` of all non-terminated Pods already bound to each node and subtracts that sum from the node's `Allocatable` capacity:

<ComparisonView
  title="Scheduler Admission Decision: Requests vs. Node Allocatable"
  subtitle="kube-scheduler only reads spec.containers[].resources.requests (never live usage or limits) when checking Allocatable - Sum(existing requests) >= Pod requests."
  left={{
    title: "Fits Node Allocatable (>= Pod Requests)",
    badge: "Binds to Node",
    tone: "workload",
    summary: "Node has enough unreserved CPU and memory requests remaining for the incoming Pod (e.g., cpu 200m, mem 256Mi).",
    points: [
      {label: "Scheduler predicate", value: "NodeResourcesFit passes"},
      {label: "Action", value: "Binds Pod to the Node and adds its requests to the node's reserved tally"},
      {label: "Watch out", value: "Actual live RAM might still be free, or nearly full — requests govern scheduling reservation"},
    ],
    verdict: "Even an idle node refuses new Pods once summed requests fill Allocatable.",
  }}
  right={{
    title: "Exceeds Remaining Allocatable (< Pod Requests)",
    badge: "Pending",
    tone: "danger",
    summary: "All nodes fail NodeResourcesFit because existing Pods already reserved the capacity.",
    points: [
      {label: "Scheduler result", value: "Pod stays Pending with FailedScheduling"},
      {label: "Condition / Event", value: "0/3 nodes are available: Insufficient cpu / Insufficient memory"},
      {label: "Fix", value: "Right-size over-requested Pods, remove stale jobs, or add worker capacity"},
    ],
    verdict: "Zero free CPU/memory request headroom blocks placement regardless of low idle utilization.",
  }}
/>

If 20 idle Pods each request `200m` CPU on a 4-core node, the node is 100% allocated on paper even though actual CPU utilization is near zero.

### QoS classes and real node-pressure eviction ranking

From the container specs in a Pod, the API server computes `status.qosClass` (immutable after creation):

| QoS class | Exact condition | Typical use case |
|---|---|---|
| `Guaranteed` | **Every** container in the Pod sets both `cpu` and `memory` `requests` AND `limits`, and `request == limit` for both. | Latency-sensitive or stateful workloads (all 10 Apollo Stage 4 workloads). |
| `Burstable` | At least one container sets a `cpu` or `memory` request or limit, and the Pod does not meet `Guaranteed`. | Workloads with variable burst headroom where you want CPU bursting or lower reservation. |
| `BestEffort` | **No** container sets any `cpu` or `memory` request or limit. | Disposable batch/debug Pods (blocked by `LimitRange` defaults in Apollo Stage 4). |

:::warning[QoS is NOT an absolute eviction ladder]
A widespread myth claims kubelet always evicts `BestEffort` first, then `Burstable`, and never evicts `Guaranteed`. In reality, when a node crosses a kubelet eviction threshold (e.g., `memory.available < 100Mi`), kubelet ranks candidate Pods using **three factors**:
1. **Whether usage exceeds `requests`:** Pods exceeding their memory request are evicted **before** Pods staying within their request—regardless of QoS class.
2. **Pod `Priority`:** Among Pods exceeding requests (or among Pods below requests), lower-priority Pods are evicted first.
3. **Usage relative to requests:** Among equal-priority Pods, the Pod exceeding its request by the largest amount is evicted first.

Because a `Guaranteed` Pod has `limit == request`, it cannot exceed its memory request (the kernel OOM-kills it first at `memory.max`), which is why `Guaranteed` Pods are only evicted when the node itself is under severe pressure and lower-priority/over-request Pods have already been cleared.
:::

<ComparisonView
  title="Kubelet Node-Pressure Eviction Ranking"
  subtitle="When memory.available crosses kubelet's eviction threshold, kubelet targets Pods exceeding their memory request first."
  left={{
    title: "Pods Exceeding Memory Request",
    badge: "Evicted First",
    tone: "danger",
    summary: "BestEffort (0 request) and Burstable Pods currently consuming more RAM than requested.",
    points: [
      {label: "1st tie-breaker", value: "Lowest PriorityClass evicted first"},
      {label: "2nd tie-breaker", value: "Largest usage-above-request delta (actual - request)"},
      {label: "Result", value: "Pod is Evicted immediately; kubelet re-evaluates node memory pressure"},
    ],
    verdict: "Noisy neighbors running unreserved memory spikes take the hit first.",
  }}
  right={{
    title: "Pods Within Memory Request",
    badge: "Protected Longer",
    tone: "warn",
    summary: "Guaranteed Pods (request == limit) and Burstable Pods staying below their declared request.",
    points: [
      {label: "1st tie-breaker", value: "Only considered after over-request Pods are insufficient to relieve pressure"},
      {label: "2nd tie-breaker", value: "Lowest PriorityClass, then highest usage relative to request"},
      {label: "Critical pods", value: "High-priority system & booking workloads survive longest"},
    ],
    verdict: "Accurate memory requests protect well-behaved workloads during node memory contention.",
  }}
/>

### Namespace guardrails: `LimitRange` and `ResourceQuota`

Individual Pod manifests can forget `resources:` or request `64Gi` by mistake. Stage 4 enforces two admission controllers per namespace:

- **`LimitRange`** (per-container): Rejects containers outside `[min, max]` and **injects** `defaultRequest` and `default` limits when omitted.
- **`ResourceQuota`** (per-namespace): Caps the **total sum** of Pods, CPU requests/limits, and memory requests/limits across the entire namespace. If a quota is active for CPU/memory, every Pod must specify requests/limits (which `LimitRange` automatically supplies if omitted).

### What resource contracts do NOT do

| Primitive | What it does | What it does NOT do |
|---|---|---|
| `resources.requests` | Reserves scheduler capacity on a node and sets proportional CPU share (`cpu.weight`) plus the HPA denominator. | Does **not** pre-allocate physical RAM in the kernel, and does **not** cap burst CPU when idle cycles exist. |
| `resources.limits.cpu` | Enforces a hard CFS bandwidth ceiling (`cpu.max`) per 100ms period. | Does **not** kill the container—hitting `limits.cpu` only throttles execution. |
| `resources.limits.memory` | Enforces `memory.max` in the container's cgroup and triggers `OOMKilled` (`Exit Code 137`) on breach. | Does **not** protect a Pod from node-level kubelet eviction if the host runs out of memory across all cgroups. |
| `LimitRange` | Validates per-container `[min, max]` bounds and injects default `requests`/`limits` at admission time. | Does **not** cap total namespace consumption or prevent 30 valid containers from exhausting a node. |
| `ResourceQuota` | Caps aggregate Pod count and summed `requests`/`limits` across a namespace. | Does **not** change scheduler placement or inject missing `requests` (Pods missing them are rejected unless `LimitRange` fills them in). |

## Stage 4 Guaranteed QoS tiers, LimitRange, and ResourceQuota

### 1. Apollo Stage 4 resource tiers (all `Guaranteed` QoS)

| Tier | Workloads | CPU (`request == limit`) | Memory (`request == limit`) | Source |
|---|---|---|---|---|
| Flagship | `booking` (2 replicas) | `200m` | `256Mi` | `stages/stage4/k8s/apps/booking/booking-dep.yaml` |
| Standard API | `identity`, `flight`, `search` (2 replicas each) | `100m` | `128Mi` | `stages/stage4/k8s/apps/{identity,flight,search}/` |
| Lightweight / UI | `notification`, `frontend` (2 replicas each) | `50m` | `64Mi` | `stages/stage4/k8s/apps/{notification,frontend}/` |
| Databases | `identity-db`, `flight-db`, `booking-db` (1 replica each) | `200m` | `256Mi` | `stages/stage4/k8s/apps/*-db/*-sts.yaml` |
| Cache / Queue | `redis` (1 replica) | `100m` | `128Mi` | `stages/stage4/k8s/apps/redis/redis-sts.yaml` |

*(Units: `1000m` = 1 vCPU core, so `200m` = 0.2 core; `256Mi` = 256 mebibytes = `256 × 1024²` bytes.)*

### 2. Namespace `LimitRange` and `ResourceQuota`

*Source: `stages/stage4/k8s/config/limitrange.yaml` and `resourcequota.yaml`*

```yaml
apiVersion: v1
kind: LimitRange
metadata:
  name: apollo-airlines-limits
  namespace: apollo-airlines-apps
spec:
  limits:
    - type: Container
      min: { cpu: 10m, memory: 16Mi }         # Reject tiny typos
      max: { cpu: "2", memory: 2Gi }          # Block single-container node exhaustion
      defaultRequest: { cpu: 50m, memory: 64Mi } # Injected if Pod omits requests
      default: { cpu: 100m, memory: 128Mi }      # Injected if Pod omits limits
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: apollo-airlines-quota
  namespace: apollo-airlines-apps
spec:
  hard:
    pods: "30"
    requests.cpu: "4"       # Sum of all container CPU requests <= 4 cores
    limits.cpu: "4"
    requests.memory: 4Gi
    limits.memory: 4Gi
```

`apollo-airlines-ui` has its own tighter pair (`apollo-ui-limits` max `1` CPU / `1Gi`, and `apollo-ui-quota` hard cap `10` pods, `1` CPU, `1Gi` memory).

### 3. Discover resource and quota schemas with `kubectl explain` and `--dry-run`

```bash
kubectl explain pod.spec.containers.resources
kubectl explain limitrange.spec.limits
kubectl explain resourcequota.spec.hard
kubectl create quota test-quota \
  --hard=pods=10,requests.cpu=2,limits.cpu=2,requests.memory=2Gi,limits.memory=2Gi \
  -n apollo-airlines-apps --dry-run=client -o yaml
```

## Lab: inspect quota usage and trigger cgroup OOMKilled (Exit Code 137)

### 1. Inspect QoS classes, node allocations, and namespace quota

```bash
kubectl get pods -n apollo-airlines-apps \
  -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass,CPU_REQ:.spec.containers[0].resources.requests.cpu,MEM_LIM:.spec.containers[0].resources.limits.memory

kubectl describe resourcequota apollo-airlines-quota -n apollo-airlines-apps
```

Expected output:

```text
NAME                         QOS          CPU_REQ   MEM_LIM
booking-6d8f9c7b4-k2p9x      Guaranteed   200m      256Mi
booking-db-0                 Guaranteed   200m      256Mi
flight-5c9b8d7f6-p4n2w       Guaranteed   100m      128Mi
...
Name:            apollo-airlines-quota
Namespace:       apollo-airlines-apps
Resource         Used    Hard
--------         ----    ----
limits.cpu       1800m   4
limits.memory    2304Mi  4Gi
pods             14      30
requests.cpu     1800m   4
requests.memory  2304Mi  4Gi
```

*(That `1800m` CPU / `2304Mi` memory sum matches the 14 running Pods in `apollo-airlines-apps`: `booking` `2×200m/256Mi`, `identity`/`flight`/`search` `6×100m/128Mi`, `notification` `2×50m/64Mi`, the 3 Postgres StatefulSets `3×200m/256Mi`, and `redis` `100m/128Mi`.)*

### 2. Break: trigger a deterministic cgroup `OOMKilled` (`Exit Code 137`)

Create a disposable Pod in `apollo-airlines-apps` capped at `32Mi` memory and allocate ~60 MiB in Python/BusyBox:

```bash
kubectl run oom-lab -n apollo-airlines-apps \
  --image=busybox:1.36 \
  --restart=Never \
  --overrides='{"spec":{"containers":[{"name":"oom-lab","image":"busybox:1.36","command":["sh","-c","head -c 64m /dev/zero | tail"],"resources":{"requests":{"cpu":"50m","memory":"32Mi"},"limits":{"cpu":"50m","memory":"32Mi"}}}]}}'

sleep 5
kubectl get pod oom-lab -n apollo-airlines-apps
kubectl describe pod oom-lab -n apollo-airlines-apps | grep -A 6 "Last State:\|State:"
```

Expected output:

```text
NAME      READY   STATUS      RESTARTS   AGE
oom-lab   0/1     OOMKilled   0          6s

    State:          Terminated
      Reason:       OOMKilled
      Exit Code:    137
```

Notice the kernel killed the process immediately at the `32Mi` cgroup ceiling—no other Pod on the node was affected.

### 3. Recover: clean up the lab Pod

```bash
kubectl delete pod oom-lab -n apollo-airlines-apps
kubectl get resourcequota apollo-airlines-quota -n apollo-airlines-apps
```

To also observe CPU CFS throttling (`nr_throttled` and `throttled_usec` in `/sys/fs/cgroup/cpu.stat`) alongside `OOMKilled`, see `stages/stage4/scripts/verify.sh` (section 18 `stage4-oom-probe` and `stage4-cpu-probe`), run `./stages/stage4/scripts/fault-drill.sh --inject-id oom-limit`, or validate Guaranteed QoS across all containers and `initContainers` in `learner-work/stage4/` with `bash learner-work/stage4/check.sh`.

## Diagnosing Insufficient cpu, OOMKilled, CFS throttling, and quota rejections

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod stuck `Pending` with `Insufficient cpu` while `kubectl top nodes` shows low usage | Summed `requests` on every node leave too little unallocated room for the new Pod | `kubectl describe node <node> \| sed -n '/Allocated resources/,/Events/p'` | Right-size inflated requests or add worker capacity |
| Container restarts with `Reason: OOMKilled`, `Exit Code: 137` | Process resident memory + page cache exceeded `limits.memory` | `kubectl describe pod <pod> -n apollo-airlines-apps` (check `Last State: Terminated / OOMKilled`) | Fix memory leak or raise `limits.memory` (and `requests.memory` if keeping `Guaranteed`) |
| High p99 latency and probe timeouts despite low average CPU | Tight `limits.cpu` causes Linux CFS throttling during short bursts | Inspect `/sys/fs/cgroup/cpu.stat` (`nr_throttled`, `throttled_usec`) or `container_cpu_cfs_throttled_periods_total` (Stage 6 Prometheus) | Raise `limits.cpu` or consider `Burstable` QoS (higher CPU limit than request) |
| `kubectl apply` rejected with `forbidden: exceeded quota` or `maximum memory usage per Container is 2Gi` | Pod violates `ResourceQuota` or `LimitRange` admission rules | Read the API server error; inspect `kubectl describe quota,limitrange -n <ns>` | Lower Pod requests/limits or raise the namespace quota/limitrange |

## Four myths about CPU, memory, and QoS eviction

- **"`requests.memory` pre-allocates physical RAM in the kernel."** False. Requests are purely scheduler accounting (and kubelet eviction baselines). Linux only allocates physical pages when the process faults them in.
- **"Exceeding `limits.cpu` kills the container."** False. CPU is a compressible resource; hitting `limits.cpu` triggers CFS bandwidth throttling (slower execution), never `OOMKilled`. Only memory is incompressible and triggers `Exit Code 137`.
- **"`Guaranteed` Pods can never be evicted."** False. They are protected from out-of-request eviction only because `limit == request`, and they are ranked last when priority is equal—but under severe node memory/disk pressure (or when a higher-priority Pod preempts them), kubelet can still evict them.
- **"Setting `limits.cpu` equal to `requests.cpu` is always optimal."** Trade-off: `Guaranteed` QoS gives predictable isolation, which is great for databases and Apollo's Stage 4 baseline, but tight CPU limits can cause CFS throttling on bursty APIs. In production, many teams run stateless APIs with `memory request == limit` and either higher CPU limits or no CPU limit (`Burstable`) once real metrics are collected (Stage 6–7).

## Check your understanding

<details>
<summary>1. A worker node shows 12% actual CPU usage in <code>kubectl top node</code>, yet a new <code>booking</code> replica is stuck in <code>Pending</code> with <code>0/2 nodes are available: 2 Insufficient cpu</code>. Why?</summary>

`kube-scheduler` sums `spec.containers[].resources.requests.cpu`, not live `kubectl top` usage. Existing Pods have already reserved almost all of the node's `Allocatable` CPU on paper, leaving less than `200m` unrequested.
</details>

<details>
<summary>2. You deploy a Pod into <code>apollo-airlines-apps</code> without a <code>resources:</code> block. Will it receive <code>BestEffort</code> QoS?</summary>

No. `apollo-airlines-limits` (`LimitRange`) mutates the Pod at admission time, injecting `defaultRequest: {cpu: 50m, memory: 64Mi}` and `default: {cpu: 100m, memory: 128Mi}`. Because `request != limit`, the Pod receives `Burstable` QoS instead of `BestEffort`.
</details>

<details>
<summary>3. Compare what happens when <code>booking</code> uses 250m CPU vs. 270Mi memory under its Stage 4 spec (<code>200m / 256Mi</code>).</summary>

At 250m CPU demand, the Linux CFS scheduler throttles `booking` to 200ms of CPU time per 100ms period across cores—latency rises, but the process stays alive. At 270Mi memory, the container breaches `memory.max` (`256Mi`), and the kernel OOM killer immediately terminates the process with `Exit Code 137`.
</details>

<details>
<summary>4. A node hits memory pressure. Pod A is <code>Burstable</code> (request 512Mi, using 100Mi, priority 0). Pod B is <code>Burstable</code> (request 128Mi, using 400Mi, priority 0). Which does kubelet evict first?</summary>

Pod B. Pod B is exceeding its memory request by 272Mi, while Pod A is well below its request. Kubelet evicts Pods exceeding their requests before Pods operating within their requests.
</details>

## Where this leads

Requests determine whether a Pod *fits* on a node, which is only one of many rules `kube-scheduler` evaluates. Next, [Scheduling and placement](./scheduling) covers the full filter-score-bind pipeline, taints, tolerations, and node affinity. When you reach Stage 7, [HPA](../scaling/hpa) builds directly on the `requests.cpu` values configured here.

### References

- [Kubernetes Docs: Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [Kubernetes Docs: Node-pressure Eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/)
- [Kubernetes Docs: Limit Ranges](https://kubernetes.io/docs/concepts/policy/limit-range/) and [Resource Quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)
