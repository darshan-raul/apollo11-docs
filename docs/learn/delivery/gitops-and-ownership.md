---
title: "GitOps and ownership"
description: "How Argo CD reconciles Git desired state against live Kubernetes objects, enforces AppProject and shared platform boundaries, resolves field ownership conflicts, and handles Stage 5–7 multi-tenant limits."
---

# GitOps and ownership

*Stage 5 · Payload Integration*

:::info[What you will learn]
- Why pull-based GitOps closes the post-apply drift and CI-credential gaps left by imperative `helm upgrade` and `kubectl apply -k` runs.
- How Argo CD `v3.5.1` splits work across `argocd-repo-server`, `argocd-application-controller`, `argocd-server`, and `argocd-redis`, and how `Application` and `AppProject` CRDs enforce namespace and cluster-scope boundaries.
- How to validate manifests offline (`validate.sh`), interpret Sync vs. Health, trace `ServerSideApply` `managedFields`, and manage Stage 6–7's shared `apollo11-observability` Application.
- How to inspect `Application` status, trigger a `selfHeal` drift test on `apollo-airlines-dev-apps`, and verify recovery with an HTTP `/healthz/ready` check.
:::

## Why pull-based GitOps closes the post-apply drift gap

When an engineer or CI pipeline runs `helm upgrade` or `kubectl apply -k`, the CLI sends manifests to `kube-apiserver` and exits. Three operational failures appear immediately afterwards:

- **Silent drift:** During an incident, someone runs `kubectl scale deploy/booking --replicas=5`. No controller notices that the cluster diverged from Git until a future deploy overwrites it unexpectedly.
- **Split change history:** Changes arrive from laptops, ad-hoc CI jobs, and `kubectl edit`. Reconstructing what changed in `prod` requires checking shell histories rather than `git log`.
- **Credential sprawl:** Push-based CI pipelines need cluster-admin `kubeconfig` credentials to run `helm upgrade`. Every pipeline secret becomes a cluster compromise path.

GitOps moves the reconciliation loop from a developer's laptop into an in-cluster controller—**Argo CD** in Apollo (Flux implements the same model). As covered in [The controller loop](../cluster/controller-loop), Kubernetes controllers continuously compare desired state against observed state. Argo CD applies that same loop across an entire repository:

1. **Fetch & render (`argocd-repo-server`):** Pulls the tracked Git revision and runs `helm template` or `kubectl kustomize` in memory.
2. **Compare (`argocd-application-controller`):** Diffs rendered objects against live `kube-apiserver` objects cached via watch streams.
3. **Sync (when automated or triggered):** Sends changes to `kube-apiserver` and reports separate **Sync** and **Health** statuses.

| Dimension | `helm` / `kubectl apply -k` | Argo CD (GitOps) |
|---|---|---|
| **Where it runs** | Laptop or CI runner; exits when done | Inside the cluster (`argocd` namespace), continuously |
| **Cluster credentials** | Held by every deployer / CI job | Held only inside the cluster by Argo CD |
| **Drift detection** | None after command exits | Continuous API watch; optional `selfHeal: true` |
| **Removed-object cleanup** | Helm yes; `kubectl apply -k` needs `--prune` | Yes, when `syncPolicy.automated.prune: true` |
| **Cluster state records** | `sh.helm.release.v1.*` Secrets (Helm) or none (Kustomize) | `Application` `.status` + sync history; **zero** Helm release Secrets |

## Argo CD architecture, `Application`, and `AppProject` guardrails

[`stages/stage5/argocd/install.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/install.sh) installs Argo CD `v3.5.1` into the `argocd` namespace, registering the `Application` and `AppProject` CRDs and starting the controllers that reconcile them:

| Component | Responsibility | Cluster write access? |
|---|---|---|
| `argocd-repo-server` | Clones the Git repository and renders `stages/stage5/helm/apollo11` (or plain YAML/Kustomize) into Kubernetes manifests | **No** (render-only sandbox) |
| `argocd-application-controller` | Watches `kube-apiserver`, computes 3-way/server-side diffs, calculates Sync and Health, and executes syncs | **Yes** |
| `argocd-server` | Serves the web UI, gRPC/HTTP API, and `argocd` CLI authentication endpoint | Delegates sync requests |
| `argocd-redis` | Ephemeral in-memory cache of rendered manifests and live cluster state to avoid re-rendering on every check | **No** |

<FlowStepper
  title="Pull-Based GitOps Delivery with Argo CD & GHCR"
  subtitle="Follow how code and chart changes converge from Git and GHCR into kind—without CI holding cluster kubeconfigs."
  viewBox="0 0 900 340"
  zones={[
    {id: "src", label: "Source & Artifacts (Outside Cluster)", x: 16, y: 18, width: 256, height: 304, tone: "edge"},
    {id: "argo", label: "Argo CD (argocd namespace)", x: 300, y: 18, width: 344, height: 304, tone: "control"},
    {id: "app", label: "Cluster State", x: 672, y: 18, width: 210, height: 304, tone: "data"}
  ]}
  nodes={[
    {id: "git", label: "Git Repo (Apollo11)", sublabel: "stages/stage5/helm", x: 38, y: 66, width: 212, height: 58, tone: "control"},
    {id: "reg", label: "GHCR Registry", sublabel: "stage5/6/7 sha-<commit>", x: 38, y: 204, width: 212, height: 58, tone: "data"},
    {id: "repo", label: "argocd-repo-server", sublabel: "git clone + helm template", x: 334, y: 66, width: 276, height: 56, tone: "workload"},
    {id: "ctrl", label: "application-controller", sublabel: "3-way diff + sync + health", x: 334, y: 204, width: 276, height: 58, tone: "control"},
    {id: "api", label: "kube-apiserver", sublabel: "ServerSideApply + Pods", x: 690, y: 136, width: 174, height: 60, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "git", to: "repo", label: "Poll ~3m / Refresh"},
    {id: "e2", from: "repo", to: "ctrl", label: "Rendered YAML"},
    {id: "e3", from: "ctrl", to: "api", label: "Diff & Apply"},
    {id: "e4", from: "reg", to: "api", label: "kubelet image pull"},
    {id: "e5", from: "api", to: "ctrl", label: "Watch drift", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Source & Build",
      title: "PR merges to Git; GitHub Actions pushes scanned images to GHCR",
      description: "CI builds and Trivy-scans images into GHCR without ever holding cluster credentials. Desired manifests live declaratively in Git.",
      activeNodes: ["git", "reg"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Render",
      title: "argocd-repo-server clones Git and runs helm template",
      description: "Inside the cluster, repo-server pulls Apollo11's chart + values-dev.yaml and renders desired Kubernetes YAML in an isolated render pod.",
      activeNodes: ["git", "repo"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 3 · Diff",
      title: "application-controller diffs rendered Git state vs. live API state",
      description: "Comparing desired manifests against kube-apiserver objects reveals Sync status (Synced vs. OutOfSync) and Health status.",
      activeNodes: ["repo", "ctrl", "api"],
      activeEdges: ["e2", "e3"]
    },
    {
      badge: "Step 4 · Sync & Pull",
      title: "Controller applies changes; kubelet pulls GHCR images",
      description: "Argo CD reconciles diffs via ServerSideApply and worker nodes pull the matching stage5 images from GHCR.",
      activeNodes: ["ctrl", "api", "reg"],
      activeEdges: ["e3", "e4"]
    },
    {
      badge: "Step 5 · Self-Heal",
      title: "Manual kubectl edits trigger OutOfSync and auto-revert",
      description: "If an operator scales or patches a Deployment imperatively, controller Watch detects drift against Git and reverts it back to Git truth.",
      activeNodes: ["api", "ctrl"],
      activeEdges: ["e5", "e3"]
    }
  ]}
/>

### `Application` and shared `platform.yaml`

An `Application` binds one Git source to one target environment and sync policy. Here is [`stages/stage5/argocd/applications/dev.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/applications/dev.yaml) (trimmed):

```yaml
# stages/stage5/argocd/applications/dev.yaml (trimmed)
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: apollo11-dev
  namespace: argocd
  annotations:
    argocd.argoproj.io/compare-options: ServerSideDiff=true
  finalizers:
    - resources-finalizer.argocd.argoproj.io   # deleting Application prunes managed resources
spec:
  project: apollo-airlines
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: HEAD
    path: stages/stage5/helm/apollo11
    helm:
      valueFiles:
        - values-dev.yaml
      parameters:
        - name: image.repository
          value: ghcr.io/darshan-raul/apollo11/stage5
        - name: image.tag
          value: latest
        - name: namespaces.apps
          value: apollo-airlines-dev-apps
        - name: namespaces.ui
          value: apollo-airlines-dev-ui
        - name: pdb.enabled
          value: "false"
        - name: priorityClasses.enabled
          value: "false"      # cluster-scoped: owned by platform/platform.yaml
        - name: gateway.createClass
          value: "false"      # cluster-scoped: owned by platform/platform.yaml
        - name: gateway.envoy.bundleInstall
          value: "false"
        - name: metallb.enabled
          value: "false"      # cluster-scoped / metallb-system: owned by platform
  destination:
    server: https://kubernetes.default.svc
    namespace: apollo-airlines-dev-apps
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
      allowEmpty: false       # blocks sync if a broken render produces 0 objects
    syncOptions:
      - CreateNamespace=true
      - PrunePropagationPolicy=foreground
      - PruneLast=true
      - ServerSideApply=true
      - ApplyOutOfSyncOnly=true
  revisionHistoryLimit: 10
```

Notice why `priorityClasses.enabled`, `gateway.createClass`, and `metallb.enabled` are `"false"`. Three environments share one cluster, so cluster-scoped and shared-infrastructure objects must have **one** owner outside any tenant `Application`. [`stages/stage5/argocd/platform/platform.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/platform/platform.yaml) declares those shared resources once, applied by `bootstrap.sh`:

```yaml
# stages/stage5/argocd/platform/platform.yaml (lines 5-14, 35-73, trimmed)
apiVersion: v1
kind: Namespace
metadata:
  name: apollo-airlines-dev-apps
# ... plus dev-ui, staging-apps, staging-ui, prod-apps, prod-ui
---
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
---
apiVersion: metallb.io/v1beta1
kind: IPAddressPool
metadata:
  name: apollo-pool
  namespace: metallb-system
spec:
  addresses:
    - 172.18.0.50-172.18.0.100
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: apollo-airlines-app-critical
value: 1000000
globalDefault: false
```

### `AppProject` guardrails and schema inspection

[`stages/stage5/argocd/projects/project.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/projects/project.yaml) enforces that tenant Applications cannot step outside their six namespaces or claim cluster-scoped objects:

```yaml
# stages/stage5/argocd/projects/project.yaml (lines 18-67, trimmed)
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: apollo-airlines
  namespace: argocd
spec:
  sourceRepos:
    - https://github.com/darshan-raul/Apollo11.git
  destinations:
    - namespace: apollo-airlines-dev-apps
      server: https://kubernetes.default.svc
    - namespace: apollo-airlines-dev-ui
      server: https://kubernetes.default.svc
    - namespace: apollo-airlines-staging-apps
      server: https://kubernetes.default.svc
    - namespace: apollo-airlines-staging-ui
      server: https://kubernetes.default.svc
    - namespace: apollo-airlines-prod-apps
      server: https://kubernetes.default.svc
    - namespace: apollo-airlines-prod-ui
      server: https://kubernetes.default.svc
  namespaceResourceWhitelist:
    - group: '*'
      kind: '*'
  clusterResourceWhitelist: []
  orphanedResources:
    warn: true
```

Once Argo CD's CRDs are installed, you can inspect the live OpenAPI schema for `Application` and `AppProject` fields directly with `kubectl explain`:

```bash
kubectl explain application.spec.syncPolicy
kubectl explain appproject.spec.clusterResourceWhitelist
```

```text
GROUP:      argoproj.io
KIND:       Application
VERSION:    v1alpha1
FIELD: syncPolicy <Object>
DESCRIPTION:
    SyncPolicy controls when and how a sync will be performed
FIELDS:
  automated    <Object>
  retry        <Object>
  syncOptions  <[]string>

GROUP:      argoproj.io
KIND:       AppProject
VERSION:    v1alpha1
FIELD: clusterResourceWhitelist <[]Object>
DESCRIPTION:
    ClusterResourceWhitelist contains list of whitelisted cluster level resources
```

Because `clusterResourceWhitelist` is `[]`, if an environment `values-*.yaml` accidentally enables `priorityClasses.enabled: true` or `gateway.createClass: true`, Argo CD rejects the sync with a `ComparisonError` / `SyncError` before `kube-apiserver` ever mutates the shared cluster object.

### Polling vs. watching, and Sync vs. Health

Argo CD detects Git changes and live cluster changes on two different paths:

| Change event | Detection mechanism | Typical latency |
|---|---|---|
| New commit pushed to Git | `argocd-repo-server` / controller poll | ~3 minutes default (immediate via webhook or `argocd.argoproj.io/refresh=hard` annotation) |
| Out-of-band `kubectl edit` / `kubectl scale` | Controller watch stream on `kube-apiserver` | Seconds |

And Argo CD reports **Sync** and **Health** independently:

| Sync | Health | Meaning | Next action |
|---|---|---|---|
| `Synced` | `Healthy` | Cluster matches Git and workloads pass health rules | None |
| `Synced` | `Progressing` | Cluster matches Git; rollout or LB address assignment in progress | Wait for rollout completion |
| `Synced` | `Degraded` | Git was applied accurately, but Pods/rollout failed | Debug Pods (`describe`, `logs`), then fix in Git |
| `OutOfSync` | `Healthy` | App serves traffic, but cluster differs from Git | Inspect `argocd app diff`; sync or revert drift |
| `OutOfSync` | `Degraded` | Cluster differs from Git and is failing | Inspect diff and Pod events; fix Git, then sync |
| `OutOfSync` | `Missing` | Expected objects do not exist yet (e.g., manual `prod` before first sync) | Review diff and sync explicitly |

## What Argo CD does NOT do

| Mechanism | What Argo CD does | What Argo CD does **NOT** do |
|---|---|---|
| **Image building & scanning** | Pulls Git manifests and delegates container image pulls to `kubelet`/`containerd`. | Does **not** build Dockerfiles, run Trivy scans, or push to GHCR; CI owns image production. |
| **Helm release records & tests** | Runs `helm template` in `argocd-repo-server` and applies raw YAML via `ServerSideApply`. | Does **not** create `sh.helm.release.v1.*` Secrets (`helm list -A` is empty) and ignores `helm.sh/hook: test` Pods (`smoke-test.yaml`). |
| **Repairing broken Git commits** | `selfHeal: true` forces the cluster to match the rendered Git state. | Does **not** fix a broken `values.yaml` or bad image tag in Git; `selfHeal` faithfully re-applies the broken commit. |
| **Self-updating `Application` CRs** | Reconciles changes inside `spec.source.path` (`stages/stage5/helm/apollo11`). | Does **not** automatically detect edits you make locally to `argocd/applications/*.yaml` unless you rerun `bootstrap.sh` (or deploy an App-of-Apps pattern). |
| **Replacing `kube-apiserver` admission** | Validates project destinations and resource whitelists before syncing. | Does **not** bypass `kube-apiserver` schema validation, `ResourceQuota`, or immutable `Deployment.spec.selector` checks. |

## Environment policies, field ownership, and Stage 5–7 boundaries

### Three policies for three environments

| Setting | `dev` | `staging` | `prod` |
|---|---|---|---|
| Values file | `values-dev.yaml` (`1` replica) | `values-staging.yaml` (`2` replicas) | `values-prod.yaml` (`3` replicas, PDBs) |
| Image tag | `latest` | `latest` | `v1.0.0` (awaiting release tag push; `sha-<commit>` & `latest` published) |
| `targetRevision` | `HEAD` | `HEAD` | `main` |
| `syncPolicy.automated` | `prune: true`, `selfHeal: true` | `prune: true`, `selfHeal: true` | **Omitted** (manual human sync gate) |
| `ignoreDifferences` on `/spec/replicas` | No | No | **Yes** (`apps/Deployment`) |
| `revisionHistoryLimit` | `10` | `10` | `50` |

Why `prod` disables automated sync and ignores `/spec/replicas`:

- **Human review gate:** Merging to `main` moves `apollo11-prod` to `OutOfSync`. An engineer inspects `argocd app diff apollo11-prod` and runs `argocd app sync apollo11-prod` deliberately.
- **Incident scaling safety:** Without `selfHeal`, an on-call engineer can scale `booking` up during traffic spikes without Argo CD reverting it seconds later. The `OutOfSync` status (for non-ignored fields) signals that Git must be updated afterwards. Note that `ignoreDifferences` removes `/spec/replicas` from diffing—for a long-lived HPA-managed deployment, a complete ownership handoff also omits `replicas` from the rendered template or uses `RespectIgnoreDifferences=true` on sync so a later sync does not overwrite the HPA's replica count.

### Using `bootstrap.sh` with forks and preloaded `kind` images

[`stages/stage5/argocd/scripts/bootstrap.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/scripts/bootstrap.sh) accepts three key overrides:

- `--repo-url https://github.com/<you>/Apollo11.git`: updates `sourceRepos` in `projects/project.yaml` and `spec.source.repoURL` in all Applications so your fork commits drive the cluster (Argo CD fetches the remote Git repository, never your laptop's unpushed working tree).
- `--revision <branch-or-sha>`: rewrites `spec.source.targetRevision` across Applications.
- `--image-repository apollo11`: at `bootstrap.sh` line `148`, `sed -i -E "s|value: ghcr\\.io/darshan-raul/apollo11(/stage[0-9]+)?|value: $IMAGE_REPOSITORY_OVERRIDE|"` **strips `/stage5` cleanly**, turning `ghcr.io/darshan-raul/apollo11/stage5` into `apollo11` (matching `kind load`ed `apollo11/booking:latest` etc.). Keep `values-dev.yaml` / `values-staging.yaml` (`pullPolicy: IfNotPresent`, `tag: latest`) for local `kind` self-heal tests, because `values-prod.yaml` keeps `pullPolicy: Always` and `tag: v1.0.0`.

### Single-writer rule and `ServerSideApply` `managedFields`

Every live field must have **one** writer:

| Ownership conflict | Symptom | Resolution |
|---|---|---|
| HPA mutates `replicas` while Argo owns `spec.replicas` | Pod count oscillates between HPA target and Git default | Omit `replicas` from the template or pair `ignoreDifferences` with `RespectIgnoreDifferences=true`. |
| `kubectl edit` in an automated `selfHeal: true` env | Change reverts within seconds | Commit the fix to Git. |
| Helm/Kustomize (`apply.sh`) and Argo manage the same namespaces | `invalid ownership metadata` or label flapping | Tear down `apply.sh` (`teardown.sh --purge`) before bootstrapping Argo CD. |
| Two tenant Applications emit the same cluster object | Both report `OutOfSync` or `AppProject` blocks them | Move shared objects to `platform/platform.yaml` and set `priorityClasses.enabled=false` / `gateway.createClass=false` on tenants. |

Because the Applications include `ServerSideApply=true`, `kube-apiserver` records the field manager (`argocd-controller`) on every managed field:

```bash
kubectl get deploy booking -n apollo-airlines-dev-apps --show-managed-fields -o yaml | grep -E 'manager:|operation:'
```

```text
    - manager: argocd-controller
      operation: Apply
    - manager: kube-controller-manager
      operation: Update
```

### Offline validation (`validate.sh`) and Stage 6–7 multi-tenant boundaries

Before touching any cluster, [`stages/stage5/argocd/scripts/validate.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/scripts/validate.sh) (also enforced in `test/ci.sh`) renders all three tenant Applications with `--skip-tests`, asserts zero platform-owned kinds (`Namespace|GatewayClass|IPAddressPool|L2Advertisement|PriorityClass`), verifies strict namespace isolation, and checks exact rendered object counts (**58** in `dev`, **58** in `staging`, **60** in `prod` with the two PDBs). Live Stage 5 verification (`stages/stage5/argocd/scripts/verify.sh`, using `ARGO_CONVERGE_TIMEOUT=900`) passed **74/74** checks against GitHub `main` and GHCR `:latest`.

In **Stages 6 and 7**, [`stages/stage6/argocd/README.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/argocd/README.md) extends this ownership model with a 4th shared Application—[`apollo11-observability`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage6/argocd/applications/observability.yaml) (`44` plain generated manifests in `apollo-observability`, `CreateNamespace=false`)—while tenant Applications set `observability.enabled=false` so `dev`, `staging`, and `prod` never fight over cluster-wide Prometheus, Grafana, Tempo, Loki, or Alloy.

:::caution[Known Stage 6–7 GitOps hardware and teardown boundaries]
1. **Multi-tenant resource budget (Stage 6–7):** On a 6-core / 16 GB laptop, running two automated full-stack tenants plus the 44-resource observability stack concurrently via GHCR pulls did not finish converging within `ARGO_CONVERGE_TIMEOUT=900` (Stage 6 reached 84/88 checks and Stage 7 reached 83/88 checks under heavy CPU load). Stage 5's lighter 3-tenant layout passed 74/74 on the same host.
2. **Teardown finalizer ordering (`teardown.sh`):** Each `Application` carries `resources-finalizer.argocd.argoproj.io`. If you delete the `argocd` namespace or controller *before* Applications finish pruning, finalizers remain unsatisfied and strand `argocd` in `Terminating`. Always run `stages/stage5/argocd/scripts/teardown.sh` (which deletes Applications first, polls up to 120s, verifies `remaining_apps` is empty, and only removes orphaned finalizers during `--full` / `--purge`).
:::

## Hands-on lab: validate offline, inspect Sync/Health, and trigger self-heal drift

### 1. Offline static gate (`validate.sh`)

Run from the `Apollo11` repo root without any cluster:

```bash
bash stages/stage5/argocd/scripts/validate.sh
```

```text
dev: 58 isolated tenant resources
staging: 58 isolated tenant resources
prod: 60 isolated tenant resources
Argo CD static validation passed.
```

### 2. Inspect → Break → Recover → Prove Behavior (live `kind` cluster)

Ensure any prior Stage 5 Helm or Kustomize install is torn down (`stages/stage5/scripts/teardown.sh --purge`), then bootstrap Argo CD (use `--image-repository apollo11` after `build-images.sh` for preloaded `kind` images, or default GHCR `latest`):

```bash
bash stages/stage5/argocd/install.sh --offline
bash stages/stage5/argocd/scripts/bootstrap.sh --sync --image-repository apollo11
```

#### Inspect Sync, Health, and field ownership

```bash
kubectl get application -n argocd \
  -o custom-columns='NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status,REVISION:.status.sync.revision'
```

```text
NAME               SYNC        HEALTH    REVISION
apollo11-dev       Synced      Healthy   18c887e6c2dde6f86cccc521686c636d0e3c3f34
apollo11-prod      OutOfSync   Missing
apollo11-staging   Synced      Healthy   18c887e6c2dde6f86cccc521686c636d0e3c3f34
```

`apollo11-dev` and `apollo11-staging` converge automatically to `Synced` / `Healthy`, while `apollo11-prod` stays `OutOfSync` / `Missing` awaiting manual sync.

#### Break: introduce out-of-band drift in `dev` vs. `prod`

Scale `booking` in automated `dev` (`selfHeal: true`) and request an immediate refresh:

```bash
kubectl scale deploy/booking -n apollo-airlines-dev-apps --replicas=5
kubectl annotate application apollo11-dev -n argocd argocd.argoproj.io/refresh=hard --overwrite
kubectl get application apollo11-dev -n argocd \
  -o custom-columns='NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status'
```

```text
deployment.apps/booking scaled
application.argoproj.io/apollo11-dev annotated
NAME           SYNC        HEALTH
apollo11-dev   OutOfSync   Progressing
```

Within seconds, `argocd-application-controller` detects the drift, sees `selfHeal: true`, and reapplies `replicas: 1` from `values-dev.yaml`. Meanwhile, if `apollo11-prod` has been manually synced once, scaling `booking` in `apollo-airlines-prod-apps` leaves the scale change in place because `prod` has no `automated` block and ignores `/spec/replicas` in `ignoreDifferences`.

#### Recover & Prove Behavior

Verify that `apollo11-dev` returned to `Synced` / `Healthy`, `booking` is back at `1` replica, and the live service still responds HTTP `200`:

```bash
kubectl get application apollo11-dev -n argocd \
  -o custom-columns='NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status'
kubectl get deploy booking -n apollo-airlines-dev-apps -o jsonpath='{.spec.replicas}{"\n"}'
kubectl exec -n apollo-airlines-dev-apps deploy/search -- wget -qO- -T 5 http://booking:8082/healthz/ready
```

```text
NAME           SYNC     HEALTH
apollo11-dev   Synced   Healthy
1
{"status":"ready"}
```

You can also run the automated 74-check GitOps verification suite (including the live `booking` drift self-heal test) with `bash stages/stage5/argocd/scripts/verify.sh`.

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `AppProject` / `SyncError`: resource not permitted in project `apollo-airlines` | Tenant chart enabled a cluster-scoped resource (`PriorityClass`, `GatewayClass`) or wrote outside the 6 whitelisted namespaces | `kubectl describe application apollo11-dev -n argocd` | Keep `priorityClasses.enabled=false`, `gateway.createClass=false`, `metallb.enabled=false`, and run `validate.sh`. |
| Application is `Synced` but `Degraded` | Git rendered cleanly, but Pods failed at runtime (bad image, failing probe, CrashLoopBackOff) | `kubectl get pods -n apollo-airlines-dev-apps` and `kubectl describe pod <pod>` | Fix the chart, values, or image tag in Git; `selfHeal` cannot fix broken Git state. |
| Application shows `OutOfSync` with `ComparisonError` | Invalid `targetRevision`, unreachable Git repo, or malformed Helm parameter/values | `kubectl get application apollo11-dev -n argocd -o yaml \| tail -n 30` | Fix `targetRevision`/`repoURL` or Helm values and rerun `bootstrap.sh`. |
| `ImagePullBackOff` in `dev` when running offline/local `kind` | `dev.yaml` defaulted to `ghcr.io/...` without internet/registry access or local tag mismatch | `kubectl describe pod -n apollo-airlines-dev-apps -l app=booking \| tail -n 10` | Build/load local images with `build-images.sh` and pass `--image-repository apollo11` to `bootstrap.sh`. |
| `argocd` namespace stuck in `Terminating` during cleanup | Controller stopped or deleted before `Application` `resources-finalizer.argocd.argoproj.io` finished pruning | `kubectl get applications -n argocd` | Delete Applications first via `stages/stage5/argocd/scripts/teardown.sh --full` (strips orphaned finalizers only after 120s poll). |

## Common misconceptions

- **"Argo CD replaces Helm."** Argo CD invokes Helm templating inside `argocd-repo-server` and applies the rendered manifests via `ServerSideApply`; it replaces `helm install` release Secrets, not the chart or values files.
- **"`Synced` means the application is working."** `Synced` only means live objects match Git. A commit referencing a broken image produces `Synced` + `Degraded`.
- **"`selfHeal: true` fixes broken deployments."** Self-heal enforces Git as truth; if Git declares a broken config, self-heal restores that broken config.
- **"Editing `stages/stage5/argocd/applications/dev.yaml` in Git automatically updates the live `Application`."** `bootstrap.sh` applies `Application` manifests with `kubectl`; Argo CD tracks `spec.source.path` (`stages/stage5/helm/apollo11`), not `argocd/applications/`.
- **"Deleting the `argocd` namespace deletes everything cleanly."** Deleting the namespace first kills the controller needed to clear `resources-finalizer.argocd.argoproj.io`, stranding resources in `Terminating`.

## Check your understanding

<details>
<summary>1. Why does <code>stages/stage5/argocd/projects/project.yaml</code> set <code>clusterResourceWhitelist: []</code>, and where do <code>GatewayClass</code> and <code>PriorityClass</code> come from instead?</summary>

Leaving `clusterResourceWhitelist` empty prevents any environment (`dev`, `staging`, `prod`) from creating or mutating shared cluster-scoped objects. `platform/platform.yaml` owns the six tenant namespaces, `GatewayClass/eg`, MetalLB's `IPAddressPool`/`L2Advertisement`, and the two `PriorityClass`es once, while every tenant Application disables those flags in its Helm parameters.
</details>

<details>
<summary>2. An Application is <code>Synced</code> and <code>Degraded</code>. What did Argo CD succeed at, and where must the fix go?</summary>

Argo CD succeeded at rendering the chart and applying the resulting manifests to `kube-apiserver`. The workload itself is failing at runtime (inspect Pod events and logs). Because `selfHeal` would overwrite any manual `kubectl` patch, the fix must be committed to Git.
</details>

<details>
<summary>3. Why does <code>apollo11-prod</code> omit <code>syncPolicy.automated</code> and ignore <code>/spec/replicas</code> on Deployments?</summary>

Omitting `automated` forces a human to review `argocd app diff apollo11-prod` and run `argocd app sync apollo11-prod`. Omitting `selfHeal` and ignoring `/spec/replicas` lets on-call engineers scale `booking` during an incident without Argo CD reverting the replica count or flagging constant replica drift.
</details>

<details>
<summary>4. How does Stage 6–7's Argo CD layout prevent <code>dev</code>, <code>staging</code>, and <code>prod</code> from overwriting Prometheus and Grafana?</summary>

Tenant Applications set `observability.enabled=false`, while a 4th shared Application (`apollo11-observability`) deploys the 44 observability resources once from `stages/stage6/argocd/platform/observability` into the `apollo-observability` namespace.
</details>

<details>
<summary>5. What does <code>stages/stage5/argocd/scripts/bootstrap.sh --image-repository apollo11</code> rewrite in `18c887e`, and why does <code>prod</code> still differ from <code>dev</code>?</summary>

Line 148 of `bootstrap.sh` strips `/stage5` cleanly (`ghcr.io/darshan-raul/apollo11/stage5` becomes `apollo11`), matching preloaded `apollo11/<service>:latest` images in `kind`. `dev` and `staging` pair that with `values-dev.yaml`/`values-staging.yaml` (`pullPolicy: IfNotPresent`, `tag: latest`), whereas `values-prod.yaml` sets `pullPolicy: Always` and `tag: v1.0.0`.
</details>

## Where this leads

Argo CD continuously reconciles Git state into isolated environments with clear field ownership. The final piece of Stage 5—[Promotion and rollback](./promotion-and-rollback)—shows how the same tested image artifact moves across `dev`, `staging`, and `prod`, which rollback layer owns each environment, and what no Kubernetes rollback can reverse.

## Official references

- [Argo CD Documentation: Architecture & Core Concepts](https://argo-cd.readthedocs.io/en/stable/operator-manual/architecture/)
- [Argo CD Documentation: Application & AppProject Specifications](https://argo-cd.readthedocs.io/en/stable/user-guide/projects/)
- [Argo CD Documentation: Automated Sync, Pruning & Self-Heal](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)
- [Kubernetes Documentation: Server-Side Apply & Field Management](https://kubernetes.io/docs/reference/using-api/server-side-apply/)
