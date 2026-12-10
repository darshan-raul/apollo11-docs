---
title: "Rendering and Helm"
description: "Learn Helm from scratch by building a minimal chart, reading Apollo's Go templates and _helpers.tpl, checking value layering and JSON schemas, and running a live upgrade, rollback, and helm test."
---

# Rendering and Helm

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Understand Helm's **3 distinct roles** (template engine, package manager, release state manager) and the **Go `text/template` + Sprig** mental model *before* writing YAML.
- Build and render a **3-file Helm chart from scratch**, then read Apollo's `Chart.yaml`, `values*.yaml`, `values.schema.json`, `_helpers.tpl`, and 20 templates.
- Understand **Release Secrets (`sh.helm.release.v1.<name>.vN`)**, **Helm 4 server-side apply upgrades**, **release statuses**, **Helm hooks**, the **`crds/` lifecycle trap**, and **subchart `values.yaml` scoping**.
- Test value precedence and `values.schema.json` offline, preview an upgrade as a diff, then install Stage 5, ship a broken release, roll back cleanly, and run `helm test`.
:::

:::tip[Operator practice]
This chapter explains how Helm works. [Operate Helm](../../operate/helm.md) covers day-to-day operation: installing community charts (repo and OCI), recovering stuck releases, and **operator challenges** with solutions. [Operate Kustomize](../../operate/kustomize.md) does the same for overlays.
:::

## Why Helm exists: 3 distinct roles

By the end of Stage 4, Apollo Airlines takes 55 hand-written YAML files. That creates three immediate headaches as soon as you add `dev`, `staging`, and `prod`:

1. **Copy-paste drift:** Probes, `terminationGracePeriodSeconds`, and resource tiers are repeated across six Deployments. Updating a readiness interval requires six manual edits.
2. **Environment sprawl:** `dev` wants `1` replica and local `:latest` images; `prod` wants `3` replicas, pinned registry tags, and `PodDisruptionBudget`s.
3. **No release-level undo:** `kubectl rollout undo` reverts a single Deployment, not "everything we shipped together across apps, routes, ConfigMaps, and PDBs".

Helm addresses this by combining three separate roles in one CLI (`kube-apiserver` never sees a Helm template—it only receives plain rendered Kubernetes YAML):

| Role | What Helm does | Key files & commands |
|---|---|---|
| **1. Template Engine** | Merges `values.yaml`, `-f` overrides, and `--set`, validates `values.schema.json`, and evaluates Go `text/template` + Sprig + `_helpers.tpl` into plain YAML. | `templates/`, `_helpers.tpl`, `values*.yaml`, `helm template`, `helm lint` |
| **2. Package Manager** | Archives charts into versioned `.tgz` bundles, resolves chart `dependencies:` into `charts/`, and distributes charts via OCI registries or HTTP chart repos. | `Chart.yaml`, `charts/`, `helm package`, `helm dependency update`, `helm push` / `helm pull` |
| **3. Release State Manager** | Applies rendered manifests to `kube-apiserver` and records each revision in a cluster Secret so upgrades, diffs, tests, rollbacks, and uninstalls act on the whole bundle. | `sh.helm.release.v1.<name>.vN`, `helm upgrade --install`, `helm history`, `helm rollback`, `helm test` |

<FlowStepper
  title="Helm Pipeline: Client Render vs. Cluster Release"
  subtitle="Helm merges values layers, validates values.schema.json locally, evaluates Go templates, and either prints YAML or applies a versioned release."
  viewBox="0 0 780 230"
  nodes={[
    {id: "inputs", label: "Templates + Values", sublabel: "templates/ + values*.yaml", x: 95, y: 115, width: 165, height: 64, tone: "edge"},
    {id: "schema", label: "1. Merge & Schema", sublabel: "values.schema.json check", x: 300, y: 115, width: 160, height: 64, tone: "warn"},
    {id: "render", label: "2. Go Template Render", sublabel: "Outputs plain YAML", x: 490, y: 115, width: 155, height: 64, tone: "control"},
    {id: "local", label: "Local stdout / diff", sublabel: "helm template", x: 675, y: 50, width: 155, height: 54, tone: "data"},
    {id: "api", label: "3. kube-apiserver", sublabel: "Apply + Release Secret", x: 675, y: 175, width: 175, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e1", from: "inputs", to: "schema", label: "Merge + --set", tone: "edge"},
    {id: "e2", from: "schema", to: "render", label: "Validated inputs", tone: "warn"},
    {id: "e3", from: "render", to: "local", label: "helm template", dashed: true, tone: "data"},
    {id: "e4", from: "render", to: "api", label: "helm upgrade --install", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Merge values layers and validate values.schema.json",
      badge: "Schema gate",
      description: "Helm combines chart defaults (values.yaml), any -f files, and --set flags, then checks types/constraints before running templates.",
      activeNodes: ["inputs", "schema"],
      activeEdges: ["e1"],
    },
    {
      title: "2. Evaluate Go templates into plain YAML",
      badge: "Pure client render",
      description: "Helm evaluates _helpers.tpl and templates/ into standard Kubernetes manifests.",
      activeNodes: ["schema", "render"],
      activeEdges: ["e2"],
    },
    {
      title: "3A. Preview offline with helm template",
      badge: "Zero cluster state",
      description: "helm template prints the exact YAML without touching kube-apiserver or creating release Secrets.",
      activeNodes: ["render", "local"],
      activeEdges: ["e3"],
    },
    {
      title: "3B. Ship a versioned release with helm upgrade --install",
      badge: "sh.helm.release.v1",
      description: "Helm sends the rendered YAML to kube-apiserver and saves the revision inside a compressed cluster Secret.",
      activeNodes: ["render", "api"],
      activeEdges: ["e4"],
    },
  ]}
/>

## Go `text/template` + Sprig mental model

Helm templates are standard Kubernetes YAML interspersed with Go `text/template` actions (`{{ ... }}`) and **Sprig** helper functions. Six rules cover almost every expression you will read or write:

1. **Built-in root objects:** Helm populates `.Release` (`.Release.Name`, `.Release.Namespace`, `.Release.Service`), `.Chart` (`Chart.yaml` fields such as `.Chart.Name` and `.Chart.AppVersion`), and `.Values` (merged `values*.yaml` + `--set`).
2. **Pipelines and Sprig functions (`|`):** A pipeline passes the left-hand result as the **last argument** to the function on the right—so `{{ .Values.greeting | quote }}` wraps the value in double quotes. Common Sprig/Helm helpers:
   - `quote`: wraps strings safely in quotes (prevents `123` or `true` from being parsed as a number/boolean).
   - `default`: provides a fallback when a value is empty or unset (`{{ .tier | default "public" }}`).
   - `index`: looks up a dynamic key in a map (`index .Values.apps $name`).
   - `dict`: builds an inline key/value map to pass multiple arguments into a helper (`dict "root" . "name" $name`).
   - `nindent N`: inserts a **newline** first, then indents every line of multi-line output by `N` spaces (`indent N` omits the leading newline and breaks YAML when placed after `labels:`).
3. **Whitespace trimming (`{{- ... -}}`):** Adding `-` inside a brace strips whitespace and newlines on that side. Always use `{{-` / `-}}` around `if`, `range`, `with`, and variable assignments so control blocks do not emit blank lines or shift indentation.
4. **Dot (`.`) scope shifting inside `with` and `range`:** At the top of a file, `.` is the root template context. Inside `{{- with .Values.probes.readiness }}` or `{{- range $db := $databases }}`, Go **rebinds `.`** to the nested map or current loop element, so `.periodSeconds` reads `.Values.probes.readiness.periodSeconds`.
5. **Why `$` root context exists:** Because `with` and `range` overwrite `.`, `{{ .Values.namespaces.apps }}` fails inside a loop. `$` always stays pinned to the **top-level root context**, which is why Apollo's `templates/jobs/seed.yaml` uses `$.Values.namespaces.apps` and `{{- include "apollo11.labels" $ | nindent 4 }}` inside its `range $db` loop.
6. **`include` vs. `template`:** Go's built-in `{{ template "name" . }}` writes directly to the output stream and **cannot be piped** to `| nindent 4`. Helm adds `include`, which evaluates the named `_helpers.tpl` block and **returns a string** so you can pipe `{{- include "apollo11.labels" . | nindent 4 }}`.

## Step 1: Build and render a 3-file chart from scratch

Before reading Apollo's chart, build the smallest possible Helm chart in `/tmp/hello-helm` so the moving parts click immediately:

```bash
mkdir -p /tmp/hello-helm/templates

cat <<'EOF' > /tmp/hello-helm/Chart.yaml
apiVersion: v2
name: hello-helm
version: 0.1.0
appVersion: "1.0.0"
EOF

cat <<'EOF' > /tmp/hello-helm/values.yaml
greeting: "hello from dev"
EOF

cat <<'EOF' > /tmp/hello-helm/templates/configmap.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-greeting
data:
  message: {{ .Values.greeting | quote }}
EOF
```

Now lint and render it twice without touching any cluster:

```bash
helm lint /tmp/hello-helm
helm template demo /tmp/hello-helm
helm template demo /tmp/hello-helm --set greeting="hello from prod"
rm -rf /tmp/hello-helm
```

Notice what happened: `demo` became `.Release.Name`, `--set` replaced `.Values.greeting`, `| quote` wrapped the value cleanly in quotes, and `helm template` output valid YAML ready for `kubectl`.

## Step 2: Anatomy of Apollo's chart (`stages/stage5/helm/apollo11/`)

Apollo's real chart works the exact same way, just organized across environment files, JSON validation, helpers, and resource folders:

```text
stages/stage5/helm/apollo11/
├── Chart.yaml               # apiVersion: v2, version: 1.0.0, appVersion: "1.0.0"
├── values.yaml              # Base defaults (images, resource tiers, probes, gateway, pdb)
├── values-dev.yaml          # Dev overrides (1 replica, tag: latest, pdb.enabled: false)
├── values-staging.yaml      # Staging overrides (2 replicas, tag: latest, pdb.enabled: false)
├── values-prod.yaml         # Prod overrides (3 replicas, GHCR image, tag: v1.0.0, pdb.enabled: true)
├── values.schema.json       # Client-side validation (e.g. replicas >= 1, valid pullPolicy/tiers)
├── bundles/                 # Vendored Envoy Gateway v1.5.0 & MetalLB v0.14.5 manifests
└── templates/               # _helpers.tpl + 20 Kubernetes resource templates (apps/, config/, gateway/, infra/, jobs/, pdb/, tests/, ui/)
```

Watch the common `Chart.yaml` trap:
- **`version`** is the chart packaging version (when you modify templates or defaults).
- **`appVersion`** is an informational label copied into `app.kubernetes.io/version`—**it never changes container image tags**. Images are driven strictly by `.Values.image.repository` and `.Values.image.tag`.

## Step 3: Reading Apollo's Go templates and `_helpers.tpl`

Open `stages/stage5/helm/apollo11/templates/apps/booking.yaml` (trimmed below):

```yaml
{{- $name := "booking" -}}
{{- $appCfg := index .Values.apps $name -}}
{{- $tier := index .Values.tiers $appCfg.tier -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ $name }}
  namespace: {{ .Values.namespaces.apps }}
  labels:
    {{- include "apollo11.labels" . | nindent 4 }}
spec:
  replicas: {{ $appCfg.replicas }}
  selector:
    matchLabels:
      app: {{ $name }}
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
          {{- with .Values.probes.readiness }}
          readinessProbe:
            httpGet: {path: {{ .httpGet.path }}, port: {{ $appCfg.port }}}
            periodSeconds: {{ .periodSeconds }}
          {{- end }}
          resources:
            requests: {cpu: {{ $tier.cpu }}, memory: {{ $tier.memory }}}
            limits:   {cpu: {{ $tier.cpu }}, memory: {{ $tier.memory }}}
```

Look at how Apollo applies those same template primitives inside `stages/stage5/helm/apollo11/templates/apps/booking.yaml`:

1. **Variables and dynamic map lookup (`$appCfg := index .Values.apps $name`):** Because `booking` sets `tier: flagship`, `index .Values.tiers $appCfg.tier` pulls `{cpu: 200m, memory: 256Mi}` from one shared `tiers` table.
2. **Named helpers + `dict` + `nindent`:** `templates/_helpers.tpl` defines `apollo11.labels` and `apollo11.podLabels`. Because a helper needs both the root release metadata and the current app name, `booking.yaml` passes `(dict "root" . "name" $name)` and pipes `include` into `nindent 8`.
3. **Conditional + scope shift (`if` and `with`):** `{{- if $appCfg.priorityClassName }}` skips the field if empty, while `{{- with .Values.probes.readiness }}` scopes `.` to `probes.readiness` and pulls `$appCfg.port` from the outer variable.
4. **Immutable selectors stay version-free:** Notice `app.kubernetes.io/version` appears in `metadata.labels` and `podLabels`, **not** in `spec.selector.matchLabels`. `Deployment.spec.selector` is immutable after creation—putting chart or app versions inside `matchLabels` would break future upgrades!

### Loops: how `range` builds five HTTPRoutes

`templates/gateway/httproutes.yaml` builds a list of dicts once, then emits one `HTTPRoute` per entry (trimmed):

```yaml
{{- $services := list
  (dict "name" "identity" "port" 8080 "ns" .Values.namespaces.apps)
  (dict "name" "booking"  "port" 8082 "ns" .Values.namespaces.apps)
-}}
{{- range $svc := $services }}
---                                   # each iteration starts a new YAML document
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: {{ $svc.name }}               # loop variable
  namespace: {{ $svc.ns }}
  labels:
    {{- include "apollo11.labels" $ | nindent 4 }}   # $ = root; "." is now $svc
spec:
  hostnames:
    - {{ $svc.name }}.{{ $.Values.gateway.hostSuffix }}
{{- end }}
```

- `range $svc := $services` binds each element to `$svc` **and** rebinds `.` to it, so root lookups need `$`.
- `---` inside the loop is what turns one template file into several Kubernetes objects.
- `range $k, $v := .Values.someMap` iterates a map in **sorted key order**, so renders stay deterministic.

### Template functions you will meet

| Function | Example | What it does |
|---|---|---|
| `toYaml` | `{{- toYaml .Values.redis.resources \| nindent 12 }}` (`templates/infra/redis.yaml`) | Emits a whole values sub-tree as YAML; always pair with `nindent` |
| `required` | `{{ required "set name=..." .Values.name }}` | Fails the render with your message if the value is empty |
| `fail` | `{{- if and .Values.pdb.enabled (lt (int .Values.apps.booking.replicas) 2) }}{{ fail "PDB needs >=2 replicas" }}{{- end }}` | Aborts with a message on any condition you can express (cross-field rules the schema cannot) |
| `toJson` | `{{ .Values.tolerations \| toJson \| quote }}` | Serialises a list or map onto one line |
| `tpl` | `{{ tpl .Values.hostTemplate . }}` | Renders a *string value* as a template (values that reference other values) |
| `lookup` | `{{ lookup "v1" "Secret" "ns" "name" }}` | Reads a live object during `install`/`upgrade`. Returns empty under `helm template` and under Argo CD, so never make output depend on it silently |
| `printf`, `trunc`, `trimSuffix` | `{{ printf "%s-%s" .Release.Name "db" \| trunc 63 \| trimSuffix "-" }}` | Builds names that respect the 63-character DNS label limit |

`helm create <name>` scaffolds a chart with `_helpers.tpl`, `NOTES.txt` (printed after install), `.helmignore` and a `tests/` hook. It is the usual starting point for a new chart.

## Step 4: Value layering and `values.schema.json` (offline lab)

Helm merges inputs left to right—**later wins**: `values.yaml` → each `-f <file>` in order → `--set` flags.
Remember the crucial merge rule: **maps deep-merge; lists replace completely.** Overriding `apps.booking.replicas: 3` in `values-prod.yaml` keeps `apps.booking.port` and `tier` from `values.yaml`, whereas supplying a YAML list overwrites the entire earlier list.

Override recipes (checked with Helm `v4.3.1` against a scratch chart):

| Goal | Syntax | Notes |
|---|---|---|
| Several files | `-f values-prod.yaml -f my-hotfix.yaml` | The **last** file wins for each key |
| Nested key | `--set apps.booking.replicas=3` | Dots walk the map; escape a literal dot as `\.` (`--set 'podAnnotations.example\.com/team=sre'`) |
| Several keys at once | `--set 'a=1,b=2'` | Commas separate pairs; quote the whole argument in the shell |
| List element | `--set 'tolerations[0].key=dedicated'` | Builds or replaces index `0`; the rest of the list is not merged |
| Force a string | `--set-string n=42` | `--set n=42` gives an `int64`, `--set n=true` a `bool`; `--set-string` keeps both as strings |
| Contents of a file | `--set-file config.script=./init.sh` | Value = the file's text |
| Delete a default | `--set podAnnotations=null` (or `key: null` in a file) | Removes the key from the merged values |

`values.schema.json` is checked by `helm lint`, `helm template`, `helm install` and `helm upgrade`, always **after** all layers are merged, so a bad `--set` fails no matter which layer introduced it.

Now diff Apollo's `dev` vs. `prod` renders offline and watch `values.schema.json` reject bad inputs **client-side** before touching `kube-apiserver`:

```bash
C=stages/stage5/helm/apollo11
helm lint "$C"
helm template apollo11 "$C" -f "$C/values-dev.yaml"  --show-only templates/apps/booking.yaml > /tmp/booking-dev.yaml
helm template apollo11 "$C" -f "$C/values-prod.yaml" --show-only templates/apps/booking.yaml > /tmp/booking-prod.yaml
diff -u /tmp/booking-dev.yaml /tmp/booking-prod.yaml || true

# Client-side schema checks (both fail before rendering templates):
helm template apollo11 "$C" --set apps.booking.replicas=0
helm template apollo11 "$C" --set apps.booking.tier=huge
```

### Debugging renders, inspecting charts, and server dry-runs

When a template fails YAML parsing (for example, a missing `nindent`) or you need to verify admission webhooks and CRD schemas against a live cluster before mutating release state, use these inspection and dry-run commands:

```bash
# Print the rendered (invalid) YAML too, so you can see the broken document,
# when `helm template` reports "YAML parse error on <file>: line N"
helm template apollo11 "$C" -f "$C/values-dev.yaml" --debug

# Render one template only (fast feedback while editing)
helm template apollo11 "$C" -f "$C/values-dev.yaml" -s templates/apps/booking.yaml

# Inspect chart metadata, default values and JSON schema without installing
helm show chart  "$C"
helm show values "$C" | head -n 30
helm show all    "$C" | head -n 40

# Validate rendered manifests against live kube-apiserver CRDs & webhooks without saving a revision:
# - On an existing release, --reuse-values keeps what apply.sh passed (values-dev.yaml, image.tag, bundleInstall=false)
helm upgrade apollo11 "$C" -n apollo-airlines-apps --reuse-values --dry-run=server
# - Or pass -f and keep apply.sh's bundle flags explicitly (otherwise Helm tries to own Envoy/MetalLB objects)
helm upgrade apollo11 "$C" -n apollo-airlines-apps -f "$C/values-dev.yaml" --install --dry-run=server \
  --set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false
```

Both invalid commands abort immediately with `values don't meet the specifications of the schema(s)`, naming the offending path (`at '/apps/booking/replicas': minimum: got 0, want 1`).

:::warning[Pass the same flags the release was installed with]
`scripts/apply.sh` installs with `--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false` because it applies those bundles itself. `values.yaml` defaults both to `true`. An upgrade or dry-run with `-f values-dev.yaml` but without those two flags renders the ~45,000-line Envoy Gateway and MetalLB bundles into the release, which then fights the copies `apply.sh` applied. Use `--reuse-values`, or repeat every `--set` from `apply.sh`.
:::

### Preview an upgrade as a diff

`--dry-run=server` proves the manifests are *accepted*; it does not show *what changes*. To review a change like a pull request, render the new manifests with the release's current values and diff them against the live cluster:

```bash
C=stages/stage5/helm/apollo11; NS=apollo-airlines-apps
helm get values apollo11 -n $NS -o yaml > /tmp/current.yaml   # values YOU supplied (-f and --set)
helm get values apollo11 -n $NS --all | head -n 20             # computed: chart defaults + yours

helm template apollo11 $C -n $NS -f /tmp/current.yaml \
  --set probes.readiness.periodSeconds=10 \
  | kubectl diff -n $NS -f - | grep -E '^[-+] ' | head -n 20
# exit code 0 = no change, 1 = differences shown
```

- `helm get values` shows only user-supplied values; `--all` adds the chart defaults. Use the first as the base for a new upgrade, the second to answer "what is this release actually running with?".
- The [helm-diff plugin](https://github.com/databus23/helm-diff) (`helm diff upgrade apollo11 $C --reuse-values --set ...`) wraps the same idea. It is not installed by `mise.toml`.
- `--reuse-values` keeps the previous release's values but ignores **new defaults** added to a newer chart version's `values.yaml`. `--reset-then-reuse-values` (chart defaults first, then the previous release's values on top) avoids that; `--reset-values` drops the previous values completely.

Here is how `stages/stage5/helm/apollo11/values.schema.json` (trimmed) defines those rules using JSON Schema Draft-07:

```json
{
  "$schema": "https://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["image", "apps", "frontend"],
  "properties": {
    "image": {
      "type": "object",
      "required": ["repository", "pullPolicy", "tag"],
      "properties": {
        "pullPolicy": { "enum": ["Always", "IfNotPresent", "Never"] }
      }
    },
    "apps": {
      "type": "object",
      "properties": {
        "booking": { "$ref": "#/definitions/app" }
      }
    }
  },
  "definitions": {
    "app": {
      "type": "object",
      "required": ["tier", "port", "replicas"],
      "properties": {
        "tier":     { "enum": ["default", "flagship", "low", "edge"] },
        "port":     { "type": "integer", "minimum": 1, "maximum": 65535 },
        "replicas": { "type": "integer", "minimum": 1 }
      }
    }
  }
}
```

- **`type` & `minimum` / `maximum`:** Enforce integer types and bounds (`replicas >= 1`, `1 <= port <= 65535`).
- **`required`:** Rejects missing keys before templates fail with nil-pointer errors.
- **`enum`:** Restricts strings to an explicit allowlist (`tier` and `pullPolicy`), catching typos locally.

:::tip[Hands-on authoring lab (`learner-work/stage5/`)]
Practice editing `values.yaml`, `_helpers.tpl`, `booking.yaml`, and `values.schema.json` yourself completely offline before touching the cluster:
```bash
cp -R learner-work/stage5/starter learner-work/stage5/work
bash learner-work/stage5/check.sh
```
:::

## Step 5: Install, break a release, roll back, and run `helm test`

Tear down Stage 4 cleanly, deploy Stage 5 in Helm mode, and inspect what Helm stored in the cluster:

```bash
bash stages/stage4/scripts/teardown.sh
bash stages/stage5/scripts/apply.sh --env dev --mode helm

helm list -n apollo-airlines-apps
helm history apollo11 -n apollo-airlines-apps
helm get values apollo11 -n apollo-airlines-apps
helm get manifest apollo11 -n apollo-airlines-apps | head -n 25
helm get manifest apollo11 -n apollo-airlines-apps --revision 1 >/dev/null
helm get all apollo11 -n apollo-airlines-apps | head -n 30
kubectl get secret -n apollo-airlines-apps -l owner=helm
```

You will see `sh.helm.release.v1.apollo11.v1`—a Secret storing the compressed chart, merged values, hooks, and rendered YAML for revision `1` (`helm get manifest --revision N` and `helm get all` read directly from it).

### How an upgrade changes live objects (Helm 4: server-side apply)

First, the core idea behind **Server-Side Apply (SSA):** classic client-side `kubectl apply` computes a 3-way merge locally and stores the entire previous YAML in a `kubectl.kubernetes.io/last-applied-configuration` annotation (which overflows `etcd`'s 262 KiB annotation cap on large CRDs). **Server-Side Apply** moves merge tracking into `kube-apiserver` itself, storing field-by-field ownership inside `metadata.managedFields` per **field manager** so two tools or controllers never silently clobber each other's fields.

The Release Secret holds the **previous manifest**; the upgrade produces the **new manifest**. Comparing the two tells Helm which objects were removed from the chart, so it can **delete** them. How the remaining objects are created or updated depends on the Helm major version and the apply method recorded on the release:

| | Helm 3 (`--server-side=false`) | Helm 4 (the course and CI use `v4.3.1`) |
|---|---|---|
| Apply method | Client-side **3-way strategic merge**: old manifest + live object + new manifest, patch computed in `helm` (used for releases first installed with Helm 3 or `--server-side=false`) | **Server-side apply (SSA)** for new installs (`helm install --server-side` defaults to `true`); `helm upgrade --server-side=auto` keeps whatever method the release was installed with |
| Who owns a field & live-only fields | Not tracked; last writer wins (fields defaulted in the cluster survive because they are absent from old/new manifests) | `kube-apiserver` records a **field manager** per field in `metadata.managedFields` (`manager: helm`, `operation: Apply`); fields Helm never set, such as `Service.spec.clusterIP`, stay with their owner |
| Someone else changed a field Helm also sets | Helm silently overwrites it | Upgrade **fails** with `conflict with "kubectl-patch" ... .spec.replicas` until you remove the drift or pass `--force-conflicts` |

Under Helm 4, a fresh `apply.sh` install therefore uses server-side apply. See the field managers on Apollo's `booking` Deployment:

```bash
kubectl get deploy booking -n apollo-airlines-apps -o yaml --show-managed-fields \
  | grep -E 'manager:|operation:'
# manager: helm                      operation: Apply   (fields from the chart)
# manager: kube-controller-manager   operation: Update  (status)
```

Observed on a scratch release with Helm `v4.3.1`: after `kubectl patch deploy ... -p '{"spec":{"replicas":4}}'`, `helm upgrade --set replicas=2` failed with `Apply failed with 1 conflict: conflict with "kubectl-patch" using apps/v1: .spec.replicas` and recorded a `failed` revision; rerunning with `--force-conflicts` took the field back. That conflict is the SSA version of "two owners for one field", the same problem Argo CD and an HPA create in later stages.

- **Auto-restarting Pods on `ConfigMap`/`Secret` changes in Helm:** Unlike Kustomize's hashed `configMapGenerator`, plain Helm updates to a `ConfigMap` don't change the Deployment's `spec.template`. Production charts add a template checksum annotation inside `spec.template.metadata.annotations` (`checksum/config: {{ include (print $.Template.BasePath "/config/configmap.yaml") . | sha256sum }}`) so any config change automatically triggers a rolling update.

Now prove why **`STATUS: deployed` does not mean healthy Pods**:

```bash
C=stages/stage5/helm/apollo11; NS=apollo-airlines-apps

# 1. Ship a broken tag WITHOUT --wait
helm upgrade apollo11 "$C" -n "$NS" --reuse-values --set image.tag=v999-missing
helm status apollo11 -n "$NS" | grep -E 'STATUS|REVISION'   # deployed, revision 2!
kubectl rollout status deploy/booking -n "$NS" --timeout=10s || true
kubectl get pods -n "$NS" | grep -E 'ImagePull|ErrImage'     # new Pods stuck pulling v999-missing

# 2. Roll back to revision 1 with --wait, then verify with helm test
helm rollback apollo11 1 -n "$NS" --wait
helm history apollo11 -n "$NS"                               # revision 3: "Rollback to 1"
helm test apollo11 -n "$NS" --logs                           # runs templates/tests/smoke-test.yaml
```

Notice `--reuse-values` keeps the `dev` overrides already stored on the release while changing only `image.tag` (without `--reuse-values`, `helm upgrade` falls back to bare `values.yaml` defaults unless you pass `-f values-dev.yaml` again). In production scripts, always pair `helm upgrade` with health flags:

| Flag (Helm 4) | Waits for readiness? | Behavior on failure |
|---|---|---|
| *(no `--wait`)* | No (strategy `hookOnly`: waits only for hook Pods/Jobs) | Reports `deployed` as soon as `kube-apiserver` accepts the YAML, even if Pods fail |
| `--wait` (same as `--wait=watcher`) | Yes, watches each resource's status until Ready, up to `--timeout` (default `5m`) | Marks the revision `failed` without auto-reverting |
| `--wait --wait-for-jobs` | Also waits for Jobs to complete (`apply.sh` uses this for the seed Jobs) | Same as `--wait` |
| `--rollback-on-failure` *(Helm 4)* / `--atomic` *(Helm 3; deprecated alias in Helm 4)* | Yes (turns on `--wait=watcher`) | Marks the revision `failed`, then automatically rolls back to the last good revision |

`--wait=legacy` restores Helm 3's polling behaviour. Observed with Helm `v4.3.1`: an upgrade to a missing image with `--wait --timeout 30s` ended `Error: UPGRADE FAILED: resource Deployment/<ns>/<name> not ready. status: InProgress ... context deadline exceeded`, and the same upgrade with `--rollback-on-failure` ended `release ... failed, and has been rolled back due to rollback-on-failure being set`, leaving `failed` then `deployed  Rollback to N` in `helm history`.

### Release statuses and what they block

| `STATUS` (in `helm list`, `helm status`, `helm history`) | Meaning | Can you upgrade? |
|---|---|---|
| `deployed` | The current revision; objects were accepted (not necessarily healthy) | Yes |
| `superseded` | An older revision that was replaced | n/a (rollback target) |
| `failed` | Apply or `--wait` failed for this revision | Yes: `helm upgrade` works again, even if the release's **only** revision failed |
| `pending-install` / `pending-upgrade` / `pending-rollback` | A Helm command started and never finished (Ctrl-C, killed CI job, lost connection) | **No**: `another operation (install/upgrade/rollback) is in progress` |
| `uninstalling` / `uninstalled` | `helm uninstall` in progress / finished with `--keep-history` | No / reinstall |

Helm 4 `helm list` has no `-a`; filter with `--deployed`, `--failed`, `--pending`, `--superseded` or `--uninstalled`. Recovery recipes for each stuck state are in [Operate Helm, Task 5](../../operate/helm.md#task-5-recover-a-release-stuck-in-pending-upgrade).

When you want to remove the release directly without running `teardown.sh`:

```bash
helm uninstall apollo11 -n apollo-airlines-apps --wait
# Optional: keep release Secrets so `helm history` / `helm rollback` still work after uninstall
# helm uninstall apollo11 -n apollo-airlines-apps --keep-history --wait
```

By default, `helm uninstall` deletes every Kubernetes object tracked by the release *and* purges the `sh.helm.release.v1.apollo11.*` Secrets (namespaces and non-chart objects like `apollo-edge-tls` remain). Pass `--keep-history` if you need to inspect `helm get manifest` or `helm rollback` to an uninstalled revision later.

## Chart lifecycle edges: Hooks, `crds/`, and Subcharts

### 1. Helm Hooks (`helm.sh/hook`)

Standard templates apply together during an upgrade. When a `Job` or `Pod` must run *before* or *after* a release event (schema migrations, backup snapshots, or smoke tests), annotate it as a **Helm Hook**:

- **Lifecycle phases (`helm.sh/hook`):** `pre-install`, `post-install`, `pre-upgrade`, `post-upgrade`, `pre-delete`, `post-delete`, and `test` (run manually via `helm test <release>`, as in Apollo's `templates/tests/smoke-test.yaml`). Multiple phases can be comma-separated (e.g., `pre-install,pre-upgrade`).
- **Ordering (`helm.sh/hook-weight`):** An integer string (default `"0"`) sorted ascending (`"-5"` → `"0"` → `"5"`) within the same hook phase; Helm waits for each hook Job/Pod to finish before advancing.
- **Cleanup (`helm.sh/hook-delete-policy`):** Controls when Helm deletes the hook resource: `before-hook-creation` (default when omitted—deletes any leftover Pod/Job from the last run right before creating the new one), `hook-succeeded`, and `hook-failed`.

Because hooks run outside normal release tracking, `helm uninstall` does **not** remove hook resources unless they also carry `post-delete` or a `hook-delete-policy` (such as `hook-succeeded`) cleaned them up. Argo CD renders charts with `helm template` and never runs Helm's own hook machinery, but it **maps** most Helm hooks onto its own phases (`pre-install`/`pre-upgrade` → `PreSync`, `post-install`/`post-upgrade` → `PostSync`, and `helm.sh/hook-weight` → sync wave) while ignoring hooks with no Argo equivalent, including `test` and rollback hooks—which is why Apollo's `smoke-test.yaml` Pod never runs under Argo CD ([GitOps and ownership](./gitops-and-ownership)).

### 2. The `crds/` folder lifecycle trap

Helm supports placing raw CustomResourceDefinition YAML inside a chart's top-level `crds/` directory, with strict caveats:

- Applied **once** on initial `helm install` only if the CRD does not already exist in the cluster.
- **Never templated** (no `{{ .Values... }}` allowed inside `crds/`).
- **Never upgraded** by `helm upgrade` and **never deleted** by `helm uninstall` (deleting a CRD cascade-deletes every custom resource of that kind cluster-wide).

That is why Apollo keeps Envoy Gateway and MetalLB CRDs in `bundles/` outside the chart (installed before `helm upgrade --install` with `--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false`)—both so CRDs are established before custom resources validate and so huge third-party CRD YAML does not hit Kubernetes' 1 MiB Secret limit on `sh.helm.release.v1.*`.

### 3. Subcharts, packaging, and OCI registries

Larger charts compose reusable dependencies (such as PostgreSQL or Redis) rather than duplicating templates, and ship versioned `.tgz` bundles through OCI container registries:

- **`Chart.yaml` `dependencies:` + `charts/`:** Declaring a dependency (`name`, `version`, `repository`) lets `helm dependency update` download the `.tgz` archive into `charts/`.
- **Scoping overrides to a subchart:** Inside the parent `values.yaml`, keys nested under the subchart's name (or `alias`) pass down to that subchart only—for example, `redis.architecture: standalone` becomes `.Values.architecture` inside the `redis` subchart.
- **Sharing via `global:`:** Keys under `global:` in the parent `values.yaml` are visible at `.Values.global.*` to **both** the parent chart and every subchart (ideal for shared `imagePullSecrets` or environment names).

Apollo's chart has **no** `dependencies:` (third-party pieces are vendored in `bundles/`), so `helm dependency update` on it does nothing. Build a two-chart example in `/tmp` instead (verified with Helm `v4.3.1`):

```bash
mkdir -p /tmp/deps/hello-helm/templates && cd /tmp/deps
cat > hello-helm/Chart.yaml <<'EOF'
apiVersion: v2
name: hello-helm
version: 0.1.0
EOF
echo 'greeting: "hello from the subchart"' > hello-helm/values.yaml
cat > hello-helm/templates/cm.yaml <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-greeting
data:
  message: {{ .Values.greeting | quote }}
  env: {{ .Values.global.env | default "unset" | quote }}
EOF

helm create parent >/dev/null            # scaffold: Chart.yaml, values.yaml, templates/, charts/
cat >> parent/Chart.yaml <<'EOF'
dependencies:
  - name: hello-helm
    version: 0.1.0
    repository: file://../hello-helm     # or https://<repo> / oci://<registry>/<path>
    condition: hello-helm.enabled        # parent value that switches the subchart on/off
EOF
cat >> parent/values.yaml <<'EOF'
global:
  env: dev                               # visible to parent AND subchart as .Values.global.env
hello-helm:                              # everything under the subchart's name goes to it
  enabled: true
  greeting: "hello from the parent"
EOF

helm dependency update parent            # downloads into parent/charts/, writes parent/Chart.lock
ls parent/charts                         # hello-helm-0.1.0.tgz
helm template demo parent | grep -A3 'name: demo-greeting'
helm template demo parent --set hello-helm.greeting=cli | grep message      # message: "cli"
helm template demo parent --set hello-helm.enabled=false | grep -c greeting # 0
helm package parent -d /tmp/deps        # writes /tmp/deps/parent-0.1.0.tgz
cd - && rm -rf /tmp/deps
```

Expected: `message: "hello from the parent"` and `env: "dev"` in the default render.

- `helm dependency update` re-resolves version ranges and rewrites `Chart.lock`; `helm dependency build` installs exactly what `Chart.lock` pins (use it in CI). Both refresh every configured repo first; add `--skip-refresh` to skip that.
- Commit `Chart.yaml` and `Chart.lock`; treat `charts/*.tgz` as build output.

Publishing to an OCI registry (needs a registry you can push to; not run in this course):

Apollo's `Chart.yaml` declares no `dependencies:`, so `helm dependency update` has nothing to fetch for it. The command matters for charts that do declare them:

```bash
# Package and push/pull via OCI
helm package stages/stage5/helm/apollo11 -d /tmp          # writes /tmp/apollo11-1.0.0.tgz
helm registry login ghcr.io -u <github-user>
helm push /tmp/apollo11-1.0.0.tgz oci://ghcr.io/<owner>/charts
helm pull oci://ghcr.io/<owner>/charts/apollo11 --version 1.0.0
```

<details>
<summary>What Helm still does not solve (covered in later chapters)</summary>

Helm runs only when a human or CI script invokes it—it **never watches for manual `kubectl edit` drift** afterwards (that belongs to **Argo CD** in [GitOps and ownership](./gitops-and-ownership)), and **`helm rollback` never undoes database rows or schema migrations** in PostgreSQL (covered in [Promotion and rollback](./promotion-and-rollback)).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: rendering and Helm"
  questions={[
    {
      question: "In booking.yaml, why does Stage 5 put app.kubernetes.io/version inside metadata.labels and podLabels, but omit it from spec.selector.matchLabels?",
      options: [
        "Helm templates cannot read Chart.AppVersion inside spec.",
        "Deployment.spec.selector is immutable after creation; changing matchLabels on an appVersion bump would fail upgrades.",
        "kubelet forbids version labels on Pods."
      ],
      answer: 1,
      explanation: "Keep matchLabels minimal and stable (e.g., app: booking) while versioned metadata lives on metadata.labels and template labels."
    },
    {
      question: "Why use nindent 4 instead of indent 4 after include \"apollo11.labels\" .?",
      options: [
        "nindent inserts a leading newline before indenting every line of the multi-line helper output cleanly under the parent key.",
        "indent only works on numbers.",
        "nindent validates JSON Schema."
      ],
      answer: 0,
      explanation: "indent indents on the current line without a newline first, which merges the first emitted key onto labels: and breaks YAML."
    },
    {
      question: "If values.yaml defines a list of two items and values-prod.yaml defines a list of one item under the same key, what is the merged result?",
      options: [
        "A three-item concatenated list.",
        "The one-item list from values-prod.yaml—YAML maps deep-merge, while lists replace completely.",
        "A schema error."
      ],
      answer: 1,
      explanation: "Always remember: maps deep-merge key by key, whereas lists are replaced wholesale by the later layer."
    },
    {
      question: "You run helm upgrade apollo11 ... --set image.tag=v999-missing WITHOUT --wait, and helm status reports deployed. What actually happened?",
      options: [
        "All new Pods are proven Healthy.",
        "kube-apiserver accepted the manifests, so Helm wrote revision N+1 as deployed even while new Pods stall in ImagePullBackOff.",
        "Helm automatically rolled back."
      ],
      answer: 1,
      explanation: "Always pass --wait (or --rollback-on-failure in Helm 4) and run helm test rather than trusting deployed alone."
    },
    {
      question: "With Helm 4, someone ran kubectl patch deploy/booking to set replicas to 5. Your next helm upgrade fails with 'conflict with \"kubectl-patch\" ... .spec.replicas'. Why?",
      options: [
        "Helm 4 uses server-side apply; kube-apiserver now records kubectl-patch as the manager of .spec.replicas, and Helm refuses to take the field without --force-conflicts.",
        "The chart's values.schema.json forbids 5 replicas.",
        "Helm 4 cannot upgrade Deployments that were scaled."
      ],
      answer: 0,
      explanation: "Remove the drift (or decide the chart should not set the field), or rerun with --force-conflicts to take ownership back."
    },
    {
      question: "helm history shows the latest revision as pending-upgrade after a CI job was killed. What is the first recovery step?",
      options: [
        "Run helm upgrade again; it retries automatically.",
        "helm rollback to the last good revision (check its values with helm get values --revision N first); Helm allows a rollback over a pending revision.",
        "Delete the namespace."
      ],
      answer: 1,
      explanation: "Any new upgrade is refused with 'another operation is in progress'. Rollback creates a new revision and clears the lock."
    }
  ]}
/>

**Practise it:** [Operate Helm](../../operate/helm.md) walks through a hand-typed install, a previewed values change, rollback, a stuck `pending-upgrade`, template error drills and authoring a new value.

Next: [Kustomize comparison](./kustomize-comparison) compares Helm templates against Kustomize's template-free YAML overlays.
