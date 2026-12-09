---
title: "Operate drains, disruptions and probe failures"
description: "Task runbook for Apollo's Stage 4 reliability settings: predict what a node drain will touch, see a node-pinned database stranded by a drain, debug a drain blocked by a PodDisruptionBudget, diagnose a startup-probe failure, and triage Evicted and Preempted Pods."
---

# Operate drains, disruptions and probe failures

*Runbook · Stage 4 reliability (`booking-pdb`, `frontend-pdb`, probes, PriorityClasses)*

The [Stage 4 walkthrough](../stage-4.md) shows a drain that succeeds and an Eviction API `429`. This page covers the cases an operator actually gets paged for: a drain that hangs, a database that cannot follow its Pod off a node, and a Pod that restarts before it ever starts.

**You will be able to:**

- Predict which Pods a `kubectl drain` will evict, and which of them cannot reschedule.
- Find and clear the PodDisruptionBudget that blocks a drain, without deleting it.
- Tell a startup-probe failure from a liveness or readiness failure by its events.
- Read why a Pod was `Evicted` or `Preempted`.

:::caution[Unverified]
These tasks were written against the Stage 4 manifests at the pinned commit (`booking`/`frontend` 2 replicas with `minAvailable: 1`, single-replica data StatefulSets on local-path). They have not yet been run on a live cluster. Expected output is abbreviated, and `kubectl drain` wording varies between versions.
:::

## Before you start

- **Cluster:** multi-worker `kind-apollo11` running [Stage 4](../stage-4.md) with `verify.sh` passing. Tasks 1–3 need two workers; skip them on single-node `kind-apollo11-dev`.
- **Run commands from:** the `Apollo11` repo root.
- **Always uncordon:** every task ends with `kubectl uncordon`. If you stop early, run `kubectl get nodes` and uncordon any node showing `SchedulingDisabled`.

```bash
NS=apollo-airlines-apps
```

## Task 1: Predict what a drain will touch

A drain cordons the node, then evicts every Pod on it through the Eviction API. PDBs can slow evictions down. Nothing in a drain checks whether an evicted Pod can start somewhere else.

```bash
NODE=apollo11-worker
kubectl get pods -A --field-selector spec.nodeName=$NODE \
  -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,TIER:.metadata.labels.tier
kubectl get pdb -A
kubectl drain $NODE --ignore-daemonsets --delete-emptydir-data --dry-run=server
kubectl uncordon $NODE        # dry-run does not cordon, but this is harmless
```

Expected (placement differs per run):

```text
NS                     NAME                  TIER
apollo-airlines-apps   booking-6d8f...       public
apollo-airlines-apps   identity-db-0         data
apollo-airlines-apps   redis-0               data
...
evicting pod apollo-airlines-apps/identity-db-0 (server dry run)
evicting pod apollo-airlines-apps/redis-0 (server dry run)
```

Classify every Pod in the listing:

| Pod kind | What the drain does | Can it come back elsewhere? |
|---|---|---|
| Deployment Pod covered by a PDB (`booking`, `frontend`) | Evicted one at a time while the PDB allows it | Yes, on the other worker |
| Deployment Pod without a PDB (`identity`, `flight`, `search`, `notification`) | Evicted immediately | Yes, if the other worker has room for its requests |
| **Data StatefulSet Pod** (`identity-db-0`, `flight-db-0`, `booking-db-0`, `redis-0`) | Evicted immediately (no PDB) | **No.** Its local-path PV is pinned to this node; the Pod stays `Pending` until `uncordon` |
| DaemonSet Pod (`kube-proxy`, `kindnet`) | Skipped with `--ignore-daemonsets` | n/a |

A **PDB on a single-replica database does not help**. `minAvailable: 1` on one Pod allows zero disruptions and blocks the drain forever ([Disruption budgets](../learn/reliability/disruption-budgets.md)). For node-pinned singletons, plan a maintenance window: take a backup ([Operate PostgreSQL, Redis and PVCs, Task 2](./postgres-and-pvcs.md#task-2-take-a-backup-now)), announce downtime, drain, uncordon.

## Task 2: See a database stranded by a drain

This drill drains only `redis-0` from its node, using `--pod-selector`, so nothing else moves.

```bash
RNODE=$(kubectl get pod redis-0 -n $NS -o jsonpath='{.spec.nodeName}')
kubectl drain $RNODE --ignore-daemonsets --pod-selector=app=redis --timeout=60s
kubectl wait --for=create pod/redis-0 -n $NS --timeout=60s
sleep 10
kubectl get pod redis-0 -n $NS
kubectl describe pod redis-0 -n $NS | sed -n '/Events/,$p'
kubectl get pods -n $NS -l app=notification
```

Expected:

```text
node/apollo11-worker cordoned
evicting pod apollo-airlines-apps/redis-0
pod/redis-0 evicted
node/apollo11-worker drained
NAME      READY   STATUS    RESTARTS   AGE
redis-0   0/1     Pending   0          12s
  Warning  FailedScheduling  ...  0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 1 node(s) had volume node affinity conflict, 1 node(s) were unschedulable. ...
NAME                  READY   STATUS    RESTARTS
notification-...      0/1     Running   0
notification-...      0/1     Running   0
```

- **What happened:** the drain "succeeded", but `redis-0` cannot run anywhere. Its claim `redis-data-redis-0` lives on the cordoned node. `notification` stays alive but unready, because its `/healthz/ready` pings Redis.
- **The evidence chain:** Pod `Pending`, then the event `volume node affinity conflict`, then `kubectl get pv $(kubectl get pvc redis-data-redis-0 -n $NS -o jsonpath='{.spec.volumeName}') -o jsonpath='{.spec.nodeAffinity}'`.

Recover:

```bash
kubectl uncordon $RNODE
kubectl wait --for=condition=Ready pod/redis-0 -n $NS --timeout=90s
kubectl get pods -n $NS -l app=notification          # back to 1/1
```

## Task 3: Debug a drain blocked by a PodDisruptionBudget

Break it: leave `booking` with one replica, so `booking-pdb` (`minAvailable: 1`) allows zero disruptions.

```bash
kubectl scale deploy/booking -n $NS --replicas=1
kubectl rollout status deploy/booking -n $NS
BNODE=$(kubectl get pod -n $NS -l app=booking -o jsonpath='{.items[0].spec.nodeName}')
kubectl drain $BNODE --ignore-daemonsets --pod-selector=app=booking --timeout=60s
echo "drain exit code: $?"
```

Expected:

```text
node/apollo11-worker2 cordoned
evicting pod apollo-airlines-apps/booking-6d8f...
error when evicting pods/"booking-6d8f..." -n "apollo-airlines-apps" (will retry after 5s): Cannot evict pod as it would violate the pod's disruption budget.
error when evicting pods/"booking-6d8f..." -n "apollo-airlines-apps" (will retry after 5s): Cannot evict pod as it would violate the pod's disruption budget.
...
error: unable to drain node "apollo11-worker2" due to error: ... global timeout reached: 1m0s ...
drain exit code: 1
```

Without `--timeout`, `kubectl drain` retries forever. That is the "hung drain" you meet during upgrades.

Diagnose, following the evidence ladder:

```bash
kubectl get pdb -A                                   # booking-pdb ALLOWED DISRUPTIONS 0
kubectl describe pdb booking-pdb -n $NS | grep -E 'Min available|Current|Desired|Expected|Allowed'
kubectl get pods -n $NS -l app=booking -o wide
```

Expected:

```text
apollo-airlines-apps   booking-pdb    1               N/A               0                     ...
Min available:  1
Current:        1
Desired:        1
Total:          1
Allowed disruptions:  0
```

`Current (healthy) = Desired = 1`, so no Pod may leave. Fix the **cause** (too few ready replicas), not the guard:

```bash
kubectl uncordon $BNODE                          # let the new replica land anywhere
kubectl scale deploy/booking -n $NS --replicas=2
kubectl rollout status deploy/booking -n $NS
kubectl get pdb booking-pdb -n $NS               # ALLOWED DISRUPTIONS 1
kubectl drain $BNODE --ignore-daemonsets --pod-selector=app=booking --timeout=120s
kubectl uncordon $BNODE
```

| If ALLOWED DISRUPTIONS stays 0 | Likely cause | First command |
|---|---|---|
| A replica is `Pending` | Not enough CPU or memory left for its requests (`Insufficient cpu`), or the only free node is cordoned | `kubectl describe pod <pending> -n $NS` → Events |
| A replica is `0/1 Running` | Readiness failing (`booking-db` down) | `kubectl get pods -n $NS -l app=booking-db`; [Stage 4 Step 3](../stage-4.md#step-3-see-readiness-and-liveness-do-different-things) |
| `Expected pods` is larger than the replica count | The PDB selector also matches other Pods | `kubectl get pods -n $NS -l app=booking --show-labels` |

**Do not** delete the PDB or use `kubectl drain --disable-eviction` to push through. Both delete Pods without checking the budget, which is exactly the outage the PDB exists to prevent.

## Task 4: Diagnose a startup-probe failure

Break `flight`'s startup probe in a rolling update. With two replicas and the default strategy, the old Pods keep serving while the new Pod fails.

```bash
kubectl patch deploy/flight -n $NS --type=strategic -p \
  '{"spec":{"template":{"spec":{"containers":[{"name":"flight","startupProbe":{"httpGet":{"path":"/healthz/nope","port":8081}}}]}}}}'
sleep 45
kubectl get pods -n $NS -l app=flight
NEW=$(kubectl get pods -n $NS -l app=flight --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1:].metadata.name}')
kubectl describe pod $NEW -n $NS | sed -n '/Events/,$p'
```

Expected:

```text
NAME             READY   STATUS    RESTARTS      AGE
flight-7b9c...   1/1     Running   0             40m
flight-7b9c...   1/1     Running   0             40m
flight-5f4d...   0/1     Running   1 (5s ago)    45s
  Warning  Unhealthy  ...  Startup probe failed: HTTP probe failed with statuscode: 404
  Normal   Killing    ...  Container flight failed startup probe, will be restarted
```

| Event text | Probe | What the kubelet does | Where to look |
|---|---|---|---|
| `Startup probe failed` + `failed startup probe, will be restarted` | startup | Restarts after `failureThreshold × periodSeconds` (6 × 5 s = 30 s); liveness and readiness never ran | Is start-up slow (raise the budget) or is the path or port wrong? |
| `Liveness probe failed` + `failed liveness probe, will be restarted` | liveness | Restarts a container that had started | `kubectl logs <pod> --previous` |
| `Readiness probe failed`, RESTARTS stays 0 | readiness | Removes the Pod from endpoints, no restart | The dependency the endpoint checks (own DB or Redis) |

Restore:

```bash
kubectl rollout undo deploy/flight -n $NS
kubectl rollout status deploy/flight -n $NS
```

The fault drill (`bash stages/stage4/scripts/fault-drill.sh --inject-id bad-liveness-path`) covers the liveness case blind.

## Task 5: Triage an `Evicted` or `Preempted` Pod

These events are hard to trigger on purpose on kind, so this task is a reading checklist.

```bash
kubectl get pods -A --field-selector=status.phase=Failed \
  -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,REASON:.status.reason,MESSAGE:.status.message
kubectl get events -A --field-selector reason=Evicted
kubectl get events -A --field-selector reason=Preempted
kubectl describe node apollo11-worker | grep -E 'MemoryPressure|DiskPressure|PIDPressure'
```

| You see | Who removed the Pod | Meaning | Action |
|---|---|---|---|
| `REASON Evicted`, message `The node was low on resource: memory…` | kubelet (node-pressure eviction) | The node ran short. Pods using more than their requests are evicted first, then lower-priority Pods. `Guaranteed` Pods are never above their requests, so they go last | Find what used the memory; set or raise requests; `kubectl delete pod` the `Failed` record afterwards |
| Event `Preempted by <ns>/<pod> on node …` | kube-scheduler | A higher-priority Pod (`apollo-airlines-app-critical`) needed room; this Pod had lower priority (`apollo-airlines-app-low`) | Expected for `notification`; if it repeats, the cluster is short of capacity |
| `OOMKilled`, exit `137`, RESTARTS climbing | kernel (memory limit) | The container exceeded its **own** limit; not an eviction | [Stage 4 Step 5](../stage-4.md#step-5-see-requests-limits-and-qos) |
| Pod gone, no `Failed` record, PDB budget decreased | Eviction API (drain) | Voluntary disruption | Task 3 |

## Check yourself

<details>
<summary>A drain of <code>apollo11-worker</code> completes, but identity logins fail until you uncordon. Why?</summary>

`identity-db-0` was on that node. It has no PDB, so it was evicted immediately, and its local-path PV is pinned to the cordoned node, so it stays `Pending` (`volume node affinity conflict`).
</details>

<details>
<summary><code>kubectl drain</code> repeats "would violate the pod's disruption budget" for minutes. What do you check first, and what must you not do?</summary>

Check `kubectl get pdb -A` and `describe pdb`: `Current` equals `Desired`, so no budget is left. Then find why a replica is missing or unready. Don't delete the PDB or use `--disable-eviction`.
</details>

<details>
<summary>A Pod restarts every ~30 s and its liveness probe never appears in the events. Which probe is failing?</summary>

The startup probe. Until it succeeds, liveness and readiness don't run. 6 failures × 5 s gives Apollo's 30 s budget.
</details>

Related: [Disruption budgets](../learn/reliability/disruption-budgets.md) · [Probes](../learn/reliability/probes.md) · [Operate PostgreSQL, Redis and PVCs](./postgres-and-pvcs.md)
