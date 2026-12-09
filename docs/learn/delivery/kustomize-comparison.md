---
title: "Kustomize comparison"
description: "Build a 3-file Kustomize overlay from scratch, read Apollo's dev/prod overlays, compare Helm vs. Kustomize offline, and know when to use each tool."
---

# Kustomize comparison

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Understand **Kustomize's build order** (`resources` → `generators` → `patches` → built-in transformers → `replacements`) and **Strategic Merge Patch vs. JSON 6902 Patch** *before* writing overlays.
- Build a **3-file Kustomize overlay from scratch** (`/tmp/hello-kustomize`) and inspect generators/patches (`/tmp/kustomize-lab`).
- Read Apollo's real Kustomize layout (`overlays/base/` + `overlays/{dev,staging,prod}/`) and know why `includeSelectors: false` is mandatory on labels.
- Run `stages/stage5/scripts/compare-lab.sh` offline to verify parity with the Helm chart, apply overlays without leaving orphans, and choose cleanly between Helm and Kustomize.
:::

:::tip[Operator practice]
Error messages, pruning and **overlay challenges with solutions** are in [Operate Kustomize](../../operate/kustomize.md).
:::

## How Kustomize thinks (vs. Helm)

Helm parameterizes YAML with Go templates (`{{ .Values... }}`) and tracks release Secrets inside the cluster. **Kustomize** (built into `kubectl` via `kubectl apply -k` and `kubectl kustomize`) makes the opposite tradeoff: write **100% valid Kubernetes YAML** once as a `base`, then layer declarative overlays (`dev`, `staging`, `prod`) that transform or patch fields without a template engine. Because Kustomize is a **stateless YAML renderer**, it avoids template syntax entirely—at the cost of having no loops (`range`), no client-side schema gate like `values.schema.json`, and no cluster release history (`helm rollback`).

### Kustomize build order

Every `kustomization.yaml` is built in a fixed order, regardless of the order of keys in the file (`patches:` come **first** among the built-in transformers):

```text
1. resources + components   (load files, referenced bases/kustomizations recursively, and components)
      ↓
2. generators               (configMapGenerator / secretGenerator; names get a 10-char content hash)
      ↓
3. patches:                 (strategic-merge and JSON 6902 patches listed under `patches:`)
      ↓
4. transformers             (namespace → namePrefix/Suffix → labels/annotations → replicas → images → replacements)
      ↓
5. validators               (optional resource validation plugins)
```

(`replacements` copy a field value from one object into others.) Two consequences you will hit:

- **Transformers still reach generated objects.** Because generators run before transformers, `namespace:`, `labels:`, and name prefixes apply to generated `ConfigMap`s and `Secret`s too, and Kustomize rewrites every matching `configMapRef` / `secretRef` / volume reference in workloads to the hashed name.
- **Target patches by the base's names and values**, not the final transformed output. Patches run **before** `namePrefix`, `namespace`, `labels`, and `images` are applied: a patch targets `booking`, not `prod-booking`, even when the overlay sets `namePrefix: prod-`, and cannot match on an `environment` label or GHCR image name added by the overlay. A `target:`-selector patch that matches nothing is **silently skipped** (no error), while a strategic-merge patch file naming a missing object fails with `no matches for Id` (checked with `kubectl kustomize`, kubectl `v1.36`, Kustomize `v5.8.1`).

### Strategic Merge Patch vs. JSON 6902 Patch

Kustomize supports two distinct patching mechanisms under `patches:`:

| Mechanism | How it works | When you must use which |
|---|---|---|
| **Strategic Merge Patch (SMP)** | Partial Kubernetes YAML merged against the base object using built-in Kubernetes **OpenAPI schema merge keys** (for example, `name:` inside `containers[]` and `env[]`). | **Default choice** for built-in types (`Deployment`, `Service`, `ConfigMap`) when adding fields, updating one named container/env var without repeating the whole list, or removing an entry with `$patch: delete`. |
| **JSON 6902 Patch (RFC 6902)** | Explicit list of operations (`add`, `remove`, `replace`) targeting an exact **JSON Pointer** path (e.g., `/spec/template/spec/containers/0/imagePullPolicy`). | **Mandatory** for: (1) **positional array edits** (`/containers/0/...`), (2) **primitive lists** without a merge key (such as `args:` or `finalizers:`), and (3) **CRDs without OpenAPI strategic merge metadata**, where SMP falls back to replacing whole lists or failing. |

## Step 1: Build and render a 3-file Kustomize overlay from scratch

Create a minimal base Deployment and a `prod` overlay in `/tmp/hello-kustomize` to see how Kustomize merges YAML without touching any cluster:

```bash
mkdir -p /tmp/hello-kustomize/base /tmp/hello-kustomize/overlays/prod

cat <<'EOF' > /tmp/hello-kustomize/base/deploy.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: hello-api
spec:
  replicas: 1
  selector:
    matchLabels: {app: hello-api}
  template:
    metadata:
      labels: {app: hello-api}
    spec:
      containers:
        - name: app
          image: nginx:1.27
EOF

cat <<'EOF' > /tmp/hello-kustomize/base/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deploy.yaml
EOF

cat <<'EOF' > /tmp/hello-kustomize/overlays/prod/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
labels:
  - pairs: {environment: prod}
    includeSelectors: false
replicas:
  - name: hello-api
    count: 3
images:
  - name: nginx
    newTag: "1.30"
EOF
```

Render the merged result offline and clean up `/tmp/hello-kustomize`:

```bash
kubectl kustomize /tmp/hello-kustomize/overlays/prod
rm -rf /tmp/hello-kustomize
```

Notice what changed without writing a single `{{ }}`: `replicas` became `3`, `image` became `nginx:1.30`, and `environment: prod` was added to `metadata.labels`—while `spec.selector.matchLabels` stayed untouched because `includeSelectors: false` kept immutable selectors intact!

## Step 2: Read Apollo's real Kustomize overlays (`stages/stage5/overlays/`)

Apollo generates `stages/stage5/overlays/base/generated.yaml` (63 plain Kubernetes resources rendered from the Helm chart and kept in sync by `test/generated.py --check` in CI). Notice that `stages/stage5/overlays/base/kustomization.yaml` sets the common `app.kubernetes.io/managed-by: kustomize` label (alongside `app.kubernetes.io/name` and `app.kubernetes.io/part-of` with `includeSelectors: false`), while each environment overlay layers only what differs. Look at `stages/stage5/overlays/dev/kustomization.yaml` (trimmed):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../base
labels:
  - pairs:
      environment: dev
    includeSelectors: false
replicas:
  - name: booking
    count: 1
  # ... 1 replica for each app and frontend
images:
  - name: apollo11/booking
    newTag: latest
```

In `stages/stage5/overlays/prod/kustomization.yaml`, Kustomize sets `replicas` to `3`, swaps `images` using both `newName:` and `newTag:` to point at GHCR, appends `prod/pdb.yaml` (`PodDisruptionBudget` manifests) under `resources:`, and applies a regex-targeted JSON 6902 patch for `imagePullPolicy: Always`:

```yaml
# stages/stage5/overlays/prod/kustomization.yaml (trimmed)
images:
  - name: apollo11/booking
    newName: ghcr.io/darshan-raul/apollo11/stage5/booking
    newTag: v1.0.0

patches:
  - patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Always
    target:
      kind: Deployment
      name: (identity|flight|booking|search|notification|frontend)
```

### Generators, patches, and `images:` in action (runnable lab)

Run this self-contained example in `/tmp/kustomize-lab` to see **`configMapGenerator`**, **`secretGenerator`**, **strategic-merge patches**, **JSON 6902 patches**, and **`images:` (`newName:` + `newTag:`)** side by side:

```bash
mkdir -p /tmp/kustomize-lab/base /tmp/kustomize-lab/overlays/prod

cat <<'EOF' > /tmp/kustomize-lab/base/deploy.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines-apps
spec:
  replicas: 1
  selector:
    matchLabels: {app: booking}
  template:
    metadata:
      labels: {app: booking}
    spec:
      containers:
        - name: booking
          image: apollo11/booking:latest
          imagePullPolicy: IfNotPresent
          envFrom:
            - configMapRef: {name: booking-config}
            - secretRef: {name: booking-secret}
EOF

cat <<'EOF' > /tmp/kustomize-lab/base/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deploy.yaml
EOF

# 1. Strategic Merge Patch (same shape as the patch you write in learner-work/stage5 Task 4)
cat <<'EOF' > /tmp/kustomize-lab/overlays/prod/booking-patch.yaml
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
EOF

cat <<'EOF' > /tmp/kustomize-lab/overlays/prod/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base

# Generates ConfigMap + Secret with a deterministic 10-char content-hash suffix
configMapGenerator:
  - name: booking-config
    namespace: apollo-airlines-apps
    literals:
      - LOG_LEVEL=info
      - FEATURE_SEAT_HOLD=true
secretGenerator:
  - name: booking-secret
    namespace: apollo-airlines-apps
    literals:
      - JWT_SIGNING_KEY=demo-key-change-me
# Uncomment to keep static names (disables automatic Pod rollouts on config edits):
# generatorOptions:
#   disableNameSuffixHash: true

images:
  - name: apollo11/booking
    newName: ghcr.io/darshan-raul/apollo11/stage5/booking
    newTag: v1.0.0

patches:
  # Strategic Merge Patch: partial Kubernetes YAML merged by resource/field name
  - path: booking-patch.yaml
  # JSON 6902 Patch: exact operation + JSON Pointer path (matches stages/stage5/overlays/prod)
  - patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Always
    target:
      kind: Deployment
      name: booking
EOF

kubectl kustomize /tmp/kustomize-lab/overlays/prod
rm -rf /tmp/kustomize-lab
```

Expected output highlights:
- `ConfigMap/booking-config-<hash>` and `Secret/booking-secret-<hash>` are emitted with a content hash appended to `metadata.name`, **and** Kustomize automatically rewrites `configMapRef.name` / `secretRef.name` inside `Deployment/booking` to match. Whenever a literal changes, the new hash changes the Pod template and forces a clean `RollingUpdate` (unlike editing an unhashed ConfigMap in place). Setting `generatorOptions: {disableNameSuffixHash: true}` stops the suffix when an external tool expects a fixed name, at the cost of losing automatic rollouts.
- `booking-patch.yaml` (Strategic Merge) adds `apollo.airlines/release-channel: lts` without repeating the container list, while the JSON 6902 patch mutates `/spec/template/spec/containers/0/imagePullPolicy` to `Always`.
- `images:` rewrites `apollo11/booking:latest` to `ghcr.io/darshan-raul/apollo11/stage5/booking:v1.0.0`.

:::warning[Two Kustomize footguns to avoid in Apollo]
1. **Do not use deprecated `commonLabels:`**—unlike `labels:` with `includeSelectors: false`, `commonLabels:` injects labels straight into `Deployment.spec.selector.matchLabels` and `StatefulSet.spec.selector.matchLabels`. `kube-apiserver` rejects selector mutations on existing workloads (`spec.selector: field is immutable`). Always use `labels:` with `includeSelectors: false` instead.
2. **Do not set top-level `namespace:` on multi-namespace bases**—Apollo's `overlays/base/generated.yaml` spans two workload namespaces (`apollo-airlines-apps` and `apollo-airlines-ui`) *plus* cluster-scoped objects (`GatewayClass`, `PriorityClass`). Setting top-level `namespace:` in `kustomization.yaml` silently moves every namespaced resource, including `frontend`, into one namespace, which breaks cross-namespace routing. Kustomize leaves built-in cluster-scoped kinds such as `PriorityClass` alone, but it treats custom kinds it has no schema for (such as `GatewayClass`) as namespaced and stamps the namespace on them too.
:::

## Step 3: Compare Helm vs. Kustomize offline (`compare-lab.sh`) and preview live diffs

Run Apollo's comparison check without touching a cluster, and inspect the `dev` vs. `prod` diff:

```bash
kubectl kustomize stages/stage5/overlays/dev  > /tmp/k-dev.yaml
kubectl kustomize stages/stage5/overlays/prod > /tmp/k-prod.yaml
diff /tmp/k-dev.yaml /tmp/k-prod.yaml | grep -E '^[<>] +(replicas|image):|environment:' | sort | uniq -c

bash stages/stage5/scripts/compare-lab.sh
```

`compare-lab.sh` renders both `helm template` and `kubectl kustomize` for `dev` and `prod` and scales `search` to `3` in both tools to prove they produce equivalent cluster manifests.

When working against a live cluster (after `apply.sh --mode kustomize --env dev` has installed the Envoy Gateway/MetalLB CRDs and `apollo-edge-tls` Secret), preview server-side changes before applying or tear down an overlay directly with `-k`:

```bash
kubectl diff -k stages/stage5/overlays/dev      # exit 0 = no diff, exit 1 = live cluster differs
kubectl apply -k stages/stage5/overlays/dev     # apply rendered overlay (requires CRDs + TLS secret)
kubectl delete -k stages/stage5/overlays/dev    # delete overlay resources (used by teardown.sh)
```

### Removing a resource: `apply -k` does not prune

`kubectl apply -k` creates and updates; it never deletes. If a commit removes or rolls back an object from an overlay, the old object stays in the cluster, and `kubectl diff -k` still exits `0` because it only compares objects that are in the render. Checked on a scratch namespace: after deleting a `ConfigMap` from the overlay, `apply -k` printed only `deployment.apps/web unchanged` and the `ConfigMap` was still there.

| Way to remove it | Command | Trade-off |
|---|---|---|
| Delete it explicitly, then apply | `kubectl delete configmap <name> -n <ns>` | Simple; relies on someone remembering |
| Label-based prune | `kubectl apply -k <overlay> --prune -l app.kubernetes.io/managed-by=kustomize` | Deletes **any** object with that label that is not in the render, so the label must be unique to this overlay |
| ApplySet prune (alpha) | `KUBECTL_APPLYSET=true kubectl apply -k <overlay> -n <ns> --prune --applyset=<name>` | Records membership in a parent object; prints `configmap/<name> pruned` |
| Let a controller own it | Argo CD `syncPolicy.automated.prune: true` ([GitOps and ownership](./gitops-and-ownership)) | The usual answer in production |

Helm does not have this problem: the previous manifest in the Release Secret tells it what to delete.

### More overlay tools

- **`$patch: delete`** removes an object from the render (here, the `notification` Deployment only; its Service stays):
  ```yaml
  patches:
    - patch: |-
        $patch: delete
        apiVersion: apps/v1
        kind: Deployment
        metadata:
          name: notification
          namespace: apollo-airlines-apps
  ```
- **Components** (`kind: Component`, `apiVersion: kustomize.config.k8s.io/v1alpha1`) package an optional bundle of resources and patches, such as "PDBs on", that several overlays opt into with `components: [../../components/pdb]` instead of copying `pdb.yaml` into each overlay. Apollo's prod-only `prod/pdb.yaml` is a natural candidate if staging should get the same PDBs.
- **`kustomize edit set image`** is how CI usually bumps an overlay's tag without hand-editing YAML: `cd overlays/prod && kustomize edit set image apollo11/booking=ghcr.io/darshan-raul/apollo11/stage5/booking:sha-<commit>` rewrites the `images:` entry. It needs the standalone `kustomize` binary (`mise.toml` installs it; `kubectl` embeds only the build step). Not run against this repo.
- **`namePrefix` / `nameSuffix`** rename every object and rewrite references to them; remember that patches still target the original names.
- **Version skew:** `kubectl version --client` prints the embedded Kustomize version (`v5.8.1` with kubectl `v1.36`); the standalone `kustomize` may be newer. Render with the one your pipeline uses.

[Operate Kustomize](../../operate/kustomize.md) builds a PDB component, applies it, rolls it back and cleans up the orphans.

## Helm vs. Kustomize: how to choose

| Dimension | Helm (`stages/stage5/helm/apollo11/`) | Kustomize (`stages/stage5/overlays/`) |
|---|---|---|
| **Syntax** | YAML + Go templates (`{{ }}`) and `_helpers.tpl` | 100% valid Kubernetes YAML + patches |
| **Loops & conditionals** | Full Go templates (`if`, `with`, `range`) | None (add/remove files or patch fields) |
| **Release tracking & rollback** | Built-in (`sh.helm.release.v1.*` Secrets, `helm rollback`) | None (`kubectl kustomize` is stateless; use Git revert or Argo CD) |
| **Input validation** | Client-side `values.schema.json` | Relies on `kube-apiserver` / `--dry-run=server` |
| **Built into `kubectl`?** | Separate `helm` CLI | Yes (`kubectl apply -k` / `kubectl kustomize`) |
| **Best fit** | Distributing configurable packages reused across many teams | Tailoring manifests you already own (or patching upstream YAML) per env |

:::warning[One installer per cluster at a time]
Never apply both Helm and Kustomize onto the same `apollo11` namespaces at once. Whoever applies last overwrites objects, leaving `helm status` out of date and creating `invalid ownership metadata` conflicts. Always tear down Helm (`bash stages/stage5/scripts/teardown.sh --mode helm`) before running `apply.sh --mode kustomize`.
:::

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Kustomize comparison"
  questions={[
    {
      question: "Why must labels: in overlays/dev/kustomization.yaml set includeSelectors: false?",
      options: [
        "Because changing spec.selector.matchLabels on an existing Deployment is rejected by kube-apiserver as immutable.",
        "Because Pods ignore environment labels.",
        "Because Kustomize forbids labels on Services."
      ],
      answer: 0,
      explanation: "Adding an environment label into immutable matchLabels breaks Deployment updates and can orphan Services."
    },
    {
      question: "How do you preview the exact merged YAML a Kustomize overlay produces without modifying the cluster?",
      options: [
        "kubectl kustomize stages/stage5/overlays/prod",
        "kubectl explain kustomize",
        "helm rollback prod"
      ],
      answer: 0,
      explanation: "kubectl kustomize prints the merged manifests cleanly to stdout so you can diff or pipe them before applying."
    },
    {
      question: "If you deploy via kubectl apply -k stages/stage5/overlays/prod, does Kustomize create a cluster release history for rollback?",
      options: [
        "Yes—kubectl writes sh.kustomize.release Secrets.",
        "No—Kustomize is a stateless YAML renderer; rollback relies on Git revert (or Argo CD history).",
        "Only when PDBs are included."
      ],
      answer: 1,
      explanation: "Kustomize tracks zero release state inside the cluster—Git history is your record."
    },
    {
      question: "What happens if you run apply.sh --mode kustomize on top of an active Helm release without tearing down Helm first?",
      options: [
        "Both installers claim the same Deployments and Services, causing ownership label collisions and stale Helm release state.",
        "Helm automatically migrates into Kustomize.",
        "Kubernetes ignores the Kustomize apply."
      ],
      answer: 0,
      explanation: "Pick one owner per release—always run teardown.sh before switching between Helm, Kustomize, and Argo CD."
    },
    {
      question: "An overlay sets namePrefix: prod- and has a JSON 6902 patch with target name: prod-web. The render shows the patch had no effect and no error. Why?",
      options: [
        "Patches run before namePrefix, so the target must use the base name (web); a target that matches nothing is skipped silently.",
        "JSON 6902 patches only work on CRDs.",
        "namePrefix disables all patches."
      ],
      answer: 0,
      explanation: "Kustomize applies patches before the namespace/prefix/label transformers. Target the base name."
    },
    {
      question: "You delete a ConfigMap from overlays/dev and run kubectl apply -k overlays/dev. What happens to the live ConfigMap?",
      options: [
        "It is deleted automatically.",
        "It stays: apply -k never prunes, and kubectl diff -k does not show it either. Delete it explicitly or use --prune.",
        "kubectl refuses to apply."
      ],
      answer: 1,
      explanation: "Kustomize has no record of what it applied before; only Helm's release record or a pruning controller (Argo CD) removes dropped objects."
    }
  ]}
/>

Next: [CI and image delivery](./ci-and-image-delivery) shows how Apollo builds, Trivy-scans, and tags immutable container images for `staging` and `prod`.
