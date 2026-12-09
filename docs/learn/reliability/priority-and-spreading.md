---
title: "Priority and spreading"
description: "Configure PriorityClass preemption tiers and topologySpreadConstraints with nodeTaintsPolicy: Honor on Stage 4's booking and search Deployments."
---

# Priority and spreading

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Define **`PriorityClass`** importance tiers (`apollo-airlines-app-critical: 1000000` vs `apollo-airlines-app-low: -100000`) and understand preemption.
- Read real **`topologySpreadConstraints`** YAML for `booking` (`ScheduleAnyway`) vs `search` (`DoNotSchedule` + `nodeTaintsPolicy: Honor`).
- Do the exact 3-node skew math explaining why omitting `nodeTaintsPolicy: Honor` blocks scale-out on `kind`.
- Inspect live priority values and node spread across `apollo11-worker` and `apollo11-worker2`.
:::

## 1. `PriorityClass`: deciding what stays when capacity runs out

When worker nodes fill up, Kubernetes shouldn't treat passenger checkout (`booking`) and background notifications (`notification`) equally. `stages/stage4/k8s/config/priorityclass.yaml` creates two cluster-wide priority tiers:

```yaml
# stages/stage4/k8s/config/priorityclass.yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: apollo-airlines-app-critical
value: 1000000
globalDefault: false
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: apollo-airlines-app-low
value: -100000
```

Deployments opt in by setting `priorityClassName:` on their Pod spec (`booking` and `search` use `apollo-airlines-app-critical`; `notification` uses `apollo-airlines-app-low`; other services default to `0`):
- **What priority changes:** Only **scheduling order and preemption**. If a critical Pod cannot fit anywhere, `kube-scheduler` may evict lower-priority Pods to free room.
- **What priority does NOT change:** Higher-priority Pods do **not** get extra CPU shares or lower latency once running (that belongs to `resources.requests`/`limits`). Priority does still matter once running in one place: under node pressure, the kubelet evicts lower-priority Pods before higher-priority ones among Pods above their requests ([Requests, limits and pressure](./requests-limits-and-pressure)).
- **`preemptionPolicy: Never`** on a class keeps its Pods ahead in the scheduling queue but forbids them to evict anyone. Use it for important batch work that must not disrupt running services.
- **Preemption respects PDBs only on a best-effort basis:** the scheduler prefers victims whose eviction does not violate a PDB, but will violate one if there is no other way.

## 2. `topologySpreadConstraints`: spreading across worker nodes

Without spreading rules, both replicas of `booking` can land on `apollo11-worker`, so rebooting that one worker takes `booking` down completely. Compare the real Stage 4 specs in `booking-dep.yaml` vs `search-dep.yaml`:

```yaml
# stages/stage4/k8s/apps/booking/booking-dep.yaml (Pod spec, trimmed)
priorityClassName: apollo-airlines-app-critical
topologySpreadConstraints:
  - maxSkew: 1                           # Max difference in replica count between any two nodes
    topologyKey: kubernetes.io/hostname  # Spread unit = individual node
    whenUnsatisfiable: ScheduleAnyway    # Soft rule: still schedule if one worker is down
    labelSelector:
      matchLabels: {app: booking}
---
# stages/stage4/k8s/apps/search/search-dep.yaml (Pod spec, trimmed — carried into Stage 7 Helm chart)
priorityClassName: apollo-airlines-app-critical
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: DoNotSchedule     # Hard rule: refuse to violate skew > 1
    nodeTaintsPolicy: Honor              # Exclude untolerated tainted nodes (control-plane) from skew math!
    labelSelector:
      matchLabels: {app: search}
```

### Why `nodeTaintsPolicy: Honor` saves scale-out on 3-node clusters

<TopologySpreadViz />

Do the skew math on Apollo's 3-node `kind` cluster (`apollo11-control-plane` + `apollo11-worker` + `apollo11-worker2`):
1. Suppose `search` scales to `2` replicas (`1` on `worker`, `1` on `worker2`), and now HPA requests a **3rd replica** (just like Stage 7!).
2. **`control-plane` has a `NoSchedule` taint** that `search` does **not** tolerate, so `control-plane` always holds `0` `search` Pods.
3. **Without `nodeTaintsPolicy: Honor` (default `Ignore`):** Kubernetes counts `control-plane` (`0` Pods) as an eligible domain! Putting a 2nd Pod on `worker` creates `[worker=2, worker2=1, control-plane=0]` → `skew = 2 - 0 = 2 > maxSkew (1)` → **the 3rd Pod stays stuck `Pending` forever** even though both workers have plenty of free CPU!
4. **With `nodeTaintsPolicy: Honor`:** `kube-scheduler` excludes untolerated tainted nodes (`control-plane`) from the count → `[worker=2, worker2=1]` → `skew = 2 - 1 = 1 <= 1` → **the 3rd Pod schedules cleanly!**

*(Note also the scheduling boundary: `topologySpreadConstraints` runs **only when placing new Pods**—if a downed worker recovers later, Kubernetes does not automatically move already-running Pods back until a rollout or descheduler recreates them.)*

**Cordoned nodes count as tainted too.** `kubectl cordon` adds the `node.kubernetes.io/unschedulable:NoSchedule` taint, which `search` does not tolerate. With `Honor`, a cordoned worker drops out of the skew math, so during maintenance all `search` replicas can stack on the remaining worker instead of going `Pending`. That keeps the service up, at the cost of spread.

### Other spread fields you will meet

| Field | Default | When it matters |
|---|---|---|
| `nodeAffinityPolicy` | `Honor` | Nodes excluded by the Pod's `nodeSelector`/required affinity are left out of the skew math |
| `matchLabelKeys: [pod-template-hash]` | unset | During a rolling update, old and new ReplicaSet Pods both match `app: search`. With this key only Pods of the same ReplicaSet are counted, so old Pods don't block placement of new ones |
| `minDomains` | unset (1) | With `DoNotSchedule`, treat the spread as violated until at least this many domains (nodes) exist, forcing Pods to wait for more nodes rather than stack |

## Inspect schema, PriorityClasses, and live node spread

```bash
kubectl explain pod.spec.topologySpreadConstraints
kubectl get priorityclass
kubectl get pods -n apollo-airlines-apps \
  -o custom-columns=NAME:.metadata.name,PRIORITY:.spec.priority,CLASS:.spec.priorityClassName,NODE:.spec.nodeName \
  --sort-by=.spec.priority
```

Confirm `booking` (`1000000`) sits spread across `apollo11-worker` and `apollo11-worker2`, while `notification` sits at `-100000`.

To verify whether `kube-scheduler` actually preempted lower-priority Pods to make room for a critical Pod under capacity pressure, inspect `Preempted` events across the cluster:

```bash
kubectl get events -A --field-selector reason=Preempted
```

On an idle lab cluster this list is usually empty: kind nodes report the host's full CPU count, so nothing is ever short. To see preemption happen, and to break and repair `search`'s spread rule, work through [Watch scheduler preemption happen](../../operate/drains-and-disruptions.md#watch-scheduler-preemption-happen) and [Task 6: Predict topology spread across taints and cordons](../../operate/drains-and-disruptions.md#task-6-predict-topology-spread-across-taints-and-cordons) in Operate drains, disruptions and probe failures.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: priority and spreading"
  questions={[
    {
      question: "Why does search-dep.yaml set nodeTaintsPolicy: Honor inside topologySpreadConstraints?",
      options: [
        "So tainted nodes search cannot schedule onto (like control-plane with 0 Pods) are excluded from maxSkew calculations instead of blocking a 3rd replica.",
        "To let search run on apollo11-control-plane.",
        "To disable PriorityClass preemption."
      ],
      answer: 0,
      explanation: "With DoNotSchedule and maxSkew: 1, counting an untolerated control-plane node as 0 blocks putting a 2nd replica on any worker."
    },
    {
      question: "Why does booking choose whenUnsatisfiable: ScheduleAnyway while search uses DoNotSchedule?",
      options: [
        "ScheduleAnyway lets booking keep both replicas running on one surviving worker if the second worker fails, whereas DoNotSchedule refuses to co-locate.",
        "DoNotSchedule gives search more CPU.",
        "ScheduleAnyway disables probes."
      ],
      answer: 0,
      explanation: "Hard DoNotSchedule guarantees strict node isolation at the cost of Pending Pods if fewer healthy nodes exist."
    },
    {
      question: "Does giving booking PriorityClass 1000000 give its Pods faster CPU execution than priority 0 Pods on the same node?",
      options: [
        "Yes—PriorityClass controls Linux cgroup CPU shares.",
        "No—PriorityClass governs scheduling order and eviction/preemption under node pressure, never runtime CPU speed.",
        "Only if requests < limits."
      ],
      answer: 1,
      explanation: "PriorityClass acts in kube-scheduler; runtime CPU/memory bounds come strictly from resources.requests and limits."
    },
    {
      question: "After apollo11-worker2 reboots and rejoins Ready, does Kubernetes automatically migrate half of booking's running Pods back onto it?",
      options: [
        "Yes—topologySpreadConstraints continuously rebalances running Pods.",
        "No—topologySpreadConstraints only evaluates at Pod scheduling time; running Pods stay put until recreated.",
        "Only for StatefulSets."
      ],
      answer: 1,
      explanation: "Scheduler constraints never move already-running Pods automatically."
    }
  ]}
/>

Next: [Disruption budgets](./disruption-budgets) protects `booking` and `frontend` during voluntary maintenance like `kubectl drain`.
