---
title: "Stage 4 — Flight Control: Know When to Wait, Help, and Land"
sidebar_label: "Mission briefing"
---

# Stage 4 · Flight Control: reliability

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage4`, 149/149 verify checks)
- **Prerequisites:** [Stage 3 · Mission Data](./mission-data) (StatefulSets, PVCs, Envoy Gateway + MetalLB stack)
- **Estimated study time:** 4–5 hours (6 chapters + Stage 4 walkthrough)
- **Architectural shift:** Best-effort Pods with abrupt `SIGTERM` termination → production-hardened workloads with startup/liveness/readiness probes, `preStop` drains, Guaranteed QoS (`requests == limits`), `LimitRange`/`ResourceQuota`, `PriorityClass`, placement rules, and `PodDisruptionBudget`s
:::

## The mission problem

Even with stable networking (Stage 2) and persistent databases (Stage 3), Apollo Airlines still drops passenger requests during routine operations. A slow-starting container can be killed prematurely or receive traffic before its database pool is ready. During a rolling update, Kubernetes sends `SIGTERM` to a terminating Pod at the same time it asynchronously removes that Pod from `EndpointSlice`s and Envoy/kube-proxy routing tables—causing in-flight requests to hit a closed socket.

Worse, without resource bounds or placement policy, a noisy workload can starve `booking`, all replicas of a service can land on one worker node, and a voluntary node drain can evict the last healthy replica simultaneously. Stage 4 gives Kubernetes the exact lifecycle, resource, scheduling, and disruption contracts needed to start, stop, and move Pods without dropping live traffic.

## What changes in this module

```mermaid
flowchart TB
  subgraph LIFECYCLE["Per-Pod Lifecycle & QoS (all 10 workloads)"]
    P["3 Probes<br/>startup · liveness · readiness"]
    D["Graceful Drain<br/>preStop sleep 5 inside terminationGracePeriodSeconds<br/>+ SIGTERM HTTP shutdown"]
    Q["Guaranteed QoS<br/>requests == limits (CPU & Memory)"]
  end
  subgraph GOV["Namespace Governance & Placement"]
    LR["LimitRange & ResourceQuota"]
    PC["PriorityClasses<br/>app-critical (1000000) · app-low (-100000)"]
    PL["Tolerations · nodeAffinity<br/>topologySpreadConstraints (maxSkew: 1)"]
    PDB["PodDisruptionBudgets<br/>Eviction API guard"]
  end
  LIFECYCLE --> GOV
```

### Reliability controls added across all 10 workloads

| Control dimension | Stage 4 configuration | Operational guarantee |
|---|---|---|
| **Health probes** | `/healthz/startup`, `/healthz/live`, `/healthz/ready` (apps); `pg_isready` / `redis-cli ping` (StatefulSets) | Separates bootstrap window, crash recovery, and traffic gating |
| **Graceful drain** | `preStop: sleep 5` + 30s `SIGTERM` HTTP server shutdown inside `terminationGracePeriodSeconds` | Lets EndpointSlices and Envoy de-register the Pod before closing sockets |
| **Resource QoS & quotas** | `requests == limits` (`Guaranteed` QoS) + `LimitRange` + `ResourceQuota` | Predictable cgroup bounds and default injection for one-off Jobs |
| **Placement & priority** | `PriorityClass` (`app-critical`, `app-low`), `tolerations`, `nodeAffinity`, `topologySpreadConstraints` | Protects flagship `booking`/`search` and spreads replicas across worker nodes |
| **Disruption guard** | `PodDisruptionBudget` (`booking-pdb`, `frontend-pdb`) | Blocks voluntary evictions that would violate minimum availability |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Probes](../learn/reliability/probes) | `/healthz/startup`, `/healthz/live`, `/healthz/ready`, and exec probes (`pg_isready` / `redis-cli ping`) | 35 min |
| 2 | [Termination and draining](../learn/reliability/termination-and-draining) | Async endpoint removal race, `preStop` executing inside `terminationGracePeriodSeconds`, and SIGTERM HTTP drain | 35 min |
| 3 | [Requests, limits and pressure](../learn/reliability/requests-limits-and-pressure) | CPU throttling vs OOMKill, QoS classes, node-pressure eviction scoring, `LimitRange`, and `ResourceQuota` | 35 min |
| 4 | [Scheduling](../learn/reliability/scheduling) | Scheduler filtering/scoring, taints & tolerations, and `nodeAffinity` placement rules | 30 min |
| 5 | [Priority and spreading](../learn/reliability/priority-and-spreading) | `PriorityClass` preemption and `topologySpreadConstraints` (`maxSkew: 1`, `nodeTaintsPolicy: Honor`) | 30 min |
| 6 | [Disruption budgets](../learn/reliability/disruption-budgets) | Voluntary vs involuntary disruptions, `PodDisruptionBudget`, and the Eviction API | 30 min |

## Hands-on walkthrough & lab track

Follow the [Stage 4 walkthrough](../stage-4) from `Apollo11/stages/stage4` (including the optional `Apollo11/learner-work/stage4/` author-before-bootstrap exercise on `booking-dep.yaml` + `booking-pdb.yaml`, validated offline with `bash learner-work/stage4/check.sh`).

In the walkthrough you will:
- **Build & deploy** all 10 upgraded workloads with distinct probe paths, `preStop: sleep 5`, Guaranteed QoS tiers, `LimitRange`/`ResourceQuota`, `PriorityClass`es, `topologySpreadConstraints`, and `PodDisruptionBudget`s.
- **Inspect** probe configurations, cgroup memory/CPU limits, `qosClass: Guaranteed`, Pod placement across worker nodes, and `PDB` `ALLOWED DISRUPTIONS`.
- **Break & recover** by simulating failing readiness vs liveness probes, running a zero-drop rolling restart under continuous HTTP load, testing a blocked Eviction API request against a `PDB`, tackling the blind `scripts/fault-drill.sh` scenarios (`bad-readiness-path`, `bad-liveness-path`, `missing-redis-url`, `taint-block`, `oom-limit`), and running `scripts/verify.sh` (149 checks).

## Readiness gate: before you move on

You are ready for Stage 5 when you can answer these without checking notes:

1. A Pod's `readinessProbe` fails vs its `livenessProbe` fails: what exact action does the kubelet take in each case?
2. Why does a `preStop: sleep 5` hook prevent `502`/`503` errors during a rolling update, and does that 5-second sleep run *inside* or *in addition to* `terminationGracePeriodSeconds`?
3. When every container in a Pod sets `requests == limits` for CPU and memory, which QoS class does it receive—and why is QoS not a strict, absolute eviction ladder on its own?
4. How does `nodeTaintsPolicy: Honor` change `topologySpreadConstraints` math when a worker node is tainted?
5. A `PodDisruptionBudget` specifies `minAvailable: 1` for a Deployment with 1 ready replica. What happens when `kubectl drain` calls the Eviction API?
