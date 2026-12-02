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

<ArchitectureCanvas
  title="Stage 4: Lifecycle, Resource Governance, Placement & Disruption Controls"
  subtitle="Every Apollo workload gains probes, zero-drop draining, Guaranteed QoS, quotas, topology spread, and PDB protection."
  flow={["startup -> live + ready", "preStop + SIGTERM drain", "Guaranteed QoS + Quotas", "Priority + Topology Spread", "PDB Eviction Guard"]}
  zones={[
    {
      id: "pod",
      title: "Per-Pod Lifecycle & QoS",
      subtitle: "All 10 workloads",
      tone: "worker",
      items: [
        {
          id: "probes",
          name: "3 Decoupled Probes",
          badge: "Health",
          sublabel: "/healthz/startup · /live · /ready",
          tone: "data",
          connectsTo: ["drain"],
          detail: "Startup gates boot; readiness gates EndpointSlices without restarts; liveness restarts wedged processes. DBs use pg_isready and redis-cli ping."
        },
        {
          id: "drain",
          name: "Graceful Termination",
          badge: "30s grace",
          sublabel: "preStop: sleep 5 + SIGTERM drain",
          tone: "edge",
          detail: "preStop holds the Pod open while Envoy and kube-proxy remove its IP asynchronously, then SIGTERM drains in-flight requests cleanly."
        },
        {
          id: "qos",
          name: "Guaranteed QoS",
          badge: "requests == limits",
          sublabel: "Predictable cgroup CPU/RAM",
          tone: "control",
          connectsTo: ["quota"],
          detail: "Matching CPU and memory requests to limits locks Guaranteed QoS, preventing memory overcommit while isolating noisy-neighbor throttling."
        }
      ]
    },
    {
      id: "cluster",
      title: "Namespace Governance & Placement",
      subtitle: "Scheduler + Eviction API",
      tone: "control",
      items: [
        {
          id: "quota",
          name: "LimitRange & ResourceQuota",
          badge: "Guardrails",
          sublabel: "Namespace CPU/RAM ceilings",
          tone: "warn",
          detail: "Injects safe defaults onto unbounded containers/Jobs and caps total namespace compute so runaway workloads cannot starve the cluster."
        },
        {
          id: "place",
          name: "Priority & Topology Spread",
          badge: "maxSkew: 1",
          sublabel: "app-critical · nodeTaintsPolicy: Honor",
          tone: "control",
          connectsTo: ["pdb"],
          detail: "PriorityClasses protect booking/search, nodeAffinity/tolerations guide placement, and topologySpreadConstraints distribute replicas across worker nodes."
        },
        {
          id: "pdb",
          name: "PodDisruptionBudgets",
          badge: "Eviction API",
          sublabel: "booking-pdb · frontend-pdb",
          tone: "data",
          detail: "Blocks kubectl drain and voluntary evictions whenever removing a Pod would violate minimum available replicas."
        }
      ]
    }
  ]}
/>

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

<LabCard
  title="Stage 4: Probes, QoS, Scheduling & Disruption Drills"
  badge="OFFLINE + 149 CHECKS"
  directory="Apollo11"
  command="bash learner-work/stage4/check.sh && bash stages/stage4/scripts/apply.sh && bash stages/stage4/scripts/verify.sh"
  environment="kind-apollo11 (2 worker nodes)"
  duration="40–45 min"
  verify="All Pods Guaranteed QoS, spread across workers, PDB active, and verify.sh passes."
  walkthroughTo="/docs/stage-4"
  walkthroughLabel="Open Stage 4 walkthrough →"
/>

In the walkthrough you will:
- **Build & deploy** all 10 upgraded workloads with distinct probe paths, `preStop: sleep 5`, Guaranteed QoS tiers, `LimitRange`/`ResourceQuota`, `PriorityClass`es, `topologySpreadConstraints`, and `PodDisruptionBudget`s.
- **Inspect** probe configurations, cgroup memory/CPU limits, `qosClass: Guaranteed`, Pod placement across worker nodes, and `PDB` `ALLOWED DISRUPTIONS`.
- **Break & recover** by simulating failing readiness vs liveness probes, running a zero-drop rolling restart under continuous HTTP load, testing a blocked Eviction API request against a `PDB`, tackling the blind `scripts/fault-drill.sh` scenarios (`bad-readiness-path`, `bad-liveness-path`, `missing-redis-url`, `taint-block`, `oom-limit`), and running `scripts/verify.sh` (149 checks).

## Readiness gate: before you move on

<KnowledgeCheck
  title="Stage 4 readiness check"
  questions={[
    {
      question: "What action does kubelet take when readinessProbe fails vs. when livenessProbe fails?",
      options: [
        "Both restart the container immediately.",
        "Failing readiness removes the Pod from Service endpoints; failing liveness restarts the container.",
        "Failing liveness deletes the Deployment."
      ],
      answer: 1,
      explanation: "Readiness gates traffic routing via EndpointSlices; liveness restarts a wedged container."
    },
    {
      question: "How does a preStop: sleep 5 hook run relative to terminationGracePeriodSeconds?",
      options: [
        "It runs inside terminationGracePeriodSeconds alongside SIGTERM.",
        "It runs after terminationGracePeriodSeconds expires.",
        "It pauses kube-apiserver before deleting the Pod."
      ],
      answer: 0,
      explanation: "preStop consumes part of terminationGracePeriodSeconds (30s in Apollo), giving kube-proxy time to remove the endpoint before SIGTERM stops the server."
    },
    {
      question: "A Deployment has 1 ready replica and a PDB with minAvailable: 1. What happens when kubectl drain calls the Eviction API?",
      options: [
        "The Pod is evicted immediately.",
        "The Eviction API rejects the eviction (HTTP 429) because allowing it would drop below minAvailable.",
        "The PDB scales the Deployment to 2 automatically."
      ],
      answer: 1,
      explanation: "PodDisruptionBudgets block voluntary evictions that would breach the minimum available replicas."
    }
  ]}
/>
