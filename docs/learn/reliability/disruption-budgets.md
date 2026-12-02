---
title: "Disruption budgets"
description: "What a PodDisruptionBudget limits, what it cannot stop, and the stuck-drain trap."
---

# Disruption budgets

*Stage 4 · Flight Control*

:::info[What you will learn]
- Distinguish **voluntary disruptions** (gated by the Eviction API and PDBs) from **involuntary disruptions** and direct deletes that bypass PDBs.
- Compute `disruptionsAllowed` from `minAvailable` or `maxUnavailable` and predict whether an eviction returns HTTP `201 Created` or `429 Too Many Requests`.
- Diagnose and prevent the **stuck-drain trap** caused by `minAvailable == replicas` or zero spare cluster capacity.
- Inspect Apollo Airlines' `booking-pdb` and `frontend-pdb`, test a dry-run drain, and verify `ALLOWED DISRUPTIONS: 0` behavior safely.
:::

## Why node drains take multi-replica services offline

Even with `replicas: 2`, readiness probes, `preStop` hooks, and topology spread, planned cluster maintenance can still take Apollo Airlines offline. During a Kubernetes upgrade, OS security patch, or Cluster Autoscaler scale-down, an operator runs `kubectl drain <node>` to evacuate Pods before rebooting the node. If both `booking` replicas happen to be on that node (for instance, after a prior failover under `ScheduleAnyway`), or if two nodes are drained concurrently, `drain` evicts every `booking` Pod at once—dropping passenger traffic to zero even though nothing crashed.

Applications need a declarative contract with the Kubernetes API server that says: *"During planned maintenance, do not evict another replica until enough healthy replicas remain serving."* That contract is the **`PodDisruptionBudget` (PDB)**.

## How the Eviction API and disruption controller enforce a PDB

A PDB (`policy/v1`) does **not** run a node agent and does **not** intercept `DELETE /api/v1/namespaces/{ns}/pods/{name}`. Instead, it is enforced synchronously by the API server's **`pods/eviction` subresource** (the Eviction API), which is called by polite operational tools (`kubectl drain`, Cluster Autoscaler, managed cloud node-upgrade controllers).

### Voluntary vs. involuntary disruptions

| Voluntary (uses Eviction API → PDB enforced) | Involuntary or direct bypass (PDB **not** consulted) |
|---|---|
| `kubectl drain <node>` | Worker node kernel panic, hardware failure, power loss |
| Cluster Autoscaler node scale-down | Container OOMKill (`Exit Code 137`) or process crash |
| Cloud-managed node pool rolling upgrade (EKS/GKE) | `kubectl delete pod <pod>` (direct DELETE, not Eviction API) |
| Direct `POST .../pods/<name>/eviction` API call | `kubectl scale deployment --replicas=0` or Deployment rolling update (`maxUnavailable` controls rollouts, not PDB) |
| — | `kubectl drain --disable-eviction` or `--force --grace-period=0` |

### Exact eviction handshake and `disruptionsAllowed` math

The **disruption controller** (inside `kube-controller-manager`) continuously watches Pods matching each PDB's `spec.selector` and updates `status`:

- `expectedPods`: total Pods matched by the selector (or controller desired replicas).
- `currentHealthy`: matched Pods currently reporting `Ready=True`.
- `desiredHealthy`: computed from `spec.minAvailable` (or `expectedPods - spec.maxUnavailable`).
- `disruptionsAllowed = max(0, currentHealthy - desiredHealthy)`.

When `kubectl drain` tries to evict two `booking` Pods (`replicas: 2`, `minAvailable: 1`):

<FlowStepper
  title="How PodDisruptionBudget Gates Voluntary Node Drains"
  subtitle="kubectl drain calls the Eviction subresource (429 Retry) so at least minAvailable=1 healthy Pod remains live throughout node maintenance."
  viewBox="0 0 760 230"
  nodes={[
    {id: "drain", label: "kubectl drain", sublabel: "POST pods/eviction", x: 95, y: 115, width: 150, height: 64, tone: "edge"},
    {id: "api", label: "API Server", sublabel: "pods/eviction check", x: 300, y: 115, width: 155, height: 64, tone: "control"},
    {id: "pdb", label: "booking-pdb", sublabel: "minAvailable: 1", x: 300, y: 35, width: 160, height: 52, tone: "warn"},
    {id: "rs", label: "ReplicaSet Controller", sublabel: "Heals on healthy node", x: 585, y: 115, width: 175, height: 68, tone: "workload"},
  ]}
  edges={[
    {id: "e-req", from: "drain", to: "api", label: "POST eviction", tone: "edge"},
    {id: "e-pdb", from: "api", to: "pdb", label: "Check disruptionsAllowed", dashed: true, tone: "warn"},
    {id: "e-heal", from: "api", to: "rs", label: "Create booking-3", tone: "workload"},
    {id: "e-ready", from: "rs", to: "api", label: "booking-3 Ready=True", dashed: true, tone: "control"},
  ]}
  steps={[
    {
      title: "1. Evict booking-1 -> Allowed (2 healthy >= 1 minimum)",
      badge: "201 Created",
      description: "currentHealthy=2 vs desiredHealthy=1 -> disruptionsAllowed=1. API server evicts booking-1 cleanly while booking-2 stays Ready.",
      activeNodes: ["drain", "api", "pdb"],
      activeEdges: ["e-req", "e-pdb"],
    },
    {
      title: "2. ReplicaSet starts replacement booking-3 on another node",
      badge: "Scaling up",
      description: "ReplicaSet notices only 1 active Pod remains and creates booking-3 on a healthy worker node (not yet Ready).",
      activeNodes: ["api", "rs"],
      activeEdges: ["e-heal"],
    },
    {
      title: "3. Evict booking-2 -> Rejected (429 Too Many Requests)",
      badge: "429 Blocked",
      description: "currentHealthy=1 equals minAvailable=1 -> disruptionsAllowed=0. API rejects booking-2 eviction; kubectl drain backs off and retries.",
      activeNodes: ["drain", "api", "pdb"],
      activeEdges: ["e-req", "e-pdb"],
    },
    {
      title: "4. booking-3 passes readinessProbe -> disruptionsAllowed=1",
      badge: "Ready=True",
      description: "booking-3 enters Service endpoints, raising currentHealthy back to 2 (disruptionsAllowed returns to 1).",
      activeNodes: ["rs", "api"],
      activeEdges: ["e-ready"],
    },
    {
      title: "5. Drain retry succeeds -> booking-2 evicted with zero downtime",
      badge: "201 Drain Done",
      description: "Next drain eviction retry returns 201 Created for booking-2 while booking-3 handles 100% of traffic.",
      activeNodes: ["drain", "api", "rs"],
      activeEdges: ["e-req"],
    },
  ]}
/>

### `minAvailable` vs. `maxUnavailable`

You must specify **exactly one** of `minAvailable` or `maxUnavailable` (integer or percentage string like `"50%"`):

| Setting | Best for | Behavior when HPA scales replicas (Stage 7) |
|---|---|---|
| `minAvailable: 1` | Fixed floor ("always keep at least 1 replica ready") | Stays `1` even if an HPA-scaled service scales to 5 replicas (or if `booking` is scaled to 5 replicas, allowing 4 concurrent evictions). |
| `maxUnavailable: 1` | Pace-limiting ("evict at most 1 Pod at a time") | Always evicts 1 at a time regardless of replica count (ideal for StatefulSets or large Deployments). |
| `minAvailable: "50%"` | Proportional floor (rounds **up** to nearest integer) | Scales with replicas (e.g., 2 of 3, 2 of 4). |

:::danger[The stuck-drain trap]
A PDB can **block** voluntary maintenance indefinitely in two common scenarios:
1. **`minAvailable == replicas` (or `maxUnavailable: 0`):** If `booking` has `replicas: 2` and `minAvailable: 2` (or `replicas: 1` and `minAvailable: 1`), `disruptionsAllowed` is permanently `0`. Every `kubectl drain` and cluster upgrade hangs forever receiving HTTP `429`.
2. **Zero spare cluster capacity:** `drain` evicts `booking-1`, and the ReplicaSet creates `booking-3`—but `booking-3` sits `Pending` because no other worker has `200m` CPU free. Because `currentHealthy` stays `1`, the PDB refuses to evict `booking-2`, and the drain stalls until capacity is added or the operator overrides the PDB.

A PDB paces planned maintenance to preserve availability; it **cannot create capacity** that does not exist.
:::

*(Note: By default, Kubernetes 1.27+ also supports `unhealthyPodEvictionPolicy: AlwaysAllow` vs. `IfHealthyBudget` so already-broken `CrashLoopBackOff` Pods do not permanently wedge a node drain.)*

### What a PodDisruptionBudget does NOT do

| Mechanism | What it does | What it does **NOT** do |
|---|---|---|
| **`PodDisruptionBudget` (`policy/v1`)** | Instructs the API server's `pods/eviction` subresource to reject voluntary evictions (`429`) when `currentHealthy <= desiredHealthy`. | Does **not** intercept `kubectl delete pod` (direct `DELETE`), and does **not** stop involuntary crashes, OOMKills, or node hardware failures. |
| **`minAvailable` / `maxUnavailable`** | Controls the concurrency budget for `kubectl drain`, Cluster Autoscaler scale-down, and cloud node upgrades. | Does **not** govern Deployment rolling-update speed (`spec.strategy.rollingUpdate.maxUnavailable` and `maxSurge` control rollouts). |
| **`PriorityClass` preemption vs. PDB** | Selects lower-priority victims when a high-priority Pod cannot fit anywhere. | Honors PDBs only on a **best-effort** basis—preemption can still violate a PDB if no non-violating victim exists. |
| **`booking-pdb` (`minAvailable: 1`)** | Paces voluntary evictions across multi-replica Pods while waiting for replacements to pass `readinessProbe`. | Does **not** add missing CPU/RAM capacity—if replacement Pods remain `Pending`, the drain still stalls. |

## Stage 4 booking-pdb, frontend-pdb, and single-replica exclusions

Stage 4 protects the two passenger-facing entry points—`booking` (flagship API) and `frontend` (UI)—with matching `minAvailable: 1` PDBs across their respective namespaces:

*Source: `stages/stage4/k8s/pdb/booking-pdb.yaml`*

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: booking-pdb
  namespace: apollo-airlines-apps
spec:
  minAvailable: 1            # With replicas=2 -> disruptionsAllowed=1 (serializes evictions)
  selector:
    matchLabels:
      app: booking           # Must match Pod template labels in booking-dep.yaml
```

*Source: `stages/stage4/k8s/pdb/frontend-pdb.yaml`*

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: frontend-pdb
  namespace: apollo-airlines-ui
spec:
  minAvailable: 1            # Keeps UI serving during node drains and upgrades
  selector:
    matchLabels:
      app: frontend
```

Notice why `booking-db` (`replicas: 1`) does **not** have a `minAvailable: 1` PDB: a single-replica StatefulSet with `minAvailable: 1` permanently sets `ALLOWED DISRUPTIONS: 0`, breaking every node drain in the cluster.

### Discover PDB schemas with `kubectl explain` and `--dry-run`

Inspect the `PodDisruptionBudget` OpenAPI fields directly from the cluster API and practice scaffolding `booking-pdb` client-side before modifying `learner-work/stage4/`:

```bash
kubectl explain pdb.spec
kubectl explain pdb.spec.unhealthyPodEvictionPolicy
kubectl create pdb booking-pdb \
  --selector=app=booking --min-available=1 \
  -n apollo-airlines-apps --dry-run=client -o yaml
```

To practice authoring `booking-pdb.yaml` alongside `booking-dep.yaml` probes, `preStop`, and Guaranteed QoS before running `stages/stage4/scripts/apply.sh`, complete the `learner-work/stage4/` Author-Before-Bootstrap lab (`bash learner-work/stage4/check.sh`).

## Lab: exhaust booking-pdb and trigger HTTP 429 from pods/eviction

### 1. Inspect both PDBs and run a non-destructive drain dry-run

```bash
kubectl get pdb -A
kubectl describe pdb booking-pdb -n apollo-airlines-apps
```

Expected output:

```text
NAMESPACE              NAME           MIN AVAILABLE   MAX UNAVAILABLE   ALLOWED DISRUPTIONS   AGE
apollo-airlines-apps   booking-pdb    1               N/A               1                     30m
apollo-airlines-ui     frontend-pdb   1               N/A               1                     30m

Name:           booking-pdb
Namespace:      apollo-airlines-apps
Min available:  1
Selector:       app=booking
Status:
    Allowed disruptions:  1
    Current:              2
    Desired:              1
    Total:                2
```

Preview which Pods would be evicted from a worker without actually cordoning or evicting anything:

```bash
TARGET_NODE=$(kubectl get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{.items[0].metadata.name}')
kubectl drain "$TARGET_NODE" --dry-run=client --ignore-daemonsets --delete-emptydir-data
```

### 2. Break: drop `booking` to 1 replica and prove the Eviction API returns `429`

Temporarily scale `booking` to `1` replica so `currentHealthy == minAvailable == 1` (`ALLOWED DISRUPTIONS: 0`), then submit a real Eviction API request against that single Pod:

```bash
kubectl scale deployment booking -n apollo-airlines-apps --replicas=1
kubectl rollout status deployment/booking -n apollo-airlines-apps
kubectl get pdb booking-pdb -n apollo-airlines-apps
```

Expected output:

```text
NAME          MIN AVAILABLE   MAX UNAVAILABLE   ALLOWED DISRUPTIONS   AGE
booking-pdb   1               N/A               0                     32m
```

Now test the Eviction API directly via `kubectl create --raw`:

```bash
BOOKING_POD=$(kubectl get pod -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl create --raw "/api/v1/namespaces/apollo-airlines-apps/pods/${BOOKING_POD}/eviction" -f - <<EOF
{
  "apiVersion": "policy/v1",
  "kind": "Eviction",
  "metadata": {
    "name": "${BOOKING_POD}",
    "namespace": "apollo-airlines-apps"
  }
}
EOF
```

Expected output:

```text
Error from server (TooManyRequests): Cannot evict pod as it would violate the pod's disruption budget.
```

The API server rejected the eviction with HTTP `429 Too Many Requests`, and `$BOOKING_POD` remained completely untouched (`1/1 Running`).

### 3. Recover: restore `booking` to 2 replicas and verify `ALLOWED DISRUPTIONS: 1`

```bash
kubectl scale deployment booking -n apollo-airlines-apps --replicas=2
kubectl rollout status deployment/booking -n apollo-airlines-apps
kubectl get pdb booking-pdb -n apollo-airlines-apps
```

Expected output:

```text
NAME          MIN AVAILABLE   MAX UNAVAILABLE   ALLOWED DISRUPTIONS   AGE
booking-pdb   1               N/A               1                     34m
```

*(In `stages/stage4/scripts/verify.sh` — **149/149** checks — section 15 automates this exact Eviction API handshake on the live 2-replica `booking` Deployment: the first `pods/eviction` call returns `201`, the immediate second call is rejected with `429 TooManyRequests`, live traffic to `booking.apollo.local` continues returning HTTP `200`, and `currentHealthy` recovers to `2`.)*

## Diagnosing hung drains, zero-match selectors, and autoscaler blocks

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `kubectl drain` loops printing `Cannot evict pod as it would violate the pod's disruption budget` | `ALLOWED DISRUPTIONS` is `0` (`minAvailable == replicas`, or replacement Pod is `Pending`/`NotReady`) | `kubectl get pdb -A` and `kubectl get pods -A --field-selector=status.phase!=Running` | Fix unschedulable/unready replacement Pods, or relax an overly strict PDB (`minAvailable < replicas`) |
| `kubectl get pdb` shows `CURRENT: 0`, `TOTAL: 0`, `ALLOWED DISRUPTIONS: 0` | PDB `spec.selector.matchLabels` does not match any Pod labels | `kubectl describe pdb <name> -n apollo-airlines-apps` vs `kubectl get pods -n apollo-airlines-apps --show-labels` | Fix the label selector in the PDB manifest |
| `booking` Pods were deleted despite a valid PDB | Operator ran `kubectl delete pod` (or node crashed), bypassing the Eviction API | `kubectl get events -n apollo-airlines-apps --sort-by='.lastTimestamp'` (look for `Killing` without `Eviction`) | Use `kubectl drain` / Eviction API for planned maintenance; accept that involuntary failures require multi-node spread + replicas |
| Cluster Autoscaler refuses to scale down an underutilized node | Single-replica Pod on that node is guarded by a `minAvailable: 1` PDB | `kubectl describe configmap cluster-autoscaler-status -n kube-system` | Remove PDB from 1-replica workloads or scale to `>= 2` replicas |

## Misconceptions about PDBs, deletes, and rolling updates

- **"A PDB prevents outages from node crashes or OOMKills."** False. Hardware crashes, kernel panics, and OOMKills are *involuntary* disruptions; Kubernetes cannot ask a dead server for permission. PDBs only govern voluntary evictions via the Eviction API.
- **"A PDB blocks `kubectl delete pod`."** False. `kubectl delete pod` sends an HTTP `DELETE` to the Pod resource, completely bypassing the `pods/eviction` subresource.
- **"Setting `minAvailable: 100%` gives maximum safety."** False. `minAvailable: 100%` sets `disruptionsAllowed: 0` permanently, freezing node drains, kernel patching, and Kubernetes upgrades across the entire cluster.
- **"A PDB controls Deployment rolling update speed."** False. Rolling updates are governed by `spec.strategy.rollingUpdate.maxUnavailable` and `maxSurge` on the Deployment, not by PDBs.

## Check your understanding

<details>
<summary>1. A Deployment has <code>replicas: 2</code> and a PDB with <code>minAvailable: 2</code>. What happens when an administrator runs <code>kubectl drain</code> on a node hosting one of its Pods?</summary>

`disruptionsAllowed = 2 - 2 = 0`. Every eviction attempt from `kubectl drain` receives HTTP `429 Too Many Requests`, and the drain hangs indefinitely until the PDB is relaxed or overridden. Use `minAvailable: 1` or `maxUnavailable: 1` instead.
</details>

<details>
<summary>2. Does <code>booking-pdb</code> (<code>minAvailable: 1</code>) stop someone from running <code>kubectl delete pod -n apollo-airlines-apps -l app=booking</code>?</summary>

No. `kubectl delete pod` invokes the Pod `DELETE` endpoint directly and bypasses the Eviction API. Both `booking` Pods would be terminated immediately (only their `preStop` and `SIGTERM` handlers would run).
</details>

<details>
<summary>3. <code>booking</code> has 3 healthy replicas and <code>minAvailable: 2</code>. How many Pods can <code>kubectl drain</code> evict concurrently, and when can it evict the next one?</summary>

`disruptionsAllowed = 3 - 2 = 1`. The drain can evict exactly 1 Pod immediately. The next eviction receives HTTP `429` until the ReplicaSet schedules a replacement and that replacement passes its `readinessProbe` (`currentHealthy` returns to `3`).
</details>

<details>
<summary>4. Why did Apollo Stage 4 omit a <code>minAvailable: 1</code> PDB on <code>booking-db</code> (which has <code>replicas: 1</code>)?</summary>

On a 1-replica workload, `minAvailable: 1` leaves `0` allowed disruptions at all times, creating a permanent stuck-drain trap for whichever worker hosts `booking-db-0`. A PDB only makes sense for workloads with `>= 2` replicas (or HA PostgreSQL clusters with primaries + standbys).
</details>

## Where this leads

Stage 4 (Flight Control) completes Apollo Airlines' runtime reliability layer: probes, graceful draining, resource governance, scheduling, priority/spreading, and disruption budgets. Next, [Stage 5](../../stage-5) moves from single-cluster reliability to repeatable software delivery—starting with [Rendering and Helm](../delivery/rendering-and-helm). To run the full Stage 4 verification suite, see the [Stage 4 lab guide](../../stage-4).

### References

- [Kubernetes Docs: Specifying a Disruption Budget for your Application](https://kubernetes.io/docs/tasks/run-application/configure-pdb/)
- [Kubernetes Docs: Disruptions (Voluntary vs. Involuntary)](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/)
- [Kubernetes Docs: API-initiated Eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/api-eviction/)
