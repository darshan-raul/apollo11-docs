---
title: "Promotion and rollback"
description: "How to promote the exact tested container artifact from dev through staging to prod, choose the right rollback layer (Deployment, Helm, Argo CD, Git), respect what rollback cannot undo, and run Apollo's release-lab.sh."
---

# Promotion and rollback

*Stage 5 · Payload Integration*

:::info[What you will learn]
- How artifact promotion moves one immutable image (`sha-<commit>` or digest) across environments while varying replicas, `PodDisruptionBudget`s, and sync policies.
- How Apollo's [`values-dev.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values-dev.yaml), [`values-prod.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values-prod.yaml), [`staging.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/applications/staging.yaml), and [`prod.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/applications/prod.yaml) separate artifact identity from environment config—and how hosted CI publication (`40009537140`) relates to the untagged `:v1.0.0` release.
- Which rollback mechanism (`kubectl rollout undo`, `helm rollback`, `argocd app rollback`, `git revert`) matches each controller layer, and why `kubectl explain deployment.spec.revisionHistoryLimit` governs ReplicaSet retention.
- What Kubernetes rollbacks cannot undo (PostgreSQL rows, `/docker-entrypoint-initdb.d/` schemas, sent notifications) and how to exercise [`stages/stage5/scripts/release-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/scripts/release-lab.sh) plus Argo CD self-heal conflict behavior.
:::

## Promoting immutable artifacts vs. changing environment config

Once a `booking` build passes integration checks in `dev`, two operational requirements follow immediately:

1. **Zero rebuild between environments:** Rebuilding a container image for `staging` or `prod` can pull newer Alpine packages or dependencies, invalidating everything tested in `dev`. Promotion updates the *target environment's configuration* to point at the **exact same image** (by `sha-<commit>` tag or `@sha256:...` digest) while changing only environment-specific parameters.
2. **Scoped reversal under failure:** When a bad release serves live traffic for 15 minutes, rolling back the Kubernetes Deployment restores the prior Pod template, **not** database rows written or emails dispatched during those 15 minutes. And if Argo CD owns the namespace with `selfHeal: true`, running `kubectl rollout undo` at the Deployment layer gets overwritten seconds later.

| Kept identical across environments | Changed per environment |
|---|---|
| Container image bytes (`sha-<commit>` tag or `@sha256:...` digest) | `replicas` (`1` → `2` → `3`), resource tiers, `PodDisruptionBudget` |
| Application binary and baked `VITE_*` bundle contract | Hostnames/TLS Secrets, `imagePullPolicy`, Argo `syncPolicy` & `revisionHistoryLimit` |

## Comparing Apollo's environment manifests and promotion workflow

### Promotion in Apollo

Apollo separates **what** runs from **how much and how safely** it runs across two layers: Helm values (`values-dev.yaml` vs. `values-prod.yaml`) and Argo CD `Application` overrides (`staging.yaml` vs. `prod.yaml`).

```yaml
# stages/stage5/helm/apollo11/values-dev.yaml (lines 5-26, trimmed)
image:
  tag: latest                    # inherits repository: apollo11, pullPolicy: IfNotPresent

apps:
  identity: { replicas: 1 }
  flight:   { replicas: 1 }
  booking:  { replicas: 1 }
  search:   { replicas: 1 }
  notification: { replicas: 1 }
frontend:   { replicas: 1 }

pdb:
  enabled: false
```

```yaml
# stages/stage5/helm/apollo11/values-prod.yaml (lines 6-34, trimmed)
image:
  repository: ghcr.io/darshan-raul/apollo11/stage5
  tag: v1.0.0
  pullPolicy: Always

apps:
  identity: { replicas: 3 }
  flight:   { replicas: 3 }
  booking:  { replicas: 3 }
  search:   { replicas: 3 }
  notification: { replicas: 3 }
frontend:   { replicas: 3 }

pdb:
  enabled: true
  booking:  { minAvailable: 2 }
  frontend: { minAvailable: 2 }
```

In the Argo CD GitOps track, [`stages/stage5/argocd/applications/staging.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/applications/staging.yaml) and [`stages/stage5/argocd/applications/prod.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/argocd/applications/prod.yaml) diverge on revision tracking, `image.tag`, sync automation, `/spec/replicas` ownership, and sync history depth:

```yaml
# stages/stage5/argocd/applications/staging.yaml (lines 22-81, trimmed)
spec:
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: HEAD
    path: stages/stage5/helm/apollo11
    helm:
      valueFiles:
        - values-staging.yaml
      parameters:
        - name: image.repository
          value: ghcr.io/darshan-raul/apollo11/stage5
        - name: image.tag
          value: latest
        - name: pdb.enabled
          value: "false"
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
      allowEmpty: false
  revisionHistoryLimit: 10
```

```yaml
# stages/stage5/argocd/applications/prod.yaml (lines 26-96, trimmed)
spec:
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: main          # pin to release tag once v1.0.0 exists
    path: stages/stage5/helm/apollo11
    helm:
      valueFiles:
        - values-prod.yaml
      parameters:
        - name: image.repository
          value: ghcr.io/darshan-raul/apollo11/stage5
        - name: image.tag
          value: v1.0.0
        - name: pdb.enabled
          value: "true"
  syncPolicy:                     # NO automated block: manual diff + sync gate
    syncOptions:
      - ServerSideApply=true
      - ApplyOutOfSyncOnly=true
  ignoreDifferences:
    - group: 'apps'
      kind: Deployment
      jsonPointers:
        - /spec/replicas          # lets SREs scale during incidents without diff noise
  revisionHistoryLimit: 50
```

:::note[Hosted GHCR status vs. `:v1.0.0` and manual fork promotion]
- **Published GHCR artifacts:** Hosted GitHub Actions run **`40009537140`** (2026-10-24) passed **37/37 jobs** and published all 18 Stage 5–7 packages under `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>` with `sha-<commit>` (`sha-6bc371b`) and `latest` tags.
- **Unpushed `:v1.0.0` Git tag:** No `v1.0.0` Git tag has been pushed yet, so `values-prod.yaml` / `prod.yaml`'s default `tag: v1.0.0` requires either pushing a `v1.0.0` release tag or explicitly setting `image.tag` to a published `sha-<commit>` (or `latest`).
- **Manual fork promotion procedure:** Stage 5's `release-lab.sh` (8/8 checks) and Argo CD `verify.sh` (74/74 checks) are automated, whereas promoting a `sha-<commit>` tag end-to-end across `dev → staging → prod` on a personal fork remains a manual workflow using the steps below.
:::

#### Step-by-step fork promotion (`dev → staging → prod`)

Because you cannot push commits to `darshan-raul/Apollo11.git`, run Git-driven promotion on your own fork:

1. **Publish from your fork:** Enable GitHub Actions, update `env.IMAGE_PREFIX` in `.github/workflows/main.yml` to `<owner>/apollo11`, push to `main`, and wait for `lint`, `build` (Trivy `v0.75.0`), and `publish` to turn green. Make the six Stage 5 GHCR packages public (or attach image pull secrets) and record the emitted `sha-<commit>` tag and digest.
2. **Promote to `dev`:** In `stages/stage5/argocd/applications/dev.yaml`, change `image.tag` from `latest` to `sha-<commit>` and `image.repository` to `ghcr.io/<owner>/apollo11/stage5`. Commit and push to your fork. *(A distinct tag mutates the Pod template; pushing new bytes behind `:latest` alone does not trigger a Kubernetes rollout.)*
3. **Bootstrap `Application` CRs:** Re-apply the Applications with `bash stages/stage5/argocd/scripts/bootstrap.sh --repo-url https://github.com/<you>/Apollo11.git`. `bootstrap.sh` is required whenever `argocd/applications/*.yaml` changes because Argo CD watches `spec.source.path` (`stages/stage5/helm/apollo11`), not the `Application` manifests themselves.
4. **Verify `dev` → promote to `staging`:** Once `apollo11-dev` reports `Synced` / `Healthy` and a test booking passes, set the **exact same `sha-<commit>`** in `staging.yaml`, push, and rerun `bootstrap.sh --repo-url ...`.
5. **Gate `prod` manually:** Update `prod.yaml` with the tested `sha-<commit>`, push, and rerun `bootstrap.sh`. Because `apollo11-prod` omits `syncPolicy.automated`, it moves to `OutOfSync` without touching production Pods.
6. **Review diff, sync, and verify matching `imageID` digests:**

```bash
argocd app diff apollo11-prod
argocd app sync apollo11-prod
for ns in apollo-airlines-staging-apps apollo-airlines-prod-apps; do
  kubectl -n "$ns" get pods -l app=booking \
    -o custom-columns='POD:.metadata.name,REQUESTED:.spec.containers[0].image,RUNNING:.status.containerStatuses[0].imageID'
done
```

Matching `RUNNING` digests (`@sha256:...`) between `staging` and `prod`—not merely matching mutable tag strings—proves both environments run identical container bytes. See [CI and image delivery](./ci-and-image-delivery) for how `kubelet` records `imageID`.

## Choosing the right rollback layer (and what rollback cannot undo)

When reverting a bad deployment, always act at the **controller layer that owns the environment**. Acting below the active owner causes the higher controller to overwrite your rollback.

| Tool | What it modifies | Correct environment | What happens under Argo `selfHeal: true` |
|---|---|---|---|
| `kubectl rollout undo deploy/booking` | Switches `Deployment` to an earlier `ReplicaSet` stored in `etcd` (see [Rollouts and rollback](../workloads/rollouts-and-rollback)) | Imperative / Stage 1–4 manifests | **Reverted.** Argo sees `OutOfSync` against Git and restores the bad template within seconds. |
| `helm rollback apollo11 <rev>` | Creates a new release revision (`N+1`) from an earlier `sh.helm.release.v1.*` Secret | Stage 5 Helm mode (`apply.sh --mode helm`) | Not applicable: Argo CD renders charts via `repo-server` and creates zero Helm Secrets. |
| `argocd app rollback apollo11-prod <id>` | Re-applies an earlier entry from Argo's `revisionHistoryLimit` | Emergency rollback on **manual-sync** `apollo11-prod` | **Refused** on `dev`/`staging`: Argo blocks history rollback while `syncPolicy.automated` is enabled. |
| `git revert <commit>` | Adds a forward commit restoring the prior Git state | Any GitOps environment (`dev`, `staging`, `prod`) | **Works cleanly:** the revert becomes the new desired state (rerun `bootstrap.sh` if `applications/*.yaml` changed). |

How `Deployment` keeps old `ReplicaSet`s for `kubectl rollout undo` is governed by `revisionHistoryLimit` (distinct from Argo CD's `Application.spec.revisionHistoryLimit`):

```bash
kubectl explain deployment.spec.revisionHistoryLimit
```

```text
GROUP:      apps
KIND:       Deployment
VERSION:    v1

FIELD: revisionHistoryLimit <integer>

DESCRIPTION:
    The number of old ReplicaSets to retain to allow rollback. This is a pointer
    to distinguish between explicit zero and not specified. Defaults to 10.
```

Setting `revisionHistoryLimit: 0` on a `Deployment` deletes prior `ReplicaSet`s immediately, making `kubectl rollout undo` fail even without Argo CD. Meanwhile, `apollo11-prod` sets `Application.spec.revisionHistoryLimit: 50` (vs. `10` in `dev`/`staging`) so on-call engineers retain deeper emergency sync history.

### Roll back or roll forward?

| Roll back immediately when | Roll forward (ship a fix) when |
|---|---|
| User impact is active and the prior version is known-good | A non-backward-compatible schema change prevents the old code from booting |
| Root cause is unclear after initial triage (e.g., a 10-minute decision budget) | The fix is trivial, verified, and faster/safer than a double rollout |

### What rollback does NOT undo

| Layer | Restored by rollback | **NOT** undone by rollback |
|---|---|---|
| **Kubernetes Workload** | `Deployment` Pod template (`image`, `env`, probes, resource limits) and replica count | Existing rows inserted, updated, or deleted in `booking-db` / `flight-db` / `identity-db` |
| **Traffic Routing** | `Service` `EndpointSlice` targets move back to the previous `ReplicaSet`'s Ready Pods | Emails/events already emitted via `notification` (`POST /api/notify`) or external API calls |
| **Helm / Argo History** | Creates a new Helm revision (`Rollback to N`) or Argo `OutOfSync` state (`prod` emergency) | Database schema alterations (`ALTER TABLE`, dropped columns) executed by the bad release |
| **Init SQL** | Reverts `values.yaml` / ConfigMap text | **Existing Postgres PVCs:** `/docker-entrypoint-initdb.d/` runs only when `PGDATA` is empty on initial boot |

<ComparisonView
  title="What Rollback Undoes vs. What Persists After a Faulty Release"
  subtitle="Reverting a Deployment or Helm revision restores stateless Pod templates cleanly, while external state mutated by v1.1.0 remains."
  left={{
    title: "Restored by Helm / Git Rollback",
    badge: "Traffic recovers",
    tone: "workload",
    summary: "Control-plane manifests and running Pods revert cleanly to v1.0.0.",
    points: [
      {label: "Pod template", value: "v1.0.0 container image, args, and ConfigMaps restored"},
      {label: "Workloads", value: "Deployment rolls new Ready v1.0.0 Pods back into Service endpoints"},
      {label: "Application availability", value: "API HTTP errors stop once v1.1.0 Pods terminate"},
    ],
    verdict: "Stateless Kubernetes configuration and compute rollback deterministically.",
  }}
  right={{
    title: "Persists After v1.1.0 Runs for 15 Minutes",
    badge: "Manual reconciliation needed",
    tone: "danger",
    summary: "Side effects emitted while broken v1.1.0 served live requests outlive the Pod template rollback.",
    points: [
      {label: "booking-db rows", value: "Bad / malformed rows committed during the 15-minute window stay in Postgres"},
      {label: "Emitted events", value: "Published notification emails, webhooks, or queue messages cannot be unsent"},
      {label: "Recovery action", value: "Run compensating SQL cleanup / PITR restore or idempotent data repair"},
    ],
    verdict: "Schema backward-compatibility + compensating data fixes are still mandatory alongside fast rollback.",
  }}
/>

### Safe database evolution: Expand → Deploy → Verify → Contract

Code rolls back in seconds; stateful databases do not. Never ship a destructive schema change and the code that uses it in one release. Use a four-phase sequence:

1. **Expand:** Add a new nullable column or table in a backward-compatible migration. Existing `v1.0.0` code ignores it.
2. **Deploy:** Ship `v1.1.0` reading and writing the new column (or dual-writing both). Rolling back to `v1.0.0` remains safe because the old column is intact.
3. **Verify:** Confirm error rates, bookings, and latency stay healthy across normal traffic.
4. **Contract:** Drop the deprecated column in a subsequent release once rollback past that boundary is intentionally retired.

:::caution[The Apollo `/docker-entrypoint-initdb.d/` trap]
Apollo initializes schemas via PostgreSQL's `/docker-entrypoint-initdb.d/` scripts mounted from ConfigMaps. PostgreSQL executes those scripts **only once**, when the PVC's `PGDATA` directory is empty. Editing `postgres.initScripts.booking` in `values.yaml` and upgrading does **not** alter an existing database, and rolling back does not revert schema state. Production schema changes require dedicated forward/backward migration Jobs run before rollout.
:::

## Hands-on lab: break a Helm release, see Argo self-heal defeat `kubectl undo`, and prove recovery

### Part 1 — Helm break, rollback, and `helm test` (`scripts/release-lab.sh`)

Deploy Stage 5 in Helm mode (`bash stages/stage5/scripts/apply.sh --mode helm --env dev`), then run [`stages/stage5/scripts/release-lab.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/scripts/release-lab.sh) or step through it manually:

#### 1. Inspect current release and history

```bash
NS=apollo-airlines-apps
helm history apollo11 -n "$NS" --max 5
```

```text
REVISION UPDATED                  STATUS   CHART          APP VERSION DESCRIPTION
1        Sat Oct 24 14:12:08 2026 deployed apollo11-1.0.0 1.0.0       Install complete
```

#### 2. Break: upgrade to an image tag that does not exist (`--wait --timeout 90s`)

```bash
helm upgrade apollo11 stages/stage5/helm/apollo11 -n "$NS" \
  --reuse-values --set image.tag=missing-release-lab --wait --timeout 90s
```

The command times out and exits non-zero. Inspect Helm status, `search` Pods, and live in-cluster traffic:

```bash
helm status apollo11 -n "$NS" | grep -E 'REVISION|STATUS'
kubectl get pods -n "$NS" -l app=search
kubectl exec -n "$NS" deploy/booking -- wget -qO- -T 5 http://search:8083/healthz/ready
```

```text
REVISION: 2
STATUS: failed
NAME                      READY   STATUS             RESTARTS   AGE
search-5d9b8f7c4-7xk2p    1/1     Running            0          8m
search-7f4c9d6b8-n4m9q    0/1     ImagePullBackOff   0          89s
{"status":"ready"}
```

Because `Deployment` rolling update defaults keep the existing Ready `search` Pod running when replacement Pods fail in `ImagePullBackOff`, `search:8083/healthz/ready` keeps serving `200` throughout the failed upgrade.

#### 3. Recover & Prove: `helm rollback` + `helm test`

```bash
helm rollback apollo11 1 -n "$NS" --wait --timeout 5m
helm history apollo11 -n "$NS" --max 5
helm test apollo11 -n "$NS" --logs --timeout 3m
```

```text
Rollback was a success! Happy Helming!
REVISION UPDATED                  STATUS     CHART          APP VERSION DESCRIPTION
1        Sat Oct 24 14:12:08 2026 superseded apollo11-1.0.0 1.0.0       Install complete
2        Sat Oct 24 14:18:22 2026 failed     apollo11-1.0.0 1.0.0       Upgrade "apollo11" failed: context deadline exceeded
3        Sat Oct 24 14:20:05 2026 deployed   apollo11-1.0.0 1.0.0       Rollback to 1
...
POD LOGS: apollo11-smoke-test
PASS identity /healthz/ready
PASS flight /api/flights returns seeded flights
PASS frontend serves the application
```

:::note[Transient `502` window at the Envoy edge]
Right after rollback, `ClusterIP` calls and `helm test` already pass while external Gateway calls (`https://search.apollo.local`) can briefly return HTTP `502` for a few seconds until `EndpointSlice` updates propagate to Envoy's EDS endpoints. Retry the edge call before diagnosing a failed rollback.
:::

Verify the rest of the [evidence ladder](../cluster/objects-and-api) (`kubectl rollout status`, `EndpointSlice`, and [Troubleshooting Bible](../../troubleshooting) checks if anything stays degraded):

```bash
kubectl rollout status deploy/search -n "$NS" --timeout=60s
kubectl get endpointslices -n "$NS" -l kubernetes.io/service-name=search
```

### Part 2 — Why `kubectl rollout undo` loses under Argo CD `selfHeal`

If Stage 5 is running under Argo CD (`apollo11-dev` with `selfHeal: true`), watch what happens when an operator tries to roll back at the `Deployment` layer instead of Git:

```bash
kubectl rollout undo deploy/booking -n apollo-airlines-dev-apps
kubectl get application apollo11-dev -n argocd \
  -o custom-columns='NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status'
```

```text
deployment.apps/booking rolled back
NAME           SYNC        HEALTH
apollo11-dev   OutOfSync   Progressing
```

Within seconds, `argocd-application-controller` detects the template drift, overwrites the `Deployment` back to Git's desired state, and returns `apollo11-dev` to `Synced` / `Healthy`. To actually roll back `dev` or `staging`, use `git revert <commit>` (and rerun `bootstrap.sh` if the tag parameter in `applications/*.yaml` changed). On manual-sync `apollo11-prod`, `argocd app rollback apollo11-prod <id>` reverts immediately without fighting `selfHeal`, leaving `apollo11-prod` visibly `OutOfSync` until you reconcile Git.

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `kubectl rollout undo` reverts back to the broken version seconds later | Argo CD `selfHeal: true` treats the manual `Deployment` rollback as drift from Git | `kubectl get application -n argocd` | Revert the commit in Git (and rerun `bootstrap.sh` if `applications/*.yaml` holds the tag). |
| `argocd app rollback` fails with `automated sync is enabled` | Argo refuses history rollbacks when `syncPolicy.automated` would immediately overwrite them | `kubectl get application apollo11-dev -n argocd -o jsonpath='{.spec.syncPolicy}'` | Use `git revert` for automated environments; reserve `argocd app rollback` for manual-sync `apollo11-prod`. |
| `apollo11-prod` stays `OutOfSync` after an emergency `argocd app rollback` | Cluster now runs the older revision while Git still declares the reverted commit | `argocd app diff apollo11-prod` | Follow the emergency rollback with `git revert` + `bootstrap.sh` so Git and cluster agree. |
| Rolled-back Pods enter `CrashLoopBackOff` complaining about missing columns | Non-backward-compatible database migration dropped/renamed columns the old code expects | `kubectl logs -n apollo-airlines-apps deploy/booking --previous` | Roll forward with a compatibility fix or restore DB schema carefully; adopt Expand → Deploy → Verify → Contract going forward. |
| Editing `postgres.initScripts` and upgrading/rolling back does nothing | PostgreSQL `/docker-entrypoint-initdb.d/` runs only on an empty `PGDATA` PVC | `kubectl logs -n apollo-airlines-apps pod/booking-db-0 \| grep -i init` | Use explicit schema migration Jobs rather than relying on `initdb` on existing PVCs. |
| External `https://search.apollo.local` returns `502` right after `helm rollback` passes | Envoy EDS endpoints lag `EndpointSlice` updates by a few seconds | `kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=search` | Retry the Gateway request after a few seconds once endpoints converge. |

## Common misconceptions

- **"Promotion means re-running `docker build` in `staging` and `prod`."** Rebuilding changes package versions and invalidates earlier testing; promote the tested `sha-<commit>` or digest.
- **"`helm rollback` erases the bad revision from history."** `helm rollback apollo11 1` appends revision `3` (`Rollback to 1`), preserving full audit history.
- **"Rollback puts the system back exactly as it was before the deploy."** Rollback restores Kubernetes object specs only; DB writes, schema drops, and emitted notifications remain.
- **"Changing `image.tag: latest` and pushing a new `:latest` image triggers a rolling update."** Kubernetes controllers watch Pod template text changes, not remote registry digests; change the tag string (`sha-<commit>`) to trigger a rollout.

## Check your understanding

<details>
<summary>1. Why does <code>stages/stage5/argocd/applications/prod.yaml</code> keep <code>revisionHistoryLimit: 50</code> and omit <code>syncPolicy.automated</code>, unlike <code>staging.yaml</code>?</summary>

`prod.yaml` omits `syncPolicy.automated` so a human must review `argocd app diff apollo11-prod` and explicitly sync, and so emergency `argocd app rollback` or `kubectl scale` actions are not blocked or overwritten by `selfHeal`. Keeping `50` history entries instead of `10` preserves deeper rollback targets.
</details>

<details>
<summary>2. Hosted CI run <code>40009537140</code> succeeded across 37/37 jobs. Why would deploying unmodified <code>values-prod.yaml</code> from GHCR still fail right now?</summary>

Run `40009537140` published `sha-<commit>` and `latest` tags across all 18 Stage 5–7 packages, but no `v1.0.0` Git tag has been pushed yet. Until `v1.0.0` is tagged, override `image.tag` to a published `sha-<commit>` or `latest`.
</details>

<details>
<summary>3. In <code>release-lab.sh</code>, why does <code>http://search:8083/healthz/ready</code> keep returning <code>200</code> even while the new <code>search</code> Pod is stuck in <code>ImagePullBackOff</code>?</summary>

`Deployment` rolling update bounds (`maxUnavailable: 25%`) prevent terminating the existing Ready `search` Pod until replacement Pods become Ready, so `search`'s `EndpointSlice` keeps routing traffic to the healthy old Pod.
</details>

<details>
<summary>4. You update <code>postgres.initScripts.booking</code> in <code>values.yaml</code> to add a column, upgrade Helm, and then roll back. Why did neither the upgrade nor the rollback change the database schema?</summary>

PostgreSQL executes `/docker-entrypoint-initdb.d/` scripts only when initializing an empty `PGDATA` directory on first boot. Existing PVCs skip `initdb` entirely on restart, upgrade, and rollback.
</details>

<details>
<summary>5. Why does a rollback after a <code>v1.1.0</code> release that renamed <code>seat_number</code> to <code>seat</code> cause a second outage, and what pattern prevents it?</summary>

The rolled-back `v1.0.0` binary queries `seat_number`, which no longer exists. Using **Expand → Deploy → Verify → Contract** keeps both old and new columns compatible across the deploy and verification window before contracting in a later release.
</details>

## Where this leads

Deliverables now build once, scan cleanly, reconcile continuously via GitOps, and promote or roll back across environments with clear ownership boundaries. Next, [Stage 6: Mission Operations](../../stage-6) adds Prometheus metrics, Loki logs, and Tempo traces so "Healthy" measures real user requests rather than Pod readiness alone.

## Official references

- [Kubernetes Documentation: Updating and Rolling Back a Deployment (`revisionHistoryLimit`)](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#rolling-back-a-deployment)
- [Helm Documentation: `helm rollback` & `helm test`](https://helm.sh/docs/helm/helm_rollback/)
- [Argo CD Documentation: Rollback & Sync History](https://argo-cd.readthedocs.io/en/stable/user-guide/commands/argocd_app_rollback/)
