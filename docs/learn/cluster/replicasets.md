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

```mermaid
flowchart LR
  subgraph RS["ReplicaSet: apollo-shell-rs"]
    direction TB
    cnt["spec.replicas: 3"]
    sel["spec.selector.matchLabels:<br/>app=shell, tier=practice"]
    tpl["spec.template:<br/>busybox:1.36.1 :8080"]
  end
  RS -->|"creates & owns"| p1["Pod apollo-shell-rs-7xk2p<br/>app=shell, tier=practice"]
  RS -->|"creates & owns"| p2["Pod apollo-shell-rs-9qz4m<br/>app=shell, tier=practice"]
  RS -->|"creates & owns"| p3["Pod apollo-shell-rs-c5d8r<br/>app=shell, tier=practice"]
```

In Stage 1 (`apollo-airlines` namespace), you never author ReplicaSets directly—`Deployment/booking` (`stages/stage1/k8s/apps/booking/booking-dep.yaml`) creates and owns a ReplicaSet such as `booking-7f8d9c6b4d` (`replicas: 2`), which in turn creates the two `booking` Pods while `Service/booking` (`type: ClusterIP`) routes port `8082` traffic across their `EndpointSlice` addresses.

## Label selectors: `matchLabels` and `matchExpressions`

Kubernetes selectors support two complementary query forms inside `spec.selector`:

- **`matchLabels`:** Exact key-value equality (`app: shell` AND `tier: practice`). Every listed pair must be present on the Pod; additional labels on the Pod (like `pod-template-hash` added by Deployments) do not break the match.
- **`matchExpressions`:** Set-based requirements using `operator: In | NotIn | Exists | DoesNotExist`—for example, matching `stage` `In [ignition, stage1]` or requiring a key with `Exists`.

```mermaid
flowchart TB
  sel["selector: app=shell, tier=practice"]
  subgraph NS["Pods in namespace"]
    direction LR
    m1["app=shell<br/>tier=practice<br/>zone=a"]:::hit
    m2["app=shell<br/>tier=practice"]:::hit
    n1["app=shell<br/>(missing tier=practice)"]
    n2["app=booking"]
  end
  sel -.->|"matches"| m1
  sel -.->|"matches"| m2
  classDef hit stroke:#2e7d32,stroke-width:2px;
```

`kube-apiserver` validates at admission time that `spec.template.metadata.labels` satisfies `spec.selector`. Otherwise, every Pod the ReplicaSet created would fail its own count query, triggering an infinite creation loop.

## How the ReplicaSet controller reconciles gaps

The ReplicaSet controller implements [the controller loop](./controller-loop) by comparing matching Pods in the namespace against `spec.replicas`:

```mermaid
sequenceDiagram
  participant User
  participant API as kube-apiserver
  participant RC as ReplicaSet controller
  participant Node as kube-scheduler + kubelet
  User->>API: kubectl delete pod apollo-shell-rs-9qz4m
  API-->>RC: Watch notification: Pod removed
  RC->>API: List Pods matching app=shell,tier=practice
  API-->>RC: 2 Pods (want 3)
  RC->>API: POST Pod apollo-shell-rs-k8v2n (from spec.template)
  API-->>Node: Schedule & start container on worker
  RC->>API: PATCH ReplicaSet status (replicas: 3, readyReplicas: 3)
```

| Event in cluster | Observed vs. `spec.replicas` | ReplicaSet controller action |
|---|---|---|
| Pod deleted, evicted, or its node goes `NotReady` beyond timeout | `observed < desired` | Creates missing Pod(s) from `spec.template` |
| `spec.replicas` increased (`2 -> 4`) | `observed < desired` | Creates 2 new Pods |
| `spec.replicas` decreased (`3 -> 1`) | `observed > desired` | Deletes 2 excess Pods (preferring `Pending`/unready Pods first) |
| Stray bare Pod created manually with matching labels | `observed > desired` | Adopts/counts it, then deletes the excess Pod to restore count |
| Container process crashes inside a Pod (`exit 1`) | `observed == desired` | **Takes no action** (`kubelet` restarts the container in place) |

## Container restart vs. Pod replacement

```mermaid
flowchart TB
  fault["Process or Pod failure"] --> q{"Does the Pod object<br/>still exist in etcd?"}
  q -->|"Yes (process exited)"| restart["kubelet restarts container<br/>same Pod name, UID, podIP<br/>restartCount increments"]
  q -->|"No (deleted / evicted / node lost)"| replace["ReplicaSet creates new Pod<br/>new name, new UID, new podIP<br/>restartCount = 0"]
```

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

```mermaid
sequenceDiagram
  participant Ops as Operator
  participant Pod as Pod apollo-shell-rs-7xk2p
  participant RC as ReplicaSet (replicas: 3)
  Ops->>Pod: kubectl label pod ... app=debug --overwrite
  RC->>RC: Observed matching count drops to 2 (want 3)
  RC->>Pod: Removes ownerReference (releases Pod as orphan)
  RC->>RC: Creates replacement Pod apollo-shell-rs-m2p9x
  Note over Pod: Stays running untouched for exec/logs inspection
  Note over RC: 3 healthy Pods matching app=shell again
```

Similarly, deleting a ReplicaSet with `kubectl delete rs apollo-shell-rs --cascade=orphan` deletes the controller object without deleting its Pods (`--cascade=background` is the default, where the Garbage Collector deletes owned Pods asynchronously).

## Why a ReplicaSet cannot perform a rolling update

| What a ReplicaSet does | What a ReplicaSet does NOT do |
|---|---|
| Maintains `spec.replicas` matching Pods | Does **not** replace existing Pods when you edit `spec.template.spec.containers[0].image` |
| Adopts or creates Pods matching `spec.selector` | Does **not** perform phased `maxSurge` / `maxUnavailable` handovers |
| Triggers garbage collection when deleted | Does **not** keep revision history or support `kubectl rollout undo` |
| — | Does **not** gate traffic on `readinessProbe` (that belongs to `Service` / `EndpointSlice` and `Deployment`) |

```mermaid
flowchart TB
  patch["Edit ReplicaSet spec.template<br/>(e.g., change command or image)"] --> eval["ReplicaSet compares:<br/>want 3, have 3 matching app=shell"]
  eval -->|"count matches -> no action"| old["All 3 running Pods keep old spec"]
  eval -.->|"only applied if a Pod is deleted later"| new["Future replacement Pod uses new template"]
```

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
