---
title: "Stage 5 — Payload Integration: Helm, Kustomize & GitOps"
description: "Replace 55 hand-applied YAML files with a Helm chart and releases, see Kustomize as the patch-based alternative, then let Argo CD keep the cluster equal to Git, and understand what each tool adds over the one before."
sidebar_label: "Stage 5: Payload (Delivery)"
---

# Stage 5: Payload Integration

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage5`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root. Needs `helm` on your PATH.
- Builds on: [Stage 4](./stage-4). The workloads are the same; only the way they are delivered changes. Namespaces: `apollo-airlines-apps`, `apollo-airlines-ui` (Argo CD adds `-dev-`, `-staging-` and `-prod-` pairs).
- Concepts behind this stage: [Rendering and Helm](./learn/delivery/rendering-and-helm) · [Kustomize and overlays](./learn/delivery/kustomize-comparison) · [CI and image delivery](./learn/delivery/ci-and-image-delivery) · [GitOps and ownership](./learn/delivery/gitops-and-ownership) · [CRDs, operators, and finalizers](./learn/delivery/crds-operators-and-finalizers) · [Promotion and rollback](./learn/delivery/promotion-and-rollback)
- Operate it yourself (tasks, break/fix drills): [Helm](./operate/helm.md) · [Kustomize](./operate/kustomize.md) · [GitHub Actions](./operate/github-actions.md) · [Argo CD](./operate/argocd.md)
:::

## Where we left off

- **Stage 4** made every workload reliable: three probes, graceful shutdown, `Guaranteed` resources, priority, spreading and PDBs.
- But look at how it got there: 55 YAML files, applied in order by `apply.sh`. That has three problems:
  - **Copy-paste.** The same probe block, `preStop` hook and resource numbers are written out in six Deployment files. Changing the readiness period means six edits, and missing one is silent.
  - **One environment.** Booking has 2 replicas and image `:latest` because that's what the file says. A cheap dev cluster with 1 replica, or a prod with 3 replicas, pinned images and PDBs, would need a second (and third) copy of every file.
  - **No release history.** `kubectl apply` only knows the current state. `rollout undo` can undo one Deployment, but nothing records "what did we ship last Tuesday, all 55 files of it" or can put it all back.
- And there is a fourth, quieter one: **nothing stops drift.** If someone runs `kubectl scale` or `kubectl edit`, the cluster no longer matches the files, and nobody is told.

Stage 5 does not change Apollo itself. It replaces the way Apollo is delivered, one tool at a time, and each tool exists because the previous one couldn't do something.

## What changes in this stage

| Concern | Stage 4 | Stage 5 | Why it's better |
|---|---|---|---|
| Source of the manifests | 55 hand-written files | **One Helm chart**: templates + `values.yaml` | A setting lives in one place; templates reuse it everywhere |
| Environments | One, hard-coded | **`values-{dev,staging,prod}.yaml`** (Helm) or **`overlays/{dev,staging,prod}`** (Kustomize) | Only the differences are written down: replicas, image tag, PDBs |
| Catching mistakes | Found when the Pod fails | **`values.schema.json`** checked client-side inside `helm` at render time | `replicas: 0` or a misspelt tier is refused before anything reaches `kube-apiserver` |
| Installing | `apply.sh` applies files in order | **`helm upgrade --install … --wait`** + **`helm test`** | One command, waits for readiness, and verifies internal endpoints with a smoke-test Pod |
| History and undo | `rollout undo`, per Deployment | **Helm revisions**: `helm history`, `helm rollback` | Every install or upgrade is recorded; the whole app can go back to a known-good revision |
| Who applies changes | A person running a script | **Argo CD** syncs from Git | Git is the only edit point; drift is detected and (in dev/staging) undone |
| Where images come from | Built locally, loaded into kind | Still local for Helm/Kustomize; **GHCR** images built by CI for Argo CD and prod | The same tested image can be promoted between environments |
| Database password in app env | Written into `DATABASE_URL` | Built from the Secret: `$(POSTGRES_PASSWORD)` | The password lives only in the Secret |

## What's in the folder

| Path | What it is | New or replaces |
|---|---|---|
| `helm/apollo11/Chart.yaml` | Chart name and version (`1.0.0`) | New |
| `helm/apollo11/values.yaml` | Every setting with its default: images, tiers, probes, grace periods, PDBs, Gateway, MetalLB | New: replaces the numbers scattered over Stage 4's files |
| `helm/apollo11/values-{dev,staging,prod}.yaml` | Per-environment overrides | New |
| `helm/apollo11/values.schema.json` | Rules the values must follow | New |
| `helm/apollo11/templates/{config,infra,apps,ui,jobs,pdb,gateway,tests}/` | 20 templates + `_helpers.tpl` (carries Stage 4's PriorityClasses and PDBs, plus `tests/smoke-test.yaml`; Stage 4's `LimitRange`/`ResourceQuota` are not in the chart) | Replaces `stages/stage4/k8s/` |
| `helm/apollo11/bundles/` | Envoy Gateway v1.5.0 and MetalLB v0.14.5 install files | Replaces `k8s/gateway/00-…` and `k8s/metallb/00-…` |
| `overlays/base/generated.yaml` + `kustomization.yaml` | A committed 63-resource plain render of the chart | New: the Kustomize starting point |
| `overlays/{dev,staging,prod}/kustomization.yaml` | Patches on top of the base; `prod/pdb.yaml` adds PDBs | New |
| `argocd/` | Argo CD install, `AppProject`, three `Application`s, platform objects, scripts | New |
| `scripts/apply.sh`, `verify.sh`, `teardown.sh` | `--mode helm` (default) or `--mode kustomize`, `--env dev\|staging\|prod` | Replace Stage 4's scripts |
| `scripts/release-lab.sh`, `compare-lab.sh` | Automated release break/rollback/`helm test` lab and offline Helm-vs-Kustomize render comparison | New hands-on labs |
| `../../learner-work/stage5/` | Author-Before-Bootstrap Helm value + `_helpers.tpl` + `values.schema.json` + Kustomize prod patch lab | Offline authoring practice before bootstrapping |
| `code/` | The Stage 4 services (same probes and shutdown handling) | Carried over |
| `.github/workflows/main.yml` (repo root) | CI: lint, render, build/scan 18 images across Stages 5–7, publish passing artifacts to GHCR | New |

## Walkthrough

### Practice before bootstrapping (`learner-work/stage5/`)

Before installing the full fleet, practice adding a `releaseChannel` value, `_helpers.tpl` template helper, `values.schema.json` enum constraint, and a Kustomize `prod` patch completely offline in [`learner-work/stage5/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage5/README.md):

```bash
cp -R learner-work/stage5/starter learner-work/stage5/work
# Edit chart/values.yaml, chart/templates/_helpers.tpl, chart/templates/booking.yaml,
# chart/values.schema.json, and kustomize/overlays/prod/{booking-patch,kustomization}.yaml
bash learner-work/stage5/check.sh
bash learner-work/stage5/check.sh --solution   # compare against the reference solution
```

### Step 1: See one template replace six copies

In Stage 4, every Deployment had its own copy of the probes and resources. In the chart, booking's template [`templates/apps/booking.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/templates/apps/booking.yaml) reads them from [`values.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values.yaml):

```yaml
# values.yaml (trimmed)
image:
  repository: apollo11
  tag: latest
apps:
  booking:
    tier: flagship                    # picks a row from tiers below
    port: 8082
    replicas: 2
    priorityClassName: apollo-airlines-app-critical
tiers:
  flagship: {cpu: 200m, memory: 256Mi}
probes:
  readiness:
    httpGet: {path: /healthz/ready}
    periodSeconds: 5
    failureThreshold: 3
```

```yaml
# templates/apps/booking.yaml (trimmed)
{{- $appCfg := index .Values.apps "booking" -}}      # booking's block from values
{{- $tier := index .Values.tiers $appCfg.tier -}}    # its resource tier
spec:
  replicas: {{ $appCfg.replicas }}
  template:
    spec:
      containers:
        - image: "{{ .Values.image.repository }}/booking:{{ .Values.image.tag }}"
          {{- with .Values.probes.readiness }}
          readinessProbe:
            httpGet: {path: {{ .httpGet.path }}, port: {{ $appCfg.port }}}
            periodSeconds: {{ .periodSeconds }}
          {{- end }}
          resources:
            requests: {cpu: {{ $tier.cpu }}, memory: {{ $tier.memory }}}
            limits:   {cpu: {{ $tier.cpu }}, memory: {{ $tier.memory }}}
```

- **Helm** is a tool that turns *templates* (YAML with `{{ }}` placeholders) plus *values* (settings) into plain Kubernetes YAML. That step is called **rendering**. The cluster never sees a template, only the rendered result.
- **Why this way:** the probe settings are written once and used by all six apps. The Stage 4 resource tiers became a named table (`default`, `flagship`, `low`, `edge`); each app just names its tier.
- **Compared with Stage 4:** the rendered booking Deployment is the same as Stage 4's file, with one improvement: `DATABASE_URL` is now built as `postgresql://postgres:$(POSTGRES_PASSWORD)@booking-db…`, taking the password from the Secret instead of writing it into the manifest.
- **The cost:** templates are harder to read than plain YAML, and a template bug can affect every app at once. That's why the next step renders before applying.

### Step 2: Render and compare environments, without a cluster

```bash
C=stages/stage5/helm/apollo11
helm show values $C | head -n 30
helm lint $C
helm template apollo11 $C -f $C/values-dev.yaml  --show-only templates/apps/booking.yaml > /tmp/booking-dev.yaml
helm template apollo11 $C -f $C/values-prod.yaml --show-only templates/apps/booking.yaml > /tmp/booking-prod.yaml
diff /tmp/booking-dev.yaml /tmp/booking-prod.yaml

# The schema refuses bad values client-side inside helm before any API call reaches kube-apiserver
helm template apollo11 $C --set apps.booking.replicas=0 >/dev/null
helm template apollo11 $C --set apps.booking.tier=huge  >/dev/null
```

The environment files only hold what differs ([`values-prod.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values-prod.yaml)):

```yaml
# values-prod.yaml (trimmed)
image:
  repository: ghcr.io/darshan-raul/apollo11/stage5   # registry images, not local kind images
  tag: v1.0.0                                 # pinned, not :latest
  pullPolicy: Always
apps:
  booking: {replicas: 3}
pdb:
  enabled: true
  booking: {minAvailable: 2}                  # 3 replicas, at most 1 evicted at a time
```

| | Dev | Staging | Prod |
|---|---|---|---|
| Replicas per app | 1 | 2 | 3 |
| Image | `apollo11/*:latest` (local) | `apollo11/*:latest` | `ghcr.io/darshan-raul/apollo11/stage5/*:v1.0.0` |
| PDBs | Off | Off | On, `minAvailable: 2` |

- **What you see:** the diff shows only replicas, image and pull policy. Names, ports, probes and resources are identical. The two bad `--set` commands fail **client-side inside `helm`** with `values don't meet the specifications of the schema` and name the path, before any request touches `kube-apiserver`.
- **How values combine:** `values.yaml` first, then each `-f` file, then `--set`. Later wins.
- **Why render first:** reading a diff of two renders is the cheapest review there is. It needs no cluster and shows exactly what an environment change will do.
- **Compared with Stage 4:** a dev/prod difference would have meant two copies of every file, and comparing them by eye.

### Step 3: Install Apollo as a Helm release

```bash
bash stages/stage4/scripts/teardown.sh                      # Stage 4 owns the same names
bash stages/stage5/scripts/apply.sh --mode helm --env dev   # add --skip-build to reuse images

helm list -A
helm history apollo11 -n apollo-airlines-apps
helm get manifest apollo11 -n apollo-airlines-apps | head -n 25
kubectl get secret -n apollo-airlines-apps -l owner=helm
kubectl get deploy booking -n apollo-airlines-apps --show-labels | tr ',' '\n' | grep managed-by
```

[`apply.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/scripts/apply.sh) in Helm mode:

1. Builds and loads the six images.
2. Applies the Envoy Gateway and MetalLB bundles, and waits for their CRDs and the MetalLB webhook.
3. Creates both namespaces and the TLS Secret `apollo-edge-tls`.
4. Runs `helm upgrade --install apollo11 … -f values-dev.yaml --wait --wait-for-jobs --timeout 10m`.
5. Waits for MetalLB, Envoy, the StatefulSets, seed Jobs and Deployments.

- **A release** is one installed copy of a chart, with a name (`apollo11`) and a numbered **revision** for each install, upgrade or rollback. Helm stores each revision as a Secret, `sh.helm.release.v1.apollo11.v1`, in the release namespace. That stored record is what makes diff, upgrade and rollback possible later.
- **What you see:** `apollo11 … deployed … revision 1`, and every object labelled `app.kubernetes.io/managed-by=Helm`.
- **Why the bundles go before Helm:** the chart creates a Gateway and an IP pool, which are custom resources. Their types (CRDs) must already exist, or the API server answers "no matches for kind". The script installs them first and tells the chart not to (`--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false`).
- **Why `--wait`:** without it, Helm reports success as soon as the API server accepts the objects, healthy or not. Step 4 shows the difference.
- **Why the TLS Secret isn't in the chart:** it is generated per cluster and kept across reinstalls. If Helm owned it, uninstalling would delete the certificate your browser trusts.
- **Compared with Stage 4:** `apply.sh` applied 55 files and kept no record. Now there is one command, one release and a history.

### Step 4: Upgrade, ship a bad release, roll back, and run `helm test`

```bash
C=stages/stage5/helm/apollo11; NS=apollo-airlines-apps

# A bad upgrade: an image tag that doesn't exist, without --wait
helm upgrade apollo11 $C -n $NS --reuse-values --set image.tag=v999-missing
helm status apollo11 -n $NS | grep -E 'STATUS|REVISION'      # deployed, revision 2
kubectl rollout status deploy/booking -n $NS --timeout=10s || true  # times out while new Pod pulls
kubectl get pods -n $NS | grep -E 'ImagePull|ErrImage'        # new Pods can't start

# Roll back to the last good revision and run the chart's smoke-test hook
helm history apollo11 -n $NS
helm rollback apollo11 1 -n $NS --wait                        # the last revision that worked (1 on a fresh install; read it from history)
helm history apollo11 -n $NS                                  # revision 3: "Rollback to 1"
kubectl rollout status deploy/booking -n $NS
helm test apollo11 -n $NS --logs                              # templates/tests/smoke-test.yaml
```

You can also run the full scripted break/recover/test sequence (`helm upgrade --wait` → `failed` release while old `search` Pod keeps serving → `helm rollback` → `helm test`) via [`release-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/scripts/release-lab.sh):

```bash
bash stages/stage5/scripts/release-lab.sh
```

- **`--reuse-values`:** keeps the values of the current release (dev file and the script's `--set`s) and changes only the tag. Without it, the upgrade would fall back to `values.yaml` defaults.
- **What `helm test` verifies ([`smoke-test.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/templates/tests/smoke-test.yaml)):** launches a hardened `busybox:1.36.1` Pod (`helm.sh/hook: test`, `runAsUser: 65534`, `readOnlyRootFilesystem: true`) inside the cluster to confirm `identity /healthz/ready`, `flight /api/flights`, and `frontend /` respond after install or rollback. (Note: Gateway calls right after `helm rollback` can briefly return `502` for a couple of seconds while Envoy updates its endpoints.)
- **What you see:** Helm says `deployed`, but the new Pods are in `ImagePullBackOff`. The old Pods keep serving: that's the rolling update from [Stage 1](./stage-1) and readiness from [Stage 4](./stage-4) working underneath Helm.
- **`deployed` means applied, not healthy.** Helm reports what the API server accepted. Health is a separate question you answer with `rollout status` and a real request.
- **Rollback goes to a known-good revision.** You pick the revision that worked (1), not the bad one (2). Helm re-applies revision 1's stored manifest as a *new* revision 3. Nothing is deleted from history, so you can always see what happened.
- **What rollback does not undo:** data. A row the bad version wrote to Postgres stays. Helm only knows about Kubernetes objects.
- **The safer way to upgrade:**

| Flag | Waits for readiness? | On failure |
|---|---|---|
| (none) | No | Reports `deployed` anyway |
| `--wait` | Yes, up to `--timeout` | Release marked `failed`; nothing reverted |
| `--rollback-on-failure` (Helm 4; `--atomic` in Helm 3) | Yes | Marked `failed`, then rolled back automatically |

- **Compared with Stage 4:** `rollout undo` reverses one Deployment's template. `helm rollback` reverses the whole app (all Deployments, ConfigMaps, PDBs, routes) to one recorded point.
- **Operating it yourself:** [Operate Helm](./operate/helm.md) covers previewing upgrades as diffs, Helm 4 server-side apply conflicts (a manual `kubectl scale` blocks the next `helm upgrade`), stuck `pending-upgrade` releases, community charts, and challenges with answers.

### Step 5: Kustomize, the same app without templates

Helm solves repetition with templates, but some teams don't want a template language at all. **Kustomize** (built into `kubectl`) starts from plain YAML and applies **patches**: small, named changes like "set booking's replicas to 1".

```yaml
# overlays/dev/kustomization.yaml (trimmed)
resources:
  - ../base                     # the plain manifests
labels:
  - pairs: {environment: dev}   # added to every object
    includeSelectors: false
replicas:
  - name: booking
    count: 1
images:
  - name: apollo11/booking
    newTag: latest
```

```bash
bash stages/stage5/scripts/compare-lab.sh                     # offline: compares dev/prod renders + search=3 parity
bash stages/stage5/scripts/teardown.sh --mode helm          # one installer at a time
kubectl kustomize stages/stage5/overlays/dev  > /tmp/k-dev.yaml
kubectl kustomize stages/stage5/overlays/prod > /tmp/k-prod.yaml
diff /tmp/k-dev.yaml /tmp/k-prod.yaml | grep -E '^[<>] +(replicas|image):|environment:' | sort | uniq -c

bash stages/stage5/scripts/apply.sh --mode kustomize --env dev --skip-build
helm list -A                                                 # empty: no release
kubectl get deploy booking -n apollo-airlines-apps --show-labels | tr ',' '\n' | grep -E 'managed-by|environment'
```

- **Where the base comes from:** [`overlays/base/generated.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/overlays/base/generated.yaml) is a committed 63-resource `helm template` of the chart. CI (`test/generated.py --check`) re-renders with Helm `v4.3.1` and fails if the two differ; if you edit the chart, run `python3 test/generated.py` to regenerate it.
- **Why `apply.sh --mode kustomize` wraps `kubectl apply -k`:** Running bare `kubectl apply -k stages/stage5/overlays/dev` on a clean cluster fails on missing Gateway/MetalLB CRDs and TLS secrets—`apply.sh` pre-installs the Envoy Gateway/MetalLB bundles, creates both namespaces, and generates `apollo-edge-tls` before applying the rendered overlay.
- **Patch & path debugging:** `no such file or directory` means a wrong relative path; `is not in or below` means a single file outside the overlay (reference the base directory instead; `--load-restrictor LoadRestrictionsNone` is for one-off tooling like `compare-lab.sh`). Patches run **before** `namePrefix`/`namespace`, so target base names; a `target:` patch that matches nothing is skipped silently, so render and check the field. More in [Operate Kustomize](./operate/kustomize.md#task-6-break-it-and-read-the-error).
- **Offline parity check (`compare-lab.sh`):** [`compare-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/scripts/compare-lab.sh) renders `dev` and `prod` with both `helm template` and `kubectl kustomize` without a cluster, then scales `search` to `3` replicas in both tools to prove identical output.
- **What you see:** dev and prod differ only in replicas, images and the `environment` label; prod also adds `prod/pdb.yaml`. After apply, `helm list` is empty and the Deployment carries `managed-by=kustomize` and `environment=dev`.
- **What Kustomize gives up:** there is no release record and no `rollback` command. The history is Git: to undo, you revert the commit and apply again. `apply -k` also never deletes: an object removed from an overlay stays in the cluster until you delete it or apply with `--prune` ([how](./operate/kustomize.md#task-5-roll-back-without-leaving-orphans)).
- **Why it's still here:** for differences between environments inside one repo, patches on real YAML are easier to review than templates. Helm suits a package that others install with their own values.
- **Operating it yourself:** [Operate Kustomize](./operate/kustomize.md) (errors, pruning, overlay challenges).

| | Helm | Kustomize |
|---|---|---|
| Input | Templates + values | Plain YAML + patches |
| Logic (if, loops) | Yes | No |
| Release record and rollback | Yes | No (Git history is the record) |
| Comes with | `helm` CLI | `kubectl` |

- **Why one installer at a time:** Helm and Kustomize would both claim the same objects. Whoever applies last wins, and the other tool's view becomes wrong. That's why teardown comes before switching.

### Step 6: Argo CD, Git applies the change

Helm and Kustomize both still need **someone to run a command**. Neither notices if the cluster changes afterwards. **GitOps** turns this around: the desired state lives in Git, and a controller inside the cluster keeps making the cluster match it. **Argo CD** is that controller.

Choose the source before bootstrap. The checked-in Applications use upstream
`HEAD` for dev/staging and `main` for prod. Those are remote revisions: checking
out the course pin on your laptop does **not** pin what Argo fetches.

For a reproducible **self-heal demonstration** using the local `apollo11/*` images
built below (without pulling remote GHCR images), pass
`--revision 18c887e6c2dde6f86cccc521686c636d0e3c3f34 --image-repository apollo11 --sync`
to `bootstrap.sh`. Those flags rewrite `spec.source.targetRevision` and the Helm
`image.repository` parameter across `dev`, `staging`, and `prod` at apply time
(`values.yaml` already defaults `image.pullPolicy` to `IfNotPresent` for `dev` and
`staging`). If you prefer editing YAML by hand instead, update
`stages/stage5/argocd/applications/{dev,staging,prod}.yaml` with that pinned
commit, set `image.repository` to `apollo11`, keep `image.tag: latest`, and
(optionally) add `image.pullPolicy: IfNotPresent`.

For **delivery from your own Git changes**, use a fork instead. Point
`targetRevision` at the branch you intend to push in that fork and add
`--repo-url https://github.com/<you>/Apollo11.git` to bootstrap; it updates both
the Applications and the AppProject's allowed repository. Your laptop's unpushed
edits are not visible to Argo. The [promotion procedure](./learn/delivery/promotion-and-rollback#promotion-in-apollo)
explains explicit image-reference changes and publication requirements.

```bash
bash stages/stage5/argocd/scripts/validate.sh              # offline boundary + render check
bash stages/stage5/scripts/teardown.sh --mode kustomize --env dev
bash stages/stage5/scripts/build-images.sh                  # local images for self-heal route
bash stages/stage5/argocd/install.sh --offline                # vendored Argo CD v3.5.1

# Bootstrap Applications pinned to this commit + local apollo11/* images (avoids remote GHCR pulls)
bash stages/stage5/argocd/scripts/bootstrap.sh \
  --revision 18c887e6c2dde6f86cccc521686c636d0e3c3f34 \
  --image-repository apollo11 --sync
# Or for a fork / GHCR defaults:
# bash stages/stage5/argocd/scripts/bootstrap.sh --repo-url https://github.com/<you>/Apollo11.git --revision main --sync

kubectl get application -n argocd \
  -o custom-columns=NAME:.metadata.name,AUTO:.spec.syncPolicy.automated,SYNC:.status.sync.status,HEALTH:.status.health.status

# Access Argo CD UI + CLI over port-forward
kubectl port-forward svc/argocd-server -n argocd 8080:443 &
ARGOCD_PASS=$(kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d)
sleep 2
argocd login localhost:8080 --username admin --password "$ARGOCD_PASS" --insecure --grpc-web

argocd app list --grpc-web                     # dev/staging Synced; prod OutOfSync + Missing (never synced)
argocd app diff apollo11-prod --grpc-web    # prod is manual: review only; see the prod bullet below before syncing
```

**Guided observation: prod is `Synced` but `Degraded`.** `bootstrap.sh --sync` refreshes only dev and staging, so prod starts `OutOfSync` + `Missing` until you sync it. After the sync, prod shows `Synced` together with `Degraded` (or a long `Progressing`), and its Pods do not start:

- **Why:** `values-prod.yaml` sets `image.tag: v1.0.0` and `pullPolicy: Always`. On the self-heal route that renders `apollo11/booking:v1.0.0`, which was never built locally. On the GHCR route, `v1.0.0` has not been published yet (see [Image gate](#image-gate-and-runtime-versions)). `kubectl describe pod -n apollo-airlines-prod-apps -l app=booking` shows the failed pull.
- **What it teaches:** Sync compares live objects with Git, and they match. Health checks whether those objects work, and they do not. Argo applied Git faithfully; Git asks for an image that does not exist.
- **How prod would be fixed:** promote a tag that exists by changing `image.tag` in Git and syncing again ([Promotion and rollback](./learn/delivery/promotion-and-rollback#promotion-in-apollo)). At the pinned commit `18c887e`, `image.tag` is passed via an Argo CD Helm parameter (which overrides `values-prod.yaml`), so in Git you update the Application parameter (or remove that parameter post-pin so `values-prod.yaml` controls it). On the pinned local route, Git cannot change. [Operate Argo CD, Task 6](./operate/argocd.md#task-6-sync-the-manual-prod-app) shows a reversible live override (`argocd app set -p image.tag=latest -p image.pullPolicy=IfNotPresent`) and how to undo it. Running all three environments at once is also the heaviest setup in this stage, so leaving prod `Degraded` and tearing down is fine.

:::caution[Unverified]
The exact prod health shown (`Degraded` vs a long `Progressing`) depends on how long the Deployments have been failing; this observation was written from the source (`values-prod.yaml`, `bootstrap.sh`), not captured from a live run.
:::

One `Application` per environment. The checked-in defaults below come from
[`argocd/applications/dev.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/applications/dev.yaml);
your self-heal settings above replace its revision and image repository:

```yaml
# applications/dev.yaml (trimmed)
kind: Application
spec:
  project: apollo-airlines                 # the AppProject: allowed repo and namespaces
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: HEAD
    path: stages/stage5/helm/apollo11      # the same chart as Step 3
    helm:
      valueFiles: [values-dev.yaml]
      parameters:
        - {name: namespaces.apps, value: apollo-airlines-dev-apps}
        - {name: image.repository, value: ghcr.io/darshan-raul/apollo11/stage5}
  syncPolicy:
    automated:
      prune: true                          # delete objects removed from Git
      selfHeal: true                       # undo changes made outside Git
```

Now change the cluster by hand and watch:

```bash
kubectl scale deploy/booking -n apollo-airlines-dev-apps --replicas=5
# Or watch live in a separate terminal: kubectl get application apollo11-dev -n argocd -w
kubectl wait --for=jsonpath='{.spec.replicas}'=1 deploy/booking -n apollo-airlines-dev-apps --timeout=180s
kubectl get application apollo11-dev -n argocd -o jsonpath='{.status.sync.status}{"\n"}'   # Synced
kubectl get deploy booking -n apollo-airlines-dev-apps -o jsonpath='{.spec.replicas}{"\n"}'   # 1
```

- **What bootstrap sets up:** a shared platform (one GatewayClass, the MetalLB pool, PriorityClasses), six namespaces, the `apollo-airlines` **AppProject** (which repo and namespaces Argo may use; cluster-scoped objects denied), and three Applications: `apollo11-dev`, `-staging`, `-prod`.
- **What happens on drift:** Argo compares the rendered chart with the live objects. Your `kubectl scale` makes the app `OutOfSync`; self-heal sets replicas back to what `values-dev.yaml` says, usually within seconds, because the controller watches live objects (`verify.sh` allows 90 s). The 3-minute interval is how often Argo polls **Git** for new commits, not how fast it notices drift. Delete a Service and it comes back the same way.
- **Where to make a lasting change:** in the remote Git source Argo follows. The pinned self-heal route deliberately stays fixed. On the fork route, push a chart change to the tracked branch; changes to the Application objects themselves also require rerunning bootstrap.
- **Prod is different on purpose:** `apollo11-prod` has no `automated` block. Argo shows the diff, and a person decides when to sync. It also ignores `/spec/replicas` on Deployments, so an on-call engineer's manual scale does not show up as drift. `ignoreDifferences` only hides the field from the diff; at the course pin, the next prod sync that updates a Deployment writes Git's replica count back. Apollo11 added `RespectIgnoreDifferences=true` to prod after the pin to keep the field out of the apply as well (unverified live; see [GitOps and ownership](./learn/delivery/gitops-and-ownership#why-prod-is-configured-differently)).
- **Don't sync prod unchanged on kind:** prod renders `image.tag=v1.0.0` with `pullPolicy: Always`, and no `v1.0.0` image exists yet (see [Image gate](#image-gate-and-runtime-versions)). A plain `argocd app sync apollo11-prod` ends `Synced` + `Degraded` with `ImagePullBackOff`. [Operate Argo CD, Task 6](./operate/argocd.md#task-6-sync-the-manual-prod-app) shows the safe local sync.
- **Which file controls what:** each Application passes `image.repository`, `image.tag`, the namespaces and the platform toggles as Helm **parameters**, and Argo CD gives parameters precedence over `valueFiles`. Replicas, probes and tiers come from `values-<env>.yaml`. The image comes from the Application, so editing `image.tag` in a values file changes nothing under Argo (`argocd app get <app> --show-params --grpc-web` shows the active parameters).
- **In a UI:** [k9s](./flight-deck/k9s) shows Argo CD Applications as a CRD view (`:applications`, or `:app` if aliased); [Headlamp](./flight-deck/headlamp) lists them under Custom Resources. Neither replaces the Argo CD UI for sync status.
- **Argo is not a Helm release:** `helm list -A` shows nothing. Argo renders the chart itself and applies the result, so Argo's sync history replaces `helm history`.
- **Images and Git are separate inputs:** defaults request GHCR images; the self-heal route uses preloaded `apollo11/*:latest`. Publishing new bytes behind `latest` does not trigger a rollout. Change the `image.tag` parameter in `argocd/applications/<env>.yaml` and re-run `bootstrap.sh` before expecting a new Deployment: `bootstrap.sh` applies the Applications with `kubectl`, so Argo does not pick up edits to them from Git by itself ([CI and image delivery](./learn/delivery/ci-and-image-delivery)).
- **Operating it yourself:** [Operate Argo CD](./operate/argocd.md) (UI, refresh, rollback, authoring, troubleshooting, challenges) and [Operate GitHub Actions](./operate/github-actions.md) (reading the workflow, failed runs, fork → GHCR → kind).
- **Compared with Step 3:** with Helm, the cluster changed when you ran `helm upgrade`. With Argo CD, it changes when Git changes, and changes from anywhere else are reported or undone.

## Image gate and runtime versions

CI ([`.github/workflows/main.yml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/.github/workflows/main.yml)) builds Stages 5–7 independently, scans all 18 images with **Trivy `v0.75.0`** (`CRITICAL,HIGH`, `ignore-unfixed: true`, `exit-code: 1`), and uploads scanned tarballs so the `publish` job pushes the exact scanned bytes to GHCR. Hosted CI run `40009537140` (2026-10-24) passed all 37 jobs and published all 18 Stage 5–7 images (`ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>`) under `sha-<commit>` and `latest` (only the `v1.0.0` release tag referenced by `values-prod.yaml` has not yet been created). Run the local validation suite before pushing:

```bash
bash test/ci.sh
```

CI pins **Helm `v4.3.1`**, **`kubectl` `v1.37.1`**, and **Go `1.27.3`**. Helm `v4.3.1` is required locally when regenerating `overlays/base/generated.yaml` with `python3 test/generated.py`, because `test/generated.py --check` byte-compares the rendered YAML and Helm 3 emits different whitespace. See [CI and image delivery](./learn/delivery/ci-and-image-delivery) for the full pipeline breakdown.

Stages 5–7 run on Go 1.27.3 builders (modules declare Go 1.26.0), Alpine
3.24.2 runtimes, nginx 1.30.6, Node 22.23.4 and Python 3.12.15 base versions,
with numeric non-root container defaults (**`USER 10001:10001`** on backends
and **`USER 101:101`** on `frontend`; Pod-spec `securityContext` enforcement arrives in [Stage 8](./stage-8)).
Stages 6–7 give Identity a dedicated Guaranteed `python` tier (200m CPU / 256Mi memory) after
live booking/trace checks exposed timeouts at the old 128Mi limit. Teaching
Secrets and mutable dev/staging tags remain open hardening work.

## When something looks wrong

| You see | Likely cause | First command |
|---|---|---|
| `values don't meet the specifications of the schema` | A value breaks `values.schema.json` | Read the path in the message; `helm template … --debug` |
| `no matches for kind "Gateway"` / `"IPAddressPool"` | CRDs not installed before the chart | Rerun `apply.sh`; `kubectl get crd \| grep -E 'gateway\|metallb'` |
| Helm says `deployed`, Pods in `ImagePullBackOff` | Bad image tag; Helm didn't wait | `helm history apollo11 -n apollo-airlines-apps`, then `helm rollback` to the last good revision |
| `another operation (install/upgrade/rollback) is in progress` | An earlier Helm command was killed; the latest revision is stuck `pending-*` | `helm history`; check the target with `helm get values --revision N`, then `helm rollback apollo11 N` to the revision still marked `deployed`. If the only revision is `pending-install`: `helm uninstall` and reinstall ([Operate Helm, Task 5](./operate/helm.md#task-5-recover-a-release-stuck-in-pending-upgrade)) |
| `invalid ownership metadata` or objects that change back | Two installers (Helm, Kustomize, Argo) own the same objects | `kubectl get deploy booking -n <ns> --show-labels`; tear one down |
| `UPGRADE FAILED: conflict occurred while applying object ... conflict with "kubectl" ...` | Helm 4 server-side apply: a manual `kubectl scale`/`patch` now owns a field the chart sets | Undo the manual change, or rerun the upgrade with `--force-conflicts` |
| `accumulating resources … no such file or directory` | Wrong relative path in `resources:` | Fix the path relative to the overlay directory (`--load-restrictor` does not help here) |
| `overlays/base/generated.yaml is stale` | Chart edited without regenerating base YAML | `python3 test/generated.py` (requires Helm `v4.3.1`) |
| Argo app `OutOfSync` and never fixes itself | Prod (manual sync) or `selfHeal` off | `argocd app diff apollo11-prod --grpc-web` then `argocd app sync apollo11-prod --grpc-web` |
| Argo app shows `ComparisonError` / `InvalidSpecError` | Bad `repoURL`/`targetRevision`, `AppProject` denial, or Helm render error | `argocd app get <app> --hard-refresh --grpc-web`; `kubectl logs -n argocd -l app.kubernetes.io/name=argocd-repo-server --tail=50` |
| Argo `Application` stuck in `Terminating` | `resources-finalizer.argocd.argoproj.io` waiting on missing controller/AppProject | `kubectl patch app <app> -n argocd --type merge -p '{"metadata":{"finalizers":[]}}'` (or `argocd/scripts/teardown.sh --full`) |
| Argo app `Synced` but `Degraded` | Git applied correctly; the app itself is failing | `kubectl get pods -n apollo-airlines-dev-apps`; check events |
| Edited `image.tag` in `values-<env>.yaml`, Argo shows no change | The Application's `image.tag` parameter overrides value files | Change the parameter in `argocd/applications/<env>.yaml`, re-run `bootstrap.sh` |
| `rollback cannot be initiated when auto-sync is enabled` | `argocd app rollback` on dev/staging | `git revert` the bad commit, or pause automation first ([Operate Argo CD](./operate/argocd.md#task-4-roll-back)) |
| `ImagePullBackOff` only under Argo | GHCR image unavailable, or image repository/tag differs from preloaded names | Inspect the Pod image and events; use the explicit local-image settings in Step 6, then rerun bootstrap |
| `apollo11-prod` `Synced` + `Degraded` right after its first sync | `values-prod.yaml` asks for `v1.0.0`, which is not built locally or published | `kubectl describe pod -n apollo-airlines-prod-apps -l app=booking`; see the Step 6 guided observation |
| A values-file change in Git renders no Argo diff | A Helm `parameters` entry on the Application overrides it, or the app has not refreshed | `argocd app get <app> --show-params --refresh --grpc-web` |
| `argocd app rollback` refused on dev/staging | Rollback is refused while automated sync is on | `argocd app set <app> --sync-policy none --grpc-web`, roll back, then `git revert` |

The [troubleshooting page](./troubleshooting) has more.

## What this stage does not solve yet

| Limitation you can see now | Why it hurts | Fixed in |
|---|---|---|
| "Healthy" only means Pods are ready | No latency, error rate or traces; a slow release looks fine | [Stage 6](./stage-6): metrics, logs, traces |
| Replica counts are fixed per environment | Traffic peaks get the same number of Pods; no caching | [Stage 7](./stage-7): Redis cache, HPA, VPA |
| `secret.jwtSecret` and the DB password sit in `values.yaml` in Git | Anyone who can read the repo has them; Argo just applies them | [Stage 8](./stage-8) (planned): Vault, RBAC, policy |
| "Environments" are namespaces on one kind cluster | Dev can starve prod; a cluster failure takes all three | [Stage 9](./stage-9) (planned): EKS |
| A release goes to all users at once | A bad version reaches everyone before you notice | [Stage 10](./stage-10) (planned): progressive delivery |

## The journey so far

| Concern | Launchpad | Ignition | Stage 1 | Stage 2 | Stage 3 | Stage 4 | **Stage 5** |
|---|---|---|---|---|---|---|---|
| Runs on | One Docker host | Three-node kind cluster | Same cluster | Same cluster | Same cluster | Same cluster | Same cluster |
| Unit of deployment | Compose service | Bare Pod | Deployment | Deployment | Deployment + StatefulSet | Same | **Helm release** (or overlay, or Argo Application) |
| Recovery | `restart:` on one host | None | ReplicaSet replaces Pods | Same | + StatefulSet keeps name and volume | + liveness restarts; PDBs | Same, **+ Argo self-heal undoes drift** |
| Service discovery | Docker DNS | Pod IP only | Service + cluster DNS | Same, across two namespaces | + headless Services | Same | Same |
| Entry point | `ports:` | `kubectl port-forward` | `ClusterIP` + `port-forward` | Envoy Gateway on MetalLB, TLS | Same | Same | Same, **installed by the chart** |
| Config / secrets | `environment:` | Inline in `pod.yaml` | ConfigMap / Secret | Same | Same | Same | **Rendered from values** |
| Data | Named volume | — | `emptyDir` | `emptyDir` | PVC per database | Same | Same |
| Health checks | Compose `healthcheck:` | None | `/healthz` + `/readyz` | Same | Same | Startup, liveness, readiness | Same, **set once in values** |
| Resources | Not set | Not set | Not set | Not set | Not set | `requests == limits` | Same, **as named tiers** |
| Environments | One | One | One | One | One | One | **dev, staging, prod** |
| Undo a bad change | Rebuild | — | `rollout undo` | Same | Same | Same | **`helm rollback` / Git revert** |
| How it's deployed | `docker compose up` | `kubectl apply -f pod.yaml` | `apply.sh` | `apply.sh --substage N` | `apply.sh` | `apply.sh` | **`helm upgrade --install`, `kubectl kustomize`, Argo CD sync** |

## Clean up

Verify the active delivery mode before tearing down (Helm/dev passed `174/174`, Kustomize/dev passed `163/163`, and Argo CD passed `74/74` prior to the image changes). Use the teardown line for the installer you used last:

```bash
bash stages/stage5/scripts/verify.sh --mode helm --env dev              # or --mode kustomize
bash stages/stage5/argocd/scripts/verify.sh                             # Argo CD mode
bash stages/stage5/scripts/teardown.sh --mode helm --purge                # Helm (or direct: helm uninstall apollo11 -n apollo-airlines-apps --wait)
bash stages/stage5/scripts/teardown.sh --mode kustomize --env dev --purge # Kustomize (or direct: kubectl delete -k stages/stage5/overlays/dev)
bash stages/stage5/argocd/scripts/teardown.sh --purge                     # Argo CD (apps, project, namespaces, argocd, CRDs, PriorityClasses)
kubectl get ns | grep -E 'apollo|argocd' || echo "clean"
```

- `--purge` also deletes both namespaces (and their PVCs), Envoy Gateway and MetalLB, plus cluster-scoped CRDs and unlabelled `PriorityClass` objects. Use `--purge` (not `--full`) before moving on—`--full` leaves the `apollo-airlines-app-*` `PriorityClass`es behind, which collides with Stage 6's Helm install. The kind cluster stays for Stage 6.

## You should now be able to explain

- What Helm does with templates and values, and why rendering before applying is the cheapest review.
- How dev, staging and prod differ, and where each difference is written down.
- What a Helm release and revision are, where Helm stores them, and why `deployed` doesn't mean healthy.
- Why a rollback goes to a known-good revision, creates a new revision, and leaves data alone.
- What Kustomize does instead of templates, and what it gives up.
- Why two installers must not own the same objects.
- How Argo CD undoes a `kubectl scale`, why prod waits for a person, and where a lasting change has to be made.

**Next:** [Stage 6: Mission Operations briefing](./missions/mission-operations) adds metrics, logs and traces, so "healthy" can mean more than "ready".
