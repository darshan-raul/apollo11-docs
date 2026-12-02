---
title: "Deployments: changing versions safely"
description: "How a Deployment manages one ReplicaSet per version, performs a rolling update gated on readiness, keeps history for rollback, and completes the Deployment → ReplicaSet → Pod chain."
---

# Deployments: changing versions safely

*Ignition*

:::info[What you will learn]
- Read a complete `Deployment` manifest (`stages/stage1/k8s/apps/booking/booking-dep.yaml`) and inspect `spec.strategy` defaults via `kubectl explain` and `--dry-run=client -o yaml`.
- Trace the `Deployment -> ReplicaSet (pod-template-hash) -> Pod` ownership chain and compute `maxSurge` / `maxUnavailable` steps for `replicas: 3` and Stage 1's `replicas: 2`.
- Explain how `readinessProbe`, `minReadySeconds`, `progressDeadlineSeconds`, and Deployment `conditions` (`Available`, `Progressing`, `ReplicaFailure`) stall broken rollouts before old Pods are retired.
- Execute a full `apollo-web` rollout, deliberately break it with an invalid image tag while proving old Pods still serve HTTP, then recover with `kubectl rollout undo`.
:::

A `ReplicaSet` keeps `N` identical Pods running, but editing its `spec.template` leaves running Pods untouched. A **Deployment** solves version transitions by owning **one `ReplicaSet` per template revision** and shifting `spec.replicas` from the old ReplicaSet to the new ReplicaSet only as new Pods pass readiness checks.

## How a Deployment orchestrates ReplicaSets

Here is Stage 1's actual `booking` Deployment (`stages/stage1/k8s/apps/booking/booking-dep.yaml`):

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines
spec:
  replicas: 2
  selector:
    matchLabels:
      app: booking
  template:
    metadata:
      labels:
        app: booking
    spec:
      serviceAccountName: booking
      containers:
        - name: booking
          image: apollo11/booking:latest
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8082
          env:
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
            - name: DATABASE_URL
              value: "postgresql://postgres:$(POSTGRES_PASSWORD)@booking-db:5432/booking?sslmode=disable"
            # ... FLIGHT_SERVICE_URL, IDENTITY_SERVICE_URL, NOTIFICATION_SERVICE_URL, JWT_SECRET, PORT
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8082
            initialDelaySeconds: 10
            periodSeconds: 10
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8082
            initialDelaySeconds: 5
            periodSeconds: 5
```

Notice `spec.strategy` is omitted in `booking-dep.yaml`, so `kube-apiserver` mutating admission defaults it to `RollingUpdate` (`maxSurge: 25%`, `maxUnavailable: 25%`). You can scaffold a Deployment locally and inspect strategy fields with:

```bash
kubectl create deployment apollo-web --image=busybox:1.36.1 --replicas=3 --port=8080 --dry-run=client -o yaml
kubectl explain deployment.spec.strategy
```

When the Deployment controller creates a `ReplicaSet` from `spec.template`, it hashes the template into a **`pod-template-hash`** label and appends that hash to the ReplicaSet name (`<deployment>-<hash>`), which the ReplicaSet then prefixes onto every Pod (`<deployment>-<hash>-<random>`):

<LayerStack
  title="Deployment Ownership Chain: Versioned ReplicaSets by Template Hash"
  subtitle="Each spec.template change produces a distinct pod-template-hash ReplicaSet so old and new versions never overwrite each other."
  direction="top-down"
  layers={[
    {
      id: "layer-deploy",
      name: "Deployment: apollo-web",
      badge: "replicas: 3",
      sublabel: "current template: v2",
      tone: "control",
      detail: "Owns versioned ReplicaSets and orchestrates RollingUpdate scale-up / scale-down steps.",
      items: ["spec.replicas: 3", "strategy: RollingUpdate"],
    },
    {
      id: "layer-rs",
      name: "Owned ReplicaSets (Revision History)",
      badge: "pod-template-hash",
      sublabel: "v1 retained at 0 · v2 active at 3",
      tone: "data",
      detail: "Revision 1 (apollo-web-6d4f8b9c) stays scaled to 0 for instant rollback; Revision 2 (apollo-web-79c5d9a1) holds the active 3 replicas.",
      items: ["rev 1: 6d4f8b9c (replicas: 0)", "rev 2: 79c5d9a1 (replicas: 3)"],
    },
    {
      id: "layer-pods",
      name: "Active v2 Pods",
      badge: "3 Ready",
      sublabel: "Owned by apollo-web-79c5d9a1",
      tone: "workload",
      detail: "Live workload Pods apollo-web-79c5d9a1-abcde, fghij, and klmno stamped from revision 2.",
      items: ["...-79c5d9a1-abcde", "...-79c5d9a1-fghij", "...-79c5d9a1-klmno"],
    },
  ]}
/>

Keeping `pod-template-hash` in each ReplicaSet's selector guarantees that `v1` and `v2` ReplicaSets never count each other's Pods. Deleting the parent Deployment triggers cascading garbage collection through the ReplicaSets down to all Pods.

## Stepping through a `RollingUpdate` (`maxSurge` and `maxUnavailable`)

Editing any field inside `spec.template` (image tag, container command, environment variable, probe path, or label) causes the Deployment controller to create a new ReplicaSet (or scale an existing matching one) and pace the transition using two fields under `spec.strategy.rollingUpdate`:

| Parameter | Default | Rule |
|---|---|---|
| `maxSurge` | `25%` (rounded **up**) | Maximum Pods permitted **above** `spec.replicas` during the rollout |
| `maxUnavailable` | `25%` (rounded **down**) | Maximum Pods permitted **unavailable** below `spec.replicas` during the rollout |
| `minReadySeconds` | `0` | Seconds a new Pod must remain `Ready` without crashing before being counted `Available` |
| `progressDeadlineSeconds` | `600` (10 min) | Max seconds without progress before `Progressing` condition transitions to `False` (`ProgressDeadlineExceeded`) |

Two concrete calculations show how these defaults work in practice:

- **With `replicas: 3`, `maxSurge: 1`, `maxUnavailable: 0`:** Total Pods may surge to `4`, while at least `3` must remain available throughout:

<TimelineViz
  title="RollingUpdate Choreography: Surge First, Retire Only After Readiness"
  subtitle="With replicas=3, maxSurge=1 (cap 4), maxUnavailable=0 (floor 3 Ready), v1 never scales down until a v2 Pod passes readinessProbe."
  stages={[
    {
      id: "step-0",
      time: "Initial",
      title: "3 Ready v1 Pods serving",
      badge: "3/3 Available",
      tone: "data",
      description: "Old RS holds 3 Ready Pods; New RS (v2) does not exist yet.",
      metrics: [
        {label: "Old RS (v1) Ready", value: "3 / 3", percent: 100, tone: "data"},
        {label: "New RS (v2) Ready", value: "0 / 3", percent: 0, tone: "workload"},
      ],
    },
    {
      id: "step-1",
      time: "Wave 1",
      title: "Surge New RS to 1 -> wait Ready -> scale Old to 2",
      badge: "Peak 4 Pods",
      tone: "workload",
      description: "Deployment scales New RS to 1 (4 total Pods <= maxSurge ceiling). Only after the first v2 Pod passes readinessProbe does Old RS drop to 2.",
      metrics: [
        {label: "Old RS (v1) Ready", value: "2 / 3", percent: 67, tone: "data"},
        {label: "New RS (v2) Ready", value: "1 / 3", percent: 33, tone: "workload"},
      ],
    },
    {
      id: "step-2",
      time: "Wave 2",
      title: "Surge New RS to 2 -> wait Ready -> scale Old to 1",
      badge: "3 Ready kept",
      tone: "workload",
      description: "New RS adds a second v2 Pod; once its readinessProbe succeeds, Old RS scales down to 1.",
      metrics: [
        {label: "Old RS (v1) Ready", value: "1 / 3", percent: 33, tone: "data"},
        {label: "New RS (v2) Ready", value: "2 / 3", percent: 67, tone: "workload"},
      ],
    },
    {
      id: "step-3",
      time: "Complete",
      title: "New RS at 3 Ready -> Old RS retained at 0",
      badge: "Zero downtime",
      tone: "control",
      description: "Third v2 Pod passes readinessProbe and Old RS scales to 0, staying in etcd (revisionHistoryLimit) for fast rollback.",
      metrics: [
        {label: "Old RS (v1) Ready", value: "0 (retained)", percent: 0, tone: "data"},
        {label: "New RS (v2) Ready", value: "3 / 3", percent: 100, tone: "workload"},
      ],
    },
  ]}
/>

- **With Stage 1's `booking` (`replicas: 2`, default `25%` / `25%`):** `25%` of `2` is `0.5`: `maxSurge` rounds **up** to `1` (max `3` Pods total), while `maxUnavailable` rounds **down** to `0` (at least `2` Pods must stay ready). That gives zero-downtime replacement even at `replicas: 2`. *(Note: at `replicas: 1`, `maxUnavailable: 25%` rounds down to `0` and `maxSurge` rounds up to `1`, so Kubernetes creates the replacement Pod before deleting the single old Pod.)*

## Readiness gating and stalled rollouts

The Deployment controller never scales down the old ReplicaSet until new Pods transition to `Ready=True` (and stay ready for `minReadySeconds`). If a release ships a bad image tag, crashes on startup, or fails its `/readyz` probe, the rollout stalls automatically:

<ComparisonView
  title="Readiness Gate: Why Broken Releases Stall Before Taking Out Old Pods"
  subtitle="Every new v2 Pod must stay Ready for minReadySeconds before the Deployment shrinks the old v1 ReplicaSet."
  left={{
    title: "v2 Pod Passes readinessProbe",
    badge: "Rollout advances",
    tone: "workload",
    summary: "Pod stays Ready for minReadySeconds and enters Service endpoints cleanly.",
    points: [
      {label: "Deployment action", value: "Scales Old RS down by 1 and surges the next v2 Pod"},
      {label: "Service traffic", value: "Smoothly shifts onto verified v2 endpoints"},
      {label: "Condition", value: "Progressing=True (NewReplicaSetAvailable at completion)"},
    ],
    verdict: "Automated progressive replacement with full healthy capacity maintained throughout.",
  }}
  right={{
    title: "v2 Pod Fails (/readyz 503 or ImagePullBackOff)",
    badge: "Rollout pauses safely",
    tone: "danger",
    summary: "New Pod never satisfies Ready + minReadySeconds, blocking scale-down of Old RS.",
    points: [
      {label: "Deployment action", value: "Freezes at maxSurge ceiling — refuses to kill any healthy v1 Pod"},
      {label: "Service traffic", value: "Continues routing 100% to healthy Old RS Pods"},
      {label: "Condition", value: "Progressing=False (ProgressDeadlineExceeded) once deadline expires"},
    ],
    verdict: "A broken image stalls on the launchpad instead of crashing healthy production traffic.",
  }}
/>

Inspecting `kubectl describe deployment <name>` exposes three standard `status.conditions`:
- **`Available`:** `True` when at least `replicas - maxUnavailable` Pods are available.
- **`Progressing`:** `True` while scaling or finished (`NewReplicaSetAvailable`); becomes `False` (`ProgressDeadlineExceeded`) if stalled past `progressDeadlineSeconds`.
- **`ReplicaFailure`:** `True` if a ReplicaSet fails to create Pods (e.g., quota or admission rejection).

Stage 1's [Rollouts and rollback](../workloads/rollouts-and-rollback) examines readiness-gated stalls across multi-service dependencies in `apollo-airlines`.

## Revision history, pause/resume, and rollback

Old ReplicaSets remain at `replicas: 0` (up to `spec.revisionHistoryLimit`, default `10`), storing each prior template revision so rollback is just a rollout back to an earlier template:

```bash
kubectl rollout history deployment/apollo-web
kubectl rollout undo deployment/apollo-web                  # revert to previous revision
kubectl rollout undo deployment/apollo-web --to-revision=1  # revert to explicit revision
kubectl rollout pause deployment/apollo-web                 # freeze rollout mid-flight (batch edits)
kubectl rollout resume deployment/apollo-web                # apply batched edits as one new RS
```

To document why a revision changed, annotate the Deployment (`kubernetes.io/change-cause`):

```bash
kubectl annotate deployment/apollo-web kubernetes.io/change-cause="Update banner to v2"
```

:::note[`kubectl v1.37+` `last-applied-configuration` warning on `rollout undo`]
As documented in `stages/stage1/README.md`, running `kubectl rollout undo` updates the live Deployment `spec` directly and prints a warning that it does not update the `kubectl.kubernetes.io/last-applied-configuration` annotation. That behavior is expected: the cluster rolled back cleanly, and running `kubectl apply -f` later with the reverted manifest brings the annotation back in sync.
:::

| What a Deployment and rollback do | What a Deployment and rollback do NOT do |
|---|---|
| Creates a new ReplicaSet when `spec.template` changes | Does **not** create a new revision when you only change `spec.replicas` |
| Keeps old Pods serving when a new revision fails `ImagePullBackOff` or `readinessProbe` | Does **not** revert database schemas or rows written by a bad version that passed probes |
| Restores the Pod template via `kubectl rollout undo` | Does **not** automatically reload `env` values inside running Pods when a `ConfigMap`/`Secret` is edited (`kubectl rollout restart` is required) |

## `RollingUpdate` vs. `Recreate` (and when not to use a Deployment)

| `spec.strategy.type` | Behavior | Tradeoff |
|---|---|---|
| `RollingUpdate` (default) | Runs old and new Pods concurrently during handover | Zero downtime when capacity allows; both versions must tolerate shared DB schema/API contracts |
| `Recreate` | Scales old ReplicaSet to `0` *before* starting new ReplicaSet | Guaranteed single active version at a time, at the cost of explicit downtime |

Deployments assume **stateless, interchangeable Pods**. Choose a different controller when workloads violate that assumption:
- **`Job` / `CronJob`:** Bounded tasks that exit `0` (`stages/stage1/k8s/jobs/init-booking-db.yaml`).
- **`StatefulSet`:** Ordered Pods needing stable hostnames and per-Pod `PersistentVolumeClaim`s (`booking-db` in Stage 3).
- **`DaemonSet`:** Exactly one Pod per node (`kindnet`, `kube-proxy`).

## Lab: roll out a change, stall on a bad image, prove old Pods still serve, and roll back

Run this complete lifecycle on `kind-apollo11` using an `apollo-web` Deployment (`busybox:1.36.1` HTTP server with a `readinessProbe`) and prove HTTP continuity at every step.

1. **Create `apollo-web` (`replicas: 2`) and prove `v1` HTTP response:**

```bash
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: apollo-web
  annotations:
    kubernetes.io/change-cause: "Initial v1 BusyBox HTTP server"
spec:
  replicas: 2
  selector:
    matchLabels:
      app: apollo-web
  template:
    metadata:
      labels:
        app: apollo-web
    spec:
      containers:
        - name: apollo-web
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "mkdir -p /www && printf 'Apollo11 web v1\n' > /www/index.html && exec httpd -f -p 8080 -h /www"]
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /
              port: 8080
            initialDelaySeconds: 2
            periodSeconds: 3
YAML
kubectl rollout status deployment/apollo-web
kubectl get rs,pods -l app=apollo-web
kubectl exec deployment/apollo-web -- wget -qO- http://127.0.0.1:8080/
```

Output (excerpt — ReplicaSet hashes and Pod suffixes vary per run):

```text
deployment.apps/apollo-web created
deployment "apollo-web" successfully rolled out
NAME                                    DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-web-6b9c8d7f5a   2         2         2       9s

NAME                              READY   STATUS    RESTARTS   AGE
pod/apollo-web-6b9c8d7f5a-4k9mw   1/1     Running   0          9s
pod/apollo-web-6b9c8d7f5a-n2p7x   1/1     Running   0          9s

Apollo11 web v1
```

2. **Roll out a valid `v2` template change and inspect two ReplicaSets + revision history:**

```bash
kubectl patch deployment apollo-web --type=json \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/command/2","value":"mkdir -p /www && printf \"Apollo11 web v2\\n\" > /www/index.html && exec httpd -f -p 8080 -h /www"}]'
kubectl annotate deployment/apollo-web kubernetes.io/change-cause="Serve Apollo11 web v2" --overwrite
kubectl rollout status deployment/apollo-web
kubectl get rs -l app=apollo-web
kubectl rollout history deployment/apollo-web
kubectl exec deployment/apollo-web -- wget -qO- http://127.0.0.1:8080/
```

Output (excerpt):

```text
deployment.apps/apollo-web patched
deployment.apps/apollo-web annotated
deployment "apollo-web" successfully rolled out
NAME                                    DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-web-6b9c8d7f5a   0         0         0       34s
replicaset.apps/apollo-web-8d4e2a1b3c   2         2         2       10s

REVISION  CHANGE-CAUSE
1         Initial v1 BusyBox HTTP server
2         Serve Apollo11 web v2

Apollo11 web v2
```

3. **Ship a broken image tag (`busybox:missing-rollout-demo`), prove the rollout stalls while `v2` still serves HTTP:**

```bash
kubectl set image deployment/apollo-web apollo-web=busybox:missing-rollout-demo
kubectl rollout status deployment/apollo-web --timeout=20s || true
kubectl get rs,pods -l app=apollo-web
```

Output (excerpt):

```text
deployment.apps/apollo-web image updated
error: timed out waiting for the condition
NAME                                    DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-web-5f1c9e7d2b   1         1         0       22s
replicaset.apps/apollo-web-6b9c8d7f5a   0         0         0       65s
replicaset.apps/apollo-web-8d4e2a1b3c   2         2         2       41s

NAME                              READY   STATUS             RESTARTS   AGE
pod/apollo-web-5f1c9e7d2b-z8q3r   0/1     ImagePullBackOff   0          22s
pod/apollo-web-8d4e2a1b3c-b5t2v   1/1     Running            0          41s
pod/apollo-web-8d4e2a1b3c-m9k4p   1/1     Running            0          41s
```

The new ReplicaSet surged 1 broken Pod (`0/1 ImagePullBackOff`), and because `maxUnavailable: 0` (25% of `2` rounded down), both `v2` Pods stayed `2/2 Ready`. Prove HTTP traffic still succeeds through a temporary `port-forward` targeting the healthy Pods (or `kubectl exec` into `apollo-web-8d4e2a1b3c`):

```bash
kubectl port-forward rs/apollo-web-8d4e2a1b3c 18080:8080 >/tmp/pf-web.log 2>&1 &
PF_PID=$!
sleep 2
curl --fail http://127.0.0.1:18080/
kill "${PF_PID}"
```

Output:

```text
Apollo11 web v2
```

4. **Roll back with `kubectl rollout undo`, prove `v2` returns cleanly, and clean up:**

```bash
kubectl rollout undo deployment/apollo-web
kubectl rollout status deployment/apollo-web
kubectl get rs,pods -l app=apollo-web
kubectl exec deployment/apollo-web -- wget -qO- http://127.0.0.1:8080/
kubectl delete deployment apollo-web
```

Output (excerpt):

```text
deployment.apps/apollo-web rolled back
deployment "apollo-web" successfully rolled out
NAME                                    DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-web-5f1c9e7d2b   0         0         0       55s
replicaset.apps/apollo-web-6b9c8d7f5a   0         0         0       98s
replicaset.apps/apollo-web-8d4e2a1b3c   2         2         2       74s
Apollo11 web v2
deployment.apps "apollo-web" deleted
```

## Common misconceptions

- **"A Deployment creates and owns Pods directly."** A Deployment creates and scales `ReplicaSet`s; each `ReplicaSet` creates and owns its Pods (`ownerReferences` on a Pod points to its ReplicaSet).
- **"Scaling `replicas` creates a new revision in `rollout history`."** Only changes inside `spec.template` create a new `pod-template-hash` and ReplicaSet revision. Scaling resizes the active ReplicaSet in place.
- **"If a rollout stalls with `ImagePullBackOff`, the application is down."** As long as the new Pod never becomes `Ready`, `maxUnavailable` prevents the Deployment from terminating healthy old Pods.
- **"`kubectl rollout undo` reverts everything the release touched."** It only restores the Deployment's Pod template. Database writes or ConfigMap changes are outside `Deployment` history.

## Check yourself

<details>
<summary>Stage 1's <code>booking-dep.yaml</code> sets <code>replicas: 2</code> and omits <code>spec.strategy</code>. During an image update, how many total <code>booking</code> Pods can exist at once, and how many must remain ready?</summary>

Default `RollingUpdate` sets `maxSurge: 25%` (rounded up: `ceil(0.5) = 1`) and `maxUnavailable: 25%` (rounded down: `floor(0.5) = 0`). Up to `3` `booking` Pods may exist simultaneously, and at least `2` must stay ready before an old Pod is retired.
</details>

<details>
<summary>Which controller sets <code>pod-template-hash</code>, and why is it added to both the ReplicaSet selector and Pod labels?</summary>

The Deployment controller computes `pod-template-hash` from `spec.template` and injects it into each generated ReplicaSet's `spec.selector` and `spec.template.metadata.labels` so different template versions' ReplicaSets never count each other's Pods.
</details>

<details>
<summary>Why does <code>kubectl rollout undo deployment/search</code> in Stage 1 emit a warning about <code>last-applied-configuration</code>?</summary>

`rollout undo` patches the live Deployment spec directly without updating the client-side `kubectl.kubernetes.io/last-applied-configuration` annotation. The rollback still succeeded; re-running `kubectl apply` on the Deployment manifest reconciles the annotation.
</details>

## Where this leads

You have now traced the full cluster execution chain—from [Objects and the API server](./objects-and-api) through Pods, controllers, ReplicaSets, and Deployments. Apply these mechanisms end-to-end in the [Ignition walkthrough](../../ignition), then advance to Stage 1's multi-service `apollo-airlines` deployment and [Rollouts and rollback](../workloads/rollouts-and-rollback).
