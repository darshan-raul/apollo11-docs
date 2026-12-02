---
title: "Rendering and Helm"
description: "Why parameterized rendering replaces per-environment YAML copies, how Helm 4 validates values and stores release Secrets, what Helm does not control, and how to test and roll back a release."
---

# Rendering and Helm

*Stage 5 · Payload Integration*

:::info[What you will learn]
- How Helm separates offline **rendering** (`helm template`) from cluster **release management** (`helm upgrade --install`), and what each step touches in the control plane and on nodes.
- How `values.yaml`, environment files, `--set` overrides, and `values.schema.json` merge and validate before any Go template runs.
- Why `stages/stage5/helm/apollo11/` isolates immutable `spec.selector.matchLabels` from `app.kubernetes.io/version`, pre-installs CRDs before custom resources, and runs `templates/tests/smoke-test.yaml`.
- How to inspect Helm release Secrets, trigger a failing `ImagePullBackOff` upgrade, roll back cleanly, and prove recovery with `helm test`.
:::

## Eliminating 53-file drift: rendering vs. releasing

By the end of Stage 4, Apollo Airlines consists of roughly sixty Kubernetes objects across dozens of YAML files. Deploying across three environments introduces deliberate differences:

| Setting | `dev` (`values-dev.yaml`) | `staging` (`values-staging.yaml`) | `prod` (`values-prod.yaml`) |
|---|---|---|---|
| Replicas per service | `1` | `2` | `3` |
| Image reference | `apollo11/*:latest` (`IfNotPresent`) | `apollo11/*:latest` (`IfNotPresent`) | `ghcr.io/darshan-raul/apollo11/stage5/*:v1.0.0` (`Always`) |
| `PodDisruptionBudget` | Disabled (`pdb.enabled: false`) | Disabled (`pdb.enabled: false`) | Enabled (`minAvailable: 2` on `booking`, `frontend`) |

Maintaining three separate copies of every manifest breaks immediately: a readiness-probe fix in `prod` never reaches `dev`, or a resource-tier bump in `dev` silently diverges from `staging`. You need a single parameterized definition of Apollo's architecture paired with small environment override files that state only what differs.

**Rendering** is the process of combining templates and values into plain Kubernetes YAML. Helm performs two distinct operations that operators often conflate:

| Operation | Command | Control-plane / cluster action | Cluster state created? |
|---|---|---|---|
| **Render** | `helm template` | Runs locally: validates `values.schema.json` and executes Go templates (`text/template` + Sprig) to `stdout`. | **No** (zero API calls) |
| **Release** | `helm upgrade --install` | Renders locally, computes a 3-way strategic merge patch, submits objects to `kube-apiserver`, and writes a compressed release `Secret`. | **Yes** (`sh.helm.release.v1.<release>.v<rev>`) |

`kube-apiserver` never sees a Helm chart or Go template syntax. It receives standard `Deployment`, `StatefulSet`, `Service`, `HTTPRoute`, and `PodDisruptionBudget` manifests, validates them through normal API admission, persists them in `etcd`, and leaves reconciliation to Kubernetes controllers (`kube-controller-manager`, `kube-scheduler`, and node `kubelet`s).

```mermaid
flowchart LR
  T["templates/<br/>(21 files)"] --> Schema["1. Merge values<br/>validate values.schema.json"]
  V["values.yaml + values-&lt;env&gt;.yaml + --set"] --> Schema
  Schema --> Render["2. Go template render<br/>to plain YAML"]
  Render -->|helm template| Out["Local stdout / diff"]
  Render -->|helm upgrade --install| API["3. kube-apiserver<br/>3-way merge + admission"]
  API --> Sec["Release Secret<br/>sh.helm.release.v1.apollo11.vN"]
  API --> Ctrl["Controllers + kubelet<br/>(Reconciliation / CRI pull)"]
```

## How Helm 4 builds, validates, and records a release

### 1. Value layering and the `apply.sh` `--tag` rule

Before reading any template, Helm builds a single `.Values` map by merging sources left to right—later sources overwrite earlier keys:

1. Chart defaults in [`values.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values.yaml)
2. Each `-f <file>` in command-line order (e.g., [`values-prod.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values-prod.yaml))
3. Each `--set` / `--set-string` flag

Two merge rules catch people out:

- **Maps deep-merge; lists replace.** Setting `apps.booking.replicas: 3` in `values-prod.yaml` preserves `apps.booking.port`, `apps.booking.tier`, and `apps.booking.priorityClassName` from `values.yaml`. Setting a YAML list replaces the entire list from earlier layers.
- **Check how wrapper scripts pass `--set`.** In [`stages/stage5/scripts/apply.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/scripts/apply.sh#L214-L231), `--set image.tag="$TAG"` is appended **only** when `--tag` was explicitly passed (`TAG_EXPLICIT == "true"`) or `ENV != "prod"`:

```bash
# stages/stage5/scripts/apply.sh (lines 214-230, trimmed)
HELM_CMD=(helm upgrade --install "$RELEASE_NAME" "$CHART_DIR"
    --namespace apollo-airlines-apps
    --create-namespace
    --set gateway.envoy.bundleInstall=false
    --set metallb.bundleInstall=false
    --wait --wait-for-jobs --timeout 10m)
if [[ "$TAG_EXPLICIT" == "true" || "$ENV" != "prod" ]]; then
    HELM_CMD+=(--set image.tag="$TAG")
fi
```

Running `apply.sh --mode helm --env prod` *without* `--tag` leaves `values-prod.yaml`'s `tag: v1.0.0` in charge. Passing `--tag sha-6bc371b` appends `--set image.tag=sha-6bc371b`, overriding `values-prod.yaml`.

### 2. Schema validation before template execution

Immediately after merging values, Helm validates the merged object against [`values.schema.json`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values.schema.json) (JSON Schema draft-07). Invalid types, missing required keys, or out-of-bounds numbers fail immediately before a single template renders:

```bash
helm template apollo11 stages/stage5/helm/apollo11 --set apps.booking.replicas=0
```

```text
Error: values don't meet the specifications of the schema(s) in the following chart(s):
apollo11:
- at '/apps/booking/replicas': minimum: got 0, want 1
```

Without schema enforcement, `replicas: 0` would render syntactically valid YAML and silently scale `booking` to zero Pods.

### 3. Template rendering, Helm 4 client contract, and release storage

Once `.Values` passes schema validation, Helm executes the Go templates under `templates/` and compares the resulting YAML against two cluster states during `helm upgrade`:

- **Three-way strategic merge:** Helm compares (1) the manifest stored in the *previous* release revision, (2) the live objects currently in `kube-apiserver`, and (3) the *newly rendered* manifest. Objects present in the previous revision but absent from the new render are deleted (`pruned`).
- **Release history Secret:** Helm compresses the chart, supplied values, and rendered manifest into a Kubernetes `Secret` named `sh.helm.release.v1.apollo11.v<N>` (`type: helm.sh/release.v1`, label `owner=helm`) inside `apollo-airlines-apps`.
- **Helm `v4.3.1` contract in Apollo11:** [`test/ci.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/test/ci.sh#L11-L14) pins **Helm v4** (`v4.3.1` in `.github/workflows/main.yml`) and explicitly rejects Helm 3 because `test/generated.py --check` compares committed Kustomize base manifests byte-for-byte against `helm template` output (Helm 3 emits different whitespace). In Helm 4, the flag to roll back automatically when an upgrade fails is `--rollback-on-failure` (which implies `--wait=watcher` and replaces Helm 3's removed `--atomic` flag).

### 4. `Chart.yaml`: `version` vs. `appVersion`

[`Chart.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/Chart.yaml) carries two independent versions:

| Field | Value in Apollo | Identifies | Actually controls container image? |
|---|---|---|---|
| `version` | `1.0.0` | Chart packaging version (templates, schema, defaults) | No |
| `appVersion` | `"1.0.0"` | Informational application version copied into `app.kubernetes.io/version` | No — `image.repository` and `image.tag` control container images |

## What Helm does NOT do

| Mechanism | What Helm does | What Helm does **NOT** do |
|---|---|---|
| **Continuous drift control** | Applies manifests once when you invoke `helm install` / `upgrade` / `rollback`. | Does **not** run a controller in the cluster or watch for `kubectl edit` / `kubectl scale` drift afterwards. |
| **CRD ordering inside one release** | Sends rendered objects to `kube-apiserver` in kind priority order (`Namespace`, `CRD`, ..., `Deployment`), without waiting for CRD establishment before validating custom resources in the same transaction. | Does **not** reliably register a new CRD (`GatewayClass`, `IPAddressPool`) and apply its custom resources in one single command (`no matches for kind "Gateway"`). That is why `apply.sh` installs `bundles/` first and passes `--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false`. |
| **Readiness proof without `--wait`** | Marks a release `STATUS: deployed` as soon as `kube-apiserver` stores the objects in `etcd`. | Does **not** wait for `containerd` image pulls, Pod `readinessProbe` success, or end-to-end HTTP requests unless you pass `--wait` and run `helm test`. |
| **Data & side-effect reversal** | `helm rollback` applies an earlier revision's YAML as a new revision (`N+1`). | Does **not** roll back rows written to PostgreSQL, schema migrations, or notifications already sent. |
| **Namespace-independent history** | Stores `sh.helm.release.v1.*` Secrets in the release namespace (`apollo-airlines-apps`). | Does **not** preserve release history if you delete that namespace (`kubectl delete ns apollo-airlines-apps`). |

## Inside Apollo's chart, helpers, schema, and smoke test

`stages/stage5/helm/apollo11/templates/` holds **21 template files**:

```text
stages/stage5/helm/apollo11/
├── Chart.yaml               # apiVersion: v2, version: 1.0.0, appVersion: "1.0.0"
├── values.yaml              # Complete defaults (apps, frontend, tiers, probes, gateway, metallb)
├── values-dev.yaml          # 1 replica, tag: latest, pdb.enabled: false
├── values-staging.yaml      # 2 replicas, tag: latest, pdb.enabled: false
├── values-prod.yaml         # 3 replicas, GHCR stage5, tag: v1.0.0, pullPolicy: Always, pdb.enabled: true
├── values.schema.json       # Draft-07 validation (required keys, pullPolicy enum, replicas >= 1)
├── bundles/                 # Vendored Envoy Gateway v1.5.0 & MetalLB v0.14.5 manifests
└── templates/               # 21 template files total:
    ├── _helpers.tpl         # 5 named helpers (labels, selectorLabels, appSelector, podLabels, serviceAccountName)
    ├── apps/                # booking.yaml, flight.yaml, identity.yaml, notification.yaml, search.yaml (5)
    ├── config/              # configmap.yaml, priorityclass.yaml, secrets.yaml, serviceaccount.yaml (4)
    ├── gateway/             # envoy-install.yaml, gateway.yaml, httproutes.yaml, metallb-install.yaml, metallb.yaml (5)
    ├── infra/               # postgres.yaml, redis.yaml (2)
    ├── jobs/                # seed.yaml (1)
    ├── pdb/                 # pdb.yaml (1, gated on .Values.pdb.enabled)
    ├── tests/               # smoke-test.yaml (1, helm.sh/hook: test)
    └── ui/                  # frontend.yaml (1)
```

### Real template & helper contract (`booking.yaml` and `_helpers.tpl`)

[`templates/_helpers.tpl`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/templates/_helpers.tpl) defines five named templates: `apollo11.labels`, `apollo11.selectorLabels`, `apollo11.appSelector`, `apollo11.podLabels`, and `apollo11.serviceAccountName`. Notice how [`templates/apps/booking.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/templates/apps/booking.yaml) separates metadata labels from immutable selectors:

```yaml
# stages/stage5/helm/apollo11/templates/apps/booking.yaml (lines 1-3, 20-56, trimmed)
{{- $name := "booking" -}}
{{- $appCfg := index .Values.apps $name -}}
{{- $tier := index .Values.tiers $appCfg.tier -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ $name }}
  namespace: {{ .Values.namespaces.apps }}
  labels:
    {{- include "apollo11.labels" . | nindent 4 }}   # includes app.kubernetes.io/version
spec:
  replicas: {{ $appCfg.replicas }}
  selector:
    matchLabels:
      app: {{ $name }}                               # stable across chart/appVersion bumps
  template:
    metadata:
      labels:
        {{- include "apollo11.podLabels" (dict "root" . "name" $name) | nindent 8 }}
    spec:
      {{- if $appCfg.priorityClassName }}
      priorityClassName: {{ $appCfg.priorityClassName }}
      {{- end }}
      serviceAccountName: {{ $name }}
      terminationGracePeriodSeconds: {{ .Values.terminationGracePeriod.apps }}
      containers:
        - name: {{ $name }}
          image: "{{ .Values.image.repository }}/{{ $name }}:{{ .Values.image.tag }}"
          imagePullPolicy: {{ .Values.image.pullPolicy }}
```

Why is `app.kubernetes.io/version` in `apollo11.labels` and `apollo11.podLabels` but **excluded** from `spec.selector.matchLabels`? Verify the Kubernetes API contract directly with `kubectl explain`:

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

Because `Deployment.spec.selector` is **immutable after creation**, embedding `appVersion` or chart `version` inside `matchLabels` would cause `kube-apiserver` to reject any future upgrade that bumps `Chart.yaml`. Keeping `matchLabels` pinned to `app: booking` while attaching `apollo11.labels` and `apollo11.podLabels` to metadata lets every upgrade pass admission cleanly.

Notice also why `nindent 4` / `nindent 8` is required after `include`: `include` emits a multi-line string starting at column 0. `nindent 4` inserts a leading newline and prepends four spaces to every line so the keys sit cleanly under `labels:`. Using `indent 4` instead puts the first label on the same line as `labels:`, producing invalid YAML.

### Production values (`values-prod.yaml`) and GHCR tag status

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
frontend: { replicas: 3 }

pdb:
  enabled: true
  booking:  { minAvailable: 2 }
  frontend: { minAvailable: 2 }
```

:::note[GHCR release tag status]
Hosted CI run `40009537140` (2026-10-24) published all 18 Stage 5–7 packages under `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>` with `sha-<commit>` and `latest` tags. The `v1.0.0` Git tag itself has **not** been pushed yet, so deploying `values-prod.yaml` against GHCR requires either pushing a `v1.0.0` release tag or passing `--tag sha-<commit>` / `--tag latest`.
:::

### Schema constraints (`values.schema.json`) and in-cluster verification (`smoke-test.yaml`)

[`values.schema.json`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/values.schema.json) enforces required root keys, `image.pullPolicy` enum (`Always`, `IfNotPresent`, `Never`), and per-service constraints in `definitions.app` (`tier` in `["default", "flagship", "low", "edge"]`, `port` `1..65535`, `replicas >= 1`).

After installing or upgrading, [`templates/tests/smoke-test.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/helm/apollo11/templates/tests/smoke-test.yaml) defines a `helm.sh/hook: test` Pod (`apollo11-smoke-test`, non-root `runAsUser: 65534`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`) that runs three live checks inside the cluster:

1. `http://identity.<apps>.svc.cluster.local:8080/healthz/ready`
2. `http://flight.<apps>.svc.cluster.local:8081/api/flights` (asserts `flightNumber`)
3. `http://frontend.<ui>.svc.cluster.local:3000/` (asserts `<html`)

Because of `helm.sh/hook: test`, `helm test` runs this Pod on demand and deletes it on success (`before-hook-creation,hook-succeeded`), leaving failed Pods behind for `kubectl logs`. Argo CD ignores `helm.sh/hook: test` resources completely.

## Hands-on lab: render offline, break a release, roll back, and prove with helm test

### Part 1 — Offline render, schema rejection, and Author-Before-Bootstrap

Run these from the `Apollo11` repo root without a cluster:

```bash
C=stages/stage5/helm/apollo11
helm lint "$C" -f "$C/values-prod.yaml"
diff <(helm template apollo11 "$C" -f "$C/values-dev.yaml") \
     <(helm template apollo11 "$C" -f "$C/values-prod.yaml") | head -n 30
```

Test server-side validation against your cluster (without saving a release) before installing:

```bash
helm upgrade --install apollo11 "$C" -n apollo-airlines-apps \
  -f "$C/values-dev.yaml" \
  --set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false \
  --dry-run=server
```

Before running `apply.sh` on the full Stage 5 chart, practice adding `releaseChannel`, `apollo11.releaseAnnotations`, and `values.schema.json` enum constraints in the offline [`learner-work/stage5/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage5/README.md) lab (`bash learner-work/stage5/check.sh`).

### Part 2 — Inspect → Break → Recover → Prove (`release-lab.sh`)

Assuming `bash stages/stage5/scripts/apply.sh --mode helm --env dev` is running, you can execute the steps below manually or run `bash stages/stage5/scripts/release-lab.sh`.

#### 1. Inspect the active release and its Secret

```bash
helm list -n apollo-airlines-apps
helm history apollo11 -n apollo-airlines-apps --max 5
kubectl get secret -n apollo-airlines-apps -l owner=helm
```

Realistic excerpt (timestamps, chart ages, and revision numbers vary per run):

```text
NAME     NAMESPACE            REVISION UPDATED                                 STATUS   CHART          APP VERSION
apollo11 apollo-airlines-apps 1        2026-10-24 14:12:08.123456 +0000 UTC    deployed apollo11-1.0.0 1.0.0

REVISION UPDATED                  STATUS   CHART          APP VERSION DESCRIPTION
1        Sat Oct 24 14:12:08 2026 deployed apollo11-1.0.0 1.0.0       Install complete

NAME                           TYPE                 DATA   AGE
sh.helm.release.v1.apollo11.v1 helm.sh/release.v1   1      4m
```

#### 2. Break: deploy a nonexistent image tag with `--wait`

```bash
helm upgrade apollo11 stages/stage5/helm/apollo11 -n apollo-airlines-apps \
  --reuse-values --set image.tag=missing-release-lab --wait --timeout 90s
```

`helm upgrade` exits non-zero after waiting 90s for the new Pods to become Ready. Inspect the release state, Pod waiting reason, and live traffic continuity:

```bash
helm status apollo11 -n apollo-airlines-apps | grep -E 'REVISION|STATUS'
kubectl get pods -n apollo-airlines-apps -l app=search
kubectl exec -n apollo-airlines-apps deploy/booking -- wget -qO- -T 5 http://search:8083/healthz/ready
```

```text
REVISION: 2
STATUS: failed
NAME                      READY   STATUS             RESTARTS   AGE
search-5d9b8f7c4-7xk2p    1/1     Running            0          6m
search-7f4c9d6b8-n4m9q    0/1     ImagePullBackOff   0          88s
{"status":"ready"}
```

Because `Deployment` defaults (`maxUnavailable: 25%`) refuse to terminate the existing Ready `search` Pod while the replacement fails in `ImagePullBackOff`, in-cluster calls to `search:8083/healthz/ready` keep returning `200`.

#### 3. Recover: roll back to revision 1

```bash
helm rollback apollo11 1 -n apollo-airlines-apps --wait --timeout 5m
helm history apollo11 -n apollo-airlines-apps --max 5
```

```text
Rollback was a success! Happy Helming!
REVISION UPDATED                  STATUS     CHART          APP VERSION DESCRIPTION
1        Sat Oct 24 14:12:08 2026 superseded apollo11-1.0.0 1.0.0       Install complete
2        Sat Oct 24 14:18:22 2026 failed     apollo11-1.0.0 1.0.0       Upgrade "apollo11" failed: context deadline exceeded
3        Sat Oct 24 14:20:05 2026 deployed   apollo11-1.0.0 1.0.0       Rollback to 1
```

#### 4. Prove behavior with `helm test`

```bash
helm test apollo11 -n apollo-airlines-apps --logs --timeout 3m
```

```text
NAME: apollo11
LAST DEPLOYED: Sat Oct 24 14:20:05 2026
NAMESPACE: apollo-airlines-apps
STATUS: deployed
REVISION: 3
TEST SUITE:     apollo11-smoke-test
Last Started:   Sat Oct 24 14:20:06 2026
Last Completed: Sat Oct 24 14:20:08 2026
Phase:          Succeeded
POD LOGS: apollo11-smoke-test
PASS identity /healthz/ready
PASS flight /api/flights returns seeded flights
PASS frontend serves the application
```

:::note[Transient `502` window at the Envoy edge]
Right after a rollback, `helm test` and in-cluster `ClusterIP` calls already succeed while calls through Envoy Gateway (`https://search.apollo.local`) can briefly return HTTP `502` for a few seconds until `EndpointSlice` updates propagate to Envoy's EDS endpoints. Retry the edge check before concluding the rollback failed.
:::

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `Error: values don't meet the specifications of the schema(s)` | Input violates `values.schema.json` (e.g., `replicas: 0`, invalid `pullPolicy`) | `helm lint stages/stage5/helm/apollo11 -f <values-file>` | Fix the offending key in `-f` or `--set` to satisfy `values.schema.json`. |
| `no matches for kind "Gateway"` or `"IPAddressPool"` | Chart CRs were submitted before Envoy Gateway / MetalLB CRDs registered in `kube-apiserver` | `kubectl get crd \| grep -E 'gateway\|metallb'` | Apply CRD bundles first (`apply.sh` pre-install), wait for establishment, then run Helm with `bundleInstall=false`. |
| `helm status` says `deployed`, yet Pods sit in `ImagePullBackOff` | `helm upgrade` ran without `--wait`, so Helm exited as soon as the API server accepted the manifest | `kubectl get pods -n apollo-airlines-apps` and `kubectl describe pod <pod>` | Always pass `--wait` (or `--rollback-on-failure` in Helm 4) and verify with `helm test`. |
| `Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress` | A previous Helm run was interrupted (`Ctrl-C` / timeout), leaving the latest release Secret in `pending-upgrade` | `helm history apollo11 -n apollo-airlines-apps` | Run `helm rollback apollo11 <last-deployed-rev> -n apollo-airlines-apps` to clear the pending lock cleanly. |
| `rendered manifests contain a resource that already exists ... invalid ownership metadata` | Target objects were created by `kubectl apply -k` or Stage 4 manifests without Helm ownership annotations | `kubectl get deploy booking -n apollo-airlines-apps -o jsonpath='{.metadata.annotations}'` | Delete the unmanaged resources (`teardown.sh`) so one owner manages each object. |
| `test/ci.sh` fails citing Helm 3 whitespace | Local `helm` binary is v3.x instead of v4.3.1 | `helm version --short` | Upgrade to Helm `v4.3.1+` so renders match `overlays/base/generated.yaml`. |

## Common misconceptions

- **"Helm deploys the application."** Helm renders YAML and writes release Secrets; `kube-controller-manager`, `kube-scheduler`, and `kubelet` reconcile the Pods.
- **"`helm template` validates against my cluster."** It is 100% offline. Use `helm upgrade --install ... --dry-run=server` to test CRD existence, RBAC, and API admission.
- **"Adding `--set image.tag=foo` once persists across future `-f values-prod.yaml` upgrades."** Without `--reuse-values`, passing any `-f` flag resets prior `--set` values back to chart defaults plus `-f`.
- **"Changing `Chart.yaml` `appVersion` rolls Pods to a new container image."** `appVersion` only updates the `app.kubernetes.io/version` label; `image.tag` determines what `containerd` pulls.
- **"`--atomic` works the same in Helm 4."** Helm 4 replaces `--atomic` with `--rollback-on-failure`.

## Check your understanding

<details>
<summary>1. <code>values.yaml</code> sets <code>image.tag: latest</code>, <code>values-prod.yaml</code> sets <code>v1.0.0</code>, and you run <code>apply.sh --mode helm --env prod --tag sha-6bc371b</code>. Which tag renders, and what happens if you omit <code>--tag</code>?</summary>

With `--tag sha-6bc371b`, `apply.sh` appends `--set image.tag=sha-6bc371b`, which wins over `values-prod.yaml` and renders `sha-6bc371b`. If you omit `--tag` when `ENV=prod`, `apply.sh` omits `--set image.tag`, so `values-prod.yaml`'s `v1.0.0` renders.
</details>

<details>
<summary>2. Why does <code>templates/apps/booking.yaml</code> put <code>apollo11.labels</code> (including <code>app.kubernetes.io/version</code>) on Deployment metadata but only <code>app: booking</code> in <code>spec.selector.matchLabels</code>?</summary>

Because `Deployment.spec.selector` is immutable after creation (`kubectl explain deployment.spec.selector`). Putting version labels inside `matchLabels` would cause `kube-apiserver` to reject any upgrade whose `appVersion` changed.
</details>

<details>
<summary>3. Why does <code>apply.sh</code> install <code>bundles/</code> before running <code>helm upgrade --install</code> with <code>bundleInstall=false</code>?</summary>

Because `kube-apiserver` rejects custom resources (`Gateway`, `HTTPRoute`, `IPAddressPool`) with `no matches for kind` if submitted in the same transaction before their CRDs are registered and established.
</details>

<details>
<summary>4. You delete the <code>apollo-airlines-apps</code> namespace while debugging. Why does <code>helm history apollo11</code> return empty afterwards?</summary>

Helm stores all release revisions as `sh.helm.release.v1.apollo11.vN` Secrets inside the release namespace (`apollo-airlines-apps`). Deleting the namespace deletes every revision record.
</details>

<details>
<summary>5. After <code>release-lab.sh</code> fails an upgrade with <code>missing-release-lab</code>, why does <code>wget http://search:8083/healthz/ready</code> still succeed, and why might an external Envoy call return <code>502</code> right after rollback?</summary>

During the failed upgrade, the `Deployment` rollout refuses to terminate the existing Ready `search` Pod while the replacement is stuck in `ImagePullBackOff`, so in-cluster `ClusterIP` calls continue hitting the old Pod. Immediately after rollback, `EndpointSlice` updates can take a few seconds to propagate to Envoy's EDS endpoints, briefly returning `502` on the external route until EDS converges.
</details>

## Where this leads

Helm generates manifests from parameterized templates and stores cluster release Secrets. The next chapter—[Kustomize and overlays](./kustomize-comparison)—takes the opposite design: starting from complete, valid YAML manifests and transforming them declaratively per environment without templates or cluster-side release state.

## Official references

- [Helm Documentation: Charts, Values, and Schemas](https://helm.sh/docs/topics/charts/)
- [Helm v4 Changes (`--rollback-on-failure`)](https://helm.sh/docs/overview/)
- [Kubernetes Documentation: Deployments & Immutable Selectors](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)
