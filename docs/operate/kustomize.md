---
title: "Operate Kustomize"
description: "Run Apollo11's Stage 5 Kustomize overlays by hand: render, diff and apply, author strategic-merge and JSON 6902 patches, build a component, roll back without leaving orphans, and debug patch and path errors."
---

# Operate Kustomize

*Stage 5 · Payload Integration · operating guide*

This page is the hands-on companion to [Kustomize comparison](../learn/delivery/kustomize-comparison.md) and Step 5 of the [Stage 5 walkthrough](../stage-5.md). It uses the real overlays in `stages/stage5/overlays/` (`base/`, `dev/`, `staging/`, `prod/`).

**You will be able to:**

- Render, diff, apply and delete an overlay, and read what each overlay changes.
- Write strategic-merge and JSON 6902 patches and check that they hit their target.
- Package an optional feature as a Kustomize component.
- Roll back an overlay change without leaving orphaned objects.
- Read and fix the common Kustomize errors.

:::caution[Unverified]
These tasks have not been run live on the pinned commit as written here. Paths and names were checked against `stages/stage5/overlays/` and `scripts/apply.sh`. The transformer order was checked against the kustomize source. Expected outputs are what the files imply; exact error wording can differ between `kubectl` versions.
:::

## Before you start

```bash
cd Apollo11
O=stages/stage5/overlays
kubectl version --client | grep -i kustomize      # kubectl's built-in Kustomize version
```

Tasks 1–3 and 6 need no cluster. Tasks 4–5 need the Kustomize install from the walkthrough:

```bash
bash stages/stage5/scripts/teardown.sh --mode helm          # one installer at a time
bash stages/stage5/scripts/apply.sh --mode kustomize --env dev --skip-build
```

`apply.sh --mode kustomize` installs the Envoy Gateway and MetalLB bundles, creates both namespaces and the TLS Secret, then applies the rendered overlay. Bare `kubectl apply -k` on a clean cluster fails without those.

## Task 1: Render and read an overlay

```bash
kubectl kustomize $O/dev  > /tmp/k-dev.yaml
kubectl kustomize $O/prod > /tmp/k-prod.yaml
grep -c '^kind:' /tmp/k-dev.yaml /tmp/k-prod.yaml            # dev 63, prod 65 (two PDBs)
grep '^kind:' /tmp/k-dev.yaml | sort | uniq -c               # count by object kind
grep -c '^kind: PodDisruptionBudget' /tmp/k-prod.yaml          # 2
grep 'image:' /tmp/k-prod.yaml | sort -u | head -3             # ghcr.io/darshan-raul/apollo11/stage5/...:v1.0.0
diff /tmp/k-dev.yaml /tmp/k-prod.yaml | head -40               # compare two environments
```

Inspect a single object from a rendered stream, or check what is live when Kustomize stores no release record:

```bash
kubectl kustomize $O/prod | python3 -c 'import sys,yaml; [print(yaml.safe_dump(d)) for d in yaml.safe_load_all(sys.stdin) if d and d["kind"]=="Deployment" and d["metadata"]["name"]=="search"]'
kubectl get deploy -n apollo-airlines-apps -L environment,app.kubernetes.io/managed-by
kubectl diff -k $O/dev; echo "exit=$?"                         # 0 = matches cluster, 1 = diffs
```

When editing an overlay locally, diff before and after (`git stash && kubectl kustomize $O/dev > /tmp/before.yaml && git stash pop` then `diff -u /tmp/before.yaml <(kubectl kustomize $O/dev)`) before running `kubectl diff -k`.

What each overlay is allowed to change, from its `kustomization.yaml`:

| Field | dev | prod |
|---|---|---|
| `labels` (`includeSelectors: false`) | `environment: dev` | `environment: prod` |
| `replicas` | 1 per app | 3 per app |
| `images` | `newTag: latest` | `newName: ghcr.io/…/stage5/<svc>`, `newTag: v1.0.0` |
| `resources` | `../base` | `../base`, `pdb.yaml` |
| `patches` | none | JSON 6902 `imagePullPolicy: Always`, regex target on six Deployments |

Only `overlays/base/kustomization.yaml` and `generated.yaml` feed the base. The files under `overlays/base/apps/` and `overlays/base/ui/` are not referenced by any `kustomization.yaml`, so editing them changes nothing.

## Task 2: Write patches and prove they landed

Create a lab overlay on top of dev, inside the repo so relative paths stay within the load root. Delete it at the end.

```bash
mkdir -p $O/lab
cat > $O/lab/kustomization.yaml <<'EOF'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../dev
patches:
  - path: booking-canary.yaml
EOF
```

**Your task:** without looking ahead, write:

1. `booking-canary.yaml`, a strategic-merge patch that adds the Pod annotation `apollo.airlines/release-channel: canary` to Deployment `booking`.
2. An inline JSON 6902 patch that sets `readinessProbe.periodSeconds` to `10` on the first container of **both** `booking` and `search`, with one regex target.

Acceptance check:

```bash
kubectl kustomize $O/lab > /tmp/k-lab.yaml
diff /tmp/k-dev.yaml /tmp/k-lab.yaml
# booking gains the annotation; booking and search readiness periodSeconds 5 -> 10; nothing else
```

<details>
<summary>One working answer</summary>

```yaml
# stages/stage5/overlays/lab/booking-canary.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: booking
  namespace: apollo-airlines-apps
spec:
  template:
    metadata:
      annotations:
        apollo.airlines/release-channel: canary
```

Append to `lab/kustomization.yaml` under `patches:`:

```yaml
  - patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/readinessProbe/periodSeconds
        value: 10
    target:
      kind: Deployment
      name: (booking|search)
```
</details>

- **Strategic merge:** partial YAML, matched by kind, name and namespace. List items such as containers merge by their `name` key.
- **JSON 6902:** explicit operations on a JSON Pointer path. Use it for positional edits (`containers/0`) and to hit several objects with one `target`.
- **Order matters for names:** `patches:` run *before* the namespace, prefix/suffix, label, replica and image transformers. Patches therefore match the base's names, not prefixed ones.

## Task 3: Package an optional feature as a component

A **component** (`kind: Component`) is a reusable bundle of resources and patches that any overlay can opt into, like Apollo's prod-only PDBs.

```bash
mkdir -p $O/components/pdb
cp $O/prod/pdb.yaml $O/components/pdb/pdb.yaml
cat > $O/components/pdb/kustomization.yaml <<'EOF'
apiVersion: kustomize.config.k8s.io/v1alpha1
kind: Component
resources:
  - pdb.yaml
EOF
cat >> $O/lab/kustomization.yaml <<'EOF'
components:
  - ../components/pdb
EOF
kubectl kustomize $O/lab | grep -c '^kind: PodDisruptionBudget'     # 2
```

Note the `v1alpha1` API version: components still use it. A component directory is a kustomization, so an overlay may reference it from outside its own folder. Loose *files* outside the overlay root are refused (Task 6, drill B).

## Task 4: Preview and apply a change on the cluster

```bash
kubectl diff -k $O/lab | head -40       # exit 1 = differences; shows annotation, probe, two new PDBs
kubectl apply -k $O/lab
kubectl get pdb -A | grep apollo        # booking-pdb, frontend-pdb
kubectl get deploy booking -n apollo-airlines-apps \
  -o jsonpath='{.spec.template.metadata.annotations}{"\n"}'          # release-channel: canary
```

With 1 dev replica and `minAvailable: 2`, the PDB allows zero disruptions. `kubectl get pdb` shows `ALLOWED DISRUPTIONS 0`, and a node drain would now block. That is the reason Apollo keeps PDBs out of dev.

## Task 5: Roll back without leaving orphans

Kustomize keeps no release record. Rolling back means applying the previous YAML. Remove the component and the patches, then apply again:

```bash
cat > $O/lab/kustomization.yaml <<'EOF'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../dev
EOF
kubectl apply -k $O/lab
kubectl get pdb -A | grep apollo        # both PDBs are STILL there
```

`kubectl apply` creates and updates objects; it never deletes an object just because it left the YAML. The annotation and probe went back, but the PDBs are orphans. Remove them deliberately:

```bash
kubectl delete -f $O/components/pdb/pdb.yaml     # deletes exactly what the component declared
kubectl get pdb -A | grep apollo || echo "no apollo PDBs"
```

| Way to clean up removed objects | Trade-off |
|---|---|
| `kubectl delete -f <the removed file>` or `kubectl delete <kind> <name>` | Explicit and safe; you must remember what was removed |
| `kubectl apply -k <overlay> --prune -l <overlay-label>` | Deletes labelled objects missing from the new render; never use `app.kubernetes.io/managed-by=kustomize` alone if dev/staging/prod share a namespace (it would prune across environments); add an overlay-specific label first |
| `KUBECTL_APPLYSET=true kubectl apply -k <overlay> -n <ns> --prune --applyset=<name>` | ApplySet (alpha): tracks membership in a parent Secret and prunes objects removed from the overlay |
| Argo CD with `prune: true` | Tracks what it applied and deletes what left Git; see [Operate Argo CD](./argocd.md) |

Clean up the lab:

```bash
rm -rf $O/lab $O/components
git status --short stages/stage5/overlays        # empty
```

## Task 6: Break it and read the error

Recreate a minimal lab first: `mkdir -p $O/lab && printf 'resources:\n  - ../dev\n' > $O/lab/kustomization.yaml`.

**Drill A: patch matches nothing (including `namePrefix`).**
- A strategic-merge patch *file* whose `metadata.name` is `bookings` fails loudly: `no matches for Id Deployment.v1.apps/bookings...; failed to find unique target for patch`.
- A `target:` selector that matches nothing (for example `name: bookings`, or targeting `perf-search` when `namePrefix: perf-` is set) is **silently skipped**, because patches run before `namePrefix`. Always diff the render after adding a patch; target the base name `search` instead.

**Drill B: file outside the load root.** Add `- ../prod/pdb.yaml` to `resources:`.

```bash
kubectl kustomize $O/lab
# Error: ... security; file '.../overlays/prod/pdb.yaml' is not in or below '.../overlays/lab'
```

Fix: reference a directory that has its own `kustomization.yaml` (a base or component), or copy the file into the overlay. `--load-restrictor LoadRestrictionsNone` also works, but it hides the problem.

**Drill C: selector labels.** Replace the dev `labels:` block in a copy with the deprecated `commonLabels: {environment: lab}`, then `kubectl apply -k`. Expected: `Deployment.apps "booking" is invalid: spec.selector: Invalid value: ... field is immutable`. `commonLabels` also writes into `spec.selector.matchLabels`; `labels:` with `includeSelectors: false` does not.

| You see | Cause | Fix |
|---|---|---|
| `accumulating resources ... no such file or directory` | Wrong relative path in `resources:` | Paths are relative to the `kustomization.yaml` that lists them |
| `failed to get the patch file from path(...): no such file or directory` | Patch file name typo | Fix `path:` under `patches:` |
| `is not in or below` | File outside the overlay's load root | Use a base/component directory |
| `failed to find unique target for patch` | Patch file name/namespace mismatch | Match `kind`, `metadata.name`, `metadata.namespace` to the base object |
| Patch has no effect | `target:` selector matched nothing (often post-`namePrefix` name or regex typo) | `kubectl kustomize ... \| grep` the field; target base names |
| `may not add resource with an already registered id` | Same object listed twice (base + overlay copy) | Keep one copy; edit it with a patch |
| `spec.selector ... field is immutable` | `commonLabels` or `includeSelectors: true` | Use `labels:` with `includeSelectors: false` |
| `invalid ownership metadata` / objects flip back | Helm or Argo CD also owns them | One installer at a time (`teardown.sh --mode helm` first) |
| `no matches for kind "Gateway"` on `apply -k` | CRDs not installed | Run `apply.sh --mode kustomize` once |
| Overlay renders differently in CI | Kustomize version skew (`kubectl` embedded vs standalone) | Pin one; compare `kubectl version --client` and `kustomize version` |

Finish with `rm -rf $O/lab`.

## Break and fix

Work on `/tmp/apollo-overlays` (`cp -R stages/stage5/overlays /tmp/apollo-overlays`) so the repo stays untouched; clean up with `rm -rf /tmp/apollo-overlays`.

### Build a `perf` environment overlay

Create `/tmp/apollo-overlays/perf` from `../base`: label every object `environment: perf` (`includeSelectors: false`), set `search` to `2` replicas and image tag `sha-abc1234`, and raise `search`'s memory request and limit to `256Mi` (keeping `Guaranteed` QoS) with a strategic-merge patch.

<details>
<summary>How to check / solution</summary>

```yaml
# /tmp/apollo-overlays/perf/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources: [../base]
labels:
  - pairs: {environment: perf}
    includeSelectors: false
replicas:
  - name: search
    count: 2
images:
  - name: apollo11/search
    newTag: sha-abc1234
patches:
  - path: search-memory.yaml
```

```yaml
# /tmp/apollo-overlays/perf/search-memory.yaml
apiVersion: apps/v1
kind: Deployment
metadata: {name: search, namespace: apollo-airlines-apps}
spec:
  template:
    spec:
      containers:
        - name: search
          resources:
            requests: {memory: 256Mi}
            limits: {memory: 256Mi}
```

Check: render with `kubectl kustomize /tmp/apollo-overlays/perf` and verify `search` has `2` replicas, `apollo11/search:sha-abc1234`, `256Mi` request/limit, `environment: perf`, and unchanged `spec.selector`.

</details>

### Drop one workload with `$patch: delete`

Create an overlay on top of `../dev` that removes the `notification` **Deployment** while keeping its `Service`, `ServiceAccount`, and `HTTPRoute`.

<details>
<summary>How to check / solution</summary>

Add a `patches:` entry with `$patch: delete`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: notification
  namespace: apollo-airlines-apps
$patch: delete
```

Check: `kubectl kustomize /tmp/apollo-overlays/no-notif | grep -B1 -A3 'name: notification$' | grep '^kind'` lists `ServiceAccount`, `Service`, and `HTTPRoute` with no `Deployment`. Live consequence: the `HTTPRoute` points at a `Service` with zero endpoints, so `notification.apollo.local` returns `5xx`.

</details>

### Prove generator-driven rollouts in a scratch namespace

Using the `/tmp/kustomize-lab` overlay from [Kustomize comparison](../learn/delivery/kustomize-comparison.md#generators-patches-and-images-in-action-runnable-lab) (switching namespace to `kust-lab` and image to `registry.k8s.io/pause:3.10`), apply it, change one `configMapGenerator` literal (`LOG_LEVEL=info` → `debug`), and show **before applying** that it triggers a rollout.

<details>
<summary>How to check / solution</summary>

Run `kubectl diff -k <overlay>` after editing the literal: it shows a new `ConfigMap booking-config-<newhash>` and `configMapRef.name` updating from the old hash to the new one, which changes the Pod template and creates a new ReplicaSet (`kubectl rollout history deploy/booking -n kust-lab` shows revision 2 after `apply -k`, while the old hashed ConfigMap remains until pruned). Clean up with `kubectl delete ns kust-lab`.

</details>

## Check yourself

<details>
<summary>You removed a PDB from an overlay and ran <code>kubectl apply -k</code>. Is the PDB gone?</summary>

No. `apply` never deletes objects that left the YAML. Delete it explicitly, use `--prune` with a careful selector, or let Argo CD prune.
</details>

<details>
<summary>Your JSON 6902 patch targets <code>kind: Deployment</code>, <code>name: bookng</code> (a typo) and renders without error. Did it apply?</summary>

No. A selector that matches nothing is skipped silently. Diff the render.
</details>

<details>
<summary>When would you use a component instead of putting the PDBs in <code>prod/</code>?</summary>

When more than one overlay should opt into the same bundle (for example staging *and* prod), without copying files between them.
</details>

<details>
<summary>Do patches see the <code>environment</code> label and the GHCR image name?</summary>

No. `patches:` run before the label, replica and image transformers, so they see the base's values.
</details>

<details>
<summary>Why does <code>kubectl diff -k</code> not warn you about an object you removed from the overlay?</summary>

`kubectl diff -k` compares only objects present in the current render against their live counterparts. An object dropped from the overlay is skipped completely, which is also why `kubectl apply -k` leaves it behind.
</details>

Related: [Kustomize comparison](../learn/delivery/kustomize-comparison.md) · [Operate Helm](./helm.md) · [Operate Argo CD](./argocd.md)
