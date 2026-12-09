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
grep -c '^kind: PodDisruptionBudget' /tmp/k-prod.yaml          # 2
grep 'image:' /tmp/k-prod.yaml | sort -u | head -3             # ghcr.io/darshan-raul/apollo11/stage5/...:v1.0.0
```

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
| `kubectl apply -k <overlay> --prune -l environment=dev` | Deletes labelled objects missing from the new render; a wrong label selector deletes too much |
| Argo CD with `prune: true` | Tracks what it applied and deletes what left Git; see [Operate Argo CD](./argocd.md) |

Clean up the lab:

```bash
rm -rf $O/lab $O/components
git status --short stages/stage5/overlays        # empty
```

## Task 6: Break it and read the error

Recreate a minimal lab first: `mkdir -p $O/lab && printf 'resources:\n  - ../dev\n' > $O/lab/kustomization.yaml`.

**Drill A: patch matches nothing.**
- A strategic-merge patch *file* whose `metadata.name` is `bookings` fails loudly: `no matches for Id Deployment.v1.apps/bookings...; failed to find unique target for patch`.
- A `target:` selector that matches nothing (for example `name: bookings`) is **silently skipped**. Always diff the render after adding a patch.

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
| `is not in or below` | File outside the overlay's load root | Use a base/component directory |
| `failed to find unique target for patch` | Patch file name/namespace mismatch | Match `kind`, `metadata.name`, `metadata.namespace` |
| Patch has no effect | `target:` selector matched nothing | `kubectl kustomize ... \| grep` the field |
| `spec.selector ... field is immutable` | `commonLabels` or `includeSelectors: true` | Use `labels:` with `includeSelectors: false` |
| `no matches for kind "Gateway"` on `apply -k` | CRDs not installed | Run `apply.sh --mode kustomize` once |

Finish with `rm -rf $O/lab`.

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
