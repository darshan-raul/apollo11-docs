---
title: "Rendering and Helm"
description: "Learn Helm from scratch by building a minimal chart, reading Apollo's Go templates and _helpers.tpl, checking value layering and JSON schemas, and running a live upgrade, rollback, and helm test."
---

# Rendering and Helm

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Build and render a **3-file Helm chart from scratch** so template syntax makes sense before touching Apollo's chart.
- Understand how Apollo's chart organizes `Chart.yaml`, `values*.yaml`, `values.schema.json`, `_helpers.tpl`, and 20 templates.
- Read Go template syntax (`{{ .Values }}`, `{{- ... -}}`, `index`, `if`/`with`, `include ... | nindent`) and learn why immutable `matchLabels` stay separate from version labels.
- Test value precedence and `values.schema.json` offline, then install Stage 5, ship a broken release, roll back cleanly, and run `helm test`.
:::

## Why Helm exists

By the end of Stage 4, Apollo Airlines takes 55 hand-written YAML files. That creates three immediate headaches as soon as you add `dev`, `staging`, and `prod`:

1. **Copy-paste drift:** Probes, `terminationGracePeriodSeconds`, and resource tiers are repeated across six Deployments. Updating a readiness interval requires six manual edits.
2. **Environment sprawl:** `dev` wants `1` replica and local `:latest` images; `prod` wants `3` replicas, pinned registry tags, and `PodDisruptionBudget`s.
3. **No release-level undo:** `kubectl rollout undo` reverts a single Deployment, not "everything we shipped together across apps, routes, ConfigMaps, and PDBs".

Helm solves two distinct jobs: **rendering** (turning templates + values into plain YAML locally) and **release management** (installing, versioning, testing, and rolling back the whole bundle on the cluster). Crucially, `kube-apiserver` never sees a Helm template—it only receives plain rendered Kubernetes YAML.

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

Five template patterns explain 90% of real-world Helm charts:

1. **Variables and dynamic map lookup (`$appCfg := index .Values.apps $name`):** Because `booking` sets `tier: flagship`, `index .Values.tiers $appCfg.tier` looks up `{cpu: 200m, memory: 256Mi}` from one shared `tiers` table.
2. **Whitespace trimming (`{{- ... -}}`):** The hyphen strips whitespace/newlines around directives so control logic doesn't emit blank lines that break indentation.
3. **Conditionals (`if` and `with`):** `{{- if $appCfg.priorityClassName }}` skips the field if empty; `{{- with .Values.probes.readiness }}` shifts the `.` scope inside the block so `.periodSeconds` refers to `probes.readiness.periodSeconds`.
4. **Named helpers + indentation (`include "apollo11.labels" . | nindent 4`):** `templates/_helpers.tpl` defines reusable blocks (`apollo11.labels`, `apollo11.podLabels`). Because `include` returns multi-line YAML starting at column 0, you pipe to **`nindent 4`** (newline + indent 4 spaces on every line), whereas `indent 4` fails by indenting on the existing line. Passing multiple arguments uses `(dict "root" . "name" $name)`.
5. **Immutable selectors stay version-free:** Notice `app.kubernetes.io/version` appears in `metadata.labels` and `podLabels`, **not** in `spec.selector.matchLabels`. `Deployment.spec.selector` is immutable after creation—putting chart or app versions inside `matchLabels` would break future upgrades!

## Step 4: Value layering and `values.schema.json` (offline lab)

Helm merges inputs left to right—**later wins**: `values.yaml` → each `-f <file>` in order → `--set` flags.
Remember the crucial merge rule: **maps deep-merge; lists replace completely.** Overriding `apps.booking.replicas: 3` in `values-prod.yaml` keeps `apps.booking.port` and `tier` from `values.yaml`, whereas supplying a YAML list overwrites the entire earlier list.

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

Both invalid commands abort immediately with `values don't meet the specifications of the schema(s)`, naming the offending path (`/apps/booking/replicas`).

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
kubectl get secret -n apollo-airlines-apps -l owner=helm
```

You will see `sh.helm.release.v1.apollo11.v1`—a Secret holding the compressed chart, merged values, and rendered YAML for revision `1`. That stored Secret is why `helm history` and `helm rollback` work across the whole application stack.

Now prove why **`STATUS: deployed` does not mean healthy Pods**:

```bash
C=stages/stage5/helm/apollo11; NS=apollo-airlines-apps

# 1. Ship a broken tag WITHOUT --wait
helm upgrade apollo11 "$C" -n "$NS" --reuse-values --set image.tag=v999-missing
helm status apollo11 -n "$NS" | grep -E 'STATUS|REVISION'   # deployed, revision 2!
kubectl get pods -n "$NS" | grep -E 'ImagePull|ErrImage'     # new Pods stuck pulling v999-missing

# 2. Roll back to revision 1 with --wait, then verify with helm test
helm rollback apollo11 1 -n "$NS" --wait
helm history apollo11 -n "$NS"                               # revision 3: "Rollback to 1"
helm test apollo11 -n "$NS" --logs                           # runs templates/tests/smoke-test.yaml
```

Notice `--reuse-values` keeps the `dev` overrides already stored on the release while changing only `image.tag` (without `--reuse-values`, `helm upgrade` falls back to bare `values.yaml` defaults unless you pass `-f values-dev.yaml` again). In production scripts, always pair `helm upgrade` with health flags:

| Flag | Waits for Pod readiness? | Behavior on failure |
|---|---|---|
| *(none)* | No | Reports `deployed` as soon as `kube-apiserver` accepts YAML (even if Pods fail). |
| `--wait` | Yes (up to `--timeout`) | Marks release `failed` without auto-reverting. |
| `--rollback-on-failure` *(Helm 4)* / `--atomic` *(Helm 3)* | Yes | Marks release `failed` and automatically rolls back to the last good revision. |

<details>
<summary>Under the hood (optional): three-way merges, external CRDs, and what Helm does not handle</summary>

1. **Three-way strategic merge:** On upgrade, Helm compares the previous release's stored manifest, live objects in `kube-apiserver`, and the newly rendered manifest so removed templates get pruned automatically.
2. **Why Envoy Gateway and MetalLB CRDs install outside the chart:** CRDs must be established in `kube-apiserver` *before* custom resources (`Gateway`, `IPAddressPool`) can be validated, and huge third-party CRD YAML can bump against Kubernetes' 1 MiB Secret size limit on `sh.helm.release.v1.*`. That is why `apply.sh` applies `bundles/` first and passes `--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false`.
3. **What Helm does not do:** Helm runs only when you invoke it—it **never watches for manual `kubectl edit` drift** afterwards (that belongs to **Argo CD** in Chapter 4), and **`helm rollback` never undoes database rows or migrations** in PostgreSQL.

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
    }
  ]}
/>

Next: [Kustomize comparison](./kustomize-comparison) compares Helm templates against Kustomize's template-free YAML overlays.
