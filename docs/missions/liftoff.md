---
title: "Stage 1 — Liftoff: Keep Apollo in the Air"
sidebar_label: "Mission briefing"
---

# Stage 1 · Liftoff: workloads

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage1`, 197/197 verify checks)
- **Prerequisites:** [Ignition](./ignition) — builds directly on [ReplicaSets](../learn/cluster/replicasets) and [Deployments](../learn/cluster/deployments)
- **Estimated study time:** 3.5–4.5 hours (6 chapters + Stage 1 walkthrough + Flight Deck tools)
- **Architectural shift:** One bare BusyBox Pod → all 10 Apollo Airlines workloads running in the `apollo-airlines` namespace as Deployments, ClusterIP Services, ConfigMaps, Secrets, ServiceAccounts, and bounded init Jobs
:::

## The mission problem

In Ignition, deleting a bare Pod left it gone forever. Real Apollo Airlines services cannot depend on a human re-running `kubectl apply` every time a process dies or a node restarts. Worse, even when a Deployment replaces a dead `booking` Pod, the new Pod gets a new name and a new IP address—so hardcoded IP addresses break immediately.

Stage 1 moves all 10 Apollo components onto Kubernetes inside a single namespace (`apollo-airlines`). Deployments keep desired replicas alive, ClusterIP Services decouple callers from ephemeral Pod IPs, ConfigMaps and Secrets inject runtime configuration, dedicated ServiceAccounts isolate workload identity, and Jobs run finite database initialization once instead of looping forever.

## What changes in this module

```mermaid
flowchart TB
  subgraph NS["Namespace: apollo-airlines (42 rendered resources)"]
    direction LR
    CFG["ConfigMap + Secret<br/>+ 13 ServiceAccounts"]
    JOBS["3 Bounded Init Jobs<br/>schema & 186 flight rows"]
    subgraph APPS["6 App Deployments + ClusterIP Services"]
      A["identity · flight · booking<br/>search · notification · frontend"]
    end
    subgraph INFRA["4 Infra Deployments + ClusterIP Services"]
      I["identity-db · flight-db<br/>booking-db · redis (emptyDir)"]
    end
    CFG -.->|"env & identity"| APPS
    JOBS -->|"psql ON_ERROR_STOP"| INFRA
    APPS -->|"Service DNS"| INFRA
  end
```

### Kubernetes objects deployed in Stage 1

| Object kind | Count | Purpose in Apollo Airlines |
|---|---|---|
| **`Deployment`** | 10 | Self-healing replica management for all 6 apps and 4 infra components (with rolling updates & rollbacks) |
| **`Service` (`ClusterIP`)** | 10 | Stable internal virtual IP and DNS name that tracks only ready Pod endpoints |
| **`ConfigMap` & `Secret`** | 5 | Non-sensitive ports/URLs (`ConfigMap`), DB/JWT credentials (`Secret`), and SQL init scripts |
| **`ServiceAccount`** | 13 | Dedicated workload identities with `automountServiceAccountToken: false` |
| **`Job`** | 3 | Strict, bounded PostgreSQL schema and seed runs (`psql` with `ON_ERROR_STOP`, 186 flight rows across 31 days) |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Services and readiness](../learn/workloads/services-and-readiness) | Stable ClusterIP names, label selectors, and routing only to ready Pod endpoints | 30 min |
| 2 | [ConfigMaps and Secrets](../learn/workloads/configmaps-and-secrets) | Decoupling runtime env with ConfigMaps/Secrets, `$(VAR)` ordering, and restart rules | 25 min |
| 3 | [Namespaces and workload identity](../learn/workloads/workload-identity-and-namespaces) | Namespace scope and disabling default ServiceAccount token automounts | 20 min |
| 4 | [Jobs and initialization](../learn/workloads/jobs-and-initialization) | Finite run-to-completion work (`psql` with `ON_ERROR_STOP`) vs always-on Deployments | 25 min |
| 5 | [Rollouts and rollback](../learn/workloads/rollouts-and-rollback) | Deployment revision history, `maxUnavailable`/`maxSurge`, failed rollouts, and `kubectl rollout undo` | 30 min |
| 6 | [Ephemeral state](../learn/workloads/ephemeral-state) | Why replacing a database Pod backed by `emptyDir` wipes bookings—the exact limit Stage 3 solves | 25 min |

## Hands-on walkthrough & lab track

Run the [Stage 1 walkthrough](../stage-1) from `Apollo11/stages/stage1`.

<LabCard
  title="Stage 1: Deploy Apollo Airlines & Author Offline Manifests"
  badge="OFFLINE + LIVE"
  directory="Apollo11"
  command="bash learner-work/stage1/check.sh && bash stages/stage1/scripts/apply.sh && bash stages/stage1/scripts/verify.sh"
  environment="kind-apollo11 (namespace: apollo-airlines)"
  duration="30–40 min"
  verify="Offline manifests pass check.sh, all 10 workloads Ready, and verify.sh passes."
  walkthroughTo="/docs/stage-1"
  walkthroughLabel="Open Stage 1 walkthrough →"
/>

In the walkthrough you will:
- **Author first (optional offline lab):** Practice writing `booking-cm.yaml`, `booking-dep.yaml`, and `booking-svc.yaml` (`type: ClusterIP`) from scratch in `Apollo11/learner-work/stage1/` and validate them offline with `bash learner-work/stage1/check.sh`.
- **Build & deploy** all 35 manifests (42 resources) with `scripts/apply.sh`, loading all 6 non-root images into `kind` and running the 3 strict init Jobs.
- **Inspect** ReplicaSet ownership, ClusterIP endpoints, 13 ServiceAccounts with `automountServiceAccountToken: false`, and end-to-end passenger booking calls.
- **Break & recover** by deleting a live Pod to watch replacement identity/IP turnover, triggering a broken image rollout, rolling back with `kubectl rollout undo`, and running `scripts/verify.sh` (197 checks).

### Flight deck: the tools you'll use from here on

After the walkthrough, and **before you tear Stage 1 down**, learn the daily operator instruments against the same running airline:

1. [kubectl: zero to hero](../flight-deck/kubectl-zero-to-hero) — API discovery, selectors, JSONPath, watches, log streaming, and server-side dry runs.
2. [Contexts and a second cluster](../flight-deck/contexts-and-clusters) — spinning up a side `kind` cluster, managing kubeconfig contexts, and preventing cross-cluster mistakes.
3. [k9s](../flight-deck/k9s) — running every Ignition and Stage 1 inspection inside a fast terminal UI.
4. [Headlamp](../flight-deck/headlamp) — visual cluster inspection and live object-relationship graphs.

## Readiness gate: before you move on

<KnowledgeCheck
  title="Stage 1 readiness check"
  questions={[
    {
      question: "Which field actually establishes ownership of a Pod by a specific ReplicaSet?",
      options: [
        "metadata.labels alone",
        "metadata.ownerReferences (backed by matching labels)",
        "spec.serviceAccountName"
      ],
      answer: 1,
      explanation: "Selectors match labels, while metadata.ownerReferences records the owning controller UID for lifecycle and garbage collection."
    },
    {
      question: "When a booking Pod is deleted and replaced by its Deployment, what stays stable?",
      options: [
        "Pod name and Pod IP",
        "The booking Service ClusterIP and DNS name",
        "The container's ephemeral writable layer"
      ],
      answer: 1,
      explanation: "The replacement Pod gets a new name and IP, while the ClusterIP Service keeps its stable virtual IP and DNS name."
    },
    {
      question: "Why is database initialization implemented as a Job rather than a Deployment?",
      options: [
        "Jobs run finite work to completion (exit 0), whereas Deployments restart exited containers forever.",
        "Deployments cannot mount ConfigMaps.",
        "Jobs bypass etcd persistence."
      ],
      answer: 0,
      explanation: "Schema creation and seeding should execute once to completion rather than looping in a Deployment."
    },
    {
      question: "What does deleting a booking-db Pod in Stage 1 lose, even though the Service stays reachable?",
      options: [
        "Nothing—ClusterIP Services store database rows.",
        "All passenger bookings written after seeding, because Stage 1 databases still use emptyDir.",
        "The Deployment YAML manifest."
      ],
      answer: 1,
      explanation: "emptyDir is tied to the Pod's lifetime; replacing the Pod creates a fresh empty database."
    }
  ]}
/>
