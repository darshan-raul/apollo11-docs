---
title: "Objects and the API server"
description: "Use kubectl api-resources, explain, --dry-run, and diff against kind-apollo11, read any object's GVK/metadata/spec/status, and apply the 4-rung evidence ladder."
---

# Objects and the API server

*Ignition*

:::info[What you will build and learn]
- Use four `kubectl` discovery and safety commands (`api-resources`, `explain`, `--dry-run`, `diff`) against `kind-apollo11` so you never guess YAML fields.
- Read any Kubernetes resource by its four standard blocks (`apiVersion`/`kind`, `metadata`, `spec`, `status`).
- Apply the **4-rung evidence ladder** so you never confuse `kubectl apply` succeeding with a working application.
:::

Every command you ran in Ignition—`apply`, `get`, `delete`, `patch`—talked over HTTPS to **`kube-apiserver`**. Now that you have used Pods, ReplicaSets, and Deployments live, here is how `kubectl` discovers their schemas and what `kube-apiserver` does before saving them.

## Step 1: Four `kubectl` tools so you never guess YAML

Run these four commands from `Apollo11/` against your live `kind-apollo11` cluster:

### 1. List resource types and shortnames (`kubectl api-resources`)

```bash
kubectl api-resources --namespaced=true | head -n 10
```

```text
NAME          SHORTNAMES   APIVERSION   NAMESPACED   KIND
configmaps    cm           v1           true         ConfigMap
endpoints     ep           v1           true         Endpoints
events        ev           v1           true         Event
pods          po           v1           true         Pod
secrets                    v1           true         Secret
services      svc          v1           true         Service
deployments   deploy       apps/v1      true         Deployment
```

### 2. Look up any field's exact behavior (`kubectl explain`)

```bash
kubectl explain deployment.spec.strategy
```

### 3. Generate starter YAML locally (`--dry-run=client -o yaml`)

```bash
kubectl create deployment demo \
  --image=busybox:1.36.1 \
  --replicas=2 \
  --port=8080 \
  --dry-run=client -o yaml
```

`--dry-run=client` prints valid starter YAML locally without touching the cluster.

### 4. Validate against the cluster and preview changes (`--dry-run=server` and `diff`)

```bash
kubectl apply --dry-run=server -f stages/ignition/pod.yaml
kubectl diff -f stages/ignition/pod.yaml
```

- `--dry-run=server` runs your manifest through `kube-apiserver`'s full auth, defaulting, and schema checks, then discards it instead of saving to `etcd`.
- `kubectl diff` compares your file against the live object in the cluster and shows exactly what would change before you mutate anything.

## Reading any Kubernetes object

| Section | What it holds | Who writes it |
|---|---|---|
| **`apiVersion` + `kind`** | Schema type (e.g., `v1` `Pod`/`Service`, `apps/v1` `Deployment`) | You |
| **`metadata`** | `name`, `namespace`, `labels`, `annotations`, `uid`, `resourceVersion`, `ownerReferences` | You (`name`/`labels`) + API server (`uid`/`resourceVersion`) |
| **`spec`** | Desired state (`replicas`, `containers`, `ports`, `selector`) | You (or parent controller) |
| **`status`** | Observed runtime state (`phase`, `podIP`, `readyReplicas`, `conditions`) | Controllers and `kubelet` only (`apply` ignores edits here) |

*(Exception: `ConfigMap` and `Secret` hold `data:` / `stringData:` instead of `spec`/`status` because no controller runs processes for them.)*

### Labels vs. Annotations

Both live under `metadata`, so beginners often mix them up—here is the rule separating them:

| Field | Indexed for selectors? | Used for | Examples in Apollo |
|---|---|---|---|
| **`metadata.labels`** | **Yes** (fast equality/set queries) | Selecting and grouping Pods for Services, ReplicaSets, and Deployments | `app: booking`, `tier: core` |
| **`metadata.annotations`** | **No** (arbitrary key-value notes) | Tooling instructions, rollout reasons, and human notes | `kubernetes.io/change-cause`, `kubectl.kubernetes.io/restartedAt` |

## Step 0 + the 5-rung evidence ladder

Never stop at `kubectl apply` exiting `0`. API acceptance is only **Step 0** (YAML passed schema validation and was saved in `etcd`); now climb the **5-rung evidence ladder** used throughout this course:

| Step | Command | Proves | Does NOT prove |
|---|---|---|---|
| **0. API accepted** | `kubectl apply -f ...` | YAML was valid and saved in `etcd` | That any Pod was scheduled or started |
| **1. Snapshot** | `kubectl get pods -n <ns>` | Current Pod phase, `READY` count, and `RESTARTS` | *Why* a Pod is `Pending` or `0/1` |
| **2. Events** | `kubectl events -n <ns>` | Recent scheduler, `kubelet`, and probe warnings | Exact container configuration or stdout |
| **3. Detail** | `kubectl describe pod <pod>` | Images, env/volumes, probes, node assignment, exit code | What the app process printed before exiting |
| **4. Logs** | `kubectl logs <pod> [--previous]` | What the container printed to stdout/stderr | That Service routing or downstream calls succeed |
| **5. Behavior** | `kubectl port-forward` + `curl` | End-to-end HTTP behavior from a real request | (This is actual proof!) |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): GVK vs GVR, the 6-gate API pipeline, and Apply field tracking</summary>

1. **GVK → GVR REST paths:** YAML declares `apiVersion` + `kind` (**GVK**), which `kubectl` maps to an HTTP **GVR** path: core `v1` objects live under `/api/v1/namespaces/<ns>/<resource>`, while grouped objects like `apps/v1` `Deployment` live under `/apis/apps/v1/namespaces/<ns>/deployments`.
2. **The 6 gates inside `kube-apiserver`:** Every write passes (1) **Authentication** (`401`), (2) **Authorization / RBAC** (`403`), (3) **Mutating admission** (webhooks and built-in plugins that may change the object; plain field defaults such as `dnsPolicy` are filled in earlier, when the API server decodes the request), (4) **OpenAPI schema validation** (`422`), (5) **Validating admission** (policy checks), and finally (6) **`etcd` persistence** with an updated MVCC `resourceVersion`.
3. **Client-side Apply vs. Server-Side Apply:** Classic `kubectl apply` stores a `kubectl.kubernetes.io/last-applied-configuration` annotation (capped at ~256 KB—which overflows on huge CRDs like Envoy Gateway in Stage 2). `kubectl apply --server-side` tracks field ownership cleanly in `metadata.managedFields` inside `kube-apiserver`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: objects and the API server"
  questions={[
    {
      question: "Which command runs kube-apiserver's full validation and admission checks without saving anything to etcd?",
      options: [
        "kubectl apply --dry-run=client -f pod.yaml",
        "kubectl apply --dry-run=server -f pod.yaml",
        "kubectl explain pod"
      ],
      answer: 1,
      explanation: "--dry-run=server sends the manifest through authentication, authorization, mutating defaults, and validation on kube-apiserver, then discards it."
    },
    {
      question: "You edit a Pod's status.phase field in YAML and run kubectl apply. What happens?",
      options: [
        "status is owned by controllers and kubelet—edits to status in kubectl apply are ignored.",
        "The Pod immediately becomes Ready.",
        "kubelet restarts the node."
      ],
      answer: 0,
      explanation: "Users declare desired state in spec; only controllers and kubelet write observed state to the /status subresource."
    },
    {
      question: "kubectl apply -f booking-dep.yaml exits 0. What have you proven so far?",
      options: [
        "All booking Pods are passing /readyz.",
        "Only that kube-apiserver accepted and saved the Deployment in etcd; scheduling, image pulls, probes, and HTTP requests still need verification.",
        "All 3 worker nodes downloaded the image."
      ],
      answer: 1,
      explanation: "API acceptance is only Step 0 before climbing the 5-rung evidence ladder. Always verify Pod status, events, logs, and a real request."
    }
  ]}
/>

## Where this leads

Now put object anatomy and validation to work by running your first Pod in [Pods](./pods).
