---
title: "Priority and spreading"
description: "PriorityClasses decide who keeps a place when the cluster is full; topology spread decides how replicas are laid out so one node failure doesn't take a service down."
---

# Priority and spreading

*Stage 4 · Flight Control*

:::info[What you will learn]
- Explain how `PriorityClass` values drive both scheduling queue order and **preemption** when cluster capacity is exhausted.
- Calculate topology spread **skew** (`count(domain) - min_count`) and choose accurately between `whenUnsatisfiable: ScheduleAnyway` and `DoNotSchedule`.
- Compare Apollo Airlines' placement policy across `booking`, `search`, and `notification` in `stages/stage4/`.
- Verify resolved Pod priorities, node spread across workers, and point-in-time rebalancing limits.
:::

## Why capacity saturation starves critical services and co-location breaks HA

[Scheduling and placement](./scheduling) determines which nodes *can* run a Pod. In production, two failure modes still take Apollo Airlines down even when every Pod has valid requests and tolerations:

1. **Cluster saturation starves critical services:** When worker capacity fills up (e.g., after a worker node crashes and its Pods reschedule onto the remaining worker), `kube-scheduler` has no idea that `booking` (revenue-generating passenger reservations) matters more than `notification` (asynchronous fan-out). Without priority, `booking` sits `Pending` while `notification` occupies the last `200m` CPU.
2. **Co-located replicas defeat redundancy:** Running `replicas: 2` for `booking` protects against a single container crash—not a node crash. If `kube-scheduler` places both `booking` Pods on `apollo11-worker` and that node loses power, 100% of `booking` goes down simultaneously.

Kubernetes solves these two independent problems with **`PriorityClass`** (capacity contention) and **`topologySpreadConstraints`** (failure-domain distribution).

## How PriorityClass preemption and topology skew math work

### 1. `PriorityClass` and preemption

A `PriorityClass` (`scheduling.k8s.io/v1`) is a cluster-scoped object mapping a name to a 32-bit integer (`<= 1,000,000,000` for user workloads; `2,000,000,000+` is reserved for `system-cluster-critical` and `system-node-critical`).

1. **Admission resolution:** When a Pod specifies `spec.priorityClassName`, the `Priority` admission controller resolves the integer value and writes it into `spec.priority`. Pods without a `priorityClassName` receive `0` (unless a `PriorityClass` sets `globalDefault: true`).
2. **Queue ordering:** `kube-scheduler` pops higher-priority Pods from the scheduling queue first.
3. **Preemption (when Filter returns 0 feasible nodes):** If a high-priority Pod cannot fit anywhere, the scheduler runs the `PostFilter` (`DefaultPreemption`) plugin:

<FlowStepper
  title="Priority Preemption Flow (booking 1,000,000 vs. notification -100,000)"
  subtitle="When no node has free headroom, kube-scheduler simulates evicting lower-priority Pods, chooses the cleanest victim node, and nominates the preemptor."
  viewBox="0 0 760 225"
  nodes={[
    {id: "high", label: "High-Priority Pod", sublabel: "booking (priority 1000000)", x: 100, y: 115, width: 165, height: 64, tone: "edge"},
    {id: "sim", label: "Scheduler Simulation", sublabel: "Evict lower-priority victims", x: 315, y: 115, width: 185, height: 68, tone: "control"},
    {id: "victim", label: "Victim Node Selected", sublabel: "Fewest PDB hits / lowest pri", x: 540, y: 55, width: 180, height: 60, tone: "warn"},
    {id: "fail", label: "FailedScheduling", sublabel: "No feasible victim -> Pending", x: 540, y: 175, width: 180, height: 56, tone: "danger"},
  ]}
  edges={[
    {id: "e-scan", from: "high", to: "sim", label: "Unschedulable -> scan", tone: "control"},
    {id: "e-pick", from: "sim", to: "victim", label: "Frees enough room", tone: "warn"},
    {id: "e-none", from: "sim", to: "fail", label: "Insufficient even if evicted", dashed: true, tone: "danger"},
  ]}
  steps={[
    {
      title: "1. Critical Pod fails initial Filter phase",
      badge: "Unschedulable",
      description: "booking (PriorityClass 1,000,000) cannot fit on any node cleanly, so kube-scheduler enters preemption simulation instead of leaving it Pending immediately.",
      activeNodes: ["high"],
      activeEdges: [],
    },
    {
      title: "2. Simulate evicting lower-priority Pods per node",
      badge: "notification -100000",
      description: "For each node, scheduler tests whether removing lower-priority Pods (such as notification at -100,000) frees enough CPU/memory without failing constraints.",
      activeNodes: ["high", "sim"],
      activeEdges: ["e-scan"],
    },
    {
      title: "3. Pick cleanest victim node (or leave Pending)",
      badge: "Fewest PDB violations",
      description: "If no node frees enough room, Pod stays Pending (FailedScheduling). Otherwise scheduler chooses the victim node minimizing PDB disruption and victim priority.",
      activeNodes: ["sim", "victim", "fail"],
      activeEdges: ["e-pick", "e-none"],
    },
    {
      title: "4. Evict victims, nominate node, bind preemptor",
      badge: "nominatedNodeName",
      description: "Scheduler deletes victim Pods and sets status.nominatedNodeName on booking. Victim ReplicaSet spawns a Pending replacement while booking binds once victims terminate.",
      activeNodes: ["victim", "high"],
      activeEdges: ["e-pick"],
    },
  ]}
/>

:::warning[Preemption deletes victims; it does not migrate them]
Preemption calls `DELETE` on the lower-priority victim Pods (respecting their `terminationGracePeriodSeconds` and honoring PDBs on a *best-effort* basis, not a hard guarantee). The victim's Deployment/ReplicaSet immediately creates a replacement Pod, which remains `Pending` until cluster capacity frees up. If you want a high-priority Pod to jump the scheduling queue *without* evicting running Pods, set `preemptionPolicy: Never` on its `PriorityClass`.
:::

### 2. `topologySpreadConstraints` and skew math

A topology spread constraint balances Pods matching `labelSelector` across failure domains defined by a node label (`topologyKey`), such as `kubernetes.io/hostname` (per-node) or `topology.kubernetes.io/zone` (per-AZ in cloud clusters like [Stage 9](../../stage-9)).

For every eligible topology domain `D`, the scheduler computes:

```text
skew(D) = (matching Pods in D + 1 if new Pod lands in D) - min(matching Pods across all eligible domains)
```

A node in domain `D` satisfies the constraint only if `skew(D) <= maxSkew`.

| `whenUnsatisfiable` | Scheduler phase | Behavior when `skew > maxSkew` | Trade-off |
|---|---|---|---|
| `ScheduleAnyway` | **Score** (soft) | Still schedules the Pod, preferring the domain with the lowest skew. | Guarantees replica count even if a worker is down or full; **does not** guarantee strict separation. |
| `DoNotSchedule` | **Filter** (hard) | Rejects the node; Pod stays `Pending` if no domain satisfies `maxSkew`. | Enforces strict failure-domain separation; risks leaving a replica `Pending` during a node outage. |

:::note[Point-in-time placement only]
`kube-scheduler` evaluates `topologySpreadConstraints` **only when a Pod is scheduled**. If `apollo11-worker2` goes down, its `booking` Pod reschedules onto `apollo11-worker` (under `ScheduleAnyway`), leaving both replicas on `apollo11-worker`. When `apollo11-worker2` recovers, Kubernetes does **not** automatically move one Pod back—you must either run `kubectl rollout restart` or use an external controller such as the Kubernetes Descheduler.
:::

### What priority and spread do NOT do

| Mechanism | What it does | What it does NOT do |
|---|---|---|
| `PriorityClass` | Resolves `spec.priority` at admission time and orders the scheduling queue plus eviction/preemption tie-breakers. | Does **not** grant extra CPU shares, higher network bandwidth, or lower runtime latency. |
| `DefaultPreemption` | Evicts lower-priority Pods via `DELETE` when a higher-priority Pod fails the Filter phase across all nodes. | Does **not** live-migrate victims, and honors PDBs only on a *best-effort* basis (not a hard guarantee). |
| `topologySpreadConstraints` | Evaluates skew across eligible `topologyKey` domains when placing a new `Pending` Pod. | Does **not** rebalance already-running Pods after a failed node returns, and does **not** block placement unless `whenUnsatisfiable: DoNotSchedule`. |

## Apollo Stage 4 priorities and ScheduleAnyway vs. DoNotSchedule

### 1. Cluster-wide `PriorityClass` definitions

*Source: `stages/stage4/k8s/config/priorityclass.yaml`*

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: apollo-airlines-app-critical
value: 1000000          # Assigned to booking and search
globalDefault: false    # Must be opted into explicitly
description: "Apollo Airlines app-critical pods (booking, search)."
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: apollo-airlines-app-low
value: -100000          # Assigned to notification (below default priority 0)
globalDefault: false
description: "Apollo Airlines app-low pods (notification)."
```

### 2. Soft spread (`booking`) vs. hard spread (`search`)

*Source: `stages/stage4/k8s/apps/booking/booking-dep.yaml`*

```yaml
    spec:
      priorityClassName: apollo-airlines-app-critical
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway  # Prefer 1 per node, but never block 2nd replica if 1 worker is down
          labelSelector:
            matchLabels:
              app: booking
```

*Source: `stages/stage4/k8s/apps/search/search-dep.yaml`*

```yaml
    spec:
      priorityClassName: apollo-airlines-app-critical
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: DoNotSchedule   # Hard anti-co-location across eligible workers
          nodeTaintsPolicy: Honor            # Exclude untolerated tainted nodes from min_count calculation
          labelSelector:
            matchLabels:
              app: search
```

### Apollo Stage 4 placement policy summary

| Workload | `PriorityClass` | Numeric `spec.priority` | Spread policy (`maxSkew: 1`, `hostname`) |
|---|---|---|---|
| `booking` | `apollo-airlines-app-critical` | `1000000` | `ScheduleAnyway` |
| `search` | `apollo-airlines-app-critical` | `1000000` | `DoNotSchedule` + `nodeTaintsPolicy: Honor` |
| `identity`, `flight`, `frontend` | *(none)* | `0` | `ScheduleAnyway` |
| `notification` | `apollo-airlines-app-low` | `-100000` | `ScheduleAnyway` |
| `*-db`, `redis` (StatefulSets) | *(none)* | `0` | 1 replica each (no spread constraint) |

### 3. Discover `PriorityClass` and spread schemas with `kubectl explain` and `--dry-run`

```bash
kubectl explain priorityclass
kubectl explain pod.spec.priorityClassName
kubectl explain pod.spec.topologySpreadConstraints.nodeTaintsPolicy
kubectl create priorityclass test-critical --value=100000 --dry-run=client -o yaml
```

## Lab: cordon a worker and trigger a DoNotSchedule skew block

### 1. Inspect PriorityClasses, resolved priorities, and replica spread

```bash
kubectl get priorityclass
kubectl get pods -n apollo-airlines-apps \
  -o custom-columns=NAME:.metadata.name,PRIORITY:.spec.priority,CLASS:.spec.priorityClassName,NODE:.spec.nodeName \
  --sort-by=.spec.priority
```

Expected output:

```text
NAME                           VALUE        GLOBAL-DEFAULT   AGE
apollo-airlines-app-critical   1000000      false            20m
apollo-airlines-app-low        -100000      false            20m
system-cluster-critical        2000000000   false            3d
system-node-critical           2000001000   false            3d

NAME                            PRIORITY   CLASS                          NODE
notification-6f7b9c8d4-2x9kp    -100000    apollo-airlines-app-low        apollo11-worker
notification-6f7b9c8d4-8m4tq    -100000    apollo-airlines-app-low        apollo11-worker2
booking-db-0                    0          <none>                         apollo11-worker
...
booking-6d8f9c7b4-k2p9x         1000000    apollo-airlines-app-critical   apollo11-worker
booking-6d8f9c7b4-m8q3z         1000000    apollo-airlines-app-critical   apollo11-worker2
search-5b7d9f8c6-7k2lp          1000000    apollo-airlines-app-critical   apollo11-worker
search-5b7d9f8c6-r9m4x          1000000    apollo-airlines-app-critical   apollo11-worker2
```

Notice `booking` and `search` both sit 1-per-worker (`skew = 0`), while `notification` sits at priority `-100000` below default-priority workloads (`0`).

### 2. Break: cordon one worker and compare `ScheduleAnyway` vs. `DoNotSchedule`

*(Note: This multi-node spread exercise requires the 3-node `kind-apollo11` cluster. On a single-worker `kind-apollo11-dev` cluster, only 1 eligible worker domain exists, so `skew` is always `0`. Also, scaling both `booking` and `search` to 4 replicas totals `2400m` CPU / `3072Mi` memory / `18` pods in `apollo-airlines-apps`, fitting comfortably inside `apollo-airlines-quota`'s `4` CPU / `4Gi` / `30` pods cap.)*

Cordon `apollo11-worker2` (blocking new scheduling onto it) and scale both `booking` and `search` from 2 to 3 replicas:

```bash
TARGET_NODE=$(kubectl get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{.items[1].metadata.name}')
kubectl cordon "$TARGET_NODE"

kubectl scale deployment booking search -n apollo-airlines-apps --replicas=3
sleep 5
kubectl get pods -n apollo-airlines-apps -l 'app in (booking,search)' -o wide
```

Expected output:

```text
NAME                       READY   STATUS    RESTARTS   AGE   NODE
booking-6d8f9c7b4-k2p9x    1/1     Running   0          25m   apollo11-worker
booking-6d8f9c7b4-m8q3z    1/1     Running   0          25m   apollo11-worker2
booking-6d8f9c7b4-w5j2n    1/1     Running   0          5s    apollo11-worker   # ScheduleAnyway: allowed (2 vs 1 -> skew 1)
search-5b7d9f8c6-7k2lp     1/1     Running   0          25m   apollo11-worker
search-5b7d9f8c6-r9m4x     1/1     Running   0          25m   apollo11-worker2
search-5b7d9f8c6-q1v8c     1/1     Running   0          5s    apollo11-worker   # 2 vs 1 -> skew 1 still <= maxSkew: 1!
```

Now scale both to `4` replicas while `$TARGET_NODE` is still cordoned—forcing `3 vs 1` (`skew = 2 > maxSkew: 1`):

```bash
kubectl scale deployment booking search -n apollo-airlines-apps --replicas=4
sleep 5
kubectl get pods -n apollo-airlines-apps -l 'app in (booking,search)' -o wide
```

Expected output:

```text
booking-6d8f9c7b4-z9p4k    1/1     Running   0          4s    apollo11-worker   # ScheduleAnyway places 3rd pod on worker1
search-5b7d9f8c6-x3n7m     0/1     Pending   0          4s    <none>            # DoNotSchedule blocks skew 2!
```

### 3. Recover: uncordon the worker and restore 2 replicas

```bash
kubectl uncordon "$TARGET_NODE"
kubectl scale deployment booking search -n apollo-airlines-apps --replicas=2
kubectl rollout status deployment/booking deployment/search -n apollo-airlines-apps
```

## Diagnosing Pending spread failures, preemption storms, and unbalanced nodes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod stays `Pending` with `didn't match pod topology spread constraints` | `whenUnsatisfiable: DoNotSchedule` cannot satisfy `maxSkew` on remaining schedulable nodes | `kubectl describe pod <pod>` and `kubectl get nodes` (check cordoned/tainted nodes) | Uncordon/add nodes, add `nodeTaintsPolicy: Honor`, or relax to `ScheduleAnyway` |
| Lower-priority Pods keep getting terminated unexpectedly | Higher-priority Pods are preempting them because the cluster is at capacity | `kubectl get events -n apollo-airlines-apps --field-selector reason=Preempted` | Add worker capacity or right-size requests so preemption is unnecessary |
| `PriorityClass` created, but Pod creation fails with `no PriorityClass with name ... was found` | Typo in `priorityClassName` or `PriorityClass` not yet applied | `kubectl get priorityclass` | Apply `stages/stage4/k8s/config/priorityclass.yaml` before Deployments |
| Both replicas remain on one node after a downed worker returns | `kube-scheduler` never rebalances already-running Pods | `kubectl get pods -o wide -l app=booking` | Run `kubectl rollout restart deployment/booking` (or deploy Descheduler) |

## Misconceptions about Pod priority and topology spread

- **"Higher `PriorityClass` gives a Pod more CPU or lower latency."** False. Priority only affects scheduling queue order, preemption, and node-pressure eviction tie-breaking. CPU and memory shares come strictly from `resources.requests` and `resources.limits`.
- **"Preemption gracefully migrates the victim Pod to another node."** False. Preemption deletes the victim Pod; its controller creates a replacement that will sit `Pending` if no other node has room.
- **"`topologySpreadConstraints` guarantees replicas are always on different nodes."** False. Only `DoNotSchedule` enforces a hard filter, and even then a 2-node cluster with 3 replicas legitimately places 2 on one node and 1 on the other (`skew = 1 <= maxSkew`).
- **"Setting `value: 1000000` makes `booking` outrank Kubernetes system Pods."** False. Built-in `system-cluster-critical` (`2000000000`) and `system-node-critical` (`2000001000`) always outrank user PriorityClasses (capped at `1000000000`).

## Check your understanding

<details>
<summary>1. The cluster is completely full. A new <code>booking</code> Pod (priority <code>1000000</code>) is created. Walk through what happens to <code>notification</code> (priority <code>-100000</code>).</summary>

The Filter phase finds 0 nodes with `200m` CPU / `256Mi` memory free. `kube-scheduler` runs preemption and identifies a node where evicting lower-priority `notification` Pods frees enough capacity. It deletes those `notification` Pods and nominates that node for `booking`. Once they terminate, `booking` binds; the `notification` ReplicaSet creates replacements that remain `Pending` until cluster capacity frees up.
</details>

<details>
<summary>2. Why did Apollo choose <code>ScheduleAnyway</code> for <code>booking</code> but <code>DoNotSchedule</code> for <code>search</code>?</summary>

For `booking`, losing a second replica during a single-worker outage would reduce capacity by 50%; running two `booking` replicas on one surviving worker is preferable to leaving the second replica `Pending`. For `search`, Stage 4 and Stage 7 demonstrate strict anti-co-location (`DoNotSchedule` + `nodeTaintsPolicy: Honor`) across workers as part of the dedicated-pool scheduling design.
</details>

<details>
<summary>3. A cluster has 2 workers. Worker 1 has 1 <code>search</code> Pod, Worker 2 is cordoned and has 1 <code>search</code> Pod. You scale <code>search</code> to 3 replicas. Will the 3rd Pod schedule under <code>maxSkew: 1, DoNotSchedule</code>?</summary>

Yes! Placing the 3rd Pod on Worker 1 results in 2 Pods on Worker 1 and 1 Pod on Worker 2: `skew = 2 - 1 = 1`, which satisfies `maxSkew: 1`. Only a *4th* Pod (`3 - 1 = 2 > 1`) is blocked by `DoNotSchedule`.
</details>

<details>
<summary>4. After Worker 2 recovers from a reboot, both <code>booking</code> replicas are still sitting on Worker 1. Is <code>topologySpreadConstraints</code> broken?</summary>

No. `topologySpreadConstraints` are only evaluated at scheduling time. Existing Pods are never automatically migrated. A rolling restart (`kubectl rollout restart deployment/booking`) or a Descheduler run will rebalance them across both workers.
</details>

## Where this leads

Priority decides who wins capacity contention, and topology spread distributes replicas across nodes. Neither mechanism stops an administrator or cluster upgrade from draining a node and evicting all healthy replicas of a service at the same time. That guardrail is the topic of the final reliability chapter: [Disruption budgets](./disruption-budgets).

### References

- [Kubernetes Docs: Pod Priority and Preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/)
- [Kubernetes Docs: Pod Topology Spread Constraints](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/)
