---
title: "ReplicaSets: keeping N Pods alive"
description: "How a ReplicaSet counts Pods with labels and selectors, replaces missing ones, how ownership differs from selection, and why a ReplicaSet alone cannot roll out a new version."
---

# ReplicaSets: keeping N Pods alive

*Ignition*

:::info[What you will learn]
- Read a `ReplicaSet` manifest (`replicas`, `selector`, `template`) and verify `matchLabels` vs. `matchExpressions` rules using `kubectl explain`.
- Distinguish `kubelet` in-place container restarts (same Pod UID) from `ReplicaSet` Pod replacements (new Pod UID and IP).
- Separate **ownership** (`metadata.ownerReferences` and garbage collection / `--cascade=orphan`) from **selection** (`labels` and `selector`)—and see how Stage 1's `booking` `ClusterIP` Service pairs with its ReplicaSet via `EndpointSlice`.
- Run a four-part lab proving replacement, `ownerReferences`, label-orphaning for live debugging, and why editing a ReplicaSet template never updates running Pods.
:::

Ignition's bare Pod `apollo-shell` stayed `NotFound` after `kubectl delete pod` because nothing owned it. A **ReplicaSet** adds the first control loop on top of Pods: given a target replica count, a label selector, and a Pod template, its controller continuously ensures `N` matching Pods exist in the namespace.

## Anatomy of a `ReplicaSet`: count, selector, and Pod template

Here is an Apollo-grounded `ReplicaSet` running three copies of the Ignition BusyBox HTTP server (`apollo-shell-rs`), alongside the schema reference for its selector:

```yaml
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: apollo-shell-rs
spec:
  replicas: 3                     # desired count of matching Pods
  selector:
    matchLabels:                  # query determining which Pods count toward replicas
      app: shell
      tier: practice
  template:                       # Pod spec instantiated whenever count < replicas
    metadata:
      labels:
        app: shell                # MUST satisfy spec.selector
        tier: practice
    spec:
      restartPolicy: Always
      containers:
        - name: shell
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "mkdir -p /www && printf 'Apollo11 RS ready\n' > /www/index.html && exec httpd -f -p 8080 -h /www"]
          ports:
            - containerPort: 8080
```

Inspect the selector contract directly from the cluster schema:

```bash
kubectl explain replicaset.spec.selector
```

Output (excerpt):

```text
GROUP:      apps
KIND:       ReplicaSet
VERSION:    v1

FIELD: selector <LabelSelector>

DESCRIPTION:
    Selector is a label query over pods that should match the replica count.
    Label keys and values that must match in order to be controlled by this
    replica set. It must match the pod template's labels.
```

<ArchitectureCanvas
  title="ReplicaSet Reconciliation Target: Template vs. Live Pods"
  subtitle="One ReplicaSet object declares three fields in spec and continuously reconciles Pod membership to match."
  flow={["spec.selector", "ReplicaSet controller", "spec.template", "3 owned Pods"]}
  zones={[
    {
      id: "rs-spec",
      title: "ReplicaSet: apollo-shell-rs",
      subtitle: "Control-plane spec in etcd",
      tone: "control",
      items: [
        {
          id: "rs-replicas",
          name: "spec.replicas: 3",
          badge: "Target count",
          sublabel: "Desired Pod total",
          tone: "control",
          detail: "The controller counts matching live Pods and adds or terminates Pods until count equals 3.",
          connectsTo: ["pod-1", "pod-2", "pod-3"],
        },
        {
          id: "rs-selector",
          name: "spec.selector.matchLabels",
          badge: "Ownership filter",
          sublabel: "app=shell, tier=practice",
          tone: "control",
          detail: "Every Pod carrying both labels in the same namespace counts toward this ReplicaSet's quota.",
          connectsTo: ["pod-1", "pod-2", "pod-3"],
        },
        {
          id: "rs-template",
          name: "spec.template",
          badge: "Cookie cutter",
          sublabel: "busybox:1.36.1 :8080",
          tone: "workload",
          detail: "Stamped onto newly created Pods whenever count falls below spec.replicas. Ignored for already-running Pods.",
          connectsTo: ["pod-1", "pod-2", "pod-3"],
        },
      ],
    },
    {
      id: "rs-pods",
      title: "Owned Pods in Namespace",
      subtitle: "Created & tagged with ownerReferences",
      tone: "worker",
      items: [
        {
          id: "pod-1",
          name: "apollo-shell-rs-7xk2p",
          badge: "Running",
          sublabel: "app=shell, tier=practice",
          tone: "workload",
          detail: "Created from spec.template and linked back to apollo-shell-rs via metadata.ownerReferences.",
        },
        {
          id: "pod-2",
          name: "apollo-shell-rs-9qz4m",
          badge: "Running",
          sublabel: "app=shell, tier=practice",
          tone: "workload",
          detail: "Created from spec.template and linked back to apollo-shell-rs via metadata.ownerReferences.",
        },
        {
          id: "pod-3",
          name: "apollo-shell-rs-c5d8r",
          badge: "Running",
          sublabel: "app=shell, tier=practice",
          tone: "workload",
          detail: "Created from spec.template and linked back to apollo-shell-rs via metadata.ownerReferences.",
        },
      ],
    },
  ]}
/>

In Stage 1 (`apollo-airlines` namespace), you never author ReplicaSets directly—`Deployment/booking` (`stages/stage1/k8s/apps/booking/booking-dep.yaml`) creates and owns a ReplicaSet such as `booking-7f8d9c6b4d` (`replicas: 2`), which in turn creates the two `booking` Pods while `Service/booking` (`type: ClusterIP`) routes port `8082` traffic across their `EndpointSlice` addresses.

## Label selectors: `matchLabels` and `matchExpressions`

Kubernetes selectors support two complementary query forms inside `spec.selector`:

- **`matchLabels`:** Exact key-value equality (`app: shell` AND `tier: practice`). Every listed pair must be present on the Pod; additional labels on the Pod (like `pod-template-hash` added by Deployments) do not break the match.
- **`matchExpressions`:** Set-based requirements using `operator: In | NotIn | Exists | DoesNotExist`—for example, matching `stage` `In [ignition, stage1]` or requiring a key with `Exists`.

<ComparisonView
  title="How matchLabels Evaluates Pods in the Same Namespace"
  subtitle="Selector required: app=shell AND tier=practice — extra labels still match; missing any required key does not."
  left={{
    title: "Matches Selector (Counted & Managed)",
    badge: "2 Pods matched",
    tone: "workload",
    summary: "Contains every key-value pair listed in spec.selector.matchLabels.",
    points: [
      {label: "app=shell, tier=practice, zone=a", value: "HIT — extra labels (zone=a) are allowed as long as all required labels match"},
      {label: "app=shell, tier=practice", value: "HIT — exact match on both selector keys"},
      {label: "Controller action", value: "Adopts orphan Pod or keeps existing Pod in the replicas=3 count"},
    ],
    verdict: "Subset matching means extra labels never disqualify a Pod — nor protect it from scale-in.",
  }}
  right={{
    title: "Does Not Match Selector (Ignored)",
    badge: "Excluded",
    tone: "warn",
    summary: "Missing at least one required key-value pair from spec.selector.matchLabels.",
    points: [
      {label: "app=shell (no tier=practice)", value: "MISS — AND semantics reject partial matches even when app=shell is present"},
      {label: "app=booking", value: "MISS — belongs to a different workload entirely"},
      {label: "Controller action", value: "Untouched: ignored in replica counts and never deleted on scale-down"},
    ],
    verdict: "Changing or deleting one required selector label detaches a Pod without stopping its container.",
  }}
/>

`kube-apiserver` validates at admission time that `spec.template.metadata.labels` satisfies `spec.selector`. Otherwise, every Pod the ReplicaSet created would fail its own count query, triggering an infinite creation loop.

## How the ReplicaSet controller reconciles gaps

The ReplicaSet controller implements [the controller loop](./controller-loop) by comparing matching Pods in the namespace against `spec.replicas`:

<FlowStepper
  title="Self-Healing Loop: Deleting One Pod Triggers Replacement"
  subtitle="Step through how kube-apiserver, the ReplicaSet controller, and the Node bring desired count back to 3."
  viewBox="0 0 760 220"
  nodes={[
    {id: "user", label: "Operator", sublabel: "kubectl delete pod", x: 100, y: 110, width: 135, height: 64, tone: "edge"},
    {id: "api", label: "kube-apiserver", sublabel: "etcd + Watch stream", x: 300, y: 110, width: 150, height: 68, tone: "control"},
    {id: "rc", label: "ReplicaSet controller", sublabel: "Reconciles app=shell", x: 520, y: 60, width: 170, height: 64, tone: "control"},
    {id: "node", label: "Scheduler + kubelet", sublabel: "apollo-shell-rs-k8v2n", x: 520, y: 165, width: 170, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-del", from: "user", to: "api", label: "DELETE Pod 9qz4m", tone: "danger"},
    {id: "e-watch", from: "api", to: "rc", label: "Watch: Pod removed", dashed: true, tone: "warn"},
    {id: "e-post", from: "rc", to: "api", label: "POST k8v2n (2 < 3)", tone: "control"},
    {id: "e-sched", from: "api", to: "node", label: "Schedule & start", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Operator deletes apollo-shell-rs-9qz4m",
      badge: "Desired=3, Actual=2",
      description: "kubectl delete pod sends DELETE to kube-apiserver. Once terminated and removed from etcd, only 2 matching Pods remain.",
      activeNodes: ["user", "api"],
      activeEdges: ["e-del"],
    },
    {
      title: "2. Watch stream wakes the ReplicaSet controller",
      badge: "Watch event",
      description: "The controller's Informer receives the Pod deletion event and queues apollo-shell-rs for reconciliation — no polling delay.",
      activeNodes: ["api", "rc"],
      activeEdges: ["e-watch"],
    },
    {
      title: "3. Controller diffs state and POSTs a replacement Pod",
      badge: "2 < 3",
      description: "Listing matching Pods returns 2 instead of spec.replicas=3, so the controller stamps spec.template into a new Pod apollo-shell-rs-k8v2n.",
      activeNodes: ["rc", "api"],
      activeEdges: ["e-post"],
    },
    {
      title: "4. Scheduler & kubelet launch k8v2n; status returns to 3",
      badge: "Ready=3",
      description: "kube-scheduler binds apollo-shell-rs-k8v2n to a worker Node, kubelet starts the container, and ReplicaSet status updates to replicas: 3, readyReplicas: 3.",
      activeNodes: ["api", "node", "rc"],
      activeEdges: ["e-sched"],
    },
  ]}
/>

| Event in cluster | Observed vs. `spec.replicas` | ReplicaSet controller action |
|---|---|---|
| Pod deleted, evicted, or its node goes `NotReady` beyond timeout | `observed < desired` | Creates missing Pod(s) from `spec.template` |
| `spec.replicas` increased (`2 -> 4`) | `observed < desired` | Creates 2 new Pods |
| `spec.replicas` decreased (`3 -> 1`) | `observed > desired` | Deletes 2 excess Pods (preferring `Pending`/unready Pods first) |
| Stray bare Pod created manually with matching labels | `observed > desired` | Adopts/counts it, then deletes the excess Pod to restore count |
| Container process crashes inside a Pod (`exit 1`) | `observed == desired` | **Takes no action** (`kubelet` restarts the container in place) |

## Container restart vs. Pod replacement

<ComparisonView
  title="Container Restart vs. Pod Replacement"
  subtitle="Whether a fault keeps the same Pod identity or spawns a brand-new Pod depends on one question: does the Pod object still exist in etcd?"
  left={{
    title: "Pod Exists in etcd (Process Crashed)",
    badge: "kubelet heals",
    tone: "warn",
    summary: "App process exits non-zero or OOMs, but the Pod object remains bound to the Node.",
    points: [
      {label: "Controller", value: "kubelet on the Node (ReplicaSet sees count is still 3)"},
      {label: "Pod name & UID", value: "Unchanged"},
      {label: "Pod IP", value: "Same podIP retained on the Pod sandbox"},
      {label: "restartCount", value: "Increments (1, 2, ...; CrashLoopBackOff if repeated)"},
    ],
    verdict: "In-place container restart — identity and IP stay intact.",
  }}
  right={{
    title: "Pod Removed (Deleted, Evicted, or Node Lost)",
    badge: "ReplicaSet heals",
    tone: "workload",
    summary: "Pod object is gone from etcd or terminated, dropping the selector match count below spec.replicas.",
    points: [
      {label: "Controller", value: "ReplicaSet controller creates a brand-new Pod from spec.template"},
      {label: "Pod name & UID", value: "New generated suffix and new Kubernetes UID"},
      {label: "Pod IP", value: "Fresh podIP allocated on whichever Node schedules it"},
      {label: "restartCount", value: "Starts cleanly at 0"},
    ],
    verdict: "Full Pod replacement — ephemeral state and old Pod IP are gone.",
  }}
/>

| Attribute | Container restart (`kubelet`) | Pod replacement (`ReplicaSet`) |
|---|---|---|
| **Acting component** | `kubelet` on the Pod's node | `ReplicaSet` controller in `kube-controller-manager` |
| **`metadata.name` & `metadata.uid`** | Unchanged | **New** name and **new** server UID |
| **`status.podIP`** | Unchanged (`pause` container kept) | **Usually new** IP from `10.244.0.0/16` |
| **Node placement** | Same node | Any eligible node chosen by `kube-scheduler` |
| **`emptyDir` volume** | Preserved | Destroyed with old Pod; fresh empty directory |
| **PersistentVolumeClaim (Stage 3)** | Preserved | Reattached to the replacement Pod |
| **`restartCount`** | Increments (`0 -> 1`) | Starts at `0` |

Because Pod replacement changes both Pod name and `podIP`, clients must never hardcode Pod IPs. In Stage 1, `stages/stage1/k8s/apps/booking/booking-svc.yaml` (`type: ClusterIP`, `selector: app: booking`) watches ready Pods via `EndpointSlice` (`kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=booking -o wide`) so traffic follows whichever `booking` Pods are currently `Ready`.

## Ownership (`ownerReferences`) vs. selection (`labels`)

A ReplicaSet tracks two distinct relationships with its Pods:

| Concept | Stored in | Question answered | Used by |
|---|---|---|---|
| **Ownership** | `metadata.ownerReferences` on the Pod (`apiVersion`, `kind`, `name`, `uid`, `controller: true`, `blockOwnerDeletion: true`) | Which controller created this object and cleans it up? | **Garbage Collector** (cascading delete unless `--cascade=orphan`) |
| **Selection** | `labels` on the Pod + `spec.selector` on the ReplicaSet | Which active Pods count toward `spec.replicas`? | **ReplicaSet controller** (replica counting) and **Services** (routing) |

Normally both point to the same Pods, but separating them enables a classic live-debugging workflow: **relabel a misbehaving Pod** so it stops matching the ReplicaSet selector.

<FlowStepper
  title="Relabeling a Pod to Quarantine It Without Losing Capacity"
  subtitle="Changing a selector label detaches the suspect Pod for live inspection while the ReplicaSet immediately replaces it."
  viewBox="0 0 760 220"
  nodes={[
    {id: "ops", label: "Operator", sublabel: "kubectl label ... app=debug", x: 95, y: 110, width: 145, height: 64, tone: "edge"},
    {id: "suspect", label: "Pod 7xk2p", sublabel: "Now app=debug (orphaned)", x: 315, y: 55, width: 165, height: 64, tone: "warn"},
    {id: "rc", label: "ReplicaSet", sublabel: "replicas: 3, app=shell", x: 315, y: 165, width: 165, height: 64, tone: "control"},
    {id: "fresh", label: "Pod m2p9x", sublabel: "Replacement (app=shell)", x: 585, y: 165, width: 165, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-relabel", from: "ops", to: "suspect", label: "--overwrite", tone: "warn"},
    {id: "e-orphan", from: "rc", to: "suspect", label: "Drops ownerRef (2/3)", dashed: true, tone: "danger"},
    {id: "e-spawn", from: "rc", to: "fresh", label: "Creates replacement", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Overwrite selector label to app=debug",
      badge: "Isolate",
      description: "kubectl label pod apollo-shell-rs-7xk2p app=debug --overwrite removes it from both the ReplicaSet selector and Service Endpoints.",
      activeNodes: ["ops", "suspect"],
      activeEdges: ["e-relabel"],
    },
    {
      title: "2. ReplicaSet releases ownership and sees count = 2",
      badge: "2 < 3",
      description: "Because 7xk2p no longer matches app=shell, the controller clears its ownerReference instead of deleting it, and observes only 2 matching Pods.",
      activeNodes: ["rc", "suspect"],
      activeEdges: ["e-orphan"],
    },
    {
      title: "3. Replacement Pod m2p9x launches while 7xk2p stays alive",
      badge: "Debuggable + Healthy",
      description: "The ReplicaSet creates apollo-shell-rs-m2p9x to restore 3 healthy Pods. Meanwhile 7xk2p keeps running undisturbed for kubectl exec, logs, or core dumps.",
      activeNodes: ["rc", "fresh", "suspect"],
      activeEdges: ["e-spawn"],
    },
  ]}
/>

Similarly, deleting a ReplicaSet with `kubectl delete rs apollo-shell-rs --cascade=orphan` deletes the controller object without deleting its Pods (`--cascade=background` is the default, where the Garbage Collector deletes owned Pods asynchronously).

## Why a ReplicaSet cannot perform a rolling update

| What a ReplicaSet does | What a ReplicaSet does NOT do |
|---|---|
| Maintains `spec.replicas` matching Pods | Does **not** replace existing Pods when you edit `spec.template.spec.containers[0].image` |
| Adopts or creates Pods matching `spec.selector` | Does **not** perform phased `maxSurge` / `maxUnavailable` handovers |
| Triggers garbage collection when deleted | Does **not** keep revision history or support `kubectl rollout undo` |
| — | Does **not** gate traffic on `readinessProbe` (that belongs to `Service` / `EndpointSlice` and `Deployment`) |

<ComparisonView
  title="Why Patching a ReplicaSet's spec.template Does Not Roll Running Pods"
  subtitle="ReplicaSets only reconcile headcount — changing image or command inside spec.template leaves running Pods untouched."
  left={{
    title: "Right After Patching spec.template",
    badge: "0 Pods restarted",
    tone: "warn",
    summary: "ReplicaSet checks matching count: want 3, have 3 with app=shell.",
    points: [
      {label: "Reconcile result", value: "Count already equals spec.replicas (3 == 3) -> no action"},
      {label: "Existing 3 Pods", value: "All 3 keep running the OLD image/command indefinitely"},
      {label: "Risk", value: "Cluster now hides mixed state until something kills a Pod"},
    ],
    verdict: "ReplicaSet does not compare Pod template hashes across live Pods.",
  }}
  right={{
    title: "Later, When a Pod Is Deleted or Evicted",
    badge: "Template drift",
    tone: "control",
    summary: "Matching count drops to 2, triggering creation from the updated spec.template.",
    points: [
      {label: "New replacement Pod", value: "Starts with the NEW patched image/command"},
      {label: "Surviving 2 Pods", value: "Still running the OLD spec in the same Service pool"},
      {label: "Proper fix", value: "Use a Deployment so a new template creates a new ReplicaSet cleanly"},
    ],
    verdict: "Never rely on manual ReplicaSets for upgrades — Deployments exist to orchestrate rollouts.",
  }}
/>

Because existing Pods still satisfy the label selector, a ReplicaSet treats its goal as satisfied. Performing a controlled rollout—spinning up `v2` alongside `v1`, waiting for `Ready`, retiring `v1`, and keeping revision history—is the job of a [Deployment](./deployments).

## Lab: Inspect replacement, ownership, label-orphaning, and template immutability

Run this four-part lab on `kind-apollo11` using `apollo-shell-rs` (`busybox:1.36.1` HTTP server).

1. **Apply `apollo-shell-rs` and inspect ownership (`ownerReferences`):**

```bash
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: apollo-shell-rs
spec:
  replicas: 3
  selector:
    matchLabels:
      app: shell
      tier: practice
  template:
    metadata:
      labels:
        app: shell
        tier: practice
    spec:
      containers:
        - name: shell
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "mkdir -p /www && printf 'Apollo11 RS v1\n' > /www/index.html && exec httpd -f -p 8080 -h /www"]
          ports:
            - containerPort: 8080
YAML
kubectl wait --for=condition=Ready pod -l app=shell,tier=practice --timeout=90s
kubectl get rs,pods -l app=shell
kubectl get pod -l app=shell -o jsonpath='{.items[0].metadata.ownerReferences[0].kind}/{.items[0].metadata.ownerReferences[0].name} controller={.items[0].metadata.ownerReferences[0].controller}{"\n"}'
```

Output (excerpt — Pod suffixes vary per run):

```text
replicaset.apps/apollo-shell-rs created
NAME                              DESIRED   CURRENT   READY   AGE
replicaset.apps/apollo-shell-rs   3         3         3       8s

NAME                        READY   STATUS    RESTARTS   AGE
pod/apollo-shell-rs-4w9kx   1/1     Running   0          8s
pod/apollo-shell-rs-8m2pz   1/1     Running   0          8s
pod/apollo-shell-rs-q7v5n   1/1     Running   0          8s

ReplicaSet/apollo-shell-rs controller=true
```

2. **Delete one Pod and observe replacement (new name & UID, HTTP behavior intact):**

```bash
FIRST_POD=$(kubectl get pod -l app=shell,tier=practice -o jsonpath='{.items[0].metadata.name}')
kubectl delete pod "${FIRST_POD}"
kubectl wait --for=condition=Ready pod -l app=shell,tier=practice --timeout=60s
kubectl get pods -l app=shell,tier=practice
NEW_POD=$(kubectl get pod -l app=shell,tier=practice -o jsonpath='{.items[0].metadata.name}')
kubectl exec "${NEW_POD}" -- wget -qO- http://127.0.0.1:8080/
```

Output (excerpt):

```text
pod "apollo-shell-rs-4w9kx" deleted
NAME                    READY   STATUS    RESTARTS   AGE
apollo-shell-rs-8m2pz   1/1     Running   0          25s
apollo-shell-rs-k3d9w   1/1     Running   0          6s
apollo-shell-rs-q7v5n   1/1     Running   0          25s
Apollo11 RS v1
```

3. **Orphan one Pod by changing its `app` label (4 Pods running: 3 managed + 1 orphan):**

```bash
ORPHAN=$(kubectl get pod -l app=shell,tier=practice -o jsonpath='{.items[0].metadata.name}')
kubectl label pod "${ORPHAN}" app=debug --overwrite
kubectl wait --for=condition=Ready pod -l app=shell,tier=practice --timeout=60s
kubectl get pods -l tier=practice -L app
kubectl get pod "${ORPHAN}" -o jsonpath='orphan_owners={.metadata.ownerReferences}{"\n"}'
kubectl exec "${ORPHAN}" -- wget -qO- http://127.0.0.1:8080/
```

Output (excerpt):

```text
pod/apollo-shell-rs-8m2pz labeled
NAME                    READY   STATUS    RESTARTS   AGE   APP
apollo-shell-rs-8m2pz   1/1     Running   0          45s   debug
apollo-shell-rs-k3d9w   1/1     Running   0          26s   shell
apollo-shell-rs-q7v5n   1/1     Running   0          45s   shell
apollo-shell-rs-x9t4m   1/1     Running   0          5s    shell
orphan_owners=
Apollo11 RS v1
```

Notice `ownerReferences` on `${ORPHAN}` became empty (`orphan_owners=`), it still serves `Apollo11 RS v1` for live debugging, and the ReplicaSet created `apollo-shell-rs-x9t4m` to keep `app=shell` at `3`.

4. **Patch `spec.template` and prove existing Pods are NOT updated—then clean up:**

```bash
kubectl patch rs apollo-shell-rs --type=json \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/command/2","value":"mkdir -p /www && printf \"Apollo11 RS v2\\n\" > /www/index.html && exec httpd -f -p 8080 -h /www"}]'
sleep 4
for p in $(kubectl get pods -l app=shell,tier=practice -o jsonpath='{.items[*].metadata.name}'); do
  printf "%s -> %s\n" "$p" "$(kubectl exec "$p" -- wget -qO- http://127.0.0.1:8080/)"
done
kubectl delete rs apollo-shell-rs
kubectl delete pod "${ORPHAN}"
```

Output (excerpt):

```text
replicaset.apps/apollo-shell-rs patched
apollo-shell-rs-k3d9w -> Apollo11 RS v1
apollo-shell-rs-q7v5n -> Apollo11 RS v1
apollo-shell-rs-x9t4m -> Apollo11 RS v1
replicaset.apps "apollo-shell-rs" deleted
pod "apollo-shell-rs-8m2pz" deleted
```

All three Pods kept running `Apollo11 RS v1` despite the template patch. Deleting `rs/apollo-shell-rs` cascaded deletion to its 3 owned Pods, while the relabeled orphan had to be deleted explicitly.

## Common misconceptions

- **"`replicas: 3` keeps three specific named Pods alive."** It keeps three *interchangeable* Pods matching `spec.selector`. Any replacement gets a new suffix, UID, and IP.
- **"Labels grant ownership."** Labels only define selection sets. Garbage collection follows `metadata.ownerReferences`.
- **"Changing `spec.template` on a ReplicaSet rolls out a new version."** Existing Pods still match the selector, so nothing replaces them until deleted.
- **"In Stage 1, `booking` Pods are created directly by `Deployment/booking`."** `Deployment/booking` creates a `ReplicaSet` (`booking-<hash>`), and that `ReplicaSet` creates and owns the two `booking` Pods.

## Check yourself

<details>
<summary>What is the difference between deleting a Pod vs. killing <code>httpd</code> inside a Pod managed by <code>apollo-shell-rs</code>?</summary>

Killing `httpd` inside the container causes `kubelet` to restart the container in place (`restartCount` increments, Pod UID and IP stay identical). Deleting the Pod object causes the `ReplicaSet` controller to create a brand-new Pod with a new name, UID, and IP.
</details>

<details>
<summary>How can you isolate one misbehaving Pod from a ReplicaSet (and from a Service) without killing the process?</summary>

Overwrite its matching label (`kubectl label pod <name> app=debug --overwrite`). The ReplicaSet releases `ownerReferences` and spawns a fresh replacement Pod, while the relabeled Pod keeps running untouched for inspection.
</details>

<details>
<summary>What does <code>kubectl delete rs apollo-shell-rs --cascade=orphan</code> do?</summary>

It deletes only the `ReplicaSet` object from `etcd` while leaving its Pods running as unowned bare Pods.
</details>

## Where this leads

Because a ReplicaSet cannot migrate running Pods from `v1` to `v2`, Kubernetes layers one more controller on top of ReplicaSets. [Deployments: changing versions safely](./deployments) shows how a Deployment orchestrates multiple versioned ReplicaSets, paces rollouts with `maxSurge`/`maxUnavailable`, gates transitions on readiness, and preserves revision history for rollback.
