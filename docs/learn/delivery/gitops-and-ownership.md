---
title: "GitOps and ownership"
description: "Read real Argo CD Application YAML, separate Synced/OutOfSync from Healthy/Degraded, see why prod disables selfHeal, and test drift reconciliation."
---

# GitOps and ownership

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Understand Argo CD's **3-component internal architecture** (`argocd-server`, `argocd-repo-server`, `argocd-application-controller`), **tracking & diffing** (`tracking-id`, `ServerSideDiff`, `ignoreDifferences`), and the **Health Status states** (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown`).
- Separate Argo CD's two orthogonal status axes: **Sync** (`Synced` vs. `OutOfSync`) and **Health** (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`).
- Read Apollo's `AppProject`, `Application` manifests, and **Phase → Sync Wave** ordering, plus contrast **App-of-Apps** vs. **`ApplicationSet`** for scaling GitOps.
- Understand why **`apollo11-prod` disables auto-sync and ignores `/spec/replicas`**, and why shared cluster singletons live in `platform/platform.yaml`.
:::

Helm and Kustomize still wait for **a human or CI script** to run a command—and neither notices if someone later runs `kubectl scale deploy/booking --replicas=5` directly on the cluster. That silent divergence between Git and reality is **configuration drift**.

## Argo CD architecture & core concepts

**Argo CD** (Stage 5's Substage 5B in `stages/stage5/argocd/`) flips delivery from push to pull using three cooperating components inside the `argocd` namespace:

| Component | Role in the reconciliation loop | Key responsibility |
|---|---|---|
| **`argocd-server`** | Stateless API / UI / gRPC-Web gateway | Serves the Web UI and `argocd` CLI, enforces SSO + Argo CD RBAC, and receives Git webhook notifications. |
| **`argocd-repo-server`** | Stateless manifest renderer + cache | Clones the Git repository at `targetRevision` and runs `helm template` (with `values-{dev,staging,prod}.yaml`), `kustomize build`, or raw YAML reads. |
| **`argocd-application-controller`** | Stateful reconciliation loop | Watches live cluster objects via Kubernetes informers, diffs rendered manifests against live state, computes Sync + Health, and runs sync phases/waves (`selfHeal: true` reverts drift automatically). |

<FlowStepper
  title="Pull-Based GitOps Loop with Argo CD"
  subtitle="Git holds desired manifests and image tags; Argo CD reconciles drift automatically without CI holding cluster-admin keys."
  viewBox="0 0 900 320"
  nodes={[
    {id: "git", label: "Git Repo (Apollo11)", sublabel: "helm/apollo11 + values-*.yaml", x: 24, y: 54, width: 204, height: 58, tone: "control"},
    {id: "reg", label: "GHCR Registry", sublabel: "Trivy-scanned images", x: 24, y: 204, width: 204, height: 58, tone: "edge"},
    {id: "repo", label: "argocd-repo-server", sublabel: "Clones Git & runs helm template", x: 320, y: 54, width: 236, height: 58, tone: "workload"},
    {id: "ctrl", label: "Argo CD Controller", sublabel: "Diffs Git vs. live cluster", x: 320, y: 204, width: 236, height: 58, tone: "control"},
    {id: "api", label: "kube-apiserver", sublabel: "dev / staging / prod namespaces", x: 642, y: 128, width: 234, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "git", to: "repo", label: "Pulls Git"},
    {id: "e2", from: "repo", to: "ctrl", label: "Rendered YAML"},
    {id: "e3", from: "ctrl", to: "api", label: "ServerSideApply"},
    {id: "e4", from: "reg", to: "api", label: "kubelet pulls image"},
    {id: "e5", from: "api", to: "ctrl", label: "Watch drift", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Render",
      title: "Argo CD pulls Git and renders the Helm chart",
      description: "repo-server clones Apollo11 and runs helm template with the environment's values file.",
      activeNodes: ["git", "repo"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Diff & Sync",
      title: "Controller diffs rendered YAML against live cluster state",
      description: "Differences mark the Application OutOfSync; automated sync applies the Git state via ServerSideApply.",
      activeNodes: ["repo", "ctrl", "api"],
      activeEdges: ["e2", "e3"]
    },
    {
      badge: "Step 3 · Self-Heal",
      title: "Manual kubectl changes trigger OutOfSync and auto-revert",
      description: "Running kubectl scale manually causes drift against Git, and Argo CD reverts replicas right back to Git's count.",
      activeNodes: ["api", "ctrl"],
      activeEdges: ["e5", "e3"]
    }
  ]}
/>

### Resource tracking, diffing, and `ignoreDifferences`

- **Tracking ID (`tracking-id` annotation vs. `app.kubernetes.io/instance` label):** Argo CD must know which cluster objects belong to which `Application` so `prune: true` does not delete unrelated workloads. Legacy Argo CD tracked ownership via the `app.kubernetes.io/instance` label—which **collides with Helm charts** because Helm templates (including Apollo's `_helpers.tpl`) already emit `app.kubernetes.io/instance: {{ .Release.Name }}`. Modern Argo CD defaults to the **`argocd.argoproj.io/tracking-id` annotation** (encoding `<app>:<group>/<kind>:<namespace>/<name>`), avoiding label collisions completely.
- **Server-Side Diff vs. client-side 3-way diff:** Client-side 3-way diff compares Git manifests against live cluster objects and `last-applied-configuration` inside the controller, frequently triggering false `OutOfSync` noise on API-server defaults or mutating webhooks. Setting `argocd.argoproj.io/compare-options: ServerSideDiff=true` sends a Server-Side Apply **dry-run** to `kube-apiserver` so schema defaults and admission mutations run before diffing.
- **`ignoreDifferences` affects diffing, not syncing, unless you say so:** by default an ignored field is still overwritten whenever the app syncs for another reason. Stage 7's `apollo11-dev` ignores `search`'s `/spec/replicas` *and* sets the sync option `RespectIgnoreDifferences=true`, so a sync leaves the HPA's replica count alone instead of resetting it to the chart's value (`stages/stage7/argocd/applications/dev.yaml`).
- **Intentional drift exclusions (`ignoreDifferences`):** When controllers, HPAs, admission webhooks, or on-call engineers legitimately mutate specific fields in-cluster, tell Argo CD to ignore those paths using JSON Pointers (`jsonPointers`), jq selectors (`jqPathExpressions`), or SSA field managers (`managedFieldsManagers`):

```yaml
# Example combining Apollo's prod ignoreDifferences with SSA field-manager exclusion
ignoreDifferences:
  - group: apps
    kind: Deployment
    jsonPointers:
      - /spec/replicas                      # Allow HPA or on-call incident scaling in prod
  - group: '*'
    kind: Pod
    jqPathExpressions:
      - '.spec.containers[].resources'      # Ignore admission-injected resource defaults
  - group: apps
    kind: Deployment
    managedFieldsManagers:
      - kube-controller-manager             # Ignore fields owned by a specific SSA manager
```

- **`ignoreDifferences` hides a field from the diff, not from the apply.** The next sync that touches the object still writes Git's value back, unless the Application also sets the sync option **`RespectIgnoreDifferences=true`**. Stage 7 uses that pair so self-heal does not fight the `search` HPA; see [Operate Argo CD](../../operate/argocd.md#pausing-self-heal-and-keeping-intentional-drift-ignoredifferences).

### The two status axes: Sync and Health

Sync status and Health status are completely orthogonal—an app can be `Synced` yet broken, or `OutOfSync` yet serving traffic:

- **Sync Status:** `Synced` (live YAML matches Git) vs. `OutOfSync` (live cluster differs from Git); `Unknown` when Argo cannot render or compare.
- **Health Status** (plus `Unknown` when health cannot be assessed):
  - **`Healthy`:** All managed resources report ready/available (Deployments at desired ready replicas, Services with endpoints, Jobs succeeded).
  - **`Progressing`:** A rollout or creation is still converging (`RollingUpdate` Pods booting, Job running).
  - **`Degraded`:** A resource failed or timed out (`ImagePullBackOff`, `CrashLoopBackOff`, failed `Job`, or unmet rollout deadline).
  - **`Suspended`:** Execution is intentionally paused—for example, a `CronJob` with `spec.suspend: true`, a `Deployment` with `spec.paused: true`, or an Argo Rollouts pause step.
  - **`Missing`:** An expected manifest defined in Git does not currently exist in the cluster (not yet synced, or manually deleted out of band).

## Authoring `AppProject`, `Application`, and Sync Waves / Hooks

### 1. `AppProject` security boundary (`stages/stage5/argocd/projects/project.yaml`)

Every `Application` must belong to an `AppProject`. `apollo-airlines` enforces tenant isolation across all three environments:

```yaml
# stages/stage5/argocd/projects/project.yaml (trimmed)
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: apollo-airlines
  namespace: argocd
spec:
  sourceRepos:
    - https://github.com/darshan-raul/Apollo11.git   # Only this repo (override with --repo-url)
  destinations:                                      # Only the 6 tenant namespaces in-cluster
    - { namespace: apollo-airlines-dev-apps, server: https://kubernetes.default.svc }
    - { namespace: apollo-airlines-dev-ui,   server: https://kubernetes.default.svc }
    # ... staging + prod -apps / -ui pairs
  clusterResourceWhitelist: []                       # Denies GatewayClass, PriorityClass, CRDs
  namespaceResourceWhitelist:
    - { group: '*', kind: '*' }                      # Allows all namespaced kinds in those 6 namespaces
  orphanedResources:
    warn: true                                       # Flags unmanaged objects left in tenant namespaces
```

### 2. Key `Application` fields (`stages/stage5/argocd/applications/dev.yaml`)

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
    - resources-finalizer.argocd.argoproj.io   # Prunes managed cluster objects on Application delete
spec:
  project: apollo-airlines
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: HEAD
    path: stages/stage5/helm/apollo11    # Uses the exact same Helm chart from Chapter 1
    helm:
      valueFiles: [values-dev.yaml]
      parameters:
        - {name: namespaces.apps, value: apollo-airlines-dev-apps}
        - {name: image.repository, value: ghcr.io/darshan-raul/apollo11/stage5}
  destination:
    server: https://kubernetes.default.svc
    namespace: apollo-airlines-dev-apps
  syncPolicy:
    automated:
      prune: true                        # Delete Kubernetes objects removed from Git
      selfHeal: true                     # Revert manual kubectl changes back to Git
    syncOptions:
      - CreateNamespace=true             # Create destination namespace if missing
      - PrunePropagationPolicy=foreground # Wait for child Pods before finishing Deployment prune
      - PruneLast=true                   # Apply new resources before pruning removed ones
      - ServerSideApply=true             # Avoids 262 KiB last-applied-configuration annotation limits
      - ApplyOutOfSyncOnly=true          # Skip re-applying unchanged resources
  revisionHistoryLimit: 10               # Retains 10 sync revisions for rollback (50 in prod)
```

| Field | What it controls |
|---|---|
| `finalizers: [resources-finalizer.argocd.argoproj.io]` | Makes `kubectl delete application` / `argocd app delete` cascade-delete every managed workload instead of orphaning them. |
| `ServerSideDiff=true` | Computes diff via `kube-apiserver` dry-run instead of client-side 3-way merge, eliminating false `OutOfSync` noise on defaulted fields. |
| `CreateNamespace=true` | Auto-creates the destination namespace if absent. |
| `ServerSideApply=true` | Uses Kubernetes Server-Side Apply (required for large CRDs and cleaner field-manager ownership). |
| `PrunePropagationPolicy=foreground` | Waits for dependent Pods to terminate before removing the parent controller during prune. |
| `PruneLast=true` | Creates/updates new objects first and prunes removed ones at the end of the sync to prevent brief outages. |
| `ApplyOutOfSyncOnly=true` | Applies only resources with actual diffs rather than all 58+ manifests on every sync. |
| `revisionHistoryLimit` | Caps stored `status.history` entries (`10` in `dev`/`staging`, `50` in `prod`) available to `argocd app rollback`. |
| `source.helm.parameters` | Helm `--set` values. Argo CD's precedence is `parameters > valuesObject > values > valueFiles`, so at the pinned commit `18c887e`, Apollo's `image.repository`, `image.tag`, namespaces, and platform toggles come from the Application, not from `values-<env>.yaml`. At the pin, editing `image.tag` in a values file changes nothing unless you change or unset the parameter. |

#### Where a Helm value really comes from

Argo CD merges Helm inputs in this order, lowest to highest: the chart's `values.yaml` → each `valueFiles` entry in order → `values`/`valuesObject` → `parameters`. **A `parameters` entry beats every values file.** If an Application pins `image.tag` as a parameter, a reviewed change to `values-prod.yaml` renders no diff at all.

That is why, after the course pin, Apollo11 updated its Applications to set parameters only for *where* a release runs (namespaces, cluster-scoped switches, `image.repository` for the local-image route) and leave `image.tag` to `values-<env>.yaml`. Check what an Application really uses:

```bash
argocd app get apollo11-prod --show-params --grpc-web                          # values files + overrides
argocd app manifests apollo11-prod --source git --grpc-web | grep 'image:'     # what would be applied
```

:::caution[Unverified · post-pin change]
Removing the `image.tag` parameter from `stages/stage{5,6,7}/argocd/applications/*.yaml` landed in Apollo11 after the course pin `18c887e`. At the pin the parameter is still present (`latest` for dev/staging, `v1.0.0` for prod) and `--show-params` lists it; remove it from a live Application with `argocd app unset apollo11-prod -p image.tag --grpc-web`.
:::

### 3. Sync Phases and Waves

Argo CD maps the common Helm hooks onto its own phases (`pre-install`/`pre-upgrade` → `PreSync`, `post-install`/`post-upgrade` → `PostSync`, `helm.sh/hook-weight` → sync wave ordering) and ignores hooks with no Argo equivalent, including `test` and rollback hooks. Apollo's `helm test` smoke Pod (`templates/tests/smoke-test.yaml`, `helm.sh/hook: test`) therefore never runs under Argo CD; the Argo-native equivalent is a `PostSync` hook Job ([example](../../operate/argocd.md#sync-phases-waves-hooks-and-app-of-apps)). For new charts or work written for Argo CD, use the native annotations when ordering migrations, schema seeds, or post-deploy checks:

```yaml
metadata:
  annotations:
    argocd.argoproj.io/sync-wave: "-1"                 # Lower numbers sync first within a phase (default is "0")
    argocd.argoproj.io/hook: PreSync                   # PreSync | Sync | PostSync | SyncFail | Skip
    argocd.argoproj.io/hook-delete-policy: HookSucceeded # HookSucceeded | HookFailed | BeforeHookCreation
```

- **Phases are outer; Sync Waves order *within* a phase:** Argo CD runs phases sequentially—**`PreSync`** completes entirely before **`Sync`** begins, followed by **`PostSync`** (or **`SyncFail`** if any phase errors). Inside each phase, resources are grouped by `argocd.argoproj.io/sync-wave` in ascending integer order (`-1` → `0` → `1`), with an explicit **wait-for-Healthy gate** between consecutive waves (every resource in wave `-1` must report `Healthy` before wave `0` starts applying).
- **Hook cleanup:** `HookSucceeded` deletes one-shot migration/smoke-test Jobs after they pass; `BeforeHookCreation` keeps the last failed Job around for `kubectl logs` debugging and replaces it on the next sync.

Remember one key boundary: **Argo CD renders the chart via `helm template` and applies the YAML itself**—so under Argo CD, `helm list -A` is **empty** (`sh.helm.release.v1.*` Secrets are not created, and Argo CD's sync history replaces `helm history`).

### 4. Scaling GitOps: App-of-Apps vs. `ApplicationSet`

Apollo manages three hand-authored `Application` files (`dev.yaml`, `staging.yaml`, `prod.yaml`) under `AppProject/apollo-airlines`. `scripts/bootstrap.sh` applies them with `kubectl`, so the `Application` objects themselves are **not** reconciled from Git: a pushed edit to `applications/dev.yaml` or `applications/prod.yaml` has no effect until you re-run `bootstrap.sh` (or `kubectl apply`), and `argocd app set` changes survive only until the next bootstrap. An app-of-apps root closes that gap ([worked example](../../operate/argocd.md#sync-phases-waves-hooks-and-app-of-apps)). As teams grow to dozens of services or clusters, two scaling patterns emerge:

| Pattern | How it generates `Application`s | Tradeoffs & `AppProject` guardrails |
|---|---|---|
| **App-of-Apps** | A root `Application` points to a Git directory/Helm chart containing child `Application` YAML files. | Simple and flexible for bespoke per-app overrides, but requires careful `AppProject` RBAC because the root app creates `Application` CRs inside the `argocd` namespace. |
| **`ApplicationSet`** | A dedicated controller evaluates declarative **generators** (`list`, `cluster`, `git`, `matrix`) and templates `Application` CRs automatically. | Eliminates copy-pasted `Application` files across clusters/environments/monorepo folders; still pairs with `AppProject` (`sourceRepos`, `destinations`, resource whitelists) so generated apps cannot escape tenant boundaries. |

```yaml
# Example ApplicationSet using a list generator for dev and staging
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: apollo11-envs
  namespace: argocd
spec:
  generators:
    - list:
        elements:
          - env: dev
            ns: apollo-airlines-dev-apps
          - env: staging
            ns: apollo-airlines-staging-apps
  template:
    metadata:
      name: 'apollo11-{{env}}'
    spec:
      project: apollo-airlines
      source:
        repoURL: https://github.com/darshan-raul/Apollo11.git
        targetRevision: HEAD
        path: stages/stage5/helm/apollo11
        helm:
          valueFiles: ['values-{{env}}.yaml']
      destination:
        server: https://kubernetes.default.svc
        namespace: '{{ns}}'
```

## Why `prod` is configured differently

| Argo CD status axis | Question it answers | Example state |
|---|---|---|
| **`Synced` vs. `OutOfSync`** | Does live cluster YAML equal Git? | Someone ran `kubectl scale` manually → **`OutOfSync`** |
| **`Healthy` / `Progressing` / `Degraded` / `Suspended` / `Missing`** | What is the live operational state of the objects? | Git commits a bad image tag (`v999-missing`) → **`Synced` + `Degraded`** (or `Progressing`)! |

Three intentional safety rules separate Apollo's environments:
1. **`apollo11-prod` has NO `automated:` sync block:** Argo CD computes and displays the diff (`OutOfSync`), then waits for a human operator to review and click/run Sync.
2. **`apollo11-prod` ignores `/spec/replicas`:** If an on-call engineer manually scales `booking` up during a traffic incident (or an HPA scales it in Stage 7), the app does not turn `OutOfSync` over it. `ignoreDifferences` alone only hides the field from the diff: the next prod sync that updates a Deployment would still write Git's replica count back. The sync option `RespectIgnoreDifferences=true` keeps the field out of the apply too. It was added to the prod Applications after the course pin (unverified on a live cluster); at the pin, re-scale after a prod sync or let the HPA correct it.
3. **One owner for cluster singletons (`platform.yaml` + `AppProject`):** Cluster-scoped objects (`PriorityClass`, `GatewayClass`, MetalLB pools) live once in `stages/stage5/argocd/platform/platform.yaml`, while `apollo11-dev`, `-staging`, and `-prod` are restricted by `AppProject/apollo-airlines` from modifying cluster-scoped resources so three Applications never fight over them.

## Access & setup (`port-forward` + `argocd` CLI)

`argocd-server` is exposed as a `ClusterIP` Service inside the `argocd` namespace. Once Argo CD is installed (`install.sh --offline`) and bootstrapped (`scripts/bootstrap.sh`), forward port `443` and log in:

```bash
# 1. Forward the Argo CD UI + API server locally
kubectl port-forward svc/argocd-server -n argocd 8080:443 &
# UI is now at https://localhost:8080 (accept the self-signed certificate)

# 2. Extract the generated initial admin password (username: admin)
ARGOCD_PASS=$(kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d)
echo "$ARGOCD_PASS"

# 3. Log in with the argocd CLI over port-forward
sleep 2
argocd login localhost:8080 --username admin --password "$ARGOCD_PASS" --insecure --grpc-web
# 'admin:login' logged in successfully
```

Why **`--grpc-web`**? Standard gRPC uses HTTP/2 multiplexing that frequently breaks or stalls over `kubectl port-forward` tunnels; `--grpc-web` speaks HTTP/1.1-compatible gRPC-Web frames so every `argocd` CLI command works reliably through `port-forward`.

[Operate Argo CD](../../operate/argocd.md) is the hands-on companion to this chapter: a UI tour with the CLI equivalent of each action, refresh vs hard refresh, safe prod syncs, rollback, authoring an `Application`/`AppProject`, hooks and app-of-apps, upgrades, and self-check questions with answers.

## Day-to-day `argocd` CLI operations

```bash
# List all Applications with Sync & Health status
argocd app list --grpc-web
# NAME                    CLUSTER                         NAMESPACE                 PROJECT          STATUS     HEALTH   SYNCPOLICY
# argocd/apollo11-dev     https://kubernetes.default.svc  apollo-airlines-dev-apps  apollo-airlines  Synced     Healthy  Auto-Prune
# argocd/apollo11-staging https://kubernetes.default.svc  apollo-airlines-staging-apps apollo-airlines Synced Healthy  Auto-Prune
# argocd/apollo11-prod    https://kubernetes.default.svc  apollo-airlines-prod-apps apollo-airlines  OutOfSync  Missing  Manual   (nothing synced yet)

# Inspect source revision, parameters, conditions, and resource tree
argocd app get apollo11-prod --grpc-web

# Preview exact live-vs-Git YAML diff before approving a prod sync
argocd app diff apollo11-prod --grpc-web

# Manually trigger a sync for prod and block until Synced + Healthy
argocd app sync apollo11-prod --grpc-web
argocd app wait apollo11-prod --health --sync --grpc-web

# Inspect sync revision IDs and roll back prod to a prior good history ID
# (prod only: Argo CD refuses rollback while automated sync is on, as on dev/staging)
argocd app history apollo11-prod --grpc-web
# ID  DATE                           REVISION
# 0   2026-10-24 14:10:00 +0000 UTC  18c887e6c2dde6f86cccc521686c636d0e3c3f34
# 1   2026-10-24 15:02:11 +0000 UTC  4f9a21b...
argocd app rollback apollo11-prod 0 --grpc-web
# On dev/staging (automated sync) the same command is refused:
#   rollback cannot be initiated when auto-sync is enabled
# Revert in Git instead, or pause automation first (see Operate Argo CD, Task 4).

# Delete an Application: default cascades (prunes workloads via resources-finalizer)
argocd app delete apollo11-dev --grpc-web
# Or orphan workloads in the cluster so only the Argo CD Application CR is removed:
argocd app delete apollo11-dev --cascade=false --grpc-web

# Secondary operational subcommands: inspect live manifests, resource tree, Pod logs, override Helm params, or abort a stuck sync
argocd app manifests apollo11-prod --grpc-web
argocd app resources apollo11-prod --grpc-web
argocd app logs apollo11-prod --kind Deployment --name booking --grpc-web
argocd app set apollo11-dev -p apps.booking.replicas=2 --grpc-web
argocd app terminate-op apollo11-dev --grpc-web
```

### Connecting repos, multi-cluster targets, and RBAC

Outside a single public GitHub repo on the local cluster, operators configure repository credentials, remote cluster targets, and team permissions:

```bash
# Register a private Git repo (HTTPS token or SSH deploy key)
argocd repo add https://github.com/<org>/apollo11-private.git \
  --username git --password "$GITHUB_TOKEN" --grpc-web
argocd repo add git@github.com:<org>/apollo11-private.git \
  --ssh-private-key-path ~/.ssh/argocd_deploy_key --grpc-web

# Register an OCI Helm chart registry as an Argo CD source
argocd repo add ghcr.io/<org>/charts --type helm --enable-oci \
  --username <user> --password "$GHCR_TOKEN" --grpc-web

# Register a remote kubeconfig context for multi-cluster delivery
argocd cluster add <kubeconfig-context-name> --grpc-web
```

Team access inside `argocd-server` is governed by the `argocd-rbac-cm` ConfigMap (`policy.default` sets the fallback role, `p` lines grant actions on resources/projects, and `g` lines map SSO groups to roles):

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
data:
  policy.default: role:readonly
  policy.csv: |
    p, role:apollo-deployer, applications, get, apollo-airlines/*, allow
    p, role:apollo-deployer, applications, sync, apollo-airlines/*, allow
    g, apollo-platform-team, role:apollo-deployer
```

## Validate offline or test live drift self-healing

Validate all Argo CD YAML offline right now:

```bash
bash stages/stage5/argocd/scripts/validate.sh
```

Once Argo CD is bootstrapped in Step 6 of the [Stage 5 walkthrough](../../stage-5#step-6-argo-cd-git-applies-the-change) (note: for local self-healing without GHCR dependency, follow Step 6's `targetRevision` + local `apollo11` parameter instructions), test live drift reversal:

```bash
kubectl scale deploy/booking -n apollo-airlines-dev-apps --replicas=5
# Or watch live in a separate terminal: kubectl get application apollo11-dev -n argocd -w
kubectl wait --for=jsonpath='{.spec.replicas}'=1 deploy/booking -n apollo-airlines-dev-apps --timeout=180s
kubectl get application apollo11-dev -n argocd \
  -o custom-columns=NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status   # Synced / Healthy
kubectl get deploy booking -n apollo-airlines-dev-apps -o jsonpath='{.spec.replicas}{"\n"}'   # back to 1
```

## Debugging & failure modes

| Failure / symptom | How to inspect | Resolution |
|---|---|---|
| **`ComparisonError` / `InvalidSpecError` / `SyncError`** | `argocd app get apollo11-dev --grpc-web` or `kubectl get app apollo11-dev -n argocd -o jsonpath='{.status.conditions}'` | `InvalidSpecError`: fix bad `repoURL`, `targetRevision`, or `AppProject` restriction (`403`). `ComparisonError`: check `helm template` / `argocd-repo-server` logs. `SyncError`: check cluster quota, CRD readiness, or RBAC in `argocd-application-controller` logs. |
| **Controller didn't pick up a new Git push yet** | Default Git polling interval is 3 minutes | Force a cache-bypassing hard refresh: `argocd app get apollo11-dev --hard-refresh --grpc-web` or `kubectl annotate app apollo11-dev -n argocd argocd.argoproj.io/refresh=hard --overwrite`. |
| **Rendering or apply controller errors** | `kubectl logs -n argocd -l app.kubernetes.io/name=argocd-repo-server --tail=100` (render) and `kubectl logs -n argocd -l app.kubernetes.io/name=argocd-application-controller --tail=100` (sync/diff) | Fix chart/value errors reported by `repo-server` or server-side apply conflicts reported by `application-controller`. |
| **Helm-to-Argo adoption ownership collision** | Installed via `apply.sh --mode helm` first, then bootstrapped Argo CD → `OutOfSync` or shared-ownership errors | Tear down Helm first (`bash stages/stage5/scripts/teardown.sh --mode helm`) before bootstrapping (never let two installers own the same namespaces). To adopt deliberately instead, set `prune: false` on the Application until `argocd app diff` shows only expected differences (per `stages/stage5/argocd/README.md`), then remove the Helm release Secrets so only Argo CD owns the objects. |
| **`rollback cannot be initiated when auto-sync is enabled`** | `argocd app rollback` refused on `apollo11-dev` / `-staging` | Argo CD refuses rollback while `automated` sync is on; `git revert` the bad commit and push, or run `argocd app set <app> --sync-policy none`, roll back, fix Git, then re-enable automation. |
| **Values-file edit has no effect** | `argocd app manifests <app> \| grep image:` or `argocd app get <app> --show-params --grpc-web` still shows the old tag | A Helm `parameters` entry on the Application overrides `valueFiles`; at the course pin, change the parameter and re-run `bootstrap.sh`, or remove the parameter (see [Where a Helm value really comes from](#where-a-helm-value-really-comes-from)). |
| **Application or namespace stuck `Terminating`** | `kubectl get app -n argocd` stays `Terminating` when `AppProject` or controller is already gone, blocking `resources-finalizer.argocd.argoproj.io` | Clear the finalizer only when you intend to remove the orphaned CR (and clean tenant namespaces separately): `kubectl patch app apollo11-dev -n argocd --type merge -p '{"metadata":{"finalizers":[]}}'` (automated by `argocd/scripts/teardown.sh --full`). |

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: GitOps and ownership"
  questions={[
    {
      question: "Someone merges a broken image tag (v999-missing) to Git and Argo CD syncs it. What do Argo CD's Sync and Health statuses show?",
      options: [
        "OutOfSync and Healthy.",
        "Synced (the cluster YAML matches Git) and Degraded/Progressing (Pods fail in ImagePullBackOff).",
        "Argo CD automatically edits Git back."
      ],
      answer: 1,
      explanation: "Sync compares cluster YAML against Git; Health measures whether the resulting Pods actually work."
    },
    {
      question: "An engineer runs `kubectl scale deploy/booking --replicas=5` in dev while Argo CD selfHeal: true is active. What happens?",
      options: [
        "Argo CD pushes a new Git commit with replicas: 5.",
        "Argo CD flags apollo11-dev as OutOfSync and reverts booking replicas back to values-dev.yaml.",
        "kube-apiserver rejects kubectl scale."
      ],
      answer: 1,
      explanation: "GitOps is strictly Git -> cluster; selfHeal undoes manual out-of-band mutations."
    },
    {
      question: "Why does apollo11-prod omit automated: syncPolicy and ignoreDifferences on /spec/replicas?",
      options: [
        "So humans approve production rollouts explicitly and on-call/HPA scaling isn't reverted mid-incident.",
        "Argo CD cannot sync namespaces named prod.",
        "Prod has no Deployments."
      ],
      answer: 0,
      explanation: "Production separates visibility (OutOfSync diff alerts) from unattended mutation and preserves dynamic replica scaling."
    },
    {
      question: "After deploying Apollo through Argo CD, why does `helm list -n apollo-airlines-dev-apps` show nothing?",
      options: [
        "Argo CD deletes Helm Charts.",
        "Argo CD renders the chart via helm template and applies plain YAML itself via ServerSideApply instead of running helm install release Secrets.",
        "helm list only checks default namespace."
      ],
      answer: 1,
      explanation: "Argo CD uses Helm only as a template renderer and tracks history via Argo CD revisions rather than Helm Secrets."
    }
  ]}
/>

**Practise it:** [Operate Argo CD](../../operate/argocd.md) has the login, drift, Git delivery, rollback and break/fix drills (`Degraded`, `ComparisonError`, AppProject denial) as runnable tasks.

Next: [CRDs, operators, and finalizers](./crds-operators-and-finalizers) explains how `Application` and `HTTPRoute` extend the Kubernetes API and why finalizers can block namespace deletion.
