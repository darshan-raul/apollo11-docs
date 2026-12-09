---
title: "Operate drains, disruptions and probe failures"
description: "Task runbook for Apollo's Stage 4 reliability settings: predict what a node drain will touch, see a node-pinned database stranded by a drain, debug a drain blocked by a PodDisruptionBudget, diagnose a startup-probe failure, and triage Evicted and Preempted Pods."
---

# Operate drains, disruptions and probe failures

*Runbook · Stage 4 reliability (`booking-pdb`, `frontend-pdb`, probes, PriorityClasses)*

The [Stage 4 walkthrough](../stage-4.md) shows a drain that succeeds and an Eviction API `429`. This page covers the cases an operator actually gets paged for: a drain that hangs, a database that cannot follow its Pod off a node, and a Pod that restarts before it ever starts.

**You will be able to:**

- Predict which Pods a `kubectl drain` will evict, which of them cannot reschedule, and which drain flags to pass.
- Find and clear the PodDisruptionBudget that blocks a drain without deleting it, and rewrite a PDB with `maxUnavailable` and `unhealthyPodEvictionPolicy`.
- Tell a startup-probe failure from a liveness or readiness failure by its events.
- Read why a Pod was `Evicted` or `Preempted`, and watch scheduler preemption and `topologySpreadConstraints` decide placement.
- Measure what `preStop` buys during a rolling restart.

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

### Who acts and which drain flags to use

| Action | Who performs it | Respects PDBs? | Effect on running Pods |
|---|---|---|---|
| `kubectl cordon <node>` | API server (`spec.unschedulable: true`, `NoSchedule` taint) | n/a | None; only keeps new Pods off |
| `kubectl drain <node>` | `kubectl` cordons, then sends `POST pods/<name>/eviction` and retries `429` every 5 s | **Yes** | Graceful termination (`preStop`, `SIGTERM`); controllers recreate elsewhere |
| `kubectl delete pod` / `drain --disable-eviction` | Direct `DELETE` | **No** | Bypasses every PDB; use only when you accept the outage |
| Node crash / `OOMKilled` | Kubelet, kernel, node lifecycle controller | **No** | Involuntary; PDBs never see it |
| `kube-scheduler` preemption | Scheduler deletes lower-priority Pods to fit a higher-priority Pod | Best effort | PDB is respected if possible, not guaranteed |

| Drain flag | What it does | When to use / watch out |
|---|---|---|
| `--ignore-daemonsets` | Skips DaemonSet Pods (`kindnet`, `kube-proxy`, OTel collector) | Almost always; without it drain refuses to start |
| `--delete-emptydir-data` | Evicts Pods with `emptyDir` (`cannot delete Pods with local storage`) | Only when you accept losing `emptyDir` scratch data |
| `--timeout=180s` | Exits non-zero after timeout; **node stays cordoned** | Always in scripts so wedged drains fail loudly |
| `--pod-selector app=booking` | Evicts only matching Pods | Draining one workload off a node |
| `--grace-period=N` | Overrides Pod `terminationGracePeriodSeconds` | Rarely; shortening it can cut off Stage 4's 30 s drain |
| `--force` | Deletes bare Pods with no controller (`taint-probe`) | Only for disposable bare Pods; they are gone for good |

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
| `Expected pods` is `0` | Label selector typo; the PDB protects nothing | `kubectl describe pdb <name> -n $NS` |
| Eviction API returns `500` ("more than one PodDisruptionBudget") | Two PDBs select the same Pod | `kubectl get pdb -n $NS -o wide` |

**Do not** delete the PDB or use `kubectl drain --disable-eviction` to push through. Both delete Pods without checking the budget, which is exactly the outage the PDB exists to prevent.

### Rewrite `booking-pdb` with `maxUnavailable` and `unhealthyPodEvictionPolicy`

`disruptionsAllowed = currentHealthy - desiredHealthy` (clamped at `0`). With `minAvailable: 1`, scaling `booking` to 1 blocks drains (`0` allowed), while scaling to 4 allows `3` disruptions at once. Using `maxUnavailable: 1` caps how many replicas a drain can take at once regardless of replica count (percentages round up), and `unhealthyPodEvictionPolicy: AlwaysAllow` (instead of default `IfHealthyBudget`) lets a drain evict already-unready Pods so a crash-looping replica cannot wedge node maintenance:

| Replicas (all Ready) | `minAvailable: 1` | `maxUnavailable: 1` |
|---|---|---|
| 2 | 1 | 1 |
| 4 | 3 | 1 |
| 1 | 0 (drain blocked) | 1 |

Preview, apply, and verify the budget at 4 replicas:

```bash
cat > /tmp/booking-pdb-maxunavail.yaml <<'YAML'
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: booking-pdb
  namespace: apollo-airlines-apps
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app: booking
YAML
kubectl diff -f /tmp/booking-pdb-maxunavail.yaml
kubectl apply -f /tmp/booking-pdb-maxunavail.yaml
kubectl scale deploy/booking -n $NS --replicas=4
kubectl rollout status deploy/booking -n $NS
kubectl get pdb booking-pdb -n $NS            # ALLOWED DISRUPTIONS 1 (not 3)
```

Restore the shipped PDB and replica count:

```bash
kubectl apply -f stages/stage4/k8s/pdb/booking-pdb.yaml
kubectl apply -f stages/stage4/k8s/apps/booking/
rm -f /tmp/booking-pdb-maxunavail.yaml
```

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

Node-pressure `Evicted` events are hard to trigger safely on kind, so the table below is your reading checklist; scheduler **preemption** can be triggered safely in a throw-away namespace.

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

### Watch scheduler preemption happen

`apollo-airlines-apps`'s 4 CPU `ResourceQuota` is smaller than a kind worker's host CPU count, so trigger preemption in a scratch namespace (`preempt-lab`). Fill most of `apollo11-worker`'s allocatable CPU with a `filler` Pod at `apollo-airlines-app-low`, then schedule `vip` at `apollo-airlines-app-critical` that only fits if `filler` is evicted:

```bash
kubectl describe node apollo11-worker | sed -n '/Allocatable/,/System Info/p;/Allocated resources/,/Events/p'
# Compute FREE = allocatable cpu - allocated requests (in millicores)
kubectl create namespace preempt-lab
kubectl run filler -n preempt-lab --image=busybox:1.36.1 --restart=Never \
  --overrides='{"spec":{"priorityClassName":"apollo-airlines-app-low","nodeSelector":{"kubernetes.io/hostname":"apollo11-worker"},"containers":[{"name":"filler","image":"busybox:1.36.1","command":["sleep","3600"],"resources":{"requests":{"cpu":"<FREE minus 100m>m","memory":"16Mi"},"limits":{"cpu":"<FREE minus 100m>m","memory":"16Mi"}}}]}}'
kubectl run vip -n preempt-lab --image=busybox:1.36.1 --restart=Never \
  --overrides='{"spec":{"priorityClassName":"apollo-airlines-app-critical","nodeSelector":{"kubernetes.io/hostname":"apollo11-worker"},"containers":[{"name":"vip","image":"busybox:1.36.1","command":["sleep","3600"],"resources":{"requests":{"cpu":"300m","memory":"16Mi"},"limits":{"cpu":"300m","memory":"16Mi"}}}]}}'
kubectl get events -n preempt-lab --sort-by=.lastTimestamp
kubectl get pod vip -n preempt-lab -o jsonpath='{.status.nominatedNodeName}{"\n"}'
```

Expect `filler` to be deleted with reason `Preempted` (`Preempted by pod ... on node apollo11-worker`) and `vip` to become `Running`. Before preemption completes, `vip` may briefly show `FailedScheduling` and a `nominatedNodeName`. With `preemptionPolicy: Never` on a `PriorityClass` (used for batch work that may queue ahead without evicting running Pods), `vip` would stay `Pending` instead (`globalDefault: true` sets the default class for Pods that name none).

Clean up: `kubectl delete namespace preempt-lab`.

## Task 6: Predict topology spread across taints and cordons

`topologySpreadConstraints` fields you will meet when placement behaves unexpectedly:

| Field | What it changes |
|---|---|
| `whenUnsatisfiable` | `DoNotSchedule` (hard filter; can leave Pods `Pending`) vs `ScheduleAnyway` (score only) |
| `nodeTaintsPolicy` | `Honor` drops nodes whose taints the Pod does not tolerate from skew math (control plane **and cordoned nodes**) |
| `nodeAffinityPolicy` | `Honor` (default) drops nodes excluded by `nodeSelector` / required node affinity |
| `matchLabelKeys: [pod-template-hash]` | Counts only Pods from the same ReplicaSet so old Pods in a rolling update do not skew new ones |
| `minDomains` | With `DoNotSchedule`, treats missing domains as having `0` Pods until this many exist |

Prove how `nodeTaintsPolicy` changes skew math: (a) switch `search`'s spread constraint to `Ignore` and scale to `3`, then (b) restore `Honor`, cordon `apollo11-worker2`, and scale to `3` again.

```bash
# (a) Ignore taints: tainted control plane counts as a domain with 0 search Pods
kubectl patch deploy/search -n $NS --type=json \
  -p '[{"op":"replace","path":"/spec/template/spec/topologySpreadConstraints/0/nodeTaintsPolicy","value":"Ignore"}]'
kubectl scale deploy/search -n $NS --replicas=3
kubectl get pods -n $NS -l app=search -o wide
kubectl describe pod -n $NS -l app=search | grep -A3 FailedScheduling

# (b) Restore Honor, cordon worker2, and scale to 3
kubectl apply -f stages/stage4/k8s/apps/search/
kubectl cordon apollo11-worker2
kubectl scale deploy/search -n $NS --replicas=3
kubectl get pods -n $NS -l app=search -o wide
```

- **In (a):** with `Ignore`, the control plane counts as a domain with `0` Pods, so any worker holding `2` gives skew `2 > maxSkew: 1` while the control plane itself is filtered by its taint—leaving the third Pod `Pending` (`didn't match pod topology spread constraints`). Because the selector is `app: search` without `matchLabelKeys`, old and new ReplicaSet Pods count together during the rollout, which can trigger `Pending` even before replica 3.
- **In (b):** cordoning adds `node.kubernetes.io/unschedulable:NoSchedule`, which `search` does not tolerate. `Honor` drops `apollo11-worker2` from the skew math, so the third Pod schedules on `apollo11-worker` instead of going `Pending`. Hard spread balances across usable nodes; it does not hold capacity on a cordoned node.

Restore: `kubectl uncordon apollo11-worker2 && kubectl apply -f stages/stage4/k8s/apps/search/`.

## Task 7: Measure what `preStop` buys during a rollout

Send continuous requests to `booking` through the Gateway during a rolling restart, count non-`200` responses, then repeat with the `preStop` lifecycle hook removed:

```bash
GW=$(kubectl get gateway apollo-gateway -n $NS -o jsonpath='{.status.addresses[0].value}')
probe() { end=$((SECONDS+60)); while [ $SECONDS -lt $end ]; do
  curl -s -o /dev/null -w '%{http_code}\n' --max-time 2 -H 'Host: booking.apollo.local' "http://$GW/healthz/live"; done | sort | uniq -c; }

probe & kubectl rollout restart deploy/booking -n $NS; wait          # with preStop

kubectl patch deploy/booking -n $NS --type=json \
  -p '[{"op":"remove","path":"/spec/template/spec/containers/0/lifecycle"}]'
kubectl rollout status deploy/booking -n $NS
probe & kubectl rollout restart deploy/booking -n $NS; wait          # without preStop
```

With `preStop`, expect only `200`. Without it, `503` or `000` (connection reset) responses can appear depending on how fast Envoy and kube-proxy remove the old endpoint—though a clean second run is possible on a fast machine because `preStop` narrows a race rather than creating a guaranteed failure.

Restore: `kubectl apply -f stages/stage4/k8s/apps/booking/ && kubectl rollout status deploy/booking -n $NS`.

For blind practice across five Stage 4 faults (readiness, liveness, missing config, taint placement, and OOM limit drills), run `bash stages/stage4/scripts/fault-drill.sh --inject` (see [Stage 4 Step 8](../stage-4.md#step-8-blind-troubleshooting-fault-drillsh)).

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

Related: [Disruption budgets](../learn/reliability/disruption-budgets.md) · [Priority and spreading](../learn/reliability/priority-and-spreading.md) · [Termination and draining](../learn/reliability/termination-and-draining.md) · [Probes](../learn/reliability/probes.md) · [Operate PostgreSQL, Redis and PVCs](./postgres-and-pvcs.md)
