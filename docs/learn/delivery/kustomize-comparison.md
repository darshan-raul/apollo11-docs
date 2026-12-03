---
title: "Kustomize comparison"
description: "Build a 3-file Kustomize overlay from scratch, read Apollo's dev/prod overlays, compare Helm vs. Kustomize offline, and know when to use each tool."
---

# Kustomize comparison

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Build a **3-file Kustomize overlay from scratch** (`/tmp/hello-kustomize`) to see template-free patching in action.
- Read Apollo's real Kustomize layout (`overlays/base/` + `overlays/{dev,staging,prod}/`) and know why `includeSelectors: false` is mandatory on labels.
- Run `stages/stage5/scripts/compare-lab.sh` offline to verify parity with the Helm chart.
- Decide clearly when to pick Helm vs. Kustomize—and why only one installer may own a cluster at a time.
:::

Helm parameterizes YAML with Go templates (`{{ .Values... }}`). **Kustomize** (built straight into `kubectl` via `kubectl apply -k` and `kubectl kustomize`) takes the opposite route: write **100% valid Kubernetes YAML** once as a `base`, then apply small declarative overlays (`dev`, `staging`, `prod`) that adjust replicas, image tags, labels, and extra resources—no template engine required.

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

Apollo generates `stages/stage5/overlays/base/generated.yaml` (63 plain Kubernetes resources rendered from the Helm chart and kept in sync by `test/generated.py --check` in CI). Each environment overlay layers only what differs. Look at `stages/stage5/overlays/dev/kustomization.yaml` (trimmed):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../base
labels:
  - pairs:
      environment: dev
      app.kubernetes.io/managed-by: kustomize
    includeSelectors: false
replicas:
  - name: booking
    count: 1
  # ... 1 replica for each app and frontend
images:
  - name: apollo11/booking
    newTag: latest
```

In `stages/stage5/overlays/prod/`, Kustomize sets `replicas` to `3`, swaps `images` to `ghcr.io/darshan-raul/apollo11/stage5/<service>:v1.0.0`, and appends `prod/pdb.yaml` (`PodDisruptionBudget` manifests) under `resources:`.

### Strategic-merge vs. JSON 6902 patches

Kustomize's built-in `replicas:` and `images:` transformers handle 80% of cases. When you need arbitrary edits:
- **Strategic-merge patch (`patches:` with a partial YAML file):** Looks just like the target resource, matching containers/keys by name (great for tweaking `env` or `resources` on one Deployment).
- **JSON 6902 patch (`op: replace`, `path: /spec/replicas`, `value: 5`):** Explicit path operations when you want exact array/field mutations (such as removing a container argument or modifying a specific list index).

## Step 3: Compare Helm vs. Kustomize offline (`compare-lab.sh`)

Run Apollo's comparison check without touching a cluster, and inspect the `dev` vs. `prod` diff:

```bash
kubectl kustomize stages/stage5/overlays/dev  > /tmp/k-dev.yaml
kubectl kustomize stages/stage5/overlays/prod > /tmp/k-prod.yaml
diff /tmp/k-dev.yaml /tmp/k-prod.yaml | grep -E '^[<>] +(replicas|image):|environment:' | sort | uniq -c

bash stages/stage5/scripts/compare-lab.sh
```

`compare-lab.sh` renders both `helm template` and `kubectl kustomize` for `dev` and `prod` and scales `search` to `3` in both tools to prove they produce equivalent cluster manifests.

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
    }
  ]}
/>

Next: [CI and image delivery](./ci-and-image-delivery) shows how Apollo builds, Trivy-scans, and tags immutable container images for `staging` and `prod`.
