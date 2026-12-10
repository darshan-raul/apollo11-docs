---
title: "Requests, limits and pressure"
description: "Understand CPU throttling vs memory OOMKills, Guaranteed QoS (requests == limits), LimitRange defaults, and ResourceQuota caps in Stage 4."
---

# Requests, limits and pressure

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Separate **`requests`** (what `kube-scheduler` reserves) from **`limits`** (hard ceiling on the node).
- Know the critical asymmetry: **CPU limits throttle** (slower responses); **memory limits kill** (`OOMKilled` / `Exit 137`).
- Inspect Stage 4's **`Guaranteed` QoS** (`requests == limits`) across all 10 workloads, plus **`LimitRange`** and **`ResourceQuota`**.
:::

In Stages 1–3, Apollo Pods declared zero CPU or memory numbers—meaning `kube-scheduler` packed Pods blindly and every Pod was `BestEffort` (first to be evicted when a node runs out of RAM). Stage 4 gives every container explicit bounds:

```yaml
# stages/stage4/k8s/apps/booking/booking-dep.yaml (excerpt)
resources:
  requests: {cpu: 200m, memory: 256Mi}   # Scheduler reserves this on a worker node
  limits:   {cpu: 200m, memory: 256Mi}   # Node kernel enforces this hard ceiling
```

## Requests vs. Limits (and CPU vs. Memory)

<ResourcePressureViz />

| Resource | `requests` (Scheduler reservation) | `limits` (Kernel ceiling) | What happens when exceeded? |
|---|---|---|---|
| **CPU** (`100m`, `200m`) | Guarantees minimum CPU share | Caps max CPU time per period | **Throttled** (app stays alive, latency rises) |
| **Memory** (`128Mi`, `256Mi`) | Reserves node RAM on placement | Hard RAM cap | **Killed immediately (`OOMKilled` / `Exit 137`)** |

**Why QoS classes matter (`Guaranteed` vs `Burstable` vs `BestEffort`):**
- Setting **`requests == limits`** on both CPU and memory (Stage 4's policy for all 10 workloads) gives the Pod **`Guaranteed`** QoS—protecting it from memory overcommit and, in practice, putting it last in line for node-pressure eviction.
- `requests < limits` = `Burstable`; neither set = `BestEffort`.
- **How the kubelet actually ranks eviction:** first, Pods whose usage is above their requests; then by Pod priority; then by how far usage exceeds requests. QoS is not the sort key. `BestEffort` Pods have zero requests, so any usage puts them first. `Guaranteed` Pods cannot use more than their requests, so they come last.

## Inspect QoS, node allocations, `LimitRange`, and `ResourceQuota`

```bash
kubectl get pods -n apollo-airlines-apps -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass
kubectl describe node apollo11-worker | sed -n '/Allocated resources/,/Events/p'
kubectl describe limitrange,resourcequota -n apollo-airlines-apps
```

*(Note: `kubectl top nodes` and `kubectl top pods` fail in Stage 4 with `error: Metrics API not available` because `metrics-server` is not installed until [Stage 7](../../stage-7).)*

**Inspecting runtime OOMKills, cgroup CPU throttling, and `ResourceQuota` rejections:**

| Check | Command | What to look for |
|---|---|---|
| **OOMKill (`Exit 137`)** | `kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}'` | Returns `OOMKilled` (`exitCode: 137`). For `restartPolicy: Never` Pods that do not restart, read `.state.terminated.reason` instead of `.lastState.terminated.reason`. |
| **CPU throttling** | `kubectl exec -n apollo-airlines-apps <pod> -- cat /sys/fs/cgroup/cpu.stat` | Non-zero `nr_throttled` and `throttled_usec` confirm kernel CFS quota pauses without killing the container. |
| **`ResourceQuota` rejection** | `kubectl run quota-test -n apollo-airlines-apps --image=busybox:1.36 --restart=Never --overrides='{"spec":{"containers":[{"name":"quota-test","image":"busybox:1.36","resources":{"requests":{"cpu":"100m","memory":"2Gi"},"limits":{"cpu":"100m","memory":"2Gi"}}}]}}' -- sleep 10` | Admission immediately rejects with `Error from server (Forbidden): pods "quota-test" is forbidden: exceeded quota: apollo-airlines-quota, requested: limits.memory=2Gi...`. |

**Namespace guardrails at admission time:**
- **`LimitRange` (`apollo-airlines-limits`):** Injects default `requests`/`limits` (`50m`/`64Mi` → `100m`/`128Mi`) onto containers that omit them (such as seed `Job`s) and rejects out-of-range containers (`min`/`max`).
- **`ResourceQuota` (`apollo-airlines-quota`):** Caps total Pods (`30`), CPU (`4`), and memory (`4Gi`) across the whole namespace (`apollo-ui-quota` caps `pods: "10", cpu: "1", memory: 1Gi`).
- **Remember:** `LimitRange` and `ResourceQuota` check Pods at **admission time** (`kube-apiserver`); they never throttle or kill already-running containers (the node kernel does that).

### Production trade-off: CPU limits & `ephemeral-storage`

- **`Guaranteed` vs. omitting CPU limits (`Burstable`):** Stage 4 sets `requests == limits` on all 10 workloads (`Guaranteed` QoS). In production, many teams keep `memory` `request == limit` (preventing surprise OOM swaps) while **omitting `limits.cpu`**, because CPU is compressible: setting a strict CPU limit triggers Linux CFS `100ms` throttling tail-latency spikes even when a worker node has idle CPU available (`requests.cpu` already protects fair share during contention). Use `Guaranteed` when strict isolation or predictable per-tenant ceilings matter more than burst headroom.
- **Bound `ephemeral-storage` too:** Declaring `requests.ephemeral-storage` and `limits.ephemeral-storage` prevents runaway container logs or `emptyDir` scratch files from filling the node disk and triggering `DiskPressure` / `PIDPressure` node evictions across neighboring Pods.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): Linux cgroup CPU bandwidth throttling and node-pressure eviction</summary>

1. **CPU throttling (`cpu.max`):** Linux enforces CPU limits over 100ms CFS periods (`200m` = `20ms` of CPU time every `100ms`). Once a container uses its `20ms` slice early, the kernel pauses it until the next `100ms` window—causing tail-latency spikes even on lightly loaded nodes. (Stage 7 benchmarks real load before tuning these numbers.)
2. **Kubelet eviction order:** Under node `MemoryPressure`, `kubelet` ranks Pods by (1) whether usage exceeds requests, (2) Pod priority, (3) usage minus requests. The result usually reads as `BestEffort` first, `Burstable` over its requests next, `Guaranteed` last. To read an `Evicted` Pod's reason, see [Operate drains, disruptions and probe failures, Task 5](../../operate/drains-and-disruptions.md#task-5-triage-an-evicted-or-preempted-pod).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: requests, limits, and pressure"
  questions={[
    {
      question: "A booking container tries to use more CPU than its 200m limit, while search tries to allocate more RAM than its 128Mi limit. What happens to each?",
      options: [
        "Both are killed with Exit 137.",
        "booking's CPU is throttled (slower responses, stays Running); search is killed by the kernel with OOMKilled (Exit 137).",
        "search is throttled; booking is killed."
      ],
      answer: 1,
      explanation: "CPU is compressible (throttled at limit); memory is incompressible (OOMKilled at limit)."
    },
    {
      question: "What makes a Pod qualify for Guaranteed QoS?",
      options: [
        "Setting PriorityClass to critical.",
        "Setting CPU and memory requests equal to limits on every container in the Pod.",
        "Running in a Namespace with a ResourceQuota."
      ],
      answer: 1,
      explanation: "Guaranteed QoS requires requests == limits for both CPU and memory across every container."
    },
    {
      question: "You deploy a seed Job without a resources: block in apollo-airlines-apps. Why doesn't it stay BestEffort?",
      options: [
        "LimitRange (apollo-airlines-limits) injects defaultRequest and default limits at admission time.",
        "kubelet guesses CPU usage.",
        "Jobs bypass ResourceQuota."
      ],
      answer: 0,
      explanation: "LimitRange applies namespace defaults to containers that omit requests or limits."
    }
  ]}
/>

Next: [Scheduling](./scheduling) shows how `kube-scheduler` picks worker nodes using taints, tolerations, and `nodeAffinity`.
