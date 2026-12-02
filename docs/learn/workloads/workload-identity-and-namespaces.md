---
title: "Namespaces and workload identity"
description: "Why Kubernetes API identity is separate from application auth, how Namespaces scope objects, and why Stage 1 uses 13 tokenless ServiceAccounts."
---

# Namespaces and workload identity

*Stage 1 · Liftoff*

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Distinguish **Kubernetes API authentication** (`ServiceAccount` tokens) from **application authentication** (passenger JWTs and PostgreSQL passwords).
- Query which Kubernetes resources are **namespaced** vs. **cluster-scoped** using `kubectl api-resources`.
- Explain why Stage 1 creates **13 dedicated `ServiceAccount` objects** with `automountServiceAccountToken: false` instead of sharing `default`.
- Verify RBAC denial with `kubectl auth can-i`, confirm no token file exists inside `booking`, and contrast that with a temporary Pod using `default`.
:::

## API identity is not application authentication

Every Pod scheduled onto a Kubernetes node runs inside two separate trust planes:

1. **Application plane:** `frontend` sends a passenger JWT to `booking`; `booking` presents `POSTGRES_PASSWORD` to `booking-db` and a service JWT to `flight`. Kubernetes does not issue or verify any of those credentials.
2. **Control plane (`kube-apiserver`):** If a process inside a Pod opens an HTTPS connection to `https://kubernetes.default.svc`, the API server authenticates that caller using a **`ServiceAccount`** bound to `Pod.spec.serviceAccountName`.

By default, when a Pod omits `spec.serviceAccountName`, Kubernetes assigns the namespace's `default` ServiceAccount and automatically projects a short-lived signed JWT and cluster CA certificate at `/var/run/secrets/kubernetes.io/serviceaccount/token`. Apollo's `booking`, `flight`, and `booking-db` workloads **never** call `kube-apiserver`. Leaving an API bearer token mounted on disk inside a web-facing Pod hands any path-traversal or RCE vulnerability an unnecessary credential against the cluster control plane.

---

## Namespaces: naming scope, DNS suffixes, and cascade boundaries

A **`Namespace`** partitions resource names, RBAC scope, and deletion boundaries inside a single cluster. Stage 1 places all 10 Apollo Airlines components and 3 init Jobs inside `apollo-airlines`:

<ComparisonView
  title="Cluster-Scoped Objects vs. Namespaced Workload Objects"
  subtitle="Namespaces isolate DNS names, ServiceAccounts, and workload resources without spinning up separate clusters."
  left={{
    title: "Cluster-Scoped Resources (Global)",
    badge: "No Namespace",
    tone: "control",
    summary: "Global objects visible across the entire Kubernetes API server.",
    points: [
      {label: "Namespaces", value: "e.g. apollo-airlines (partitioning boundary itself is cluster-scoped)"},
      {label: "Nodes", value: "control-plane, worker, worker2 compute hosts"},
      {label: "PersistentVolumes (Stage 3+)", value: "Cluster-level storage objects bound by namespaced PVCs"},
    ],
    verdict: "Deleting a Namespace leaves Cluster-scoped Nodes intact (unless PVs have Delete reclaim policy).",
  }}
  right={{
    title: "Namespaced Resources (inside apollo-airlines)",
    badge: "Tenant Boundary",
    tone: "workload",
    summary: "Every service, identity, config, and workload for Apollo lives inside its namespace boundary.",
    points: [
      {label: "ServiceAccounts", value: "13 ServiceAccounts (automountServiceAccountToken: false)"},
      {label: "Workloads", value: "10 Deployments + 3 Jobs"},
      {label: "Services", value: "10 ClusterIP Services (<svc>.apollo-airlines.svc.cluster.local)"},
      {label: "Config & Secrets", value: "Namespace-scoped ConfigMaps & Secrets"},
    ],
    verdict: "Deleting the apollo-airlines Namespace cascades and removes all namespaced resources inside it.",
  }}
/>

Use `kubectl api-resources` to ask the live API server which object kinds live inside a Namespace and which are cluster-wide:

```bash
kubectl api-resources --namespaced=true | grep -E 'pods|services|serviceaccounts|deployments'
kubectl api-resources --namespaced=false | grep -E 'namespaces|nodes|persistentvolumes'
```

Expected output (excerpt):

```text
pods                              po           v1                     true         Pod
serviceaccounts                   sa           v1                     true         ServiceAccount
services                          svc          v1                     true         Service
deployments                       deploy       apps/v1                true         Deployment

namespaces                        ns           v1                     false        Namespace
nodes                             no           v1                     false        Node
persistentvolumes                 pv           v1                     false        PersistentVolume
```

Notice two operational consequences of Namespaces in Apollo11:
- **DNS suffix:** Services in `apollo-airlines` register `<name>.apollo-airlines.svc.cluster.local`. When Stage 2 splits `frontend` into `apollo-airlines-ui` and the backend into `apollo-airlines-apps`, unqualified `http://booking:8082` stops resolving across namespaces (covered in [DNS and namespaces](../networking/dns-and-namespaces)).
- **Cascade deletion:** Deleting `Namespace/apollo-airlines` deletes every Deployment, Pod, Service, ConfigMap, Secret, and ServiceAccount inside it—which is how `stages/stage1/scripts/teardown.sh` cleans up Stage 1 with zero residue.

---

## Why Stage 1 creates 13 tokenless ServiceAccounts

`stages/stage1/k8s/config/serviceaccounts.yaml` creates one `ServiceAccount` per workload—`identity-db`, `flight-db`, `booking-db`, `redis`, `identity`, `flight`, `booking`, `search`, `notification`, `frontend`, `init-identity-db`, `init-flight-db`, `init-booking-db`—and sets `automountServiceAccountToken: false` on all 13:

1. **Identity separation before RBAC exists:** Each Deployment and Job binds its own `serviceAccountName` (`booking` does not share `default` with `redis` or `init-booking-db`). When Stage 8 introduces `Role` and `RoleBinding` policies (see [Identity and authorization](../security/identity-and-authorization)), permissions can attach to one ServiceAccount without editing Deployment templates.
2. **Zero projected API tokens:** Setting `automountServiceAccountToken: false` stops `kubelet` from creating the `/var/run/secrets/kubernetes.io/serviceaccount/` projected volume inside the container.
3. **Pod labels are not identity:** `app: booking` is a mutable routing label for `Service` selectors; `spec.serviceAccountName: booking` is the immutable identity attached to the Pod at creation and verified cryptographically when a token is enabled.

---

## What Namespaces and ServiceAccounts do NOT do

| Concept | What it DOES | What it does NOT do |
|---|---|---|
| **`Namespace`** | Scopes object names, RBAC `Role` bindings, DNS search domains, and cascade deletion | Does **not** isolate network traffic (Pods in different namespaces can still talk unless a CNI enforces `NetworkPolicy`) or cap CPU/memory without a `ResourceQuota` |
| **`ServiceAccount`** | Gives a Pod a cryptographic identity recognized by `kube-apiserver` | Does **not** authenticate `booking` to `booking-db`, `redis`, or passengers calling `identity` |
| **`automountServiceAccountToken: false`** | Prevents `kubelet` from mounting `/var/run/secrets/kubernetes.io/serviceaccount/token` into the container | Does **not** remove `Pod.spec.serviceAccountName` or delete the `ServiceAccount` object |
| **Pod label (`app: booking`)** | Selects Pods for `ReplicaSet`, `Service`, and `kubectl -l` queries | Does **not** grant API permissions or act as cryptographic workload identity |

---

## Stage 1 identity manifests and schema checks

### `stages/stage1/k8s/config/namespace.yaml`

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: apollo-airlines
  labels:
    app.kubernetes.io/name: apollo-airlines
    app.kubernetes.io/component: namespace
```

### `stages/stage1/k8s/config/serviceaccounts.yaml` (excerpt)

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: booking
  namespace: apollo-airlines
automountServiceAccountToken: false
```

### Workload references (`booking-dep.yaml:15-16` and `init-booking-db.yaml:13-14`)

```yaml
# stages/stage1/k8s/apps/booking/booking-dep.yaml
    spec:
      serviceAccountName: booking
```

```yaml
# stages/stage1/k8s/jobs/init-booking-db.yaml
    spec:
      serviceAccountName: init-booking-db
```

### Schema discovery and client-side dry-run

```bash
kubectl explain serviceaccount.automountServiceAccountToken
kubectl explain pod.spec.serviceAccountName
kubectl create serviceaccount demo -n apollo-airlines --dry-run=client -o yaml
```

Realistic output (excerpt):

```text
KIND:       ServiceAccount
VERSION:    v1
FIELD:      automountServiceAccountToken <boolean>
DESCRIPTION:
    AutomountServiceAccountToken indicates whether pods running as this
    service account should have an API token automatically mounted. Can be
    overridden at the pod level.

apiVersion: v1
kind: ServiceAccount
metadata:
  name: demo
  namespace: apollo-airlines
```

---

## Lab: prove `booking` is tokenless, inspect `default` SA behavior, and test `kubectl auth can-i`

### 1. Inspect all 13 ServiceAccounts and test `booking`'s API permissions

```bash
# 1. List all ServiceAccounts in apollo-airlines (13 Stage 1 SAs + default)
kubectl get serviceaccounts -n apollo-airlines

# 2. Verify booking Pods bind the booking ServiceAccount
kubectl get pod -n apollo-airlines -l app=booking \
  -o jsonpath='{.items[0].spec.serviceAccountName}{"\n"}'

# 3. Ask the API server RBAC authorizer whether booking can list Pods
kubectl auth can-i get pods \
  --as=system:serviceaccount:apollo-airlines:booking \
  -n apollo-airlines

# 4. Prove no token file exists inside the running booking container
BOOKING_POD=$(kubectl get pod -n apollo-airlines -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n apollo-airlines "$BOOKING_POD" -- \
  test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token && echo "token absent"
```

Expected output:

```text
NAME               SECRETS   AGE
booking            0         20m
booking-db         0         20m
default            0         20m
flight             0         20m
flight-db          0         20m
frontend           0         20m
identity           0         20m
identity-db        0         20m
init-booking-db    0         20m
init-flight-db     0         20m
init-identity-db   0         20m
notification       0         20m
redis              0         20m
search             0         20m

booking
no
token absent
```

### 2. Contrast: launch a temporary Pod with the `default` ServiceAccount to see the projected token

```bash
kubectl run sa-default-demo --rm -i --restart=Never -n apollo-airlines \
  --image=redis:7-alpine -- \
  ls -la /var/run/secrets/kubernetes.io/serviceaccount
```

Expected output:

```text
total 0
drwxrwxrwt    3 root     root           140 Nov 27 03:20 .
drwxr-xr-x    1 root     root            28 Nov 27 03:20 ..
lrwxrwxrwx    1 root     root            16 Nov 27 03:20 ca.crt -> ..data/ca.crt
lrwxrwxrwx    1 root     root            16 Nov 27 03:20 namespace -> ..data/namespace
lrwxrwxrwx    1 root     root            12 Nov 27 03:20 token -> ..data/token
pod "sa-default-demo" deleted
```

Because `sa-default-demo` omitted `spec.serviceAccountName`, Kubernetes used `default` (which does not set `automountServiceAccountToken: false`) and mounted a projected `token`, `ca.crt`, and `namespace`. Stage 1's 13 explicit ServiceAccounts eliminate that mounted token everywhere in `apollo-airlines`.

---

## Diagnosing missing ServiceAccounts and accidental API tokens

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod fails creation with `serviceaccount "booking" not found` | Deployment or Job applied before `serviceaccounts.yaml` | `kubectl get sa -n apollo-airlines` | Apply `stages/stage1/k8s/config/serviceaccounts.yaml` first |
| Container has `/var/run/secrets/kubernetes.io/serviceaccount/token` unexpectedly | Pod omitted `serviceAccountName` (fell back to `default`) or SA lacks `automountServiceAccountToken: false` | `kubectl get pod <pod> -n apollo-airlines -o jsonpath='{.spec.serviceAccountName}'` | Set `spec.serviceAccountName` to a dedicated SA with `automountServiceAccountToken: false` |
| Pod that *needs* API access gets `403 Forbidden` | Token mounted, or RBAC `RoleBinding` missing for that SA | `kubectl auth can-i <verb> <resource> --as=system:serviceaccount:apollo-airlines:<sa> -n apollo-airlines` | Add least-privilege `Role` + `RoleBinding` (Stage 8) |

---

## Check your understanding

<details>
<summary>1. Why does Stage 1 create 13 separate ServiceAccounts if none of them have RBAC Roles attached yet and all 13 set <code>automountServiceAccountToken: false</code>?</summary>

Assigning each workload its own `ServiceAccount` establishes identity boundaries early instead of sharing `default`. Setting `automountServiceAccountToken: false` immediately removes unused Kubernetes API bearer tokens from all 13 containers while keeping manifests ready for targeted `RoleBinding` grants in Stage 8.
</details>

<details>
<summary>2. Does <code>automountServiceAccountToken: false</code> on <code>ServiceAccount/booking</code> stop <code>booking</code> from authenticating to PostgreSQL (<code>booking-db</code>)?</summary>

No. `ServiceAccount` tokens authenticate Pods only to the Kubernetes API server (`kube-apiserver`). `booking` authenticates to `booking-db` using `POSTGRES_PASSWORD` injected from `Secret/apollo-airlines-secrets`.
</details>

<details>
<summary>3. If you move <code>frontend</code> into a separate namespace (<code>apollo-airlines-ui</code>) while leaving <code>booking</code> in <code>apollo-airlines-apps</code>, does the Namespace boundary block HTTP traffic between them?</summary>

No—not by itself. A `Namespace` scopes names, DNS suffixes, RBAC bindings, and deletion cascades, not network packets. Cross-namespace network isolation requires `NetworkPolicy` enforced by a compatible CNI (which Stage 8 introduces with Calico).
</details>

---

## Where this leads

With configuration ([ConfigMaps and Secrets](./configmaps-and-secrets)), Namespace boundaries, and tokenless ServiceAccounts in place, long-running workloads are ready to run—once their PostgreSQL schemas and seed data exist. Next: [Jobs and initialization](./jobs-and-initialization).

### Official references
- [Kubernetes Documentation: Namespaces](https://kubernetes.io/docs/concepts/overview/working-with-objects/namespaces/)
- [Kubernetes Documentation: Configure Service Accounts for Pods](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/)
- [Kubernetes Documentation: Checking API Access (`kubectl auth can-i`)](https://kubernetes.io/docs/reference/access-authn-authz/authorization/#checking-api-access)
