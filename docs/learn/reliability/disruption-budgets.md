---
title: "Disruption budgets"
description: "Protect booking and frontend during kubectl drain with PodDisruptionBudgets, know voluntary vs involuntary disruptions, and test the Eviction API."
---

# Disruption budgets

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Separate **voluntary disruptions** (`kubectl drain`, node upgrades) from **involuntary disruptions** (node crash, `OOMKilled`, `kubectl delete pod`).
- Protect `booking` and `frontend` with **`PodDisruptionBudget` (`PDB`)** (`minAvailable: 1`).
- Inspect live `ALLOWED DISRUPTIONS` on `kind-apollo11` and avoid the stuck-drain trap (`minAvailable == replicas`).
:::

When you drain a node for maintenance (`kubectl drain`), Kubernetes doesn't abruptly yank every Pod off at once—it asks the **Eviction API** (`pods/eviction`), which checks any matching **`PodDisruptionBudget` (`PDB`)**.

Stage 4 protects Apollo's two user-facing entry points (`stages/stage4/k8s/pdb/booking-pdb.yaml` and `frontend-pdb.yaml`):

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: booking-pdb
  namespace: apollo-airlines-apps
spec:
  minAvailable: 1            # With replicas: 2 -> disruptionsAllowed: 1
  selector:
    matchLabels:
      app: booking
```

<FlowStepper
  title="How PodDisruptionBudget Serializes a Node Drain"
  subtitle="With replicas=2 and minAvailable=1, the Eviction API lets Pod 1 go, blocks Pod 2 (HTTP 429) until replacement Pod 3 is Ready, then allows Pod 2."
  viewBox="0 0 900 280"
  nodes={[
    {id: "drain", label: "kubectl drain", sublabel: "Calls pods/eviction", x: 24, y: 110, width: 170, height: 58, tone: "edge"},
    {id: "api", label: "kube-apiserver", sublabel: "Checks PDB budget", x: 274, y: 110, width: 186, height: 58, tone: "control"},
    {id: "pdb", label: "booking-pdb", sublabel: "minAvailable: 1", x: 540, y: 46, width: 210, height: 58, tone: "warn"},
    {id: "rs", label: "ReplicaSet + Pods", sublabel: "Pod 3 becomes Ready", x: 540, y: 176, width: 210, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e-req", from: "drain", to: "api", label: "Evict request"},
    {id: "e-pdb", from: "api", to: "pdb", label: "Check healthy"},
    {id: "e-ready", from: "rs", to: "api", label: "Pod 3 Ready=True", dashed: true}
  ]}
  steps={[
    {
      title: "1. Evict booking-1 -> Allowed (201 Created)",
      badge: "Allowed: 1 -> 0",
      description: "With 2 Ready Pods and minAvailable: 1, currentHealthy=2 allows 1 eviction. booking-1 terminates and ReplicaSet starts booking-3.",
      activeNodes: ["drain", "api", "pdb"],
      activeEdges: ["e-req", "e-pdb"],
    },
    {
      title: "2. Evict booking-2 too early -> Blocked (HTTP 429)",
      badge: "429 Blocked",
      description: "While booking-3 is still starting, currentHealthy=1 equals minAvailable=1 (disruptionsAllowed=0), so Eviction API rejects with 429.",
      activeNodes: ["drain", "api", "pdb"],
      activeEdges: ["e-req", "e-pdb"],
    },
    {
      title: "3. booking-3 becomes Ready -> booking-2 evicted safely",
      badge: "Zero downtime",
      description: "Once booking-3 passes readinessProbe, disruptionsAllowed returns to 1 and drain evicts booking-2 cleanly.",
      activeNodes: ["drain", "api", "rs"],
      activeEdges: ["e-req", "e-ready"],
    },
  ]}
/>

## Crucial boundaries (avoid the two classic PDB traps)

1. **PDB protects ONLY voluntary evictions (`pods/eviction`):** It does **not** stop a hardware crash, an `OOMKilled`, or a raw `kubectl delete pod`!
2. **Never set `minAvailable == replicas` (or `minAvailable: 1` on a 1-replica Pod):** `disruptionsAllowed` stays `0` permanently, freezing `kubectl drain` and cluster upgrades forever with `429`. (That is why Stage 4 puts PDBs on 2-replica `booking` and `frontend`, not 1-replica `booking-db-0`.)

## Inspect live PDB status and run a safe `kubectl drain`

```bash
kubectl get pdb -A

# Safely drain the worker node not running booking-db-0, then return it to scheduling:
DB_NODE=$(kubectl get pod booking-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.nodeName}')
NODE=$(kubectl get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | grep -vx "$DB_NODE" | head -n1)
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --dry-run=server   # preview: PDB checks run, nothing changes
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=180s
kubectl uncordon "$NODE"
```

Before draining, list what lives on the node: `kubectl get pods -n apollo-airlines-apps -l tier=data -o wide`.

Confirm `booking-pdb` and `frontend-pdb` both show `MIN AVAILABLE: 1`, `ALLOWED DISRUPTIONS: 1` before and after draining (`--ignore-daemonsets` skips node agents like `kindnet`/`kube-proxy`, and `--delete-emptydir-data` permits evicting Pods with ephemeral `emptyDir` scratch volumes). `--timeout` makes a wedged drain exit non-zero instead of retrying forever; the node stays cordoned until you `uncordon` it.

- **`kubectl cordon` vs `kubectl drain`:** `cordon` only marks the node unschedulable (running Pods stay); `drain` cordons and then evicts. Cordon first when you want to watch the node empty on your own schedule.
- **What else leaves the node:** the drain also evicts any of `flight-db`, `identity-db` or `redis` that run on `$NODE`. They have no PDB, and their `local-path` volumes are pinned to that node, so their replacements stay `Pending` (`volume node affinity conflict`) and the matching service fails readiness until you `uncordon`. Picking the node without `booking-db-0` protects only booking's database—not the other single-replica databases.
- **Never `--disable-eviction` for maintenance:** it deletes Pods directly and skips every PDB.

## PDB fields worth knowing

| Field | Use |
|---|---|
| `minAvailable` (int or %) | Absolute floor of Ready Pods. Stage 4's choice |
| `maxUnavailable` (int or %) | How many may be down at once. Keeps allowing one eviction at any replica count, so it suits HPA-scaled workloads and never freezes at 1 replica the way `minAvailable: 1` does |
| `unhealthyPodEvictionPolicy: AlwaysAllow` | Lets drains evict Pods that are already not Ready, so a crash-looping replica cannot wedge node maintenance (default `IfHealthyBudget` counts them against the budget) |

`status.currentHealthy`, `desiredHealthy`, `expectedPods` and `disruptionsAllowed` (`kubectl describe pdb`) are the four numbers to read: allowed = healthy − desired, never below 0.

## Diagnosing a hung `kubectl drain`

1. **Check which PDB has `ALLOWED DISRUPTIONS: 0`:** `kubectl get pdb -A`
2. **Inspect the blocking PDB's selector and status:** `kubectl describe pdb <name> -n <ns>` (check `Current healthy` vs `Desired healthy` and `Expected pods`).
3. **Find why replacements are unready or unschedulable:** `kubectl get pods -n <ns> -l <selector> -o wide` and `kubectl describe pod <unready-pod> -n <ns>` (common causes: `Insufficient cpu/memory` on remaining nodes, `topologySpreadConstraints`, or a failing `readinessProbe`).
4. **Fix the underlying readiness/capacity block** rather than blindly deleting the PDB—deleting the PDB removes the safety guard and lets `drain` take the service offline.
5. **Bound the wait:** `kubectl drain <node> --timeout=120s` exits non-zero instead of retrying forever. `--dry-run=server` previews the evictions first.

A worked break-and-fix version (scale `booking` to 1, watch the drain retry, read `describe pdb`, restore) is in [Operate drains, disruptions and probe failures, Task 3](../../operate/drains-and-disruptions.md#task-3-debug-a-drain-blocked-by-a-poddisruptionbudget).

*(You will trigger a live HTTP `429` eviction block and tackle all 5 blind faults in `scripts/fault-drill.sh` in Steps 7–8 of the [Stage 4 walkthrough](../../stage-4). To wedge a drain yourself, rewrite `booking-pdb` with `maxUnavailable`, and practise the full node-maintenance workflow, see [Operate drains, disruptions and probe failures](../../operate/drains-and-disruptions.md#rewrite-booking-pdb-with-maxunavailable-and-unhealthypodevictionpolicy).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: disruption budgets"
  questions={[
    {
      question: "booking has replicas: 2 and booking-pdb has minAvailable: 1. One Pod is currently unready (0/1). What happens if kubectl drain tries to evict the remaining healthy Pod?",
      options: [
        "Both Pods are evicted immediately.",
        "The Eviction API rejects the eviction with HTTP 429 because disruptionsAllowed is 0 until another replica becomes Ready.",
        "PDB scales booking to 3 replicas automatically."
      ],
      answer: 1,
      explanation: "PDB blocks voluntary evictions whenever currentHealthy <= minAvailable."
    },
    {
      question: "Does booking-pdb stop `kubectl delete pod` or a worker node power loss?",
      options: [
        "Yes—PDB blocks all Pod deletions.",
        "No—PDB only guards the Eviction API (voluntary maintenance like kubectl drain), not raw deletes or involuntary crashes.",
        "Only if priorityClassName is set."
      ],
      answer: 1,
      explanation: "PDBs guard voluntary evictions, not direct DELETE requests or hardware/OOM failures."
    },
    {
      question: "Why would setting minAvailable: 1 on a 1-replica StatefulSet (booking-db) be dangerous?",
      options: [
        "disruptionsAllowed is permanently 0, blocking every kubectl drain and node upgrade indefinitely.",
        "Postgres refuses to start with a PDB.",
        "It deletes the PVC."
      ],
      answer: 0,
      explanation: "With replicas=1 and minAvailable=1, no voluntary eviction can ever proceed."
    }
  ]}
/>

Next: learn how to inspect production containers that have no shell or `curl` in [Debugging distroless containers and nodes](./distroless-debugging), then complete the full [Stage 4 walkthrough](../../stage-4) (including `learner-work/stage4/`, the live Eviction API `429` test, and the 5 blind faults in `fault-drill.sh`).
