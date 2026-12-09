---
title: "Operate Helm"
description: "Run the Apollo11 Stage 5 Helm release by hand: install, inspect, preview and roll out a values change, roll back, recover a stuck pending-upgrade, debug template errors, author a chart value, and install a third-party chart."
---

# Operate Helm

*Stage 5 · Payload Integration · operating guide*

This page is the hands-on companion to [Rendering and Helm](../learn/delivery/rendering-and-helm.md) and Step 3–4 of the [Stage 5 walkthrough](../stage-5.md). Every task runs against the real chart in `stages/stage5/helm/apollo11` and the release `apollo11` in namespace `apollo-airlines-apps`.

**You will be able to:**

- Install and upgrade the `apollo11` release yourself, with the same flags `apply.sh` uses.
- Read release state (`status`, `history`, `get values`, `get manifest`, release Secrets).
- Preview a values change, roll it out, and roll it back to a known-good revision.
- Recover a release stuck in `pending-upgrade` and debug template render errors.
- Add a new value to the chart and install a chart from a public repository.

:::caution[Unverified]
These tasks have not been run live on the pinned commit as written here. Commands, names and flags were checked against the chart, `scripts/apply.sh`, `scripts/release-lab.sh` and the Helm v4 source. Expected outputs are what the code implies; exact wording and revision numbers can differ on your cluster.
:::

## Before you start

```bash
cd Apollo11                                   # repo root, pinned commit
kubectl config current-context                # kind-apollo11
helm version --short                          # v4.x (CI pins v4.3.1)
bash stages/stage4/scripts/teardown.sh        # Stage 4 owns the same object names
bash stages/stage5/scripts/apply.sh --mode helm --env dev
C=stages/stage5/helm/apollo11; NS=apollo-airlines-apps
```

`apply.sh` installs the Envoy Gateway and MetalLB bundles and the TLS Secret `apollo-edge-tls` **outside** the chart, then runs `helm upgrade --install`. Every Helm command on this page assumes those prerequisites exist.

## Task 1: Run the install command yourself

`apply.sh` builds this command (`scripts/apply.sh`, step 5/8). Run it by hand; because the release already exists, it becomes an upgrade.

```bash
helm upgrade --install apollo11 $C -n $NS \
  -f $C/values-dev.yaml \
  --set gateway.envoy.bundleInstall=false \
  --set metallb.bundleInstall=false \
  --set image.tag=latest \
  --wait --wait-for-jobs --timeout 10m
```

Expected (trimmed):

```text
Release "apollo11" has been upgraded. Happy Helming!
NAMESPACE: apollo-airlines-apps
STATUS: deployed
REVISION: 2
```

| Flag | Why it is there |
|---|---|
| `-f values-dev.yaml` | Dev overrides: 1 replica per app, PDBs off |
| `--set gateway.envoy.bundleInstall=false`, `--set metallb.bundleInstall=false` | `values.yaml` defaults both to `true`, which renders the vendored 2.9 MB Envoy bundle and the MetalLB bundle *into the release*. `apply.sh` already installed them with `kubectl apply --server-side`, so the release must not try to own them |
| `--wait` | Bare `--wait` selects Helm 4's `watcher` strategy and waits for readiness. With the flag omitted Helm 4 uses `hookOnly`, which does not wait for your workloads |
| `--wait-for-jobs` | Also waits for the three `seed-*-db` Jobs |

| If it fails | Likely cause | Fix |
|---|---|---|
| `... exists and cannot be imported into the current release: invalid ownership metadata` | You left out the two `bundleInstall=false` flags, so the release tried to adopt objects `apply.sh` created with `kubectl` | Re-run with both flags |
| `no matches for kind "Gateway"` / `"IPAddressPool"` | Fresh cluster: CRDs are not installed yet | Run `apply.sh --mode helm --env dev` once; it installs the bundles first |
| `context deadline exceeded` after 10 minutes | A workload never became ready | `kubectl get pods -n $NS`, then `kubectl describe pod` on the failing one |

## Task 2: Inspect the release

```bash
helm list -n $NS                                   # apollo11  ... deployed  apollo11-1.0.0  1.0.0
helm status apollo11 -n $NS                        # STATUS: deployed, REVISION: 2
helm history apollo11 -n $NS                       # one row per revision
helm get values apollo11 -n $NS                    # only what you supplied (-f and --set)
helm get values apollo11 -n $NS --all | head -20   # merged result, chart defaults included
helm get manifest apollo11 -n $NS | grep -c '^kind:'
kubectl get secret -n $NS -l owner=helm            # sh.helm.release.v1.apollo11.v1, .v2
```

- **`get values` vs `get values --all`:** the first shows the user-supplied layer stored with the revision, and the second shows the fully merged values the templates saw.
- **Release Secrets:** each revision is stored as `sh.helm.release.v1.apollo11.vN` in the release namespace. `history`, `rollback` and `get --revision N` read them.

## Task 3: Preview and roll out a values change

Change booking to 2 replicas in dev and see the effect before applying it. You need no plugin: compare what is live with what the new values render.

```bash
helm get manifest apollo11 -n $NS > /tmp/live.yaml
helm template apollo11 $C -n $NS -f $C/values-dev.yaml \
  --set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false \
  --set image.tag=latest --set apps.booking.replicas=2 > /tmp/next.yaml
diff /tmp/live.yaml /tmp/next.yaml
```

Expected: a single change.

```text
<   replicas: 1
---
>   replicas: 2
```

Roll it out, then check:

```bash
helm upgrade apollo11 $C -n $NS -f $C/values-dev.yaml \
  --set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false \
  --set image.tag=latest --set apps.booking.replicas=2 --wait --timeout 5m
kubectl get deploy booking -n $NS -o jsonpath='{.spec.replicas}{"\n"}'   # 2
helm history apollo11 -n $NS --max 2                                    # new revision, "Upgrade complete"
```

Optional: the community [`helm-diff`](https://github.com/databus23/helm-diff) plugin does the same comparison in one step. Install it with `helm plugin install https://github.com/databus23/helm-diff`, then put `helm diff upgrade` in front of the same arguments.

**How the values flags combine on upgrade.** Each upgrade starts again from the chart's `values.yaml` unless you tell Helm otherwise.

| You pass | Result |
|---|---|
| `-f values-dev.yaml --set …` again (as above) | Explicit and reproducible: the recommended form |
| `--reuse-values --set x=y` | Last release's values plus your change. Silently keeps stale values and ignores new chart defaults |
| `--reset-then-reuse-values --set x=y` | Chart defaults, then the last release's values, then your change |
| Only `-f values-dev.yaml` | The bundle flags are dropped and Task 1's ownership error returns |

## Task 4: Ship a bad release and roll back

```bash
helm upgrade apollo11 $C -n $NS --reuse-values --set image.tag=missing-lab --wait --timeout 90s
# Error: UPGRADE FAILED: ... context deadline exceeded
helm status apollo11 -n $NS | grep STATUS                      # STATUS: failed
kubectl get pods -n $NS -l app=search                          # new Pod: ErrImagePull / ImagePullBackOff
```

Pick the last good revision from history instead of guessing `1`:

```bash
helm history apollo11 -n $NS -o json \
  | python3 -c 'import json,sys; print([r["revision"] for r in json.load(sys.stdin) if r["status"]=="deployed"][-1])'
# A failed upgrade leaves the previous revision marked "deployed"; that is the one to return to.
helm rollback apollo11 <good-revision> -n $NS --wait --timeout 5m
helm history apollo11 -n $NS --max 3        # newest: deployed  "Rollback to <good-revision>"
helm test apollo11 -n $NS --logs            # templates/tests/smoke-test.yaml passes
```

`bash stages/stage5/scripts/release-lab.sh` runs the same sequence and checks each step.

Now let Helm do the rollback for you:

```bash
helm upgrade apollo11 $C -n $NS --reuse-values --set image.tag=missing-lab \
  --rollback-on-failure --timeout 90s
helm history apollo11 -n $NS --max 3        # failed upgrade, then an automatic "Rollback to N"
```

`--rollback-on-failure` is Helm 4's name for `--atomic`. `--atomic` still parses but is deprecated, and `--rollback-on-failure` turns on `--wait` (watcher) by itself.

## Task 5: Recover a release stuck in `pending-upgrade`

Helm writes the new revision as `pending-upgrade` before applying it and updates the status when it finishes. If the Helm process is killed in between, the record stays pending and blocks every later operation. Simulate a killed CI job:

```bash
timeout -s KILL 15 helm upgrade apollo11 $C -n $NS --reuse-values \
  --set image.tag=missing-lab --wait --timeout 5m
helm history apollo11 -n $NS --max 2        # newest row: pending-upgrade
helm upgrade apollo11 $C -n $NS --reuse-values --set apps.search.replicas=1
# Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress
```

Recover by rolling back to the revision still marked `deployed`:

```bash
helm history apollo11 -n $NS                # note the last good revision number
helm rollback apollo11 <good-revision> -n $NS --wait --timeout 5m
helm status apollo11 -n $NS | grep STATUS   # deployed
```

| If it fails | Likely cause | Fix |
|---|---|---|
| Rollback also says `another operation ... is in progress` | Your Helm version blocks rollback while a pending record exists | Last resort: delete only the pending record, `kubectl delete secret sh.helm.release.v1.apollo11.v<pending> -n $NS`, then roll back. Never delete the `deployed` record |
| History shows `pending-install` (first install killed) | There is no good revision to return to | `helm uninstall apollo11 -n $NS`, then run `apply.sh` again |

## Task 6: Debug template render errors

Work on a scratch copy so the committed chart (and CI's `generated.yaml` check) stays clean.

```bash
cp -R $C /tmp/chart-lab && L=/tmp/chart-lab
R="--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false"
```

**Drill A: indentation.** In `$L/templates/apps/booking.yaml`, change the first `| nindent 4` to `| indent 4`.

```bash
helm template apollo11 $L $R --show-only templates/apps/booking.yaml
# Error: YAML parse error on apollo11/templates/apps/booking.yaml: error converting YAML to JSON: ...
helm template apollo11 $L $R --show-only templates/apps/booking.yaml --debug | head -30
```

`--debug` prints the broken output so you can see the first label joined onto the `labels:` line. Put `nindent` back.

**Drill B: lost root context.** In `$L/templates/jobs/seed.yaml`, change `$.Values.namespaces.apps` to `.Values.namespaces.apps`.

```bash
helm template apollo11 $L $R --show-only templates/jobs/seed.yaml
# Error: ... executing "apollo11/templates/jobs/seed.yaml" at <.Values.namespaces.apps>: can't evaluate field Values in type string
```

Inside `range $db := $databases`, `.` is the current string (`identity`). `$` stays the root. Restore the `$`.

**Drill C: fail early with `required`.** In `$L/templates/config/secrets.yaml`, change the first `JWT_SECRET:` line to:

```yaml
  JWT_SECRET:        {{ required "secret.jwtSecret must be set" .Values.secret.jwtSecret | quote }}
```

The schema only checks that the key exists, so an empty string passes it; `required` also rejects empty values.

```bash
helm template apollo11 $L $R --set secret.jwtSecret= >/dev/null
# Error: execution error at (apollo11/templates/config/secrets.yaml:...): secret.jwtSecret must be set
```

**Drill D: schema.** `helm template apollo11 $C $R --set apps.booking.replicas=0` fails before any template runs, naming `/apps/booking/replicas`.

| You see | Kind of error | First move |
|---|---|---|
| `YAML parse error on <file>` | Template ran; output is not valid YAML | `--debug`, look at indentation near the reported line |
| `executing "<file>" at <...>: can't evaluate field` / `nil pointer evaluating` | Wrong scope (`.` vs `$`) or missing value key | Read the field path; check `with`/`range` blocks |
| `execution error at (<file>:line)` | A `required` or `fail` in the chart fired | Supply the named value |
| `values don't meet the specifications of the schema` | `values.schema.json` rejected input | Fix the value at the named path |

## Task 7: Author a new chart value

Goal: any app can carry extra Pod annotations from values, for example `apps.booking.podAnnotations.team: payments`. Edit your `/tmp/chart-lab` copy, without looking at the answer first.

Acceptance check:

```bash
helm template apollo11 $L $R --show-only templates/apps/booking.yaml \
  --set apps.booking.podAnnotations.team=payments | grep -A2 'annotations:'
#       annotations:
#         team: payments
helm template apollo11 $L $R --show-only templates/apps/booking.yaml | grep -c 'annotations:'   # 0 when unset
helm lint $L
```

<details>
<summary>One working answer</summary>

In `templates/apps/booking.yaml`, under `spec.template.metadata` (beside `labels:`):

```yaml
      {{- with $appCfg.podAnnotations }}
      annotations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
```

`with` skips the block when the map is empty, and `toYaml` turns the map into YAML that `nindent 8` places under `annotations:`. To make it schema-checked, add `"podAnnotations": {"type": "object", "additionalProperties": {"type": "string"}}` to `definitions.app.properties` in `values.schema.json`.
</details>

For guided authoring with an automatic checker, use `learner-work/stage5/` (`bash learner-work/stage5/check.sh`).

## Task 8: Install a chart from a public repository

Apollo's chart is local. Most charts you will run come from a repository.

```bash
helm repo add podinfo https://stefanprodan.github.io/podinfo
helm repo update
helm search repo podinfo --versions | head -3
helm show values podinfo/podinfo | grep -n '^replicaCount'
helm install demo podinfo/podinfo -n helm-scratch --create-namespace \
  --set replicaCount=1 --wait --timeout 3m
helm list -n helm-scratch                                    # demo ... deployed
kubectl get deploy -n helm-scratch
helm uninstall demo -n helm-scratch --wait && kubectl delete ns helm-scratch
```

- **Pin versions in real use:** `--version <chart-version>` makes the install reproducible.
- **OCI charts** skip `repo add`: `helm install demo oci://<registry>/<path>/podinfo --version <v>`.
- **Dependencies:** Apollo's `Chart.yaml` has no `dependencies:`, so `helm dependency update` on it does nothing. Charts that declare dependencies need it before `helm template` or `install`.

## Task 9: Uninstall

```bash
helm uninstall apollo11 -n $NS --wait     # removes chart objects and release Secrets
kubectl get ns apollo-airlines-apps       # namespace stays; apollo-edge-tls stays
bash stages/stage5/scripts/teardown.sh --mode helm --purge   # full clean-up before the next stage
```

## Check yourself

<details>
<summary>Helm says <code>deployed</code> but booking Pods are in <code>ImagePullBackOff</code>. How is that possible, and which command proves health?</summary>

Without `--wait`, Helm 4 waits only for hooks. `deployed` means the API server accepted the objects. Use `kubectl rollout status deploy/booking -n apollo-airlines-apps` and `helm test`.
</details>

<details>
<summary>Why do you pick the rollback revision from <code>helm history</code> instead of always using 1?</summary>

Every upgrade, rollback and failed attempt adds a revision. Revision 1 may be old, or a different configuration. Roll back to the revision still marked `deployed` (the last one that succeeded).
</details>

<details>
<summary>The next upgrade says <code>another operation is in progress</code>. What happened and what do you run?</summary>

An earlier Helm process died after writing `pending-upgrade`. Run `helm history`, then `helm rollback` to the last good revision.
</details>

<details>
<summary>Inside <code>range</code>, <code>.Values</code> fails but <code>$.Values</code> works. Why?</summary>

`range` rebinds `.` to the current element. `$` always points at the root context.
</details>

<details>
<summary>Why must a hand-typed upgrade repeat <code>--set gateway.envoy.bundleInstall=false --set metallb.bundleInstall=false</code>?</summary>

The chart defaults both to `true`. Without them the release renders the Envoy and MetalLB bundles that `apply.sh` installed separately, and Helm refuses to adopt objects it does not own.
</details>
