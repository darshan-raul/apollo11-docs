---
title: "Scheduling and placement"
description: "Filter, score, bind; what Pending means; taints, tolerations, affinity and topology spread."
---

# Scheduling and placement

*Stage 4 · Flight Control*

:::info[What you will learn]
- Trace the three phases of `kube-scheduler` (Filter, Score, Bind) and how `spec.nodeName` transfers ownership to the kubelet.
- Decode every common `FailedScheduling` message on a `Pending` Pod and map it to the exact constraint that failed.
- Combine **taints**, **tolerations**, and **node affinity** to dedicate a worker pool to Apollo Airlines' `search` service without starving it during maintenance.
- Execute the reversible Stage 4 taint lab to observe `Unschedulable` filtering live and restore the node cleanly.
:::

## Why Pending Pods stay unplaced in a multi-node cluster

When a Deployment creates a new Pod, `spec.nodeName` is empty. In a multi-node cluster (`apollo11-control-plane`, `apollo11-worker`, `apollo11-worker2`), placement cannot be random:

1. **Capacity and storage constraints:** A Pod requesting `200m` CPU or mounting a local/zonal PVC cannot run on a node that lacks unallocated CPU or access to that volume.
2. **Workload isolation:** Suppose you want to reserve a high-memory worker for `search` (which handles bursty flight queries and scales via HPA in Stage 7) while keeping `notification` and `frontend` off that worker—yet still allowing `search` to spill over onto regular workers if the dedicated worker is full or undergoing maintenance.
3. **Opaque failures:** When no node satisfies all constraints, the Pod stays `Pending` indefinitely until an operator reads the scheduler's `FailedScheduling` event and fixes the blocking rule.

## Inside kube-scheduler: Filter, Score, and Bind

`kube-scheduler` watches the API server for Pods with `spec.nodeName == ""` and runs each Pod through a deterministic scheduling cycle:

<LayerStack
  title="kube-scheduler Pipeline: Queue -> Filter -> Score -> Bind -> Kubelet"
  subtitle="Every Pending Pod passes through four deterministic scheduling stages before any container image is pulled."
  direction="top-down"
  layers={[
    {
      id: "sched-queue",
      name: "1. Scheduling Queue (ordered by Pod Priority)",
      badge: "spec.nodeName empty",
      sublabel: "FIFO within priority bands",
      tone: "edge",
      detail: "Watches unscheduled Pods and places higher PriorityClass Pods ahead of low-priority background work.",
      items: ["Priority ordering", "Backoff queue on retries"],
    },
    {
      id: "sched-filter",
      name: "2. Filter Phase (Hard Predicates)",
      badge: "Feasible nodes >= 1?",
      sublabel: "Taints/tolerations, NodeResourcesFit, affinity, volumes",
      tone: "warn",
      detail: "Eliminates every Node that cannot legally run the Pod. If zero feasible nodes remain, scheduler attempts Preemption or emits FailedScheduling (Pending).",
      items: ["Hard pass/fail gates", "0 feasible -> FailedScheduling"],
    },
    {
      id: "sched-score",
      name: "3. Score Phase (Soft Weights 0..100)",
      badge: "Rank feasible nodes",
      sublabel: "Topology spread, image locality, resource balance",
      tone: "control",
      detail: "Scores every surviving Node against soft plugins to prefer spreading replicas across zones/nodes and balanced utilization.",
      items: ["Weighted 0..100 score", "Top-scoring node wins"],
    },
    {
      id: "sched-bind",
      name: "4. Bind Phase -> Target Node Kubelet",
      badge: "Atomic spec.nodeName write",
      sublabel: "Pull image & start Pod",
      tone: "workload",
      detail: "Scheduler writes spec.nodeName atomically in etcd; only then does the winning Node's kubelet watch the assignment, pull images, and launch containers.",
      items: ["Atomic etcd Binding", "kubelet CRI start"],
    },
  ]}
/>

| Phase | Plugin examples | Failure outcome |
|---|---|---|
| **Filter** (hard) | `NodeResourcesFit` (CPU/mem requests), `TaintToleration` (`NoSchedule`), `NodeAffinity` (`required...`), `VolumeBinding`, `PodTopologySpread` (`DoNotSchedule`), `NodeUnschedulable` (`cordoned`) | Node is eliminated. If 0 nodes remain, Pod stays `Pending` with a `FailedScheduling` event listing per-node rejection counts. |
| **Score** (soft) | `NodeResourcesBalancedAllocation`, `NodeAffinity` (`preferred...`), `TaintToleration` (`PreferNoSchedule`), `PodTopologySpread` (`ScheduleAnyway`) | Never rejects a node; highest cumulative weighted score wins (ties broken randomly). |
| **Bind** | `DefaultBinder` | Writes `spec.nodeName` via the `pods/binding` subresource. Only after this write does the target kubelet notice the Pod. |

### Taints, tolerations, and affinity: push vs. permit vs. pull

A critical distinction in Kubernetes scheduling is the direction of each control:

| Control | Attached to | Hard or soft | Exact scheduling behavior |
|---|---|---|---|
| **Taint** (`NoSchedule`) | Node (`spec.taints`) | Hard Filter | **Repels** any Pod that lacks a matching toleration. Does **not** evict Pods already running on the node. |
| **Taint** (`PreferNoSchedule`) | Node (`spec.taints`) | Soft Score | Penalizes the node's score for untolerated Pods; scheduler still places them there if no other node fits. |
| **Taint** (`NoExecute`) | Node (`spec.taints`) | Runtime eviction + Filter | Repels new untolerated Pods **and** evicts already-running untolerated Pods (immediately or after `tolerationSeconds`). |
| **Toleration** | Pod (`spec.tolerations`) | Permission only | **Permits** the Pod to pass a matching node taint. Does **not** attract the Pod to that node. |
| **Node affinity** (`requiredDuringSchedulingIgnoredDuringExecution`) | Pod (`spec.affinity`) | Hard Filter | **Restricts** the Pod to nodes matching the label expression. |
| **Node affinity** (`preferredDuringSchedulingIgnoredDuringExecution`) | Pod (`spec.affinity`) | Soft Score | **Attracts** the Pod toward matching nodes by adding `weight` (`1–100`) to their score. |

:::tip[The dedicated-pool pattern]
To dedicate a worker node to `search` while preventing other workloads from landing on it, you must combine **all three** primitives:
1. **Taint the node** (`workload=search:NoSchedule`) to push unrelated Pods off.
2. **Add a toleration on `search`** so `search` is *permitted* on that node.
3. **Add `nodeAffinity` on `search`** (`apollo11.io/search-pool=dedicated`) to *pull* `search` onto that node.

Using `preferredDuringSchedulingIgnoredDuringExecution` (soft affinity) instead of `required...` lets `search` prefer the dedicated worker during normal operation while still allowing overflow replicas to schedule onto general workers during traffic spikes or node drains.
:::

### What scheduling primitives do NOT do

| Primitive | What it does | What it does NOT do |
|---|---|---|
| `NoSchedule` taint | Blocks new untolerated Pods from passing `kube-scheduler`'s `TaintToleration` filter. | Does **not** evict Pods that are already running on the node (use `NoExecute` or `kubectl drain` for eviction). |
| `toleration` | Grants a Pod permission to land on nodes carrying a matching taint. | Does **not** attract or pin the Pod to the tainted node; without `nodeAffinity`, it can still schedule onto untainted nodes. |
| `preferred` `nodeAffinity` | Adds up to `weight` (`1–100`) during the Score phase for nodes matching the label selector. | Does **not** act as a hard filter—if matching nodes are full or tainted, `kube-scheduler` places the Pod elsewhere. |
| `IgnoredDuringExecution` | Evaluates node labels only at binding time. | Does **not** evict or migrate running Pods if an operator edits or removes node labels later. |
| `DaemonSet` (contrast: `kindnet`, `Alloy`) | Uses the `DaemonSet` controller to target one Pod onto every matching node (automatically tolerating control-plane or unschedulable conditions as configured). | Does **not** scale arbitrarily with `replicas`; if you need node-per-host agents rather than `N` application replicas, use a `DaemonSet`, not a `Deployment` with `nodeAffinity`. |

## How search combines tolerations, nodeAffinity, and nodeTaintsPolicy

*Source: `stages/stage4/k8s/apps/search/search-dep.yaml`*

```yaml
    spec:
      priorityClassName: apollo-airlines-app-critical
      serviceAccountName: search
      terminationGracePeriodSeconds: 30
      # 1. Permission: allows search to schedule onto nodes tainted workload=search:NoSchedule
      tolerations:
        - key: workload
          operator: Equal
          value: search
          effect: NoSchedule
      # 2. Attraction: prefers workers labeled apollo11.io/search-pool=dedicated (+100 score)
      affinity:
        nodeAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              preference:
                matchExpressions:
                  - key: apollo11.io/search-pool
                    operator: In
                    values:
                      - dedicated
      # 3. Resilience: spread replicas across hosts, honoring taints when counting domains
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: DoNotSchedule
          nodeTaintsPolicy: Honor
          labelSelector:
            matchLabels:
              app: search
```

Why is `nodeTaintsPolicy: Honor` in `search-dep.yaml` so important? By default, `PodTopologySpread` counts *all* nodes with `kubernetes.io/hostname`—including tainted control-plane or maintenance nodes—as valid domains with `0` matching Pods. If a cluster has 1 untolerated tainted node, `min_count` becomes `0`, which can block `DoNotSchedule` Pods from scheduling onto healthy workers. Setting `nodeTaintsPolicy: Honor` instructs the scheduler to exclude nodes whose taints the Pod does not tolerate when computing spread skew.

### Discover scheduling fields with `kubectl explain` and `--dry-run`

```bash
kubectl explain pod.spec.tolerations
kubectl explain pod.spec.affinity.nodeAffinity
kubectl explain node.spec.taints
kubectl apply -f stages/stage4/k8s/apps/search/search-dep.yaml --dry-run=server
```

### Decoding `FailedScheduling` events

When `kubectl get pods` shows `Pending` and `NODE <none>`, run `kubectl describe pod <pod>` and read the `Events` section:

| `FailedScheduling` message | Filter plugin that rejected | Root cause & fix |
|---|---|---|
| `0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 Insufficient cpu.` | `TaintToleration`, `NodeResourcesFit` | Workers have no unallocated CPU left. Lower requests, free capacity, or add a worker. |
| `node(s) had untolerated taint {apollo11.io/maintenance: true}` | `TaintToleration` | Target node carries a `NoSchedule` taint the Pod does not tolerate. Remove taint or add toleration. |
| `node(s) didn't match Pod's node affinity/selector` | `NodeAffinity` | No node has the required label (`requiredDuringScheduling...` or `nodeSelector`). Label a node or relax to `preferred`. |
| `node(s) didn't match pod topology spread constraints` | `PodTopologySpread` | Hard `DoNotSchedule` constraint cannot be satisfied within `maxSkew`. Check `nodeTaintsPolicy` or worker count. |
| `pod has unbound immediate PersistentVolumeClaims` | `VolumeBinding` | A PVC is still `Pending`. Inspect `kubectl describe pvc <name>`. |

## Lab: gate a worker node with a NoSchedule taint and recover

This lab follows the reversible taint exercise in `stages/stage4/README.md` (and `stages/stage4/scripts/verify.sh` section 16).

### 1. Inspect current node taints and `search` placement

```bash
kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints
kubectl get pods -n apollo-airlines-apps -l app=search -o wide
```

Expected output:

```text
NAME                     TAINTS
apollo11-control-plane   [map[effect:NoSchedule key:node-role.kubernetes.io/control-plane]]
apollo11-worker          <none>
apollo11-worker2         <none>

NAME                      READY   STATUS    RESTARTS   AGE   IP            NODE
search-5b7d9f8c6-7k2lp    1/1     Running   0          15m   10.244.1.22   apollo11-worker
search-5b7d9f8c6-r9m4x    1/1     Running   0          15m   10.244.2.18   apollo11-worker2
```

### 2. Break: taint a worker and prove an untolerated Pod stays `Pending`

Pick the first worker node, apply a `NoSchedule` maintenance taint, and pin a disposable Pod (`taint-probe`) to that node via `nodeSelector` without a toleration:

```bash
TARGET_NODE=$(kubectl get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{.items[0].metadata.name}')
kubectl taint node "$TARGET_NODE" apollo11.io/maintenance=true:NoSchedule

cat <<EOF | kubectl apply -f -
apiVersion: v1
kind: Pod
metadata:
  name: taint-probe
  namespace: apollo-airlines-apps
spec:
  restartPolicy: Never
  nodeSelector:
    kubernetes.io/hostname: ${TARGET_NODE}
  containers:
    - name: pause
      image: busybox:1.36
      command: ["sleep", "300"]
      resources:
        requests: { cpu: 10m, memory: 16Mi }
        limits: { cpu: 10m, memory: 16Mi }
EOF

sleep 3
kubectl describe pod taint-probe -n apollo-airlines-apps | sed -n '/Events:/,$p'
```

*(Setting explicit `10m`/`16Mi` resources keeps `taint-probe` minimal under `ResourceQuota`; if you omit `resources`, the `apollo-airlines-limits` `LimitRange` automatically injects `50m`/`64Mi` requests and `100m`/`128Mi` limits.)*

Expected output:

```text
Events:
  Type     Reason            Age   From               Message
  ----     ------            ----  ----               -------
  Warning  FailedScheduling  3s    default-scheduler  0/3 nodes are available: 1 node(s) had untolerated taint {apollo11.io/maintenance: true}, 2 node(s) didn't match Pod's node affinity/selector.
```

Notice that existing `search` and `booking` Pods already running on `$TARGET_NODE` are **not** evicted because the taint effect is `NoSchedule`, not `NoExecute`.

### 3. Recover: remove the taint and observe immediate binding

```bash
kubectl taint node "$TARGET_NODE" apollo11.io/maintenance=true:NoSchedule-
kubectl wait --for=condition=Ready pod/taint-probe -n apollo-airlines-apps --timeout=30s
kubectl get pod taint-probe -n apollo-airlines-apps -o wide
kubectl delete pod taint-probe -n apollo-airlines-apps
```

Expected output:

```text
NAME          READY   STATUS    RESTARTS   AGE   IP            NODE
taint-probe   1/1     Running   0          18s   10.244.1.45   apollo11-worker
```

*(In [Stage 7](../../stage-7), `stages/stage7/scripts/scaling-lab.sh` extends this exact mechanism by labeling one worker `apollo11.io/search-pool=dedicated`, tainting it `workload=search:NoSchedule`, and driving live HTTP load so HPA scales `search` across the tainted dedicated worker and the general worker. To practice blind taint debugging in Stage 4, run `./stages/stage4/scripts/fault-drill.sh --inject-id taint-block`.)*

## Decoding FailedScheduling events and taint syntax errors

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod tolerates `workload=search:NoSchedule` but still lands on an untainted node | Toleration only permits placement; it does not attract the Pod | `kubectl describe pod <pod>` and `kubectl get nodes --show-labels` | Add `nodeAffinity` (`preferred` or `required`) matching a label on the target node |
| Existing Pods were unexpectedly evicted after tainting a node | Used `:NoExecute` instead of `:NoSchedule` | `kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints` | Use `:NoSchedule` when you only want to block new placements |
| `search` Pod stuck `Pending` after control-plane or maintenance taint | `topologySpreadConstraints` with `DoNotSchedule` missing `nodeTaintsPolicy: Honor` | `kubectl describe pod <pod>` (`didn't match pod topology spread constraints`) | Set `nodeTaintsPolicy: Honor` on the spread constraint |
| `kubectl taint` fails with `not found` when removing a taint | Missing trailing `-` or wrong key/effect syntax | `kubectl get node <node> -o jsonpath='{.spec.taints}'` | Match the exact key/effect and append `-`: `key=value:NoSchedule-` |

## Misconceptions about taints, tolerations, and affinity

- **"Adding a toleration attracts the Pod to the tainted node."** False. A toleration is solely a pass through the `TaintToleration` filter. Without `nodeAffinity`, the scheduler is completely free to place the Pod on any untainted node.
- **"`NoSchedule` evicts Pods already running on the node."** False. `NoSchedule` only blocks *new* scheduling decisions. Only `NoExecute` (or `kubectl drain`) evicts already-running Pods.
- **"The kubelet chooses which Pods to run."** False. Only `kube-scheduler` writes `spec.nodeName` (unless a Pod manifest hardcodes `spec.nodeName`, bypassing the scheduler). The kubelet merely watches for Pods already bound to its node name.
- **"Changing a node's labels later moves running Pods to match `IgnoredDuringExecution` affinity."** False. `IgnoredDuringExecution` means Kubernetes never evicts a running Pod if node labels change after binding.

## Check your understanding

<details>
<summary>1. You taint <code>apollo11-worker2</code> with <code>workload=search:NoSchedule</code>, and you do NOT label it <code>apollo11.io/search-pool=dedicated</code>. Where will new <code>search</code> Pods and new <code>booking</code> Pods be scheduled?</summary>

`booking` has no toleration for `workload=search:NoSchedule`, so all new `booking` Pods are restricted to `apollo11-worker`. `search` tolerates the taint, so it *can* land on either `apollo11-worker` or `apollo11-worker2`—and because its `topologySpreadConstraints` enforce `maxSkew: 1` across hostnames, its two replicas will still split 1-and-1 across both workers.
</details>

<details>
<summary>2. Why does <code>stages/stage4/k8s/apps/search/search-dep.yaml</code> use <code>preferredDuringSchedulingIgnoredDuringExecution</code> instead of <code>requiredDuringSchedulingIgnoredDuringExecution</code>?</summary>

With `required...`, if the dedicated worker is down, cordoned, or full during an HPA scale-out, new `search` Pods stay `Pending` even when other workers have free CPU/RAM. With `preferred...` (weight `100`), the scheduler favors the dedicated node when available but gracefully spills over to general workers instead of causing an outage.
</details>

<details>
<summary>3. A Pod is stuck in <code>Pending</code>. <code>kubectl describe pod</code> shows: <code>0/3 nodes are available: 1 node(s) had untolerated taint &#123;node-role.kubernetes.io/control-plane: &#125;, 2 Insufficient memory.</code> What are the two things preventing scheduling?</summary>

The control-plane node is filtered out by its default `NoSchedule` taint (expected for normal workloads), and both worker nodes have insufficient unallocated `requests.memory` remaining for the Pod's memory request.
</details>

<details>
<summary>4. You run <code>kubectl taint node apollo11-worker maintenance=true:NoSchedule</code>. Existing <code>booking</code> Pods on <code>apollo11-worker</code> keep running. Why?</summary>

`NoSchedule` is evaluated only during the `kube-scheduler` Filter phase for unscheduled Pods. It does not affect Pods already bound to `apollo11-worker`. Evicting existing Pods requires either a `NoExecute` taint or `kubectl drain`.
</details>

## Where this leads

Filtering and scoring determine which nodes *can* host a Pod. Two operational questions remain: who wins when the entire cluster is full, and how replicas are balanced across failure domains. Those mechanisms are covered next in [Priority and spreading](./priority-and-spreading). For the full Stage 4 verification suite, see [Stage 4](../../stage-4).

### References

- [Kubernetes Docs: Kubernetes Scheduler](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/)
- [Kubernetes Docs: Taints and Tolerations](https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/)
- [Kubernetes Docs: Assigning Pods to Nodes (Node Affinity)](https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/#affinity-and-anti-affinity)
