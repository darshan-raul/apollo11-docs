---
title: "Objects and the API server"
description: "Every Kubernetes object's shape (identity, spec, status), what happens to a request inside the API server, and what each kind of evidence proves."
---

# Objects and the API server

*Ignition*

:::info[What you will learn]
- Read any Kubernetes manifest by its API group/version/kind (GVK), `metadata`, `spec`, and `status`.
- Trace the six gates inside `kube-apiserver` before an object reaches `etcd`, and map HTTP `401`, `403`, and `422` errors to the gate that rejected them.
- Discover resource types and field schemas directly from the cluster using `kubectl api-resources`, `kubectl explain`, `--dry-run=client`, `--dry-run=server`, `kubectl diff`, and `kubectl auth can-i`.
- Distinguish client-side `last-applied-configuration` tracking from Server-Side Apply `managedFields`, and use the four-rung evidence ladder without confusing API acceptance for working behavior.
:::

Every chapter in Kubernetes refers to `kube-apiserver` checking and storing objects. That single step enforces authentication, authorization, mutating defaults, OpenAPI schema validation, and admission policies before committing a record to `etcd`. Understanding that pipeline explains why `kubectl apply` rejects malformed manifests immediately, why fields appear on live objects that you never wrote in YAML, and why an accepted object can still fail at runtime.

## Declarative records stored in `etcd`

A Kubernetes YAML file is not an imperative shell script executed line by line. It is a serialized state declaration sent over HTTPS to `kube-apiserver`, validated, and persisted as a key-value record in `etcd`. Key order in YAML has no execution significance. Once `kube-apiserver` persists the object, independent controllers and node agents (`kube-scheduler`, `kube-controller-manager`, `kubelet`) receive Watch notifications and act asynchronously.

Deleting an object managed by a higher-level controller—such as a `booking` Pod in Stage 1—does not permanently remove the workload because the `Deployment` and `ReplicaSet` records remain in `etcd`, and the controller immediately writes a replacement Pod record.

## Anatomy of a Kubernetes object: GVK, `metadata`, `spec`, and `status`

Every Kubernetes resource shares the same top-level schema. Here is Stage 1's `booking` Deployment (`stages/stage1/k8s/apps/booking/booking-dep.yaml`) alongside the runtime `status` section populated by the Deployment controller:

```yaml
apiVersion: apps/v1              # Group (apps) + Version (v1); core resources use "v1"
kind: Deployment                 # Object schema type (GVK = apps/v1, Deployment)
metadata:                        # Object identity and cluster indexing fields
  name: booking                  # Unique per kind within this namespace
  namespace: apollo-airlines     # Namespaced scope (from stages/stage1/k8s/config/namespace.yaml)
  uid: 9e4b1c20-7f3a-4d1e-...    # Assigned by kube-apiserver on creation (immutable)
  resourceVersion: "14829"       # Monotonic etcd MVCC revision used for Watch/optimistic concurrency
  labels:
    app: booking                 # Key/value tags queried by selectors
spec:                            # Desired state written by users or parent controllers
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
          ports:
            - containerPort: 8082
status:                          # Observed state written exclusively by controllers
  observedGeneration: 1          # Latest metadata.generation processed by the controller
  replicas: 2
  readyReplicas: 2
  availableReplicas: 2
```

<LayerStack
  title="Anatomy of a Kubernetes Object in etcd"
  subtitle="Every resource pairs desired state (spec, authored by you or a parent controller) with observed state (status, written by the controller)."
  direction="top-down"
  layers={[
    {
      id: "gvk",
      name: "apiVersion + kind (GVK)",
      badge: "Schema Type",
      sublabel: "e.g., apps/v1 Deployment or v1 Service",
      tone: "edge",
      detail: "Maps YAML resources to REST paths on kube-apiserver (/api/v1/... for core objects; /apis/apps/v1/... for grouped objects)."
    },
    {
      id: "meta",
      name: "metadata",
      badge: "Identity & MVCC",
      sublabel: "name · namespace · uid · resourceVersion · labels · ownerReferences",
      tone: "control",
      detail: "Uniquely identifies the object, tracks etcd optimistic concurrency via resourceVersion, and wires ownership/selectors."
    },
    {
      id: "spec",
      name: "spec (Desired State)",
      badge: "User / Parent Writes",
      sublabel: "replicas · selector · template (increments metadata.generation)",
      tone: "workload",
      detail: "Written by kubectl apply / patch or a parent controller (like Deployment writing ReplicaSet.spec). Controllers read this as their target."
    },
    {
      id: "status",
      name: "status (Observed State)",
      badge: "Controller Writes",
      sublabel: "readyReplicas · conditions · observedGeneration",
      tone: "data",
      detail: "Written exclusively by controllers and kubelet back to /status. kubectl apply edits to status are ignored by the API server."
    }
  ]}
/>

Key concepts in this structure:

- **GVK vs. GVR:** `apiVersion` + `kind` form the **Group-Version-Kind (GVK)** in YAML. When `kubectl` makes an HTTP call, it maps GVK to a **Group-Version-Resource (GVR)** URL path. Core resources (`Pod`, `Service`, `ConfigMap`, `Secret`, `Namespace`, `ServiceAccount`) have an empty group (`apiVersion: v1`) and live under `/api/v1/...` (e.g., `/api/v1/namespaces/apollo-airlines/services/booking`). Grouped resources such as `Deployment` (`apiVersion: apps/v1`) live under `/apis/apps/v1/namespaces/apollo-airlines/deployments/booking`.
- **`metadata` fields:**

| Field | Role |
|---|---|
| `name`, `namespace` | Identity within a namespace (cluster-scoped objects like `Node` or `Namespace` omit `namespace`). |
| `uid` | Server-generated UUID distinguishing two objects that share a name across delete/recreate cycles. |
| `resourceVersion` | `etcd` MVCC revision string used by Watch streams and optimistic locking on concurrent updates. |
| `labels` | Indexed key/value pairs queried by `selector` (`ReplicaSet`, `Deployment`, `Service`). |
| `annotations` | Arbitrary metadata for tooling (such as `kubectl.kubernetes.io/last-applied-configuration` or `kubernetes.io/config.source: file`), never used by label selectors. |
| `ownerReferences` | Links child objects (such as a `ReplicaSet` or `Pod`) to their parent controller for garbage collection. |

- **The `data` exception:** Configuration-only kinds such as `ConfigMap` (`stages/stage1/k8s/config/configmap.yaml`) and `Secret` (`stages/stage1/k8s/config/secrets.yaml`) hold `data` or `stringData` maps instead of `spec` and `status` because no controller reconciles runtime state inside them.

## Inside `kube-apiserver`: the 6-stage admission and persistence pipeline

Every `kubectl apply`, controller write, or `kubelet` status update enters `kube-apiserver` over HTTPS and passes six sequential gates before `etcd` commits the change:

<LayerStack
  title="Kubernetes API Server Admission & Persistence Pipeline"
  subtitle="Every kubectl apply or controller write traverses six ordered gates before kube-scheduler or kubelet ever sees the object."
  direction="top-down"
  layers={[
    {
      id: "authn",
      name: "1. Authentication",
      badge: "401 Unauthorized",
      sublabel: "Client TLS cert · OIDC · ServiceAccount token",
      tone: "edge",
      detail: "Verifies caller identity. Apollo11 sets automountServiceAccountToken: false so workload Pods without API needs carry no token."
    },
    {
      id: "authz",
      name: "2. Authorization (RBAC)",
      badge: "403 Forbidden",
      sublabel: "Role / ClusterRole verb + GVR + namespace check",
      tone: "control",
      detail: "Checks whether the authenticated user or ServiceAccount may perform that verb on that resource in that namespace."
    },
    {
      id: "mutate",
      name: "3. Mutating Admission",
      badge: "Injects defaults",
      sublabel: "dnsPolicy · schedulerName · LimitRange · webhooks",
      tone: "workload",
      detail: "Modifies incoming objects before validation—explaining why a minimal Pod acquires default tolerations and serviceAccountName."
    },
    {
      id: "schema",
      name: "4. OpenAPI Schema Validation",
      badge: "422 Invalid",
      sublabel: "Field types · required keys · selector match",
      tone: "warn",
      detail: "Rejects structural errors immediately (such as replicas: 'two' or a Deployment selector mismatching template labels)."
    },
    {
      id: "validate",
      name: "5. Validating Admission",
      badge: "403 / 422 Denied",
      sublabel: "Pod Security Admission · Kyverno (Stage 8)",
      tone: "danger",
      detail: "Enforces read-only cluster policies (e.g., rejecting privileged containers or root UIDs under PSA Restricted)."
    },
    {
      id: "etcd",
      name: "6. etcd MVCC Write + Watch Stream",
      badge: "201 / 200 OK",
      sublabel: "Increments resourceVersion -> notifies watchers",
      tone: "data",
      detail: "Only after etcd persists the object do Informer Watch streams notify kube-scheduler, controllers, and kubelet."
    }
  ]}
/>

1. **Authentication (`401`):** Verifies caller identity via client TLS certificates (such as your `kind-apollo11` kubeconfig user) or projected ServiceAccount tokens (`automountServiceAccountToken: false` in `stages/stage1/k8s/config/serviceaccounts.yaml` deliberately removes Pod API tokens from Apollo11 workloads that do not call the API).
2. **Authorization (`403 Forbidden`):** Evaluates whether the authenticated identity may perform the requested verb (`get`, `list`, `create`, `patch`, `delete`) on that GVR in that namespace via RBAC rules.
3. **Mutating Admission:** Runs built-in plugins and mutating webhooks that modify the incoming object before validation. This is why a minimal Pod manifest acquires fields you never wrote (`dnsPolicy: ClusterFirst`, `schedulerName: default-scheduler`, `serviceAccountName: default`, and `node.kubernetes.io/not-ready` tolerations).
4. **OpenAPI Schema Validation (`422 Invalid`):** Validates field names, types, enums, and structural invariants (for example, rejecting `replicas: "two"` or a Deployment whose `spec.selector.matchLabels` does not match `spec.template.metadata.labels`).
5. **Validating Admission (`403` / `422`):** Enforces read-only cluster policies such as Pod Security Admission or policy engines like Kyverno (introduced in Stage 8).
6. **Persistence & Watch Fan-Out:** Writes the object to `etcd`, assigns a new `resourceVersion`, and pushes an event onto active Watch streams. Only at this point do controllers, `kube-scheduler`, and `kubelet` observe the object.

### Client-side `last-applied-configuration` vs. Server-Side Apply

Standard `kubectl apply` operates **client-side**: it stores a JSON copy of your submitted YAML inside the `metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"]` field so future `kubectl apply` calls can compute a three-way merge patch (removing fields you deleted from YAML).

Imperative commands like `kubectl set image` or `kubectl rollout undo` modify the live object spec directly without updating that annotation. In `stages/stage1/README.md`, running `kubectl rollout undo deployment/search -n apollo-airlines` after a broken rollout triggers a warning on `kubectl v1.37+` stating that `last-applied-configuration` was not updated—the live Deployment spec rolled back cleanly, and re-running `kubectl apply -f` later restores annotation alignment. Modern **Server-Side Apply** (`kubectl apply --server-side`, required for large Stage 2 manifests like Envoy Gateway and MetalLB) shifts field-ownership tracking onto `kube-apiserver` itself via `metadata.managedFields`.

## Discovering schemas and defaults with `kubectl`

Rather than memorizing API versions or copying unverified snippets, query the live cluster's OpenAPI schema directly:

```bash
# 1. List available resource types, short names, API groups, and namespace scope
kubectl api-resources | head -n 16
```

Output (excerpt):

```text
NAME               SHORTNAMES   APIVERSION   NAMESPACED   KIND
bindings                        v1           true         Binding
configmaps         cm           v1           true         ConfigMap
endpoints          ep           v1           true         Endpoints
events             ev           v1           true         Event
namespaces         ns           v1           false        Namespace
nodes              no           v1           false        Node
pods               po           v1           true         Pod
secrets                         v1           true         Secret
serviceaccounts    sa           v1           true         ServiceAccount
services           svc          v1           true         Service
deployments        deploy       apps/v1      true         Deployment
replicasets        rs           apps/v1      true         ReplicaSet
```

Inspect field definitions and nested schemas before writing manifests:

```bash
# 2. Read the OpenAPI documentation for specific fields
kubectl explain deployment.spec.strategy.rollingUpdate
```

Output (excerpt):

```text
GROUP:      apps
KIND:       Deployment
VERSION:    v1

FIELD: rollingUpdate <RollingUpdateDeployment>

DESCRIPTION:
    Rolling update config params. Present only if DeploymentStrategyType =
    RollingUpdate.

FIELDS:
  maxSurge      <IntOrString>
    The maximum number of pods that can be scheduled above the desired number
    of pods. ... Defaults to 25%.

  maxUnavailable        <IntOrString>
    The maximum number of pods that can be unavailable during the update. ...
    Defaults to 25%.
```

Validate manifests locally, inspect server-side admission defaults without writing to `etcd`, preview diffs, and verify RBAC permissions:

```bash
# Client-side dry run (skips persistence; still reads OpenAPI/discovery from the cluster unless --validate=false)
kubectl apply --dry-run=client -f stages/ignition/pod.yaml

# Server-side dry run (runs stages 1-5, returns mutated YAML without storing in etcd)
kubectl apply --dry-run=server -f stages/ignition/pod.yaml -o yaml

# Preview changes between local Stage 1 manifests and live cluster objects
kubectl diff -k stages/stage1/k8s

# Check authorization directly (Stage 1 ServiceAccount has no cluster permissions)
kubectl auth can-i create deployments
kubectl auth can-i get pods --as=system:serviceaccount:apollo-airlines:booking -n apollo-airlines
```

## What each kind of evidence proves

<LayerStack
  title="Four-Level Evidence Ladder: What Each Check Actually Proves"
  subtitle="Never treat an earlier layer (like kubectl apply exit 0) as proof that containers started or passenger traffic works."
  direction="top-down"
  layers={[
    {
      id: "yaml",
      name: "1. Manifest YAML on Disk (--dry-run=client)",
      badge: "Intent only",
      sublabel: "Valid YAML syntax & local schema",
      tone: "warn",
      detail: "Proves local syntax only—does NOT prove RBAC permission, cluster admission, or valid image tags."
    },
    {
      id: "apply",
      name: "2. kubectl apply Exits 0",
      badge: "Stored in etcd",
      sublabel: "API accepted, validated, and persisted",
      tone: "control",
      detail: "Proves kube-apiserver accepted the object—does NOT prove nodes fit, images pull, or Secrets exist."
    },
    {
      id: "status",
      name: "3. status / conditions / Events (Ready=True)",
      badge: "Runtime acted",
      sublabel: "Controller + kubelet probes passed",
      tone: "workload",
      detail: "Proves containers started and probes currently pass—does NOT prove end-to-end business requests succeed."
    },
    {
      id: "http",
      name: "4. Live HTTP / Functional Check Passes",
      badge: "Real behavior",
      sublabel: "curl / booking workflow verified",
      tone: "data",
      detail: "Proves the full data path (DNS, Service, EndpointSlice, process, and database) works end-to-end."
    }
  ]}
/>

| Evidence | What it proves | What it does NOT prove |
|---|---|---|
| **YAML file passes `--dry-run=client`** | Valid YAML syntax and basic client schema structure | Does **not** prove you have RBAC permission, valid cluster admission, or runnable images |
| **`kubectl apply` exits `0`** | `kube-apiserver` authenticated, authorized, validated, and wrote the object to `etcd` | Does **not** prove a node exists, an image tag resolves, a referenced `Secret` exists, or containers started |
| **`status.readyReplicas` / `Ready=True`** | Controllers reconciled the object and `kubelet` probes currently pass | Does **not** prove downstream dependencies or business paths work end-to-end |
| **Live request (`curl` / API test)** | Full data path (DNS, `Service`, `EndpointSlice`, process, DB/downstream) works | Does **not** guarantee survival across Pod replacement unless tested after disruption |

## Lab: inspect server defaults, reject invalid YAML, and catch a broken reference

Use your `kind-apollo11` cluster to prove each stage of the API pipeline on `stages/ignition/pod.yaml`.

1. **Inspect mutating admission defaults with `--dry-run=server`:**

```bash
kubectl apply --dry-run=server -f stages/ignition/pod.yaml -o yaml \
  | grep -E 'dnsPolicy|schedulerName|serviceAccountName|tolerationSeconds'
```

Output (excerpt):

```text
  dnsPolicy: ClusterFirst
  schedulerName: default-scheduler
  serviceAccountName: default
      tolerationSeconds: 300
      tolerationSeconds: 300
```

None of those four keys appear in `stages/ignition/pod.yaml`. Mutating admission injected them during step 3, and `--dry-run=server` stopped before step 6—`kubectl get pod apollo-shell` confirms nothing was persisted.

2. **Break Step 4 (OpenAPI Schema Validation — HTTP `422`):**

Submit a Deployment manifest with a string where an integer is required:

```bash
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: apollo-schema-test
spec:
  replicas: "two"
  selector:
    matchLabels: {app: apollo-schema-test}
  template:
    metadata:
      labels: {app: apollo-schema-test}
    spec:
      containers:
        - name: shell
          image: busybox:1.36.1
YAML
```

Output (excerpt):

```text
Error from server (BadRequest): error when creating "STDIN": Deployment in version "v1" cannot be handled as a Deployment: json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32
```

The API server rejected the request before touching `etcd`.

3. **Pass Step 6, fail at runtime, then recover and prove HTTP behavior:**

Apply a syntactically valid Pod referencing a nonexistent image tag (keeping the same HTTP `command` and `ports` from `stages/ignition/pod.yaml` so you can patch `spec.containers[0].image` in place):

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  name: apollo-bad-ref
spec:
  containers:
    - name: shell
      image: busybox:missing-api-demo
      command:
        - sh
        - -c
        - |
          mkdir -p /www
          printf 'Apollo11 Ignition ready\n' > /www/index.html
          httpd -f -p 8080 -h /www
      ports:
        - containerPort: 8080
YAML
kubectl get pod apollo-bad-ref
kubectl get events --field-selector involvedObject.name=apollo-bad-ref --sort-by=.lastTimestamp
```

Output (excerpt — node and pull latency vary per run):

```text
pod/apollo-bad-ref created
NAME             READY   STATUS             RESTARTS   AGE
apollo-bad-ref   0/1     ImagePullBackOff   0          18s

LAST SEEN   TYPE      REASON      OBJECT               MESSAGE
18s         Normal    Scheduled   pod/apollo-bad-ref   Successfully assigned default/apollo-bad-ref to apollo11-worker
16s         Normal    Pulling     pod/apollo-bad-ref   Pulling image "busybox:missing-api-demo"
13s         Warning   Failed      pod/apollo-bad-ref   Failed to pull image "busybox:missing-api-demo": ... not found
13s         Warning   Failed      pod/apollo-bad-ref   Error: ErrImagePull
1s          Normal    BackOff     pod/apollo-bad-ref   Back-off pulling image "busybox:missing-api-demo"
```

`kube-apiserver` accepted the Pod (`pod/apollo-bad-ref created`) because `"busybox:missing-api-demo"` is a valid string. Failure only appeared asynchronously when `kubelet` asked `containerd` to pull the tag.

Now **recover** by fixing `spec.containers[0].image` to `busybox:1.36.1` (one of the few mutable fields on an existing Pod `spec`), wait for `Ready`, and prove live HTTP `200` behavior before deleting the test Pod:

```bash
kubectl set image pod/apollo-bad-ref shell=busybox:1.36.1
kubectl wait --for=condition=Ready pod/apollo-bad-ref --timeout=90s
kubectl port-forward pod/apollo-bad-ref 18080:8080 >/tmp/pf-api-lab.log 2>&1 &
PF_PID=$!
sleep 2
curl --fail http://127.0.0.1:18080/
kill "${PF_PID}"
kubectl delete pod apollo-bad-ref
```

Output (excerpt):

```text
pod/apollo-bad-ref image updated
pod/apollo-bad-ref condition met
Apollo11 Ignition ready
pod "apollo-bad-ref" deleted
```

4. **Confirm RBAC check (`kubectl auth can-i`), offline Kustomize ordering, and `--dry-run` behavior:**

`kubectl kustomize` renders and sorts Stage 1's manifests by Kubernetes `Kind` and `metadata.name` completely offline (`Namespace`, then `ServiceAccount` objects alphabetically, before `ConfigMap`s, `Secret`s, `Service`s, and `Deployment`s). By contrast, `kubectl apply --dry-run=client` skips `etcd` persistence and server validation, **but still queries API discovery against your active cluster context** (if no cluster is reachable, `kubectl apply --dry-run=client` fails with `connection refused`, even with `--validate=false`). On your running `kind-apollo11` cluster:

```bash
kubectl auth can-i create deployments
kubectl kustomize /path/to/Apollo11/stages/stage1/k8s | kubectl apply --dry-run=client -f - | head -n 8
```

Output (excerpt — exact Kind-sorted order):

```text
yes
namespace/apollo-airlines created (dry run)
serviceaccount/booking created (dry run)
serviceaccount/booking-db created (dry run)
serviceaccount/flight created (dry run)
serviceaccount/flight-db created (dry run)
serviceaccount/frontend created (dry run)
serviceaccount/identity created (dry run)
serviceaccount/identity-db created (dry run)
```

To inspect rendered objects without any cluster connection at all, pipe `kubectl kustomize` into `yq`:

```bash
kubectl kustomize /path/to/Apollo11/stages/stage1/k8s | yq -r '.kind + "/" + .metadata.name' | head -n 8
```

And to validate schemas, RBAC, and mutating defaults through `kube-apiserver` gates 1–5 without writing to `etcd`, pass `--dry-run=server` instead of `--dry-run=client`.

## Common misconceptions

- **"If `kubectl apply` succeeds, the workload is healthy."** It only proves the API pipeline accepted the object and wrote it to `etcd`. Image pulls, scheduling constraints, missing Secrets, and failing probes are only revealed afterwards by `status`, `Events`, and behavioral checks.
- **"`status` is a field I can edit to mark a Pod Ready."** `kube-apiserver` exposes `/status` as a separate subresource written by controllers and `kubelet`. Editing `status` in your manifest is ignored on apply.
- **"Labels and `ownerReferences` are interchangeable."** Labels select sets of objects (`selector.matchLabels`); `ownerReferences` tracks parent-child ownership for garbage collection.
- **"`--dry-run=client` checks cluster policies and defaults."** Client dry run skips submitting the object through server admission, RBAC, and `etcd` persistence (though `kubectl apply` still reads API discovery/OpenAPI from the active cluster). Use `--dry-run=server` to run authentication, RBAC, mutating admission defaults, and validating admission.

## Check yourself

<details>
<summary><code>kubectl apply</code> returns <code>Error from server (Forbidden)</code>. Which stage of the API pipeline stopped the request?</summary>

Stage 2 (Authorization / RBAC) or Stage 5 (Validating Admission, such as a Pod Security standard). Authentication succeeded—`kube-apiserver` knows who you are—but policy or RBAC denied the action. Check permissions directly with `kubectl auth can-i`.
</details>

<details>
<summary>Why does <code>kubectl apply --dry-run=server -f stages/ignition/pod.yaml -o yaml</code> output <code>dnsPolicy: ClusterFirst</code> and <code>serviceAccountName: default</code> when neither line exists in the file?</summary>

Built-in mutating admission plugins ran during Stage 3 inside `kube-apiserver` and populated cluster defaults before Stage 4 schema validation. Because `--dry-run=server` stops before Stage 6, nothing was written to `etcd`.
</details>

<details>
<summary>Stage 1 uses <code>kubectl kustomize stages/stage1/k8s</code> and later runs <code>kubectl rollout undo deployment/search</code>. Why does <code>kubectl</code> warn about <code>last-applied-configuration</code>?</summary>

Client-side `kubectl apply` stores your last submitted YAML in the `kubectl.kubernetes.io/last-applied-configuration` annotation. Imperative rollback (`rollout undo`) updates the live `spec` without rewriting that annotation; re-applying the corrected Deployment manifest restores sync.
</details>

## Next

With the object contract and API pipeline clear, you can read any Kubernetes resource systematically. Next, examine Kubernetes' smallest schedulable execution unit in [Pods: more than a container](./pods), or jump directly to the hands-on cluster lab in the [Ignition walkthrough](../../ignition).
