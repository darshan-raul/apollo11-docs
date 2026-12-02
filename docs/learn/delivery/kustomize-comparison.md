---
title: "Kustomize and overlays"
description: "Base plus overlay: how Kustomize transforms plain Kubernetes YAML in four stages, how Apollo's real RFC 6902 prod patch and PDBs work, why includeSelectors: false protects immutable selectors, and how to compare Helm against Kustomize."
---

# Kustomize and overlays

*Stage 5 · Payload Integration*

:::info[What you will learn]
- How Kustomize builds manifests in four deterministic phases (`resources` → `generators` → `transformers` → YAML output) without templates or cluster state.
- How Apollo's [`overlays/base/kustomization.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/overlays/base/kustomization.yaml) and `overlays/{dev,staging,prod}/` transform `generated.yaml`, including `prod`'s RFC 6902 JSON patch and PodDisruptionBudgets.
- Why `includeSelectors: false` prevents `kube-apiserver` from rejecting updates to immutable `Deployment.spec.selector` fields.
- What Kustomize does **not** do (no release Secrets, no automatic pruning on `kubectl apply -k`), and how to verify parity with `scripts/compare-lab.sh` and `test/generated.py --check`.
:::

## Patching complete YAML instead of templating blanks

[Rendering and Helm](./rendering-and-helm) solves multi-environment configuration with Go templates and layered values files. That approach carries real trade-offs:

- Unrendered templates (`{{ .Values.apps.booking.replicas }}`) are not valid YAML, so `kubectl apply` and standard YAML linters cannot read them directly.
- Every field an environment might override must be anticipated and exposed as a value in advance.
- Reviewers reading a template change must mentally evaluate Go template control flow (`if`, `with`, `nindent`).

**Kustomize** solves the same environment-variance problem from the opposite direction:

- **Base:** a directory containing a `kustomization.yaml` and complete, valid Kubernetes YAML manifests (`generated.yaml`) that could be applied directly.
- **Overlay:** an environment directory whose `kustomization.yaml` points at the base (`resources: [../base]`) and declares structured mutations (replicas, image names/tags, labels, extra resources, and targeted patches).

Kustomize never operates as a text search-and-replace tool. It parses every input YAML document into typed Kubernetes resource objects in memory, applies structured transformations by `Group/Version/Kind`, `namespace`, and `name`, and serializes the resulting YAML stream to `stdout`. That object-model parsing is why Kustomize can locate `Deployment/booking` regardless of document order—and why YAML comments in `generated.yaml` are stripped during build.

<ArchitectureCanvas
  title="Kustomize Overlays: Shared Base Transformed Offline Per Environment"
  subtitle="One plain-YAML base powers dev, staging, and prod overlays via kubectl kustomize AST transforms — zero template strings."
  flow={["overlays/base", "Per-env overlay patches", "kubectl kustomize (offline AST)", "Plain YAML -> kubectl apply -k"]}
  zones={[
    {
      id: "kus-base",
      title: "Shared Base (overlays/base)",
      subtitle: "Single source of truth",
      tone: "control",
      items: [
        {
          id: "k-base",
          name: "generated.yaml",
          badge: "includeSelectors: false",
          sublabel: "Plain Kubernetes YAML + base labels",
          tone: "control",
          detail: "Shared Deployments, Services, and config baseline without mutating immutable label selectors.",
          connectsTo: ["k-dev", "k-stg", "k-prod"],
        },
      ],
    },
    {
      id: "kus-envs",
      title: "Environment Overlays",
      subtitle: "Declarative strategic merge & JSON patches",
      tone: "worker",
      items: [
        {
          id: "k-dev",
          name: "overlays/dev",
          badge: "replicas: 1",
          sublabel: ":latest image tag",
          tone: "workload",
          detail: "Single-replica local footprint iterating quickly against :latest.",
          connectsTo: ["k-out-dev"],
        },
        {
          id: "k-stg",
          name: "overlays/staging",
          badge: "replicas: 2",
          sublabel: "Inherits :latest",
          tone: "warn",
          detail: "Multi-replica pre-prod topology testing rollouts and probes.",
        },
        {
          id: "k-prod",
          name: "overlays/prod",
          badge: "replicas: 3 · GHCR :v1.0.0",
          sublabel: "+ pdb.yaml + JSON patch Always",
          tone: "data",
          detail: "Production hardening: pinned release tag, PodDisruptionBudgets, and imagePullPolicy Always.",
          connectsTo: ["k-out-prod"],
        },
      ],
    },
    {
      id: "kus-render",
      title: "Offline Client-Side Output",
      subtitle: "No Helm Tiller/Release state needed",
      tone: "edge",
      items: [
        {
          id: "k-out-dev",
          name: "Dev Rendered YAML",
          badge: "kubectl kustomize",
          sublabel: "stdout / kubectl apply -k",
          tone: "edge",
          detail: "Offline AST transformation emits deterministic plain YAML ready for diffing or apply -k.",
        },
        {
          id: "k-out-prod",
          name: "Prod Rendered YAML",
          badge: "kubectl kustomize",
          sublabel: "stdout / kubectl apply -k",
          tone: "edge",
          detail: "Auditable plain Kubernetes YAML with prod replicas, GHCR digest/tag, and PDBs baked in.",
        },
      ],
    },
  ]}
/>

## How Kustomize transforms objects in four stages

When you run `kubectl kustomize <dir>` (or `kubectl apply -k <dir>`), Kustomize executes four offline phases before any bytes reach `kube-apiserver`:

### 1. Collect `resources`

Kustomize recursively loads every file and referenced `kustomization.yaml` directory listed under `resources:`. In Apollo's production overlay:

```yaml
# stages/stage5/overlays/prod/kustomization.yaml (lines 13-15)
resources:
  - ../base
  - pdb.yaml
```

Apollo's [`overlays/base/kustomization.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/overlays/base/kustomization.yaml) references a single file—`generated.yaml`—which holds the complete Stage 5 object set (namespaces, ConfigMaps, Secrets, ServiceAccounts, StatefulSets, Deployments, Services, seed Jobs, Gateway API routes, and MetalLB pool). *(Legacy `overlays/base/apps/` and `overlays/base/ui/` directories exist as unreferenced artifacts in the repository; `overlays/base/kustomization.yaml` consumes only `generated.yaml`.)*

### 2. Run `generators`

Kustomize supports `configMapGenerator` and `secretGenerator`, which hash input files or literals into resource names (such as `apollo-airlines-config-7g2h9k4m5f`) and rewrite every `envFrom` / `configMapKeyRef` / `volume` reference across all workloads. Because changing a ConfigMap's content changes its generated name, the `Deployment.spec.template` changes and triggers a rolling update automatically. Apollo keeps static ConfigMaps and Secrets inside `generated.yaml` so the Helm and Kustomize paths produce identical resource names.

### 3. Apply built-in `transformers`

Transformers mutate matching objects across the collected resource list:

| Field | Transformation | Used in Apollo Stage 5 |
|---|---|---|
| `replicas:` | Sets `spec.replicas` on matching `Deployment` or `StatefulSet` objects | `dev` (`1`), `staging` (`2`), `prod` (`3`) |
| `images:` | Rewrites container `image` repository/tag wherever the image name matches | `dev` (`:latest`), `prod` (`ghcr.io/darshan-raul/apollo11/stage5/*:v1.0.0`) |
| `labels:` | Attaches labels to metadata, and optionally to selectors (`includeSelectors`) and Pod templates (`includeTemplates`) | `base`, `dev`, `staging`, `prod` |
| `namespace:` | Overrides `metadata.namespace` on namespaced resources | `—` (namespaces are already explicit in `generated.yaml`) |
| `namePrefix:` / `nameSuffix:` | Prepends/appends a string to resource names and updates cross-references | `—` |
| `patches:` | Applies Strategic Merge Patches or RFC 6902 JSON Patches to targeted objects | `prod` (RFC 6902 JSON patch setting `imagePullPolicy: Always`) |

Notice how `images:` matches on the **image name** inside `spec.containers[].image`, not the container name:

```yaml
# stages/stage5/overlays/prod/kustomization.yaml (lines 31-40, trimmed)
images:
  - name: apollo11/identity
    newName: ghcr.io/darshan-raul/apollo11/stage5/identity
    newTag: v1.0.0
  - name: apollo11/booking
    newName: ghcr.io/darshan-raul/apollo11/stage5/booking
    newTag: v1.0.0
```

`overlays/staging/kustomization.yaml` omits `images:` entirely, inheriting `apollo11/*:latest` from `generated.yaml`.

:::note[GHCR `:v1.0.0` release tag status]
`overlays/prod/kustomization.yaml` sets `newTag: v1.0.0` to match `values-prod.yaml`. Hosted CI run `40009537140` (2026-10-24) published all 18 Stage 5–7 packages under `sha-<commit>` and `latest`; the `v1.0.0` Git tag awaits creation before `:v1.0.0` can be pulled without overriding `newTag` to a published `sha-<commit>` or `latest`.
:::

### 4. Apply `patches` and emit YAML

When built-in transformers cannot express a change, Kustomize applies `patches:` in two formats:

- **RFC 6902 JSON Patch:** explicit `op` (`replace`, `add`, `remove`) against a JSON pointer path and a `target` selector (supports regex matching across multiple objects).
- **Strategic Merge Patch (SMP):** a partial Kubernetes manifest keyed by `apiVersion`, `kind`, `metadata.name`, and merge keys (`containers[].name`).

## Real Apollo overlays: JSON 6902 patch, PDBs, and immutable selectors

Apollo's [`overlays/prod/kustomization.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/overlays/prod/kustomization.yaml#L51-L58) uses a **real RFC 6902 JSON patch** to switch `imagePullPolicy` from `IfNotPresent` to `Always` across all six application Deployments in one block:

```yaml
# stages/stage5/overlays/prod/kustomization.yaml (lines 51-58)
patches:
  - patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Always
    target:
      kind: Deployment
      name: (identity|flight|booking|search|notification|frontend)
```

Alongside that patch, `overlays/prod/` adds [`overlays/prod/pdb.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/overlays/prod/pdb.yaml):

```yaml
# stages/stage5/overlays/prod/pdb.yaml (lines 1-24)
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: booking-pdb
  namespace: apollo-airlines-apps
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: booking
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: frontend-pdb
  namespace: apollo-airlines-ui
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: frontend
```

Meanwhile, when you need to inject a single annotation or container field on one Deployment, a Strategic Merge Patch avoids JSON pointer array indexes. In [`learner-work/stage5/solution/kustomize/overlays/prod/booking-patch.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage5/solution/kustomize/overlays/prod/booking-patch.yaml):

```yaml
# learner-work/stage5/solution/kustomize/overlays/prod/booking-patch.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines-apps
spec:
  template:
    metadata:
      annotations:
        apollo.airlines/release-channel: lts
```

### Why `includeSelectors: false` protects live Deployments

Look at [`overlays/base/kustomization.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/overlays/base/kustomization.yaml#L15-L24):

```yaml
labels:
  - includeSelectors: false
    includeTemplates: true
    pairs:
      app.kubernetes.io/name: apollo-airlines
      app.kubernetes.io/part-of: apollo-airlines
      app.kubernetes.io/managed-by: kustomize

resources:
  - generated.yaml
```

Inspect the Kubernetes API contract for `Deployment.spec.selector`:

```bash
kubectl explain deployment.spec.selector
```

```text
GROUP:      apps
KIND:       Deployment
VERSION:    v1

FIELD: selector <LabelSelector>

DESCRIPTION:
    Label selector for pods. Existing ReplicaSets whose pods are selected by
    this will be the ones affected by this deployment. It must match the pod
    template's labels.
```

`Deployment.spec.selector` is **immutable** once created. The deprecated `commonLabels:` transformer automatically injected labels into `spec.selector.matchLabels` as well as metadata. Adding `environment: dev` or `managed-by: kustomize` to `spec.selector` on a running Deployment causes `kube-apiserver` to reject the apply with `spec.selector: Invalid value: ...: field is immutable`, and mutating a `Service` selector breaks matching against running Pods. Setting `includeSelectors: false` stamps `app.kubernetes.io/managed-by: kustomize` and `environment: <env>` onto resource metadata and Pod templates (`includeTemplates: true`) while leaving every `matchLabels: { app: <name> }` untouched.

### Keeping `generated.yaml` honest (`test/generated.py --check` + Helm 4)

Because `overlays/base/generated.yaml` is a committed snapshot rendered from `stages/stage5/helm/apollo11`, [`test/ci.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/test/ci.sh#L11-L15) refuses Helm 3 and runs `python3 test/generated.py --check`. That script re-renders Stages 5, 6, and 7 with Helm `v4.3.1` (`--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false --set pdb.enabled=false` plus `--skip-tests` in Stage 5) and fails CI if `overlays/base/generated.yaml` drifts by even one line of whitespace from the chart.

Just like Helm, `apply.sh --mode kustomize` installs the Envoy Gateway and MetalLB CRD bundles *before* running `kubectl apply -k` so `kube-apiserver` recognizes `Gateway`, `HTTPRoute`, and `IPAddressPool` kinds.

## What Kustomize does NOT do

| Mechanism | What Kustomize / `kubectl apply -k` does | What Kustomize does **NOT** do |
|---|---|---|
| **Release records & rollback** | Emits plain YAML to `stdout` or sends it via `kubectl apply`. | Does **not** create `sh.helm.release.v1.*` Secrets, release revisions, or `rollback` commands; Git commit history is the only rollback record. |
| **Deleting removed objects** | Creates new resources and updates existing ones present in the rendered stream. | Does **not** delete an object removed from an overlay (e.g., deleting `pdb.yaml` from `overlays/prod/kustomization.yaml`) unless you delete it explicitly, pass `--prune`, or delegate reconciliation to Argo CD with `prune: true`. |
| **Control flow & schema validation** | Applies deterministic object transformers and patches. | Does **not** support `if` blocks, loops, or `values.schema.json` pre-render constraints. |
| **Continuous drift control** | Exits immediately once `kubectl apply -k` finishes. | Does **not** watch `kube-apiserver` or undo out-of-band `kubectl scale` / `kubectl edit` changes. |

## Choosing between Helm and Kustomize (and why one owner wins)

| Dimension | Helm (`stages/stage5/helm/apollo11`) | Kustomize (`stages/stage5/overlays/*`) |
|---|---|---|
| **Base artifact** | Go templates + `values.yaml` (not valid YAML unrendered) | Complete, valid YAML (`generated.yaml`) |
| **Schema & validation** | Built-in `values.schema.json` + `helm lint` | None built in; relies on `kube-apiserver --dry-run=server` |
| **Ad-hoc field override** | Requires templating that field or modifying the chart | Any overlay can patch any field via SMP or RFC 6902 JSON patch |
| **Deletion of removed objects** | Automatic on `helm upgrade` | Requires explicit `kubectl delete`, `--prune`, or Argo CD `prune: true` |
| **Built into `kubectl`** | No (requires `helm` v4 binary) | Yes (`kubectl kustomize` / `kubectl apply -k`) |

**Never manage the same live objects with both tools.** Always run `teardown.sh` before switching between `--mode helm` and `--mode kustomize`. Otherwise Kustomize overwrites Helm's labels (`managed-by: kustomize`) and Helm refuses to adopt unmanaged objects (`invalid ownership metadata`).

## Hands-on lab: compare renders, inspect server diff, and test selector immutability

### 1. Offline parity check (`scripts/compare-lab.sh`)

Run Apollo's render-only comparison lab from the `Apollo11` repo root (no cluster required):

```bash
bash stages/stage5/scripts/compare-lab.sh
```

Realistic verbatim output:

```text
== 1. What each environment changes
helm      dev: search replicas=1 image=apollo11/search:latest pdbs=0
kustomize dev: search replicas=1 image=apollo11/search:latest pdbs=0
PASS: dev Helm and Kustomize match (search replicas=1 image=apollo11/search:latest pdbs=0)
helm      prod: search replicas=3 image=ghcr.io/darshan-raul/apollo11/stage5/search:v1.0.0 pdbs=2
kustomize prod: search replicas=3 image=ghcr.io/darshan-raul/apollo11/stage5/search:v1.0.0 pdbs=2
PASS: prod Helm and Kustomize match (search replicas=3 image=ghcr.io/darshan-raul/apollo11/stage5/search:v1.0.0 pdbs=2)
Helm expresses environments as values files; Kustomize as overlays that patch a base.

== 2. The same change in both tools: search replicas 3 in dev
helm --set apps.search.replicas=3 -> search replicas=3 image=apollo11/search:latest pdbs=0
kustomize replicas patch          -> search replicas=3 image=apollo11/search:latest pdbs=0
PASS: Helm render has 3 search replicas
PASS: Kustomize render has 3 search replicas

Compare lab: 4 passed, 0 failed
```

Notice how `compare-lab.sh` creates a temporary overlay in `mktemp -d` pointing via relative path back to `stages/stage5/overlays/dev` and passes `--load-restrictor LoadRestrictionsNone` because Kustomize blocks loading files outside the kustomization directory root by default. You can also practice authoring `kustomize/overlays/prod/booking-patch.yaml` offline in [`learner-work/stage5/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage5/README.md).

### 2. Inspect → Break → Recover → Prove Behavior (cluster required)

Deploy Stage 5 in Kustomize mode (`bash stages/stage5/scripts/apply.sh --mode kustomize --env dev`), then verify `kubectl diff -k` and test what happens when `spec.selector` is mutated:

#### Inspect

```bash
kubectl diff -k stages/stage5/overlays/dev
kubectl get deploy booking -n apollo-airlines-apps --show-labels
```

```text
# (no output from kubectl diff -k when live cluster matches overlays/dev)
NAME      READY   UP-TO-DATE   AVAILABLE   AGE   LABELS
booking   1/1     1            1           4m    app.kubernetes.io/managed-by=kustomize,app.kubernetes.io/name=apollo-airlines,app.kubernetes.io/part-of=apollo-airlines,environment=dev
```

#### Break (simulate mutating `spec.selector` via `--dry-run=server`)

Test what `kube-apiserver` does if an overlay uses `includeSelectors: true` (or legacy `commonLabels:`) to add `environment: dev` into `Deployment.spec.selector.matchLabels`:

```bash
kubectl kustomize stages/stage5/overlays/dev | python3 -c '
import sys, yaml
docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
b = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "booking")
b["spec"]["selector"]["matchLabels"]["environment"] = "dev"
print(yaml.safe_dump(b))
' | kubectl apply --dry-run=server -f -
```

```text
The Deployment "booking" is invalid: spec.selector: Invalid value: v1.LabelSelector{MatchLabels:map[string]string{"app":"booking", "environment":"dev"}, MatchExpressions:[]v1.LabelSelectorRequirement(nil)}: field is immutable
```

#### Recover & Prove Behavior

Apply the unmodified `overlays/dev` (`includeSelectors: false`) with `--dry-run=server`, then verify live traffic still reaches `booking`:

```bash
kubectl apply -k stages/stage5/overlays/dev --dry-run=server | grep 'deployment.apps/booking'
kubectl exec -n apollo-airlines-apps deploy/search -- wget -qO- -T 5 http://booking:8082/healthz/ready
```

```text
deployment.apps/booking configured (server dry run)
{"status":"ready"}
```

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `spec.selector: Invalid value: ... field is immutable` | `commonLabels:` or `includeSelectors: true` tried to alter `Deployment.spec.selector` on a live workload | `kubectl get deploy booking -n apollo-airlines-apps -o jsonpath='{.spec.selector}'` | Switch to `labels:` with `includeSelectors: false` (or recreate the Deployment if a selector change is genuinely required). |
| `Error: ... not allowed to be outside root` / security error loading `../base` | Overlay or temporary patch lives outside the directory root passed to `kubectl kustomize` | `kubectl kustomize --load-restrictor LoadRestrictionsNone <dir>` | Keep bases inside the repo tree or pass `--load-restrictor LoadRestrictionsNone` for external temp overlays (as `compare-lab.sh` does). |
| Removed `pdb.yaml` stays active in cluster after `kubectl apply -k` | `kubectl apply` only creates and updates objects; it never deletes absent resources | `kubectl get pdb -A` | Run `kubectl delete -f stages/stage5/overlays/prod/pdb.yaml` explicitly, or manage the overlay with Argo CD (`prune: true`). |
| `python3 test/generated.py --check` fails in CI or locally | Chart templates changed without regenerating `overlays/base/generated.yaml`, or local Helm is v3 instead of v4.3.1 | `helm version --short && python3 test/generated.py --check` | Install Helm `v4.3.1+` and run `python3 test/generated.py` to refresh `generated.yaml`. |
| `invalid ownership metadata` when switching from Kustomize to Helm | Objects created by `kubectl apply -k` lack `meta.helm.sh/release-name` annotations | `kubectl get deploy booking -n apollo-airlines-apps -o yaml \| head -n 20` | Run `bash stages/stage5/scripts/teardown.sh` before deploying with `--mode helm`. |

## Common misconceptions

- **"Kustomize is a deployment controller."** Kustomize only transforms YAML offline (`kubectl kustomize`); `kubectl apply` submits objects and exits.
- **"Apollo's `overlays/prod` uses only built-in transformers."** `stages/stage5/overlays/prod/kustomization.yaml` uses an active RFC 6902 JSON patch to set `imagePullPolicy: Always` on all six app Deployments, plus `pdb.yaml`.
- **"Strategic-merge patches replace the entire `containers` list."** Containers are matched by `name` (`name: booking`) and merged field by field. Only an RFC 6902 `replace` on `/spec/template/spec/containers` replaces the whole array.
- **"Deleting a file from `resources:` deletes it from the cluster on the next `apply -k`."** Plain `kubectl apply` leaves orphaned objects behind; pruning requires `--prune` or Argo CD `prune: true`.

## Check your understanding

<details>
<summary>1. Why does <code>stages/stage5/overlays/prod/kustomization.yaml</code> use an RFC 6902 JSON patch instead of an <code>images:</code> or <code>replicas:</code> transformer for <code>imagePullPolicy: Always</code>?</summary>

Kustomize has built-in transformers for `images` and `replicas`, but no built-in transformer for `imagePullPolicy`. Using an RFC 6902 JSON patch with a regex `target.name: (identity|flight|booking|search|notification|frontend)` sets `/spec/template/spec/containers/0/imagePullPolicy` to `Always` across all six Deployments in eight lines.
</details>

<details>
<summary>2. Why does <code>overlays/base/kustomization.yaml</code> set <code>includeSelectors: false</code> and <code>includeTemplates: true</code>?</summary>

`includeSelectors: false` keeps `app.kubernetes.io/managed-by: kustomize` and `environment: <env>` out of immutable `Deployment.spec.selector.matchLabels` (and Service selectors), preventing API server rejection on live updates. `includeTemplates: true` stamps those labels onto Pod templates so running Pods reflect Kustomize ownership.
</details>

<details>
<summary>3. Why does <code>test/ci.sh</code> refuse to validate <code>overlays/base/generated.yaml</code> if you have Helm 3 installed?</summary>

`overlays/base/generated.yaml` is a committed render produced by Helm `v4.3.1`. Helm 3 formats blank lines and YAML whitespace differently, causing `python3 test/generated.py --check` to report a spurious diff against the committed snapshot.
</details>

<details>
<summary>4. You delete <code>pdb.yaml</code> from <code>overlays/prod/kustomization.yaml</code> and run <code>kubectl apply -k stages/stage5/overlays/prod</code>. What happens to <code>booking-pdb</code> and <code>frontend-pdb</code> in the cluster?</summary>

Nothing—they remain active in `apollo-airlines-apps` and `apollo-airlines-ui` because `kubectl apply` does not track previously applied objects to delete missing ones. You must run `kubectl delete` manually or hand reconciliation to Argo CD with `prune: true`.
</details>

<details>
<summary>5. Why does <code>scripts/compare-lab.sh</code> pass <code>--load-restrictor LoadRestrictionsNone</code> when testing <code>search</code> with 3 replicas in a temp directory?</summary>

By default, Kustomize refuses to load `resources:` paths outside the kustomization directory root to prevent arbitrary filesystem reads. Because `compare-lab.sh` generates its test overlay in `/tmp` (`mktemp -d`) and references `stages/stage5/overlays/dev` by relative path, `--load-restrictor LoadRestrictionsNone` is required.
</details>

## Where this leads

Helm and Kustomize both determine *what* YAML gets generated, and both rely on container image references (`apollo11/booking:latest` or `ghcr.io/darshan-raul/apollo11/stage5/booking:sha-...`). The next chapter—[CI and image delivery](./ci-and-image-delivery)—traces how GitHub Actions tests, builds, Trivy-scans, and publishes those images to GHCR, and how `kubelet` and `containerd` pull them onto cluster nodes.

## Official references

- [Kubernetes Documentation: Declarative Management of Kubernetes Objects Using Kustomize](https://kubernetes.io/docs/tasks/manage-kubernetes-objects/kustomization/)
- [Kustomize Official Reference: Patches (`StrategicMergePatch` & JSON 6902)](https://kubectl.docs.kubernetes.io/references/kustomize/kustomization/patches/)
- [Kustomize Official Reference: `labels` Transformer (`includeSelectors`)](https://kubectl.docs.kubernetes.io/references/kustomize/kustomization/labels/)
