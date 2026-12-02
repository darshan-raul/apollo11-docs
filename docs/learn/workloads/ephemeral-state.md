---
title: "Ephemeral state"
description: "What a replacement Pod inherits, why Redis pure RAM differs from Postgres emptyDir, and how to name the storage boundary before declaring recovery."
---

# Ephemeral state

*Stage 1 · Liftoff*

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Distinguish what a replacement Pod **inherits** from its template from what is **permanently destroyed** (memory, writable layer, `emptyDir`, Pod IP/UID).
- Contrast Stage 1's pure-RAM `redis` Deployment (`redis-dep.yaml`, zero volumes) against `booking-db` (`emptyDir: {}`) across container restarts and Pod deletions.
- Evaluate any storage tier by naming the **exact failure boundary** it survives (container restart, Pod deletion, node loss, or cluster loss).
- Inspect `emptyDir` and `ownerReferences` fields with `kubectl explain`, query ReplicaSet ownership, and prove why `1/1 Running` on `booking-db` does not mean data survived.
:::

## Why `1/1 Running` on a database Pod does not mean your data survived

Every mechanism in Stage 1 so far restores **processes**: a Deployment replaces a deleted Pod, `readinessProbe` gates traffic, `Service` routes to the new Pod IP, and `ConfigMap`/`Secret` inject runtime settings. When a replacement Pod shows `1/1 Running`, it is tempting to declare the system "self-healed."

But **process recovery** and **data recovery** are completely different claims. In Stage 1, `booking-db`, `flight-db`, and `identity-db` all run as `Deployment`s storing PostgreSQL's `/var/lib/postgresql/data` inside an **`emptyDir`** volume. If the `booking-db` Pod is deleted, evicted, or rolled out, Kubernetes creates a fresh `booking-db` Pod, PostgreSQL runs `initdb` on a brand-new empty directory, `pg_isready` returns `0`, and Kubernetes reports `1/1 Running`—while every table and passenger booking is gone.

---

## Container restart vs. Pod deletion: `emptyDir` vs. pure in-memory Redis

When a ReplicaSet replaces a deleted Pod, it instantiates a brand-new Pod from `spec.template`. Nothing from the old Pod's runtime execution environment carries over:

| Inherited from `spec.template` | Permanently destroyed with the old Pod |
|---|---|
| Container image, command, args, and probes | **Process memory (RAM):** in-flight HTTP requests, connection pools, pure in-memory Redis keys |
| Labels, annotations, and `serviceAccountName` | **Container writable layer (`overlayfs`):** files written to the container's root filesystem |
| `ConfigMap` and `Secret` references | **`emptyDir` volumes:** scratch directories provisioned on the node for the Pod's lifetime |
| Volume mount definitions | **Pod identity:** Pod name suffix, Pod UID, and Pod IP address |

<ComparisonView
  title="Why Deleting an emptyDir Database Pod Wipes All Tables"
  subtitle="ReplicaSet replaces the Pod template cleanly — along with brand-new empty RAM, overlayfs, Pod IP, and emptyDir."
  left={{
    title: "Old Pod: booking-db-5f8d9c7b4-xk2lp",
    badge: "Deleted / Evicted",
    tone: "warn",
    summary: "Node kubelet tears down the cgroup, writable overlayfs layer, and emptyDir directory tied to the old Pod UID.",
    points: [
      {label: "Process RAM", value: "Torn down immediately when Postgres exits"},
      {label: "overlayfs writable layer", value: "Destroyed with container teardown"},
      {label: "emptyDir: pg-data", value: "Wiped along with /var/lib/postgresql/data + bookings rows"},
      {label: "Pod IP", value: "10.244.1.8 released"},
    ],
    verdict: "Nothing inside a Pod's local directory survives Pod deletion.",
  }}
  right={{
    title: "New Pod: booking-db-5f8d9c7b4-m9r4q",
    badge: "ReplicaSet heals",
    tone: "danger",
    summary: "ReplicaSet stamps a replacement Pod from spec.template on any available worker node.",
    points: [
      {label: "Process RAM", value: "Fresh empty buffer pool"},
      {label: "overlayfs writable layer", value: "Clean image filesystem"},
      {label: "emptyDir: pg-data", value: "Brand-new empty directory — Postgres runs initdb: 0 tables!"},
      {label: "Pod IP", value: "New Pod IP 10.244.2.11 assigned"},
    ],
    verdict: "Self-healing preserves process uptime, NOT database state — StatefulSets + PVCs solve this in Stage 3.",
  }}
/>

### Two distinct Stage 1 patterns: `booking-db` (`emptyDir`) vs. `redis` (zero volumes)

Inside Stage 1, the four infrastructure Deployments do not even behave identically on a container restart:

- **`booking-db`, `flight-db`, `identity-db` (`emptyDir: {}`):** Mount an `emptyDir` volume at `/var/lib/postgresql/data`. On a **container restart** inside the *same* Pod (`RESTARTS: 1`), process memory and the writable `overlayfs` layer reset, while `emptyDir` **survives** because `kubelet` scopes `emptyDir` to the Pod sandbox. On **Pod deletion or rescheduling**, the kubelet destroys the `emptyDir` permanently.
- **`redis` (`stages/stage1/k8s/infra/redis/redis-dep.yaml`, zero volumes):** Declares **zero `volumes` and zero `volumeMounts`**. Every key lives in process RAM (`redis-server` default without AOF/RDB persistence). **Both** a container restart inside the same Pod *and* Pod deletion wipe all Redis state immediately. (Stage 3 adds a StatefulSet PVC and `--appendonly yes` AOF persistence for `redis`.)

---

## Storage failure boundaries: from RAM to multi-AZ databases

Calling storage "temporary" or "persistent" is too vague for production engineering. Always specify **which failure event** the data must survive:

| Storage tier | Container restart (same Pod) | Pod deleted / rescheduled | Node lost | Cluster / AZ lost |
|---|---|---|---|---|
| **Process memory (Stage 1 `redis`)** | ❌ Lost | ❌ Lost | ❌ Lost | ❌ Lost |
| **Container writable layer** | ❌ Lost (new container) | ❌ Lost | ❌ Lost | ❌ Lost |
| **`emptyDir` volume (Stage 1 Postgres)** | ✅ Survives | ❌ Lost | ❌ Lost | ❌ Lost |
| **`hostPath` volume** | ✅ Survives | ✅ Only if rescheduled to **same node** | ❌ Lost | ❌ Lost |
| **PVC on kind (`standard` / `local-path`)** | ✅ Survives | ✅ Survives (pinned to node) | ❌ Lost | ❌ Lost |
| **PVC on cloud block storage (EBS / PD)** | ✅ Survives | ✅ Survives | ✅ Survives (same AZ) | ❌ Lost (AZ/region failure) |
| **Managed database (Multi-AZ + backups)** | ✅ Survives | ✅ Survives | ✅ Survives | ✅ Survives (within region) |

### When `emptyDir` is the right tool—and when it is wrong

- **Right use:** scratch space for sorting/uploads, sharing generated files between a main container and a sidecar container within the same Pod, or a writable `/tmp` directory when the root filesystem is mounted `readOnlyRootFilesystem: true`.
- **Wrong use:** databases (`booking-db`, `flight-db`, `identity-db`), message queues, or any state that must survive a rolling update, node drain, or Pod eviction.

---

## What `emptyDir`, `ownerReferences`, and Deployment deletion do NOT protect

| Mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **`emptyDir: {}`** | Gives containers in the same Pod a shared node directory that survives an in-Pod container restart | Does **not** survive Pod deletion, eviction, node drain, or Deployment rolling updates |
| **`1/1 Running` + `pg_isready`** | Proves the PostgreSQL server process is accepting TCP connections on port `5432` | Does **not** prove the `bookings` table exists or that passenger data survived |
| **`kubectl delete deploy <name>`** | Cascades via `ownerReferences` to delete the Deployment's ReplicaSets, Pods, and `emptyDir` volumes | Does **not** delete `ConfigMap`s, `Secret`s, `Service`s, or `PersistentVolumeClaim`s |
| **`kubectl delete ns <name>`** | Deletes the Namespace and cascades to every object inside it | Does **not** spare PVCs—every PVC in the namespace is deleted too |
| **kind `local-path` PVC (Stage 3)** | Survives Pod deletion and rescheduling on the same worker node | Does **not** survive worker node destruction or provide multi-AZ replication |

### Garbage collection and `ownerReferences`: before you run `kubectl delete`

Every Kubernetes object created by a higher-level controller carries a `metadata.ownerReferences` pointer to its parent. Before running `kubectl delete`, answer three questions:

1. **Which top-level object am I deleting?**
2. **Which child objects cascade-delete via `ownerReferences`?**
3. **Which state becomes unrecoverable?**

---

## Reading `booking-db-dep.yaml`, inspecting volumes, and tracing `ownerReferences`

### `stages/stage1/k8s/infra/booking-db/booking-db-dep.yaml`

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking-db
  namespace: apollo-airlines
spec:
  replicas: 1
  selector:
    matchLabels:
      app: booking-db
  template:
    metadata:
      labels:
        app: booking-db
    spec:
      serviceAccountName: booking-db
      containers:
        - name: postgres
          image: postgres:15-alpine
          ports:
            - containerPort: 5432
          env:
            - name: POSTGRES_USER
              value: "postgres"
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
            - name: POSTGRES_DB
              value: "booking"             # Postgres auto-creates an EMPTY 'booking' DB on blank pg-data
          volumeMounts:
            - name: pg-data
              mountPath: /var/lib/postgresql/data
          livenessProbe:
            exec:
              command: ["pg_isready", "-U", "postgres", "-d", "booking"]
            initialDelaySeconds: 10
            periodSeconds: 10
          readinessProbe:                  # Succeeds as soon as Postgres accepts connections—
            exec:                          # even if the 'bookings' table does not exist!
              command: ["pg_isready", "-U", "postgres", "-d", "booking"]
            initialDelaySeconds: 5
            periodSeconds: 5
      volumes:
        - name: pg-data
          emptyDir: {}                     # Ephemeral: bound to Pod lifetime; wiped on Pod deletion
```

### Contrast: `stages/stage1/k8s/infra/redis/redis-dep.yaml` (zero volumes)

```yaml
# stages/stage1/k8s/infra/redis/redis-dep.yaml (lines 15-31)
    spec:
      serviceAccountName: redis
      containers:
        - name: redis
          image: redis:7-alpine
          ports:
            - containerPort: 6379
          livenessProbe:
            exec:
              command: ["redis-cli", "ping"]
            initialDelaySeconds: 5
            periodSeconds: 10
          readinessProbe:
            exec:
              command: ["redis-cli", "ping"]
            initialDelaySeconds: 3
            periodSeconds: 5
# Notice: no volumeMounts and no volumes block — pure process RAM.
```

### Schema discovery and ownership inspection

```bash
kubectl explain pod.spec.volumes.emptyDir
kubectl explain deployment.metadata.ownerReferences
kubectl apply --dry-run=server -f stages/stage1/k8s/infra/booking-db/booking-db-dep.yaml
kubectl get replicaset -n apollo-airlines -l app=booking \
  -o custom-columns='NAME:.metadata.name,DESIRED:.spec.replicas,OWNER:.metadata.ownerReferences[0].name'
```

Realistic output (excerpt):

```text
KIND:       Pod
VERSION:    v1
FIELD:      emptyDir <EmptyDirVolumeSource>
FIELDS:
  medium      <string>
  sizeLimit   <Quantity>

deployment.apps/booking-db configured (server dry run)

NAME                 DESIRED   OWNER
booking-6d8f7b9c4d   2         booking
```

---

## Lab: delete `booking-db`, observe a healthy empty database, and re-seed

This lab proves why `1/1 Running` on `booking-db` in Stage 1 does **not** mean your data survived.

### 1. Inspect the volume type and verify the `bookings` table exists

```bash
# 1. Confirm booking-db uses emptyDir (and redis has no volumes)
kubectl get deploy booking-db -n apollo-airlines \
  -o jsonpath='{.spec.template.spec.volumes}'; echo
kubectl get deploy redis -n apollo-airlines \
  -o jsonpath='{.spec.template.spec.volumes}'; echo

# 2. Record the current Pod name and confirm the bookings table exists
kubectl get pods -n apollo-airlines -l app=booking-db
kubectl exec -n apollo-airlines deploy/booking-db -- \
  psql -U postgres -d booking -c '\dt'
```

Expected output:

```text
[{"emptyDir":{},"name":"pg-data"}]


NAME                         READY   STATUS    RESTARTS   AGE
booking-db-5f8d9c7b4-xk2lp   1/1     Running   0          25m

             List of relations
 Schema |   Name   | Type  |  Owner
--------+----------+-------+----------
 public | bookings | table | postgres
(1 row)
```

### 2. Break: delete the `booking-db` Pod and observe a "healthy" empty database

```bash
# Delete the Pod (the Deployment immediately creates a replacement)
kubectl delete pod -n apollo-airlines -l app=booking-db
kubectl rollout status deploy/booking-db -n apollo-airlines --timeout=60s

# Verify the new Pod is 1/1 Running and Ready
kubectl get pods -n apollo-airlines -l app=booking-db

# Now inspect the database tables inside the "healthy" replacement Pod!
kubectl exec -n apollo-airlines deploy/booking-db -- \
  psql -U postgres -d booking -c '\dt'
```

Expected output:

```text
pod "booking-db-5f8d9c7b4-xk2lp" deleted
deployment "booking-db" successfully rolled out

NAME                         READY   STATUS    RESTARTS   AGE
booking-db-5f8d9c7b4-m9r4q   1/1     Running   0          12s

Did not find any relations.
```

Look closely at what just happened:
- `booking-db` is `1/1 Running` and passes `pg_isready`.
- `init-booking-db` still shows `Complete (1/1)` from earlier and did **not** re-run.
- Yet `public.bookings` is completely gone. Any passenger attempting to create a booking now receives an HTTP `500` (`relation "bookings" does not exist`).

### 3. Recover: re-run the idempotent init Job and verify schema restoration

```bash
kubectl delete job init-booking-db -n apollo-airlines
kubectl apply -f stages/stage1/k8s/jobs/init-booking-db.yaml
kubectl wait --for=condition=Complete job/init-booking-db -n apollo-airlines --timeout=60s

# Prove the bookings table is back
kubectl exec -n apollo-airlines deploy/booking-db -- \
  psql -U postgres -d booking -c '\dt'
```

Expected output:

```text
job.batch "init-booking-db" deleted
job.batch/init-booking-db created
job.batch/init-booking-db condition met

             List of relations
 Schema |   Name   | Type  |  Owner
--------+----------+-------+----------
 public | bookings | table | postgres
(1 row)
```

---

## Diagnosing vanished tables and ephemeral storage evictions

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `booking` returns `500: relation "bookings" does not exist` even though `booking-db` is `1/1 Running` | `booking-db` Pod was restarted/replaced and wiped its `emptyDir` | `kubectl exec -n apollo-airlines deploy/booking-db -- psql -U postgres -d booking -c '\dt'` | Re-run `init-booking-db` in Stage 1; migrate to StatefulSet + PVC in Stage 3 |
| Redis keys disappear even on an in-Pod `RESTARTS: 1` crash | `redis-dep.yaml` mounts zero volumes (pure RAM) | `kubectl get deploy redis -n apollo-airlines -o jsonpath='{.spec.template.spec.volumes}'` | Move to StatefulSet + PVC + AOF in Stage 3 when durability is needed |
| Pod evicted with `Evicted: Pod ephemeral local storage usage exceeded the total limit` | Container wrote unbounded logs/temp files into writable layer or `emptyDir` | `kubectl describe pod <pod> -n apollo-airlines` | Set `emptyDir.sizeLimit`, rotate/stream logs to stdout, or use a PVC |
| Files written by container disappear after `CrashLoopBackOff` restart | Files were written to container writable layer instead of a volume | `kubectl describe pod <pod> -n apollo-airlines` (check `Mounts`) | Mount an `emptyDir` for intra-Pod scratch or a PVC for durable data |

---

## Check your understanding

<details>
<summary>1. In Stage 1, <code>booking-db</code> crashes with OOMKilled and kubelet restarts the <code>postgres</code> container inside the <em>same</em> Pod (<code>RESTARTS: 1</code>). Does <code>/var/lib/postgresql/data</code> (mounted on <code>emptyDir</code>) survive—and what about keys in Stage 1 <code>redis</code> under the same crash?</summary>

For `booking-db`, yes: `emptyDir` is tied to the **Pod's lifetime**, not a single container process, so a container restart inside the same Pod preserves `emptyDir` contents (though PostgreSQL may run WAL crash recovery). For Stage 1 `redis`, no: `redis-dep.yaml` mounts **zero volumes**, so keys live in process RAM and are lost even on an in-Pod container restart.
</details>

<details>
<summary>2. Why did <code>init-booking-db</code> NOT automatically re-create the <code>bookings</code> table when we deleted the <code>booking-db</code> Pod in the lab?</summary>

A Kubernetes `Job` reconciles to `Complete` once and stops watching forever. It has no awareness of whether `booking-db` was later wiped or replaced. Only recreating the Job (or moving to durable PVCs + StatefulSets in Stage 3) restores the schema.
</details>

<details>
<summary>3. Which storage options survive a <strong>Pod deletion</strong> on a kind cluster, and which of those survive a <strong>worker node loss</strong>?</summary>

On kind, `hostPath` (if rescheduled to the same node) and a `local-path` PVC (`standard` `StorageClass`) both survive Pod deletion. **Neither** survives a worker node loss because the underlying data resides on that single node's local disk. Surviving node loss requires network-attached storage (e.g., cloud block PVCs like AWS EBS, replicated storage, or a managed database).
</details>

---

## Where this leads

Stage 1 ends with a working—but forgetful—10-component Apollo Airlines cluster inside a single namespace.
- In **Stage 2 (Guidance / N&C)**, you will split namespaces and build the progressive networking ladder from internal DNS up to Envoy Gateway + MetalLB (starting with [Pod network and CNI](../networking/pod-network-and-cni)).
- In **Stage 3 (Mission Data)**, you will replace Stage 1's ephemeral `emptyDir` database Deployments with StatefulSets and PersistentVolumeClaims (starting with [Volume lifetimes](../storage/volume-lifetimes) and [Claims and provisioning](../storage/claims-and-provisioning)).

### Official references
- [Kubernetes Documentation: Volumes — emptyDir](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir)
- [Kubernetes Documentation: Owners and Dependents (Garbage Collection)](https://kubernetes.io/docs/concepts/overview/working-with-objects/owners-dependents/)
