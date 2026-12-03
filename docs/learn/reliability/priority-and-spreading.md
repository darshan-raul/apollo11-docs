---
title: "Priority and spreading"
description: "Protect critical Apollo services with PriorityClass and spread replicas across worker nodes with topologySpreadConstraints and nodeTaintsPolicy: Honor."
---

# Priority and spreading

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Rank workload importance with **`PriorityClass`** (`apollo-airlines-app-critical` vs `app-low`).
- Spread replicas evenly across worker nodes with **`topologySpreadConstraints`** (`maxSkew: 1`).
- Understand `ScheduleAnyway` (`booking`) vs. `DoNotSchedule` + `nodeTaintsPolicy: Honor` (`search`).
:::

## 1. `PriorityClass`: deciding what stays when capacity runs out

In `stages/stage4/k8s/config/priorityclass.yaml`, Stage 4 defines two `PriorityClass` objects:
- `apollo-airlines-app-critical` (`1000000`) → assigned to `booking` and `search`.
- `apollo-airlines-app-low` (`-100000`) → assigned to `notification`.
- Everything else defaults to `0`.

If a cluster is full and a critical `booking` Pod cannot fit, `kube-scheduler` can **preempt** (delete) lower-priority Pods to free room—while never giving higher priority Pods extra CPU or lower latency at runtime.

## 2. `topologySpreadConstraints`: don't put all eggs on one worker

Without spreading rules, both replicas of `booking` could land on `apollo11-worker`, so losing that one worker drops `booking` completely. Stage 4 adds `topologySpreadConstraints` (`maxSkew: 1` across `kubernetes.io/hostname`):

- **`booking` (`whenUnsatisfiable: ScheduleAnyway`):** Prefers 1 replica per worker, **yet** still schedules the 2nd replica onto the surviving worker if one node is down.
- **`search` (`whenUnsatisfiable: DoNotSchedule` + `nodeTaintsPolicy: Honor`):** Enforces strict 1-per-node separation—refusing to put two `search` Pods on the same worker.

**Why `nodeTaintsPolicy: Honor` matters for `search`:** Without `nodeTaintsPolicy: Honor`, Kubernetes counts tainted nodes (like `apollo11-control-plane`, which has `0` `search` Pods) as empty domains—making `skew` appear > `1` and blocking `DoNotSchedule` Pods even on healthy workers!

*(Remember: `topologySpreadConstraints` only runs when scheduling a **new** Pod; recovering a downed node does not automatically rebalance already-running Pods until a rollout restart.)*

## Inspect priority and replica spread live

```bash
kubectl get priorityclass
kubectl get pods -n apollo-airlines-apps \
  -o custom-columns=NAME:.metadata.name,PRIORITY:.spec.priority,NODE:.spec.nodeName \
  --sort-by=.spec.priority
```

Confirm `booking` and `search` (`1000000`) each sit spread across `apollo11-worker` and `apollo11-worker2`, while `notification` sits at `-100000`.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: priority and spreading"
  questions={[
    {
      question: "Why does booking use whenUnsatisfiable: ScheduleAnyway while search uses DoNotSchedule?",
      options: [
        "ScheduleAnyway lets booking keep 2 replicas running on one surviving worker if the other node fails, whereas DoNotSchedule strictly blocks co-location.",
        "DoNotSchedule gives search more RAM.",
        "ScheduleAnyway disables probes."
      ],
      answer: 0,
      explanation: "Hard DoNotSchedule guarantees node separation at the risk of leaving extra replicas Pending when a node is unavailable."
    },
    {
      question: "Why does search-dep.yaml set nodeTaintsPolicy: Honor inside topologySpreadConstraints?",
      options: [
        "So tainted nodes that search cannot schedule onto (like control-plane) are excluded from skew math.",
        "To let search run on control-plane.",
        "To raise search's CPU limit."
      ],
      answer: 0,
      explanation: "Excluding untolerated tainted nodes stops an empty control-plane node from falsely blocking DoNotSchedule spread math."
    },
    {
      question: "If apollo11-worker2 restarts and later rejoins the cluster, does Kubernetes automatically rebalance Pods back onto it?",
      options: [
        "Yes—kube-scheduler continuously migrates running Pods.",
        "No—topologySpreadConstraints only runs when new Pods are scheduled; existing Pods stay where they are until restarted or descheduled.",
        "Only for PriorityClass critical Pods."
      ],
      answer: 1,
      explanation: "Scheduler placement is point-in-time at Pod creation."
    }
  ]}
/>

Next: [Disruption budgets](./disruption-budgets) protects `booking` and `frontend` during voluntary maintenance like `kubectl drain`.
