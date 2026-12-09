---
title: "Operate Argo CD"
description: "Run Apollo11's Stage 5 Argo CD setup by hand: log in, read sync and health, deliver a change through your fork, roll back with and without auto-sync, break and fix Degraded, ComparisonError and AppProject denials, sync prod, and author an Application."
---

# Operate Argo CD

*Stage 5 · Payload Integration · operating guide*

This page is the hands-on companion to [GitOps and ownership](../learn/delivery/gitops-and-ownership.md), [Promotion and rollback](../learn/delivery/promotion-and-rollback.md) and Step 6 of the [Stage 5 walkthrough](../stage-5.md). It uses the real objects from `stages/stage5/argocd/`: AppProject `apollo-airlines` and Applications `apollo11-dev`, `apollo11-staging` and `apollo11-prod` in namespace `argocd`.

**You will be able to:**

- Log in, read Sync and Health, and see exactly what Argo CD renders.
- Deliver a change through Git and know which file actually controls each setting.
- Roll back through Git and through Argo CD history, including on auto-sync apps.
- Diagnose and fix `OutOfSync`, `Degraded`, `ComparisonError` and AppProject denials.
- Sync the manual `prod` app safely and author a new `Application`.

:::caution[Unverified]
These tasks have not been run live on the pinned commit as written here. Names and flags were checked against `stages/stage5/argocd/` and its scripts. The rollback refusal message was checked against the Argo CD source. Other expected outputs are what the manifests imply; exact wording can differ in Argo CD v3.5.1.
:::

## Two facts that decide everything below

| Fact | Where it comes from | Consequence |
|---|---|---|
| Each Application passes `image.repository`, `image.tag`, namespaces and platform toggles as **Helm parameters** | `applications/{dev,staging,prod}.yaml`, `spec.source.helm.parameters` | Argo CD's precedence is `parameters > valuesObject > values > valueFiles`. Editing `image.tag` in `values-dev.yaml` changes **nothing**; to change the image you change the Application's `image.tag` parameter. Values the Applications do *not* pass (replicas, probes, tiers) are controlled by `values-<env>.yaml` |
| The Applications themselves are applied by `scripts/bootstrap.sh` with `kubectl`, not by Argo CD | `bootstrap.sh` step 3 | A change to `applications/*.yaml` in Git is not picked up until you re-run `bootstrap.sh`. `argocd app set` edits the live Application only, and the next `bootstrap.sh` overwrites it |

## Before you start

Follow Step 6 of the [Stage 5 walkthrough](../stage-5.md) up to `bootstrap.sh`. Tasks 1, 2, 5, 6 and 7 work on the pinned local route:

```bash
bash stages/stage5/scripts/teardown.sh --mode kustomize --env dev    # or --mode helm; one installer at a time
bash stages/stage5/scripts/build-images.sh
bash stages/stage5/argocd/install.sh --offline
bash stages/stage5/argocd/scripts/bootstrap.sh \
  --revision 18c887e6c2dde6f86cccc521686c636d0e3c3f34 --image-repository apollo11 --sync
```

Tasks 3 and 4 need a Git branch you can push to. That is the fork route, set up in Task 3.

## Task 1: Log in and read state

```bash
kubectl port-forward svc/argocd-server -n argocd 8080:443 >/dev/null 2>&1 &
ARGOCD_PASS=$(kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d)
argocd login localhost:8080 --username admin --password "$ARGOCD_PASS" --insecure --grpc-web
argocd app list --grpc-web
```

Expected after the first reconcile:

| NAME | STATUS | HEALTH | SYNCPOLICY |
|---|---|---|---|
| `argocd/apollo11-dev` | `Synced` | `Healthy` (after `Progressing`) | `Auto-Prune` |
| `argocd/apollo11-staging` | `Synced` | `Healthy` | `Auto-Prune` |
| `argocd/apollo11-prod` | `OutOfSync` | `Missing` (nothing applied yet) | `Manual` |

Go deeper on one app (or use `--port-forward --port-forward-namespace argocd` per command instead of a background `kubectl port-forward`):

```bash
argocd app get apollo11-dev --grpc-web                   # source, revision, conditions, resource tree
argocd app get apollo11-dev --show-operation --grpc-web  # last sync phase, message, per-resource result
argocd app get apollo11-dev --show-params --grpc-web     # Helm valueFiles and parameter overrides really in use
argocd app manifests apollo11-dev --grpc-web | grep 'image:' | sort -u
argocd app history apollo11-dev --grpc-web
kubectl get application apollo11-dev -n argocd -o jsonpath='{.status.sync.revision}{"\n"}{.status.reconciledAt}{"\n"}'
```

### Argo CD components and UI map

| Component (namespace `argocd`) | Does | Look here when |
|---|---|---|
| `argocd-server` | UI (`https://localhost:8080`, user `admin`), API, CLI endpoint, auth | Login fails, UI unreachable |
| `argocd-repo-server` | Clones Git, runs `helm template` / `kustomize build` | `ComparisonError`, render errors, wrong values |
| `argocd-application-controller` | Diffs, computes Sync and Health, applies, self-heals | `SyncError`, apply conflicts, drift not reverted |
| `argocd-redis` | Cache for rendered manifests and app state | Stale results (`--hard-refresh` clears the manifest cache) |
| `argocd-applicationset-controller` | Generates Applications from templates | Only if you use `ApplicationSet` (Apollo does not) |

| UI element | CLI equivalent |
|---|---|
| Applications tiles (sync + health badges) | `argocd app list --grpc-web` |
| Resource tree (Application → Deployments → Pods) | `argocd app resources <app> --grpc-web`, `argocd app logs <app> --grpc-web` |
| **App Diff** / **Sync** dialog (Prune, Dry run, partial checkboxes) | `argocd app diff <app> --grpc-web` / `argocd app sync <app> [--dry-run] [--prune] [--resource ...]` |
| **Refresh** / **Hard Refresh** | `argocd app get <app> --refresh` / `--hard-refresh` |
| **App Details** → Parameters / Conditions banner | `argocd app get <app> --show-params` / `kubectl get app <app> -n argocd -o jsonpath='{.status.conditions}'` |

To see what Argo CD will render without asking Argo, repeat its parameters with `helm template`. This is the same render `argocd/scripts/validate.sh` checks:

```bash
C=stages/stage5/helm/apollo11
helm template apollo11-dev $C --skip-tests -f $C/values-dev.yaml \
  --set image.repository=apollo11 --set image.tag=latest \
  --set namespaces.apps=apollo-airlines-dev-apps --set namespaces.ui=apollo-airlines-dev-ui \
  --set pdb.enabled=false --set priorityClasses.enabled=false --set gateway.createClass=false \
  --set gateway.envoy.bundleInstall=false --set metallb.enabled=false | grep -c '^kind:'
```

## Task 2: Watch drift become `OutOfSync` and heal

```bash
kubectl get application apollo11-staging -n argocd -w &        # leave running
kubectl delete svc search -n apollo-airlines-staging-apps
kubectl scale deploy/booking -n apollo-airlines-staging-apps --replicas=5
```

Expected: the watch shows `OutOfSync`, then back to `Synced`/`Healthy`, usually within seconds. The controller watches live objects, so it sees drift immediately and self-heal re-applies Git after a short back-off. The 3-minute figure you may read elsewhere is how often Argo CD **polls Git**, not how long self-heal takes.

```bash
kubectl get svc search -n apollo-airlines-staging-apps                      # back
kubectl get deploy booking -n apollo-airlines-staging-apps -o jsonpath='{.spec.replicas}{"\n"}'   # 2
kill %1
```

| If it does not heal | Why | Check |
|---|---|---|
| Stays `OutOfSync` on `apollo11-prod` | Prod has no `automated` block | Expected: a person syncs prod (Task 6) |
| Replica change on prod not even `OutOfSync` | Prod lists `/spec/replicas` under `ignoreDifferences` | Expected: on-call may scale prod by hand |
| A field you added (extra label) is not drift | Server-side diff only compares fields Git sets | Not a bug: Argo owns what Git declares |

### Pausing self-heal and keeping intentional drift (`ignoreDifferences`)

Pause self-heal during an experiment or incident without deleting the Application, then restore from Git:

```bash
argocd app set apollo11-dev --self-heal=false --grpc-web     # still auto-syncs Git commits, stops reverting live drift
argocd app set apollo11-dev --sync-policy none --grpc-web    # fully manual
kubectl apply -f stages/stage5/argocd/applications/dev.yaml  # restore (or re-run bootstrap.sh with your flags)
```

When an HPA (Stage 7) or on-call engineer owns `spec.replicas`, two settings work together:

- **`ignoreDifferences`** strips `/spec/replicas` from the *comparison* so the app stays `Synced`.
- **`RespectIgnoreDifferences=true`** (in `syncOptions`) also strips `/spec/replicas` from the *apply* so a sync touching the Deployment does not overwrite the live replica count back to Git's value.

At the Stage 5/6 course pin, `apollo11-prod` sets `ignoreDifferences` on `/spec/replicas` without `RespectIgnoreDifferences=true` (added post-pin), so a manual prod sync that updates a Deployment resets replicas to `values-prod.yaml`. Stage 7's `dev`/`staging` Applications ([`stage7/argocd/applications/dev.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/argocd/applications/dev.yaml)) configure both for `Deployment/search`:

```yaml
syncPolicy:
  syncOptions:
    - RespectIgnoreDifferences=true
ignoreDifferences:
  - group: apps
    kind: Deployment
    name: search
    jsonPointers: [/spec/replicas]
```

## Task 3: Deliver a change through Git (fork route)

The pinned route cannot change, because a commit SHA never moves. Use a fork:

```bash
# 1. Fork darshan-raul/Apollo11 on GitHub, then in your clone:
git remote add fork https://github.com/<you>/Apollo11.git
git switch -c gitops-lab && git push -u fork gitops-lab
# 2. Point the Applications and AppProject at your branch
bash stages/stage5/argocd/scripts/bootstrap.sh \
  --repo-url https://github.com/<you>/Apollo11.git --revision gitops-lab \
  --image-repository apollo11 --sync
argocd app get apollo11-dev --grpc-web | grep -E 'Repo:|Target:'
```

**Change a value the Application does not override.** In `stages/stage5/helm/apollo11/values-dev.yaml`, set `apps.booking.replicas: 2`.

```bash
git commit -am "dev: booking 2 replicas" && git push fork gitops-lab
argocd app get apollo11-dev --hard-refresh --grpc-web | grep -E 'Sync Status|Health'
# Sync Status:  Synced to gitops-lab (<new short sha>)
kubectl get deploy booking -n apollo-airlines-dev-apps -o jsonpath='{.spec.replicas}{"\n"}'   # 2
```

Without `--hard-refresh` the change arrives on the next Git poll, within about 3 minutes.

**Now see the parameter trap.** In `values-dev.yaml`, set `image.tag: broken-tag`, then commit and push.

```bash
argocd app get apollo11-dev --hard-refresh --grpc-web | grep 'Sync Status'      # Synced to <new sha>
argocd app manifests apollo11-dev --grpc-web | grep 'image: apollo11/booking'   # still :latest
```

Nothing rolled out, because the Application's `image.tag=latest` parameter wins over `valueFiles`. Revert the commit (`git revert HEAD && git push fork gitops-lab`).

**Change the image the way that works.** For a test, change the live Application:

```bash
argocd app set apollo11-dev -p image.tag=latest -p image.pullPolicy=IfNotPresent --grpc-web
argocd app get apollo11-dev --grpc-web | grep -A12 'Helm' | head    # parameters listed
```

For a lasting change, edit the `image.tag` parameter in `stages/stage5/argocd/applications/dev.yaml`, commit, push, and re-run `bootstrap.sh` with the same flags.

## Task 4: Roll back

**Through Git (the GitOps way).**

```bash
git log --oneline -4                 # find the "dev: booking 2 replicas" commit
git revert --no-edit <that-sha>
git push fork gitops-lab
argocd app get apollo11-dev --hard-refresh --grpc-web | grep 'Sync Status'
kubectl get deploy booking -n apollo-airlines-dev-apps -o jsonpath='{.spec.replicas}{"\n"}'   # 1
```

**Through Argo CD history, with auto-sync on.**

```bash
argocd app history apollo11-dev --grpc-web        # ID  DATE  REVISION
argocd app rollback apollo11-dev <ID> --grpc-web
# ... rollback cannot be initiated when auto-sync is enabled
```

Argo CD refuses, because auto-sync would immediately sync back to Git. To use history-based rollback on an automated app:

```bash
argocd app set apollo11-dev --sync-policy none --grpc-web           # pause automation
argocd app rollback apollo11-dev <ID> --grpc-web                    # deploys the old revision
argocd app get apollo11-dev --grpc-web | grep 'Sync Status'         # OutOfSync: live = old, Git = new
# fix Git (revert and push), then re-enable automation:
argocd app set apollo11-dev --sync-policy automated --self-heal --auto-prune --grpc-web
```

Re-enable automation only after Git is fixed; otherwise Argo CD syncs straight back to the bad commit. On `apollo11-prod`, which is manual, `argocd app rollback` works directly. Follow it with a `git revert` so Git matches what runs.

## Task 5: Break it three ways and fix it

Record the current settings first so you can restore them:

```bash
argocd app get apollo11-dev -o json --grpc-web | python3 -c 'import json,sys; s=json.load(sys.stdin)["spec"]; print(s["source"]["targetRevision"], s["destination"]["namespace"])'
```

**Drill A: `Synced` but `Degraded`.**

```bash
argocd app set apollo11-staging -p image.tag=v999 --grpc-web
argocd app get apollo11-staging --grpc-web | grep -E 'Sync Status|Health Status'
# Sync Status: Synced    Health Status: Progressing   (Degraded once the Deployment's 600s progress deadline passes)
kubectl get pods -n apollo-airlines-staging-apps | grep -E 'ErrImage|ImagePull'
kubectl describe pod -n apollo-airlines-staging-apps -l app=booking | grep -A5 Events
argocd app set apollo11-staging -p image.tag=latest --grpc-web      # fix
```

Git (here the Application spec) was applied correctly, so Sync is fine. The workload is broken, so Health is not.

**Drill B: `ComparisonError` / unknown revision.**

```bash
argocd app set apollo11-dev --revision does-not-exist --grpc-web
kubectl get application apollo11-dev -n argocd -o jsonpath='{.status.conditions[*].message}{"\n"}'
# ... unable to resolve 'does-not-exist' to a commit SHA
argocd app set apollo11-dev --revision <the revision you recorded> --grpc-web
```

**Drill C: render error.**

```bash
argocd app set apollo11-dev -p apps.booking.replicas=0 --grpc-web
argocd app get apollo11-dev --hard-refresh --grpc-web | grep -A3 CONDITION
# ComparisonError ... values don't meet the specifications of the schema ... /apps/booking/replicas
kubectl logs -n argocd -l app.kubernetes.io/name=argocd-repo-server --tail=20
argocd app unset apollo11-dev -p apps.booking.replicas --grpc-web
```

The same `values.schema.json` that protects `helm upgrade` protects Argo CD's render.

**Drill D: AppProject denial.**

```bash
argocd app set apollo11-dev --dest-namespace default --grpc-web
# ... application destination ... namespace 'default' do not match any of the allowed destinations in project 'apollo-airlines'
argocd app set apollo11-dev --dest-namespace apollo-airlines-dev-apps --grpc-web
```

If `argocd app set` itself is rejected, the server enforced the project up front. Otherwise the condition appears as `InvalidSpecError` in `argocd app get`.

| You see | Axis | First command | Usual fix |
|---|---|---|---|
| `OutOfSync`, heals itself | Sync | `argocd app diff <app>` | None (self-heal) or change Git |
| `OutOfSync`, stays (prod) | Sync | `argocd app diff apollo11-prod` | Review, then `argocd app sync` |
| `Synced` + `Progressing`/`Degraded` | Health | `argocd app get <app>`, then Pod events | Fix image/config in Git or the Application parameter |
| `ComparisonError` | Render | `.status.conditions`, repo-server logs | Bad revision, chart error or schema rejection |
| `InvalidSpecError` | Project | `argocd proj get apollo-airlines` | Destination or repo not allowed in the AppProject |
| `rollback cannot be initiated when auto-sync is enabled` | Policy | `argocd app get <app>` | Pause automation (Task 4) or revert Git |
| HPA-managed replicas keep resetting | Sync | `argocd app diff <app>` | Add `ignoreDifferences` and `RespectIgnoreDifferences=true` |
| Sync `Failed`: `the server could not find the requested resource` | CRDs | `kubectl get crd \| grep gateway` | Install CRDs first (platform), or `SkipDryRunOnMissingResource=true` |
| Sync `Failed` on a `PostSync` / `PreSync` hook | Hook | `argocd app get <app> --show-operation`; `kubectl logs job/<hook>` | Fix the hook Job and resync |
| App or namespace stuck `Terminating` | Finalizer | `kubectl get app -n argocd` | `kubectl patch app <app> -n argocd --type merge -p '{"metadata":{"finalizers":null}}'` |
| CLI hangs or `transport is closing` | gRPC | — | Pass `--grpc-web` and restart `kubectl port-forward` |

**Rebuild everything to the known state** at any time by re-running the `bootstrap.sh` command you started with.

## Task 6: Sync the manual prod app

`apollo11-prod` renders `image.tag=v1.0.0` with `values-prod.yaml`'s `pullPolicy: Always`. No `v1.0.0` image exists yet, neither in GHCR nor in kind, so syncing prod unchanged ends `Synced` + `Degraded` with `ImagePullBackOff`. On kind, point prod at the preloaded images first.

:::caution
Prod runs 3 replicas of every app on top of dev and staging. Make sure the kind nodes have headroom (`kubectl top nodes`) or tear down staging first.
:::

```bash
argocd app diff apollo11-prod --grpc-web | head -40       # every object is new (exit 1 = diff present)
argocd app get apollo11-prod --show-params --grpc-web     # confirm Helm values files and parameters
argocd app manifests apollo11-prod --source git --grpc-web | grep 'image:'   # prove rendered tags before syncing
argocd app set apollo11-prod -p image.tag=latest -p image.pullPolicy=IfNotPresent --grpc-web
argocd app sync apollo11-prod --dry-run --grpc-web        # server-side preview without changing the cluster
argocd app sync apollo11-prod --grpc-web
argocd app wait apollo11-prod --health --sync --timeout 600 --grpc-web
kubectl scale deploy/booking -n apollo-airlines-prod-apps --replicas=4
argocd app get apollo11-prod --grpc-web | grep 'Sync Status'    # still Synced: replicas are ignored in prod
```

- **Manual sync options:** `--prune` is opt-in on manual syncs (dev/staging prune automatically via `automated.prune: true`). For an emergency single-object apply, use `argocd app sync apollo11-prod --resource apps:Deployment:booking --grpc-web`, then follow up with a full sync.

## Task 7: Author an Application

Write an Application for a new `sandbox` environment, without copying `dev.yaml` line by line. Save it as `/tmp/sandbox.yaml`:

- name `apollo11-sandbox` in `argocd`, project `apollo-airlines`
- the same chart path and `repoURL`/`targetRevision` as your `apollo11-dev`, `values-dev.yaml`
- parameters: `namespaces.apps=apollo-airlines-sandbox-apps`, `namespaces.ui=apollo-airlines-sandbox-ui`, `image.repository=apollo11`, `image.tag=latest`, plus the five platform toggles dev sets to `false`
- destination namespace `apollo-airlines-sandbox-apps`, automated sync with prune and self-heal, `CreateNamespace=true`

```bash
kubectl apply -f /tmp/sandbox.yaml
argocd app get apollo11-sandbox --grpc-web | grep -A2 CONDITION
# InvalidSpecError: ... do not match any of the allowed destinations in project 'apollo-airlines'
```

The AppProject allows only six namespaces. Extend it for the sandbox (a live change, which `bootstrap.sh` will reset). Then do what `bootstrap.sh` does for each tenant: create both namespaces (the platform owns namespaces; `CreateNamespace` only covers the destination) and the per-tenant TLS Secret the Gateway listener needs:

```bash
argocd proj add-destination apollo-airlines https://kubernetes.default.svc apollo-airlines-sandbox-apps --grpc-web
argocd proj add-destination apollo-airlines https://kubernetes.default.svc apollo-airlines-sandbox-ui --grpc-web
kubectl create namespace apollo-airlines-sandbox-apps
kubectl create namespace apollo-airlines-sandbox-ui
bash stages/stage5/scripts/generate-certs.sh --context kind-apollo11 \
  --apps-namespace apollo-airlines-sandbox-apps --ui-namespace apollo-airlines-sandbox-ui
argocd app wait apollo11-sandbox --health --sync --timeout 600 --grpc-web
```

<details>
<summary>One working <code>/tmp/sandbox.yaml</code> (pinned route)</summary>

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: apollo11-sandbox
  namespace: argocd
  finalizers: [resources-finalizer.argocd.argoproj.io]
spec:
  project: apollo-airlines
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: 18c887e6c2dde6f86cccc521686c636d0e3c3f34
    path: stages/stage5/helm/apollo11
    helm:
      valueFiles: [values-dev.yaml]
      parameters:
        - {name: image.repository, value: apollo11}
        - {name: image.tag, value: latest}
        - {name: namespaces.apps, value: apollo-airlines-sandbox-apps}
        - {name: namespaces.ui, value: apollo-airlines-sandbox-ui}
        - {name: pdb.enabled, value: "false"}
        - {name: priorityClasses.enabled, value: "false"}
        - {name: gateway.createClass, value: "false"}
        - {name: gateway.envoy.bundleInstall, value: "false"}
        - {name: metallb.enabled, value: "false"}
  destination:
    server: https://kubernetes.default.svc
    namespace: apollo-airlines-sandbox-apps
  syncPolicy:
    automated: {prune: true, selfHeal: true}
    syncOptions: [CreateNamespace=true, ServerSideApply=true]
```
</details>

Clean up:

```bash
argocd app delete apollo11-sandbox --yes --grpc-web          # cascades through the finalizer
kubectl delete namespace apollo-airlines-sandbox-apps apollo-airlines-sandbox-ui
argocd proj remove-destination apollo-airlines https://kubernetes.default.svc apollo-airlines-sandbox-apps --grpc-web
argocd proj remove-destination apollo-airlines https://kubernetes.default.svc apollo-airlines-sandbox-ui --grpc-web
```

### Sync phases, waves, hooks, and app-of-apps

- **Waves and hooks:** `argocd.argoproj.io/sync-wave: "-1"` applies before default wave `0` and waits for health before advancing. `argocd.argoproj.io/hook: PreSync | Sync | PostSync | SyncFail` runs Jobs at each phase with cleanup via `argocd.argoproj.io/hook-delete-policy`.
- **Helm hooks under Argo CD:** Argo maps `pre-install`/`pre-upgrade` → `PreSync`, `post-install`/`post-upgrade` → `PostSync`, and `helm.sh/hook-weight` → wave order, **and ignores `helm.sh/hook: test`**. Apollo's `templates/tests/smoke-test.yaml` therefore never runs under Argo CD; use a `PostSync` Job instead (a failed `PostSync` hook marks the sync `Failed` without rolling back):

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: booking-smoke
  namespace: apollo-airlines-dev-apps
  annotations:
    argocd.argoproj.io/hook: PostSync
    argocd.argoproj.io/hook-delete-policy: BeforeHookCreation
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: curl
          image: curlimages/curl:8.11.1
          args: ["-fsS", "http://booking:8082/healthz/ready"]
```

- **App-of-apps and sync windows:** because `bootstrap.sh` applies `applications/*.yaml` once with `kubectl`, changes to Application specs in Git do not self-apply unless a root Application (`apollo11-root`) watches `stages/stage5/argocd/applications` in namespace `argocd` under `project: default` (since `apollo-airlines` forbids `argoproj.io/Application`). Keep `automated.prune: false` on a root app so deleting a file does not cascade-delete an entire environment through `resources-finalizer`, and use `argocd app delete apollo11-root --cascade=false --grpc-web` if you remove the root app while keeping its children. For production change freezes, `project.yaml` includes a commented sync `deny` window example.

### Lifecycle: upgrades, password rotation, and removal

```bash
bash stages/stage5/argocd/install.sh --version v3.5.2                  # online upgrade (or --fetch-bundle first for --offline)
argocd account update-password --account admin --current-password "$ARGOCD_PASS" --grpc-web
kubectl -n argocd delete secret argocd-initial-admin-secret             # remove bootstrap secret after rotating
bash stages/stage5/argocd/scripts/teardown.sh --purge                   # removes Applications, namespaces, Argo CD and CRDs
```

## Check yourself

<details>
<summary>You change <code>image.tag</code> in <code>values-prod.yaml</code>, push, and <code>argocd app diff apollo11-prod</code> shows nothing. Why?</summary>

`applications/prod.yaml` sets `image.tag` as a Helm parameter, and parameters override `valueFiles`. Change the parameter in the Application, then re-run `bootstrap.sh`.
</details>

<details>
<summary><code>argocd app rollback apollo11-dev 3</code> is refused. What do you do?</summary>

Auto-sync is on. Revert the bad commit in Git (preferred), or pause automation with `--sync-policy none`, roll back, fix Git, then re-enable automation.
</details>

<details>
<summary>An app is <code>Synced</code> and <code>Degraded</code>. Is Argo CD broken?</summary>

No. Argo CD applied what Git says; what Git says does not run. Read Pod events and fix the source.
</details>

<details>
<summary>Your edit to <code>applications/dev.yaml</code> is pushed, but the live Application is unchanged. Why?</summary>

Apollo's Applications are applied by `bootstrap.sh`, not managed by an Argo CD app-of-apps. Re-run `bootstrap.sh`.
</details>

<details>
<summary>Which status tells you the AppProject blocked a destination?</summary>

An `InvalidSpecError` condition naming the project and the disallowed namespace.
</details>

Related: [GitOps and ownership](../learn/delivery/gitops-and-ownership.md) · [Promotion and rollback](../learn/delivery/promotion-and-rollback.md) · [Operate GitHub Actions CI](./github-actions.md) · [Operate Helm](./helm.md)
