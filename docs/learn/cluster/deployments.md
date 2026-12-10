---
title: "Deployments: changing versions safely"
description: "Create a Deployment on kind-apollo11, roll out v1 to v2 with zero downtime, break a rollout safely, and roll back in one command."
---

# Deployments: changing versions safely

*Ignition*

:::info[What you will build and learn]
- Launch a 3-replica `Deployment` (`apollo-web`) and see the `Deployment → ReplicaSet → Pod` chain live.
- Roll out `v1` → `v2` and follow how `maxSurge` and `maxUnavailable` keep traffic healthy.
- Deliberately push a broken image tag, verify old Pods stay up serving users, and recover with `kubectl rollout undo`.
- Read Stage 1's real `booking` Deployment (`stages/stage1/k8s/apps/booking/booking-dep.yaml`).
:::

In [ReplicaSets](./replicasets), updating `spec.template` left existing `v1` Pods running. A **Deployment** solves version changes by creating **one ReplicaSet per version** and shifting replicas from the old ReplicaSet to the new one only as new Pods pass their readiness checks.

## Step 1: Create a Deployment and watch a rolling update

Create `apollo-web` with 3 replicas serving `v1` and a `readinessProbe`:

```bash
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: apollo-web
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: apollo-web
  template:
    metadata:
      labels:
        app: apollo-web
    spec:
      containers:
        - name: web
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "mkdir -p /www && printf 'v1\n' > /www/index.html && exec httpd -f -p 8080 -h /www"]
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /
              port: 8080
            periodSeconds: 2
YAML
kubectl rollout status deployment/apollo-web
kubectl get rs -l app=apollo-web
```

Notice `apollo-web-<hash>` has `DESIRED 3 / READY 3`. (`readinessProbe` tells `kubelet` to `GET /` on port `8080` every `2s`; only Pods returning `200` count as Ready and allow the rollout to advance.)

Now update the Deployment to `v2` and watch the rollout (again using `--type='json'` to patch only the container command field inline—normally you edit the YAML file and re-run `kubectl apply`):

```bash
kubectl patch deployment apollo-web --type='json' \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/command/2","value":"mkdir -p /www && printf \"v2\\n\" > /www/index.html && exec httpd -f -p 8080 -h /www"}]'
kubectl rollout status deployment/apollo-web
kubectl get rs -l app=apollo-web
```

You now see **two ReplicaSets**: the old `v1` ReplicaSet scaled down to `0` (kept for rollback), and a new `v2` ReplicaSet at `3`.

## How `RollingUpdate` protects availability

<TimelineViz
  title="RollingUpdate Choreography: Surge First, Retire Only After Readiness"
  subtitle="With replicas=3, maxSurge=1 (max 4 Pods), maxUnavailable=0 (min 3 Ready), v1 never scales down until a v2 Pod passes readinessProbe."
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
      description: "Deployment scales New RS to 1 (4 total Pods <= maxSurge cap). Only after that v2 Pod passes readinessProbe does Old RS drop to 2.",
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
      description: "New RS adds a second v2 Pod; once it is Ready, Old RS scales down to 1.",
      metrics: [
        {label: "Old RS (v1) Ready", value: "1 / 3", percent: 33, tone: "data"},
        {label: "New RS (v2) Ready", value: "2 / 3", percent: 67, tone: "workload"},
      ],
    },
    {
      id: "step-3",
      time: "Complete",
      title: "New RS at 3 Ready -> Old RS kept at 0",
      badge: "Zero downtime",
      tone: "control",
      description: "Third v2 Pod passes readinessProbe and Old RS scales to 0, staying retained for fast rollback.",
      metrics: [
        {label: "Old RS (v1) Ready", value: "0 (retained)", percent: 0, tone: "data"},
        {label: "New RS (v2) Ready", value: "3 / 3", percent: 100, tone: "workload"},
      ],
    },
  ]}
/>

| Parameter | Default | What it controls |
|---|---|---|
| `maxSurge` | `25%` (rounds **up**) | Extra Pods allowed **above** `replicas` during rollout |
| `maxUnavailable` | `25%` (rounds **down**) | Pods allowed **below** `replicas` during rollout |
| `minReadySeconds` | `0` | Seconds a new Pod must stay `Ready` before counting as `Available` |
| `progressDeadlineSeconds` | `600` (10 min) | Time before a stuck rollout marks `Progressing=False` |

For Stage 1's `booking` (`replicas: 2`, default `25%` / `25%`): `25%` of `2` is `0.5`, so `maxSurge` rounds up to `1` (max `3` Pods) and `maxUnavailable` rounds down to `0` (at least `2` Ready Pods kept)—giving zero-downtime updates automatically.

## Step 2: Break a rollout safely and roll back

Push a broken image tag (`busybox:does-not-exist`) and see how `maxUnavailable: 0` protects all 3 running `v2` Pods:

```bash
kubectl set image deployment/apollo-web web=busybox:does-not-exist
sleep 5
kubectl get pods -l app=apollo-web
```

Look at the Pods: **one new Pod is stuck in `ErrImagePull` (soon `ImagePullBackOff`), while all three `v2` Pods stay `1/1 Running`**. The new Pod's container never starts, so it never becomes Ready or Available. With `maxUnavailable: 0` the Deployment controller may not scale down the `v2` ReplicaSet until a new Pod is Available, so the rollout stalls.

Now undo the bad rollout in one command:

```bash
kubectl rollout undo deployment/apollo-web
kubectl rollout status deployment/apollo-web
kubectl get pods -l app=apollo-web
```

All 3 `v2` Pods remain healthy and the broken ReplicaSet scales straight back to `0`.

## How this maps to Apollo Airlines

Stage 1's `stages/stage1/k8s/apps/booking/booking-dep.yaml` uses this exact `apps/v1` `Deployment` pattern—pairing `replicas: 2`, `selector.matchLabels`, `readinessProbe: /readyz`, `livenessProbe: /healthz`, and `env` bindings from a `ConfigMap` and `Secret`.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): pod-template-hash, revisionHistoryLimit, and what rollout undo does not change</summary>

1. **Why old and new ReplicaSets never mix Pods:** The Deployment controller hashes `spec.template` into a `pod-template-hash` label on both the ReplicaSet's `selector` and its Pod template.
2. **Rollback history:** By default, a Deployment keeps the last `10` ReplicaSets (`revisionHistoryLimit: 10`). Check revisions with `kubectl rollout history deployment/apollo-web`.
3. **`kubectl rollout undo` vs. Git/YAML drift:** `rollout undo` patches the live Deployment in the cluster by copying an older ReplicaSet's `spec.template`. It does **not** update your YAML files or the `kubectl.kubernetes.io/last-applied-configuration` annotation, which both still describe the broken version. In real clusters (and Stage 5 GitOps), follow an emergency rollback by fixing and re-applying your Git/YAML source.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Deployments"
  questions={[
    {
      question: "You update a Deployment to a broken image tag (ImagePullBackOff) with maxUnavailable: 0. What happens to the existing healthy Pods?",
      options: [
        "Kubernetes deletes all old Pods first and leaves the app down.",
        "The new Pod never becomes Available (its image cannot be pulled), so the Deployment stalls and keeps all existing healthy Pods serving.",
        "Kubernetes automatically edits your YAML file on disk."
      ],
      answer: 1,
      explanation: "RollingUpdate scales down the old ReplicaSet only as new Pods become Available. A Pod whose image cannot be pulled never starts, so with maxUnavailable: 0 all existing Pods stay up."
    },
    {
      question: "How does a Deployment keep track of previous versions for kubectl rollout undo?",
      options: [
        "It stores git commits inside Pod annotations.",
        "It keeps previous ReplicaSets scaled to 0 (up to revisionHistoryLimit, default 10).",
        "It snapshots the worker node's disk."
      ],
      answer: 1,
      explanation: "Each spec.template revision gets its own pod-template-hash ReplicaSet. Scaling back up to an older ReplicaSet restores that exact template."
    },
    {
      question: "If you run kubectl rollout undo deployment/apollo-web, does it update your local YAML files in Git?",
      options: [
        "No—rollout undo only mutates the live Deployment in the cluster; you still need to fix your YAML/Git source.",
        "Yes—kubectl commits the rollback back to Git.",
        "Only if revisionHistoryLimit is 1."
      ],
      answer: 0,
      explanation: "kubectl rollout undo is a cluster-side operation. Always sync your source manifests afterward so the next apply doesn't reintroduce the bug."
    }
  ]}
/>

## Clean up & where this leads

```bash
kubectl delete deployment apollo-web
```

Next, [The controller loop](./controller-loop) lets you pause Kubernetes' controller manager right on `kind-apollo11` to see firsthand how reconciliation actually works.
