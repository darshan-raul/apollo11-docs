---
title: "Stage 1 — Liftoff: Keep Apollo in the Air"
sidebar_label: "Mission briefing"
---

# Stage 1 · Liftoff: workloads

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage1`, 197/197 verify checks)
- **Prerequisites:** [Ignition](./ignition) — builds directly on [ReplicaSets](../learn/cluster/replicasets) and [Deployments](../learn/cluster/deployments)
- **Estimated study time:** about 2.5 hours for the 7 chapters (table below) and 1–1.5 hours for the Stage 1 walkthrough and its lab, plus 3–5 hours for the flight deck tools and Operate runbooks
- **Architectural shift:** One bare BusyBox Pod → all 10 Apollo Airlines workloads running in the `apollo-airlines` namespace as Deployments, ClusterIP Services, ConfigMaps, Secrets, ServiceAccounts, and bounded init Jobs
:::

## The mission problem

In Ignition, deleting a bare Pod left it gone forever. Real Apollo Airlines services cannot depend on a human re-running `kubectl apply` every time a process dies or a node restarts. Worse, even when a Deployment replaces a dead `booking` Pod, the new Pod gets a new name and a new IP address—so hardcoded IP addresses break immediately.

Stage 1 moves all 10 Apollo components onto Kubernetes inside a single namespace (`apollo-airlines`). Deployments keep desired replicas alive, ClusterIP Services decouple callers from ephemeral Pod IPs, ConfigMaps and Secrets inject runtime configuration, dedicated ServiceAccounts isolate workload identity, and Jobs run finite database initialization once instead of looping forever.

## What changes in this module

<ArchitectureCanvas
  title="Stage 1: Apollo Airlines in Namespace apollo-airlines (42 Resources)"
  subtitle="Deployments keep Pods alive, ClusterIP Services provide internal DNS, and ConfigMaps/Secrets/ServiceAccounts/Jobs wire startup."
  flow={["ConfigMap + Secret + 13 SAs", "3 Init Jobs (psql)", "10 Deployments", "10 ClusterIP Services", "kubectl port-forward"]}
  zones={[
    {
      id: "config",
      title: "Config, Identity & Bootstrap",
      subtitle: "Shared wiring",
      tone: "control",
      items: [
        {
          id: "cfg",
          name: "ConfigMap & Secret",
          badge: "5 objects",
          sublabel: "apollo-airlines-config · secrets · init SQL",
          tone: "control",
          connectsTo: ["apps"],
          detail: "Decouples ports, service URLs, and POSTGRES_PASSWORD / JWT_SECRET from container images. Edits require a rollout restart to reach env vars."
        },
        {
          id: "sa",
          name: "13 ServiceAccounts",
          badge: "Identity",
          sublabel: "automountServiceAccountToken: false",
          tone: "warn",
          connectsTo: ["apps"],
          detail: "Gives every app, database, and seed Job its own Kubernetes identity without mounting unused API bearer tokens into containers."
        },
        {
          id: "jobs",
          name: "3 Bounded Init Jobs",
          badge: "Job",
          sublabel: "psql ON_ERROR_STOP · 186 flights",
          tone: "edge",
          connectsTo: ["postgres"],
          detail: "Runs PostgreSQL schema creation and seeding once to completion (backoffLimit bounded) instead of looping inside a Deployment."
        }
      ]
    },
    {
      id: "apps-zone",
      title: "Application Tier",
      subtitle: "6 Deployments + 6 ClusterIPs",
      tone: "worker",
      items: [
        {
          id: "apps",
          name: "6 App Services",
          badge: "2 replicas",
          sublabel: "identity · flight · booking · search · notification · frontend",
          tone: "workload",
          connectsTo: ["postgres", "redis"],
          detail: "Each runs under a Deployment + ReplicaSet and exposes an internal ClusterIP Service. Local inspection uses kubectl port-forward (127.0.0.1:3000, 8080–8083)."
        }
      ]
    },
    {
      id: "infra-zone",
      title: "Data Tier (Ephemeral in Stage 1)",
      subtitle: "4 Deployments + 4 ClusterIPs",
      tone: "data",
      items: [
        {
          id: "postgres",
          name: "3 PostgreSQL DBs",
          badge: "emptyDir",
          sublabel: "identity-db · flight-db · booking-db",
          tone: "data",
          detail: "Reached over internal Service DNS (booking-db:5432), but backed by emptyDir—deleting a DB Pod wipes all tables until Stage 3."
        },
        {
          id: "redis",
          name: "Redis Cache",
          badge: "Pure RAM",
          sublabel: "redis (zero volumes)",
          tone: "warn",
          detail: "Runs with no volume at all—loses keys on either an in-Pod container crash or Pod deletion."
        }
      ]
    }
  ]}
/>

### Kubernetes objects deployed in Stage 1

| Object kind | Count | Purpose in Apollo Airlines |
|---|---|---|
| **`Namespace`** | 1 | `apollo-airlines` — naming, DNS, and teardown boundary for all 41 workload/config objects |
| **`Deployment`** | 10 | Self-healing replica management for all 6 apps and 4 infra components (with rolling updates & rollbacks) |
| **`Service` (`ClusterIP`)** | 10 | Stable internal virtual IP and DNS name that tracks only ready Pod endpoints |
| **`ConfigMap` & `Secret`** | 5 | Non-sensitive ports/URLs (`ConfigMap`), DB/JWT credentials (`Secret`), and SQL init scripts |
| **`ServiceAccount`** | 13 | Dedicated workload identities with `automountServiceAccountToken: false` |
| **`Job`** | 3 | Strict, bounded PostgreSQL schema and seed runs (`psql` with `ON_ERROR_STOP`, 186 flight rows across 31 days) |

## Chapter roadmap

*(Tip: Stage 1 examples use flags like `-o jsonpath` and `kubectl patch`. Whenever a flag looks unfamiliar, jump to Sections 2 and 4 of [kubectl: zero to hero](../flight-deck/kubectl-zero-to-hero).)*

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| — | [kubectl: zero to hero](../flight-deck/kubectl-zero-to-hero) | How `kubectl` works and how to write your own read commands (selectors, JSONPath, watches, debug, dry-runs). Needs Stage 1 running: skim it now, run it after the walkthrough | 60 min |
| 1 | [Services and readiness](../learn/workloads/services-and-readiness) | Deploy Stage 1, inspect `ClusterIP` Services & `EndpointSlice`s, and prove broken selectors | 20 min |
| 2 | [ConfigMaps and Secrets](../learn/workloads/configmaps-and-secrets) | Separate runtime URLs from credentials, `$(VAR)` order, and why Pods need a restart | 20 min |
| 3 | [Namespaces and workload identity](../learn/workloads/workload-identity-and-namespaces) | Namespace boundaries and why Apollo disables default API tokens on all 13 ServiceAccounts | 15 min |
| 4 | [Jobs and initialization](../learn/workloads/jobs-and-initialization) | Run finite DB seeding once (`ON_ERROR_STOP=1`), trigger a bounded Job failure, then write your own Job | 30 min |
| 5 | [DaemonSets, CronJobs, and native sidecars](../learn/workloads/daemonsets-cronjobs-and-sidecars) | Node-per-Pod agents, scheduled Jobs (`concurrencyPolicy`), and `initContainers` with `restartPolicy: Always` | 25 min |
| 6 | [Rollouts and rollback](../learn/workloads/rollouts-and-rollback) | What triggers a rollout vs. what does not, history, and `kubectl rollout undo` | 20 min |
| 7 | [Ephemeral state](../learn/workloads/ephemeral-state) | Delete `booking-db` and watch `emptyDir` wipe all tables even as it shows `1/1 Running` | 20 min |

## Hands-on walkthrough & lab track

Run the [Stage 1 walkthrough](../stage-1) from `Apollo11/stages/stage1`.

<LabCard
  title="Stage 1: Author Manifests & Deploy Apollo Airlines"
  badge="AUTHOR + LIVE"
  directory="Apollo11"
  command="export KUBE_CONTEXT=kind-apollo11 && bash learner-work/stage1/check.sh && bash stages/stage1/scripts/apply.sh && bash stages/stage1/scripts/verify.sh"
  environment="kind-apollo11 (namespace: apollo-airlines)"
  duration="30–40 min"
  verify="Your authored manifests pass check.sh, all 10 workloads Ready, and 197/197 verify checks pass."
  walkthroughTo="/docs/stage-1"
  walkthroughLabel="Open Stage 1 walkthrough →"
/>

In this module you will:
- **Author and deploy:** write `booking`'s ConfigMap, Deployment and `ClusterIP` Service from starter templates in `Apollo11/learner-work/stage1/`, validate them offline with `bash learner-work/stage1/check.sh`, then run them as a separate `booking-lab` copy next to the real airline and prove `/readyz` returns `{"status":"ok"}` ([how](../stage-1#run-your-manifests-next-to-the-real-booking-after-step-2)).
- **Build & deploy** all 42 objects (1 Namespace plus 41 inside it, from 30 manifest files) with `stages/stage1/scripts/apply.sh`.
- **Inspect, break & recover** live endpoints, ConfigMap reloads, tokenless ServiceAccounts, bounded Jobs, rollouts, and `emptyDir` data loss, then confirm with `scripts/verify.sh` (197 checks).

### Flight deck: your daily cluster tools

Once Stage 1 is running—and **before tearing it down**—try the daily cluster UIs against the live airline:

1. [kubectl: zero to hero](../flight-deck/kubectl-zero-to-hero) — read anything in the cluster with your own commands.
2. [Contexts and a second cluster](../flight-deck/contexts-and-clusters) — preventing cross-cluster mistakes.
3. [k9s](../flight-deck/k9s) — fast terminal UI: inspect Apollo live, then operate a sandbox Deployment.
4. [Headlamp](../flight-deck/headlamp) — graphical UI: relationship map, logs, shell, scale and restart.

### Operate on your own

The flight deck only inspects. These runbooks make you change and fix things; work through them in this order (each page's **Next** link follows it):

1. [Write and change workloads with kubectl](../operate/kubectl-from-blank.md) — every object and mutating verb from an empty file.
2. [Debug broken workloads](../operate/debugging-workloads.md) — create a fault deck and diagnose nine hidden faults with the evidence ladder.
3. [Operate with k9s and Headlamp](../operate/k9s-and-headlamp.md) — scale, edit, shell, port-forward and diagnose from the UIs. It ends by sending you back to [Stage 1: Clean up](../stage-1#clean-up).

[Operate kind clusters](../operate/kind-operations.md) belongs to Ignition; revisit it if you skipped it.

**Start reading:** [Services and readiness](../learn/workloads/services-and-readiness) to deploy Stage 1 first (the flight deck pages assume it is running), or skim [kubectl: zero to hero](../flight-deck/kubectl-zero-to-hero).
