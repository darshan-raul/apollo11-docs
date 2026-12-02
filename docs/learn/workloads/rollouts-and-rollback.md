---
title: "Rollouts and rollback"
description: "Applying Deployment rollouts to Apollo: 2-replica surge pacing, why broken releases stall safely, last-applied-configuration skew, and what rollback cannot undo."
---

# Rollouts and rollback

*Stage 1 · Liftoff*

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Calculate the exact Pod surge and retirement sequence for Apollo's 2-replica `booking` Deployment under Kubernetes' default `RollingUpdate` strategy.
- Explain why a broken image or failing readiness probe **stalls** a rollout without taking down live passenger traffic—and why that safety net depends entirely on `/readyz`.
- Predict which edits trigger a new ReplicaSet and which do not (such as editing `apollo-airlines-config` or scaling `replicas`).
- Inspect strategy fields with `kubectl explain`, preview changes with `kubectl diff`, understand `kubectl rollout undo` `last-applied-configuration` skew, and apply **Expand → Deploy → Contract**.
:::

## Rolling out `booking` without dropping reservations

[Deployments](../cluster/deployments) introduced the controller mechanics: a Deployment manages one `ReplicaSet` per Pod template revision (`pod-template-hash`) and shifts replicas from the old ReplicaSet to the new one.

In Apollo Airlines, shipping a new version of `booking` happens while passengers are actively searching flights and creating reservations. Stopping all `booking` Pods before starting the new version creates guaranteed downtime. Worse, if a buggy image (`apollo11/booking:v2-broken`) slips past local testing, blindly replacing healthy Pods with crashing ones turns a bad build into a total outage. And once a bad release has served even a few requests, operators often assume `kubectl rollout undo` "turns back time"—when in reality it only reverts the Pod template.

---

## How `maxSurge` and `maxUnavailable` govern a 2-replica update

`stages/stage1/k8s/apps/booking/booking-dep.yaml` sets `replicas: 2` and omits `spec.strategy`, so Kubernetes applies its defaults:
- `strategy.type: RollingUpdate`
- `maxSurge: 25%` — maximum Pods allowed *above* desired `replicas` (always **rounded up**)
- `maxUnavailable: 25%` — maximum Pods allowed *unavailable* (always **rounded down**)
- `progressDeadlineSeconds: 600` — seconds before a stalled rollout sets `Progressing=False`
- `revisionHistoryLimit: 10` — old ReplicaSets retained for `rollout undo`

For `replicas: 2`:
- `maxSurge`: `ceil(2 × 0.25) = ceil(0.5) = 1` → up to **3** total Pods may exist.
- `maxUnavailable`: `floor(2 × 0.25) = floor(0.5) = 0` → at least **2** Pods must remain Ready at every step.

```mermaid
flowchart TB
  s0["Step 0: old RS = 2 Ready · new RS = 0<br/>Total = 2, Available = 2"] -->|"surge +1 (maxSurge=1)"| s1["Step 1: old RS = 2 Ready · new RS = 1 (waiting for Ready)<br/>Total = 3, Available = 2"]
  s1 -->|"new Pod passes /readyz<br/>retire -1 old (maxUnavailable=0)"| s2["Step 2: old RS = 1 Ready · new RS = 1 Ready<br/>Total = 2, Available = 2"]
  s2 -->|"surge +1"| s3["Step 3: old RS = 1 Ready · new RS = 2 (2nd waiting for Ready)<br/>Total = 3, Available = 2"]
  s3 -->|"2nd new Pod passes /readyz<br/>retire last old Pod"| s4["Step 4: old RS = 0 · new RS = 2 Ready<br/>Total = 2, Available = 2"]
```

Because `maxUnavailable` rounds down to `0`, the Deployment controller **never** terminates an old `booking` Pod until a replacement Pod in the new ReplicaSet has passed its `readinessProbe` (`/readyz`).

### Why a bad release stalls instead of causing an outage

Suppose you push a bad image tag or a broken startup change to `booking`:

```mermaid
sequenceDiagram
  participant DC as Deployment Controller
  participant Old as Old ReplicaSet (2 Ready)
  participant New as New ReplicaSet (bad image)
  participant SVC as Service: booking

  DC->>New: Scale new RS to 1 (surge)
  Note over New: Pod enters ImagePullBackOff<br/>or CrashLoopBackOff or 0/1 Ready
  Note over SVC: EndpointSlice still lists only<br/>the 2 old Ready Pods
  DC->>DC: Cannot scale down Old RS<br/>(maxUnavailable = 0)
  Note over Old: Continues serving 100% of<br/>passenger traffic with HTTP 200
  Note over DC: After progressDeadlineSeconds (600s):<br/>Condition Progressing=False (ProgressDeadlineExceeded)
```

:::warning[The safety net is only as honest as `/readyz`]
If `booking`'s `/readyz` blindly returned HTTP `200` without verifying connectivity to `booking-db`, a broken release with a misconfigured `DATABASE_URL` would immediately pass readiness. The Deployment controller would retire both healthy old Pods and roll the outage across 100% of traffic. Stage 4's [Probes](../reliability/probes) chapter deepens how readiness checks should be engineered.
:::

---

## What triggers a rollout—and what `kubectl rollout undo` does NOT revert

The Deployment controller hashes `spec.template` into a label (`pod-template-hash`). A new ReplicaSet and rolling update happen **if and only if** `spec.template` changes:

| Mutation | Changes `spec.template`? | Starts a rollout? | What actually happens |
|---|---|---|---|
| Change `containers[].image` tag | Yes | **Yes** | New ReplicaSet created; surge/retire loop runs |
| Change literal `env[].value`, probes, resources, or Pod labels | Yes | **Yes** | New ReplicaSet created |
| Scale `spec.replicas` (e.g., `2 → 4`) | No | **No** | Active ReplicaSet is resized in-place |
| Edit `ConfigMap/apollo-airlines-config` or `Secret/apollo-airlines-secrets` | No | **No** | Running Pods keep old `env` values ([Delivery and timing](./configmaps-and-secrets#delivery-and-timing)) |
| Run `kubectl rollout restart deploy/booking` | Yes | **Yes** | Writes `kubectl.kubernetes.io/restartedAt` annotation into `spec.template.metadata.annotations` |

### What `kubectl rollout undo` does vs. what it does NOT do

`kubectl rollout undo` copies the `spec.template` from a previous ReplicaSet back into the Deployment and triggers a normal rolling update back to that revision.

| Mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **`kubectl rollout undo`** | Copies `spec.template` (image tag, literal env values, probes, ports, resources, `serviceAccountName`) from a prior ReplicaSet | Does **not** revert edited `ConfigMap`s or `Secret`s, rows written to `booking-db`, destructive DDL (`DROP COLUMN`), sent notifications, or the `kubectl.kubernetes.io/last-applied-configuration` annotation |
| **`RollingUpdate` (`maxUnavailable: 0`)** | Keeps old Pods serving in the `EndpointSlice` until new Pods pass `/readyz` | Does **not** prevent a broken image from being deployed side-by-side if `/readyz` always returns `200`, and does **not** prevent old and new code from sharing the same database concurrently |

### Schema compatibility: Expand → Deploy → Contract

During every healthy rolling update (Step 2 in the diagram above), **old and new `booking` Pods serve traffic simultaneously** against the same `booking-db`. If v2 drops or renames a column that v1 still queries, the rollout itself causes 500s—and rolling back to v1 fails permanently.

Split incompatible database changes into three releases:

```mermaid
flowchart LR
  e["1. Expand<br/>Add new column/table<br/>(keep old column working)"] --> d["2. Deploy<br/>Roll out new code writing/reading new schema;<br/>rollback to old code remains safe"] --> c["3. Contract<br/>After old version is retired,<br/>drop old column in a later release"]
```

---

## Reading `booking-dep.yaml` strategy fields, `kubectl explain`, and `last-applied-configuration` skew

### `stages/stage1/k8s/apps/booking/booking-dep.yaml` (rollout-relevant fields)

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  replicas: 2                    # With default 25%/25% strategy -> maxSurge=1, maxUnavailable=0
  # Omitted fields take Kubernetes defaults:
  # strategy:
  #   type: RollingUpdate
  #   rollingUpdate:
  #     maxSurge: 25%
  #     maxUnavailable: 25%
  # progressDeadlineSeconds: 600
  # revisionHistoryLimit: 10
  selector:
    matchLabels:
      app: booking
  template:                      # Only changes inside .spec.template trigger a new ReplicaSet
    metadata:
      labels:
        app: booking
    spec:
      serviceAccountName: booking
      containers:
        - name: booking
          image: apollo11/booking:latest
          imagePullPolicy: IfNotPresent
          readinessProbe:        # Gatekeeper for every surge step during a rollout
            httpGet:
              path: /readyz
              port: 8082
            initialDelaySeconds: 5
            periodSeconds: 5
```

### Schema discovery and diffing before/after a change

```bash
kubectl explain deployment.spec.strategy.rollingUpdate
kubectl explain deployment.spec.progressDeadlineSeconds
kubectl diff -f stages/stage1/k8s/apps/booking/booking-dep.yaml
```

Realistic output (excerpt):

```text
GROUP:      apps
KIND:       Deployment
VERSION:    v1
FIELD:      rollingUpdate <RollingUpdateDeployment>
FIELDS:
  maxSurge        <IntOrString>
  maxUnavailable  <IntOrString>
```

:::note[`kubectl v1.37+` warning: `last-applied-configuration` skew after `rollout undo`]
As documented in `stages/stage1/README.md`, `kubectl rollout undo` updates the live `Deployment.spec.template` on the server **without** updating the `kubectl.kubernetes.io/last-applied-configuration` client-side annotation. `kubectl v1.37+` prints a warning to remind you that the live Deployment spec has rolled back cleanly, and re-running `kubectl apply -f stages/stage1/k8s/apps/booking/booking-dep.yaml` later restores client-side apply agreement.
:::

---

## Lab: stall a broken image rollout, prove HTTP 200 traffic, and roll back

*(In `stages/stage1/README.md` Break 2, you also run this exact pattern against `deployment/search` and verify `/readyz` from your host via `kubectl port-forward`; here we exercise `deployment/booking` inside the cluster.)*

### 1. Inspect the active ReplicaSet and rollout history

```bash
kubectl get rs,pods -n apollo-airlines -l app=booking
kubectl rollout history deploy/booking -n apollo-airlines
```

Expected output:

```text
NAME                                 DESIRED   CURRENT   READY   AGE
replicaset.apps/booking-6d8f7b9c4d   2         2         2       20m

NAME                           READY   STATUS    RESTARTS   AGE
pod/booking-6d8f7b9c4d-9k2px   1/1     Running   0          20m
pod/booking-6d8f7b9c4d-v7tlm   1/1     Running   0          20m

deployment.apps/booking
REVISION  CHANGE-CAUSE
1         <none>
```

### 2. Break: deploy a nonexistent image tag and prove zero downtime

Update `booking` to an invalid tag and wait 15 seconds for the rollout status to time out:

```bash
kubectl set image deploy/booking booking=apollo11/booking:broken-v99 -n apollo-airlines
kubectl rollout status deploy/booking -n apollo-airlines --timeout=15s || true
kubectl get rs,pods -n apollo-airlines -l app=booking
```

Expected output:

```text
deployment.apps/booking image updated
Waiting for deployment "booking" rollout to finish: 1 out of 2 new replicas have been updated...
error: timed out waiting for the condition

NAME                                 DESIRED   CURRENT   READY   AGE
replicaset.apps/booking-6d8f7b9c4d   2         2         2       22m
replicaset.apps/booking-7f9c8d4b2a   1         1         0       16s

NAME                           READY   STATUS         RESTARTS   AGE
pod/booking-6d8f7b9c4d-9k2px   1/1     Running        0          22m
pod/booking-6d8f7b9c4d-v7tlm   1/1     Running        0          22m
pod/booking-7f9c8d4b2a-q8m4n   0/1     ErrImagePull   0          16s
```

Now prove the airline is **still serving HTTP `200`** while the rollout is stalled (note `--rm -i` works in both interactive and non-TTY shells):

```bash
kubectl run rollout-check --rm -i --restart=Never -n apollo-airlines \
  --image=curlimages/curl:8.7.1 -- curl -s -o /dev/null -w "%{http_code}\n" http://booking:8082/readyz
```

Expected output:

```text
200
```

Both old Pods (`booking-6d8f7b9c4d-*`) stayed Ready and in the `EndpointSlice`; the broken surge Pod never entered the `EndpointSlice`.

### 3. Recover: roll back to Revision 1 and verify clean convergence

```bash
kubectl rollout undo deploy/booking -n apollo-airlines
kubectl rollout status deploy/booking -n apollo-airlines --timeout=60s
kubectl get rs,pods -n apollo-airlines -l app=booking
kubectl diff -f stages/stage1/k8s/apps/booking/booking-dep.yaml || true
```

Expected output:

```text
deployment.apps/booking rolled back
deployment "booking" successfully rolled out

NAME                                 DESIRED   CURRENT   READY   AGE
replicaset.apps/booking-6d8f7b9c4d   2         2         2       24m
replicaset.apps/booking-7f9c8d4b2a   0         0         0       2m

NAME                           READY   STATUS    RESTARTS   AGE
pod/booking-6d8f7b9c4d-9k2px   1/1     Running   0          24m
pod/booking-6d8f7b9c4d-v7tlm   1/1     Running   0          24m
```

Notice the failed ReplicaSet (`booking-7f9c8d4b2a`) is scaled to `0` and retained in revision history, while the original ReplicaSet is back as Revision 3. If you later run `kubectl apply -f stages/stage1/k8s/apps/booking/booking-dep.yaml`, the `last-applied-configuration` annotation aligns cleanly with the rolled-back spec.

---

## Diagnosing stalled rollouts and incomplete rollbacks

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Surge Pod stuck in `ErrImagePull` / `ImagePullBackOff` | Typo in image tag, missing image in kind, or wrong `imagePullPolicy` | `kubectl describe pod <new-pod> -n apollo-airlines` | Roll back (`kubectl rollout undo`) or push/load the correct image tag |
| Surge Pod `Running` (`0/1` Ready), rollout stalls | New version fails `/readyz` (bad config, DB unreachable, or crash on startup) | `kubectl logs <new-pod> -n apollo-airlines` and `kubectl describe pod <new-pod> -n apollo-airlines` | Fix bug/config or roll back; old Pods keep serving |
| Surge Pod stuck in `Pending` | Cluster lacks CPU/memory for the `+1` surge Pod, or scheduling constraints fail | `kubectl describe pod <new-pod> -n apollo-airlines` (check `FailedScheduling`) | Free capacity, adjust resource requests, or temporarily allow `maxUnavailable: 1` |
| `kubectl rollout status` fails with `exceeded its progress deadline` | No progress for `progressDeadlineSeconds` (default 600s) | `kubectl get deploy booking -n apollo-airlines -o jsonpath='{.status.conditions}'` | Inspect the stalled new ReplicaSet's Pod and roll back or fix forward |
| `kubectl rollout undo` completes, but broken ConfigMap value remains | `rollout undo` reverts only `spec.template`, never ConfigMaps/Secrets or DB state | `kubectl get cm apollo-airlines-config -n apollo-airlines -o yaml` | Fix the ConfigMap/Secret and run `kubectl rollout restart` |

---

## Check your understanding

<details>
<summary>1. Suppose you scale <code>booking</code> to <code>replicas: 1</code> while keeping the default <code>maxSurge: 25%</code> and <code>maxUnavailable: 25%</code>. How many Pods exist during a rolling update, and does it still achieve zero downtime?</summary>

For `replicas: 1`: `maxSurge = ceil(1 × 0.25) = 1`, and `maxUnavailable = floor(1 × 0.25) = 0`. Kubernetes starts 1 new Pod (total = 2), waits for it to become Ready, and only then terminates the 1 old Pod. Yes—because `maxUnavailable` rounds down to `0`, even a 1-replica Deployment surges before retiring!
</details>

<details>
<summary>2. You update <code>FLIGHT_SERVICE_URL</code> in <code>apollo-airlines-config</code> to a broken URL, then run <code>kubectl rollout restart deploy/booking</code>. The new Pod fails readiness, so you run <code>kubectl rollout undo deploy/booking</code>. Why does the rollback NOT fix the broken URL?</summary>

`apollo-airlines-config` lives outside `Deployment.spec.template`. `kubectl rollout undo` restores the previous template (without the new `restartedAt` annotation), which spins up Pods that still read the **current** broken `apollo-airlines-config` from the API server. You must fix the ConfigMap itself and restart again.
</details>

<details>
<summary>3. Why did <code>booking</code>'s broken v2 rollout in our lab leave passengers unaffected, whereas a v2 that accidentally dropped the <code>seat_number</code> column via a migration Job before rolling out would have caused an immediate outage?</summary>

In our lab, the bad image failed before becoming Ready, so the 2 old v1 Pods stayed in the `EndpointSlice` and kept serving normally. A destructive `DROP COLUMN` migration breaks the shared database underneath the running v1 Pods *before* the Deployment even finishes rolling out—and prevents rolling back to v1 afterward. Always use Expand → Deploy → Contract.
</details>

---

## Where this leads

You have now seen how Deployments replace Pods and roll back Pod templates—and why rollback cannot undo database side effects. One critical Stage 1 limitation remains: in Stage 1, even the **databases themselves** (`booking-db`, `flight-db`, `identity-db`) run as Deployments backed by `emptyDir`, while `redis` mounts no volume at all. Next: [Ephemeral state](./ephemeral-state).

### Official references
- [Kubernetes Documentation: Deployments — Rolling Updates and Rollbacks](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#updating-a-deployment)
- [Kubernetes Documentation: Managing Deployment Progress](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#failed-deployment)
