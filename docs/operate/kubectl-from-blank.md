---
title: "Write and change workloads with kubectl"
description: "Write a ConfigMap, Secret, Deployment, Service, Job and CronJob from empty files using kubectl create --dry-run and kubectl explain, apply and prove them, then practise every mutating verb: scale, edit, patch, label, annotate, rollout pause/resume/undo, cp, replace and debug."
---

# Write and change workloads with kubectl

*Runbook · after Stage 1 (scratch namespace `ops-lab` on `kind-apollo11`, or the sandbox cluster)*

The walkthroughs hand you finished manifests. Here you start from empty files and build each object with the two tools that make memorising YAML unnecessary:

- `kubectl create … --dry-run=client -o yaml` prints a skeleton without sending it.
- `kubectl explain <type>.<field>` documents any field from your own cluster's schema.

**You will be able to:**

- Write a ConfigMap, Secret, Deployment and Service from scratch, wire them together, and prove the result with `curl`.
- Write a Job and a CronJob, run a CronJob on demand, and suspend it.
- Use `scale`, `edit`, `patch` (three types), `label`, `annotate`, `rollout pause/resume/history/undo --to-revision`, `cp`, `replace --force` and `debug --copy-to` on purpose, and predict which ones start a rollout.

:::caution[Unverified]
Written for kubectl 1.30+ and the `nginx:1.27-alpine` and `busybox:1.36.1` images. Not yet run on a live cluster. Exact `kubectl` messages vary by version.
:::

## Before you start

- Any Apollo kind cluster. Everything happens in a new namespace, `ops-lab`, which you delete at the end. Apollo's `apollo-airlines` is not touched.
- The cluster needs to pull `nginx:1.27-alpine` from Docker Hub.

```bash
kubectl create namespace ops-lab
kubectl config set-context --current --namespace=ops-lab
mkdir -p /tmp/ops-lab && cd /tmp/ops-lab
```

## Task 1: ConfigMap and Secret from the command line

```bash
printf '<h1>Apollo ops-lab v1</h1>\n' > index.html
kubectl create configmap web-content --from-file=index.html \
  --from-literal=GREETING=hello --dry-run=client -o yaml > web-cm.yaml
kubectl create secret generic web-creds --from-literal=API_TOKEN=not-a-real-token \
  --dry-run=client -o yaml > web-secret.yaml
cat web-cm.yaml web-secret.yaml
kubectl apply -f web-cm.yaml -f web-secret.yaml
```

Expected excerpt:

```yaml
data:
  GREETING: hello
  index.html: |
    <h1>Apollo ops-lab v1</h1>
---
data:
  API_TOKEN: bm90LWEtcmVhbC10b2tlbg==     # base64, not encryption
```

- `--from-file` makes the file name the key (handy for certificates or JSON keys without copy-paste whitespace bugs). `--from-literal` makes one key per flag.
- Never base64-encode Secret values by hand: `echo -n s3cr3t | base64` gives `czNjcjN0`, whereas `echo s3cr3t | base64` includes a trailing newline (`czNjcjN0Cg==`), which is a different password.
- The Secret YAML holds base64 in `data:`. Anyone who can read the file or `get secrets` can decode it. In hand-written manifests you can also write plain text under `stringData:` (the API server base64-encodes it on write and always returns `data:` on read, which is also why `kubectl patch secret … -p '{"stringData":{…}}'` works).
- **Apollo note:** rotating real Secrets is coordinated, not a single patch. `JWT_SECRET` is read by `identity`, `booking` and `flight` (restart all three together; existing tokens become invalid). `POSTGRES_PASSWORD` is read by Postgres only when it initialises an empty data directory, so changing the Secret alone breaks app logins until you update the password inside Postgres first (`ALTER USER`).

## Task 2: Deployment and Service from a skeleton

```bash
kubectl create deployment web --image=nginx:1.27-alpine --replicas=2 --port=80 \
  --dry-run=client -o yaml > web-dep.yaml
kubectl create service clusterip web --tcp=80:80 --dry-run=client -o yaml > web-svc.yaml
```

Now edit `web-dep.yaml` by hand so that it:

1. Mounts ConfigMap `web-content` at `/usr/share/nginx/html` (nginx's web root).
2. Sets env `GREETING` from ConfigMap key `GREETING` and `API_TOKEN` from Secret `web-creds`.
3. Has a `readinessProbe` doing `GET /` on port 80.

Find each field instead of guessing:

```bash
kubectl explain deployment.spec.template.spec.volumes.configMap
kubectl explain deployment.spec.template.spec.containers.volumeMounts
kubectl explain deployment.spec.template.spec.containers.env.valueFrom
kubectl explain deployment.spec.template.spec.containers.readinessProbe.httpGet
```

<details>
<summary>Reference answer: the edited container and volume</summary>

```yaml
    spec:
      containers:
      - image: nginx:1.27-alpine
        name: nginx
        ports:
        - containerPort: 80
        env:
        - name: GREETING
          valueFrom: {configMapKeyRef: {name: web-content, key: GREETING}}
        - name: API_TOKEN
          valueFrom: {secretKeyRef: {name: web-creds, key: API_TOKEN}}
        readinessProbe:
          httpGet: {path: /, port: 80}
          periodSeconds: 5
        volumeMounts:
        - name: content
          mountPath: /usr/share/nginx/html
      volumes:
      - name: content
        configMap:
          name: web-content
```
</details>

Validate, preview, apply, prove—the five-step change loop:

```bash
kubectl apply --dry-run=server -f web-dep.yaml -f web-svc.yaml   # API server + admission check
kubectl diff -f web-dep.yaml -f web-svc.yaml; echo "exit=$?"    # 1 = diffs, 0 = none, >1 = error
kubectl apply -f web-dep.yaml -f web-svc.yaml
kubectl rollout status deploy/web
kubectl diff -f web-dep.yaml -f web-svc.yaml; echo "exit=$?"    # 0 proves cluster matches file
kubectl get endpointslice -l kubernetes.io/service-name=web
kubectl exec deploy/web -- printenv GREETING API_TOKEN
kubectl port-forward svc/web 18090:80 >/dev/null 2>&1 & PF=$!; sleep 2
curl -s localhost:18090/; kill $PF
```

Expected:

```text
deployment "web" successfully rolled out
NAME        ADDRESSTYPE   PORTS   ENDPOINTS                 AGE
web-x7k2p   IPv4          80      10.244.1.31,10.244.2.40   15s
hello
not-a-real-token
<h1>Apollo ops-lab v1</h1>
```

| If it fails | Cause | Fix |
|---|---|---|
| `error validating … unknown field` | Field at the wrong indentation level | `kubectl explain` the parent field; compare nesting |
| Pods `CreateContainerConfigError` | ConfigMap, Secret or key name typo | `kubectl events --for pod/<pod>` |
| EndpointSlice empty | `kubectl create service` uses selector `app: web`, but your Pod labels differ | `kubectl get pods --show-labels` |
| `curl` gets the nginx default page | `mountPath` wrong | `kubectl exec deploy/web -- ls /usr/share/nginx/html` |

**Volume vs env reload.** Change the ConfigMap and watch the two delivery paths differ:

```bash
kubectl create configmap web-content --from-literal=GREETING=changed \
  --from-file=index.html=/dev/stdin --dry-run=client -o yaml <<< '<h1>v2</h1>' | kubectl apply -f -
sleep 70   # the kubelet refreshes mounted ConfigMaps on its sync period (about a minute)
kubectl exec deploy/web -- cat /usr/share/nginx/html/index.html   # <h1>v2</h1>  (volume updated)
kubectl exec deploy/web -- printenv GREETING                      # hello        (env did not)
```

## Task 3: A Job and a CronJob from scratch

```bash
kubectl create job hello --image=busybox:1.36.1 --dry-run=client -o yaml \
  -- sh -c 'echo ops-lab job ran; date' > job.yaml
kubectl explain job.spec.backoffLimit
kubectl explain job.spec.ttlSecondsAfterFinished
```

Add `backoffLimit: 2` and `ttlSecondsAfterFinished: 600` under `spec`, then:

```bash
kubectl apply -f job.yaml
kubectl wait --for=condition=Complete job/hello --timeout=60s
kubectl logs job/hello                                       # ops-lab job ran
```

CronJob:

```bash
kubectl create cronjob tick --image=busybox:1.36.1 --schedule='*/1 * * * *' \
  --dry-run=client -o yaml -- sh -c 'echo tick; date' > cron.yaml
kubectl explain cronjob.spec.concurrencyPolicy
kubectl apply -f cron.yaml
kubectl get cronjob,jobs -w                                  # a new Job each minute; Ctrl-C after two
kubectl create job tick-now --from=cronjob/tick              # run it now, outside the schedule
kubectl logs job/tick-now
kubectl patch cronjob tick --type=merge -p '{"spec":{"suspend":true}}'
kubectl get cronjob tick                                     # SUSPEND True; no new Jobs
```

- `successfulJobsHistoryLimit` (default 3) and `failedJobsHistoryLimit` (default 1) decide how many finished Jobs you can still read logs from.
- Stage 3's `pg-backup` CronJob uses the same fields with `concurrencyPolicy: Forbid`.

## Task 4: Every mutating verb, and which ones start a rollout

Predict "new ReplicaSet: yes or no" before each step, then check with `kubectl get rs -l app=web`.

*(Note: Task 2 used the floating minor tag `nginx:1.27-alpine`, while Task 4 pins the exact patch tag `nginx:1.27.3-alpine` to trigger an observable image change and rollout revision.)*

```bash
kubectl annotate deploy/web kubernetes.io/change-cause="v1 baseline" --overwrite
kubectl scale deploy/web --replicas=3                                   # rollout? no
kubectl label deploy/web owner=ops-lab                                  # rollout? no (Deployment metadata)
kubectl set image deploy/web nginx=nginx:1.27.3-alpine                  # rollout? yes
kubectl annotate deploy/web kubernetes.io/change-cause="pin 1.27.3" --overwrite
kubectl rollout history deploy/web
kubectl rollout history deploy/web --revision=2
```

Expected:

```text
REVISION  CHANGE-CAUSE
1         v1 baseline
2         pin 1.27.3
```

Batch two changes into one rollout:

```bash
kubectl rollout pause deploy/web
kubectl set env deploy/web MODE=batch
kubectl patch deploy/web --type=strategic \
  -p '{"spec":{"template":{"spec":{"containers":[{"name":"nginx","resources":{"requests":{"cpu":"10m"}}}]}}}}'
kubectl get rs -l app=web                       # no new ReplicaSet while paused
kubectl rollout resume deploy/web
kubectl rollout status deploy/web               # one rollout for both changes
kubectl rollout undo deploy/web --to-revision=1
```

The three patch types:

| Type | Lists are | Delete a key with | Example |
|---|---|---|---|
| `strategic` (default) | Merged by key (containers and env by `name`, ports by `containerPort`) | `{"key": null}` or `$patch: delete` | Above: touched only `resources` on `nginx` |
| `merge` (RFC 7386) | **Replaced whole** | `{"key": null}` | Maps (`selector`, `data`, `labels`) and CRDs; on `containers`, `--dry-run=server` fails with `spec.template.spec.containers[0].image: Required value` because the whole list is replaced |
| `json` (RFC 6902) | Addressed by index | `{"op":"remove","path":"…"}` | `--type=json -p '[{"op":"replace","path":"/spec/replicas","value":2},{"op":"remove","path":"/spec/template/spec/containers/0/env/0"}]'` |

Preview every patch with `--dry-run=server -o yaml` first. That is why Stage 1 drills use `--type=merge` on a Service selector (a map) and `--type=json` to change one port in [Debug broken workloads](./debugging-workloads.md).

`edit` opens the live object in `$EDITOR` (`KUBE_EDITOR` wins if set), and sends the difference as a patch when you save:

```bash
KUBE_EDITOR=nano kubectl edit deploy/web        # change replicas to 2, save, exit
kubectl get deploy web                          # READY 2/2
```

- Saving an unchanged file does nothing; quitting without saving (`:q!` in vim) cancels.
- If the API server rejects your edit, `kubectl` reopens the editor with the error as a comment at the top and keeps a copy under `/tmp/kubectl-edit-*.yaml`.
- `edit` creates drift by definition. Use `--output-patch` (or `-o json`) to print the patch it sent so you can record it in Git.

Copy files in and out of a container (needs `tar` in the image; nginx:alpine has it):

```bash
kubectl cp ./index.html "$(kubectl get pod -l app=web -o jsonpath='{.items[0].metadata.name}')":/tmp/index.html
kubectl exec deploy/web -- ls -l /tmp/index.html
```

Debug a copy of a Pod without touching the original:

```bash
POD=$(kubectl get pod -l app=web -o jsonpath='{.items[0].metadata.name}')
kubectl debug "$POD" -it --copy-to=web-debug --container=nginx -- sh
#   inside: ls /usr/share/nginx/html; exit
kubectl get pod web-debug --show-labels          # not owned by the ReplicaSet, so no Service traffic
kubectl delete pod web-debug
kubectl debug node/$(kubectl get pod "$POD" -o jsonpath='{.spec.nodeName}') -it --image=busybox:1.36.1
#   inside: chroot /host crictl ps | head; exit   (the node's root filesystem is mounted at /host)
```

Create, apply, or replace an object:

| Command | Object exists? | What happens | Use it for |
|---|---|---|---|
| `kubectl create -f` | must not | Creates; errors with `AlreadyExists` otherwise. No last-applied annotation | One-offs, generators with `--dry-run=client -o yaml` |
| `kubectl apply -f` | either | Creates, or three-way merges (Task 5) | Declarative manifests |
| `kubectl replace -f` | must | Replaces the whole object: fields and annotations not in the file are dropped, including `last-applied-configuration` (unless `--save-config`). Rejects stale `resourceVersion` | Restoring an object cleanly from a file |
| `kubectl replace --force -f` | either | **Deletes** the object, then creates it (new UID; owned Pods are deleted) | Re-running an immutable Job (`spec.template` cannot change in place) |
| `kubectl delete` + `apply` | — | Same as `--force`, in two steps | Rarely; prefer `replace --force` |

```bash
kubectl apply -f job.yaml                         # after editing the command: "field is immutable"
kubectl replace --force -f job.yaml               # deletes and recreates the Job
```

- `apply` after `create` (or after `replace` without `--save-config`) warns that `kubectl.kubernetes.io/last-applied-configuration` is missing and patches it in on that first apply.
- **Never** run `replace --force` on a serving Deployment: it deletes the ReplicaSets and Pods, causing an outage.

| If it fails | Cause | Fix |
|---|---|---|
| `error: unable to upgrade connection` on `debug`/`exec` | API server cannot reach the kubelet | `kubectl get nodes`; retry |
| `kubectl cp` says `tar: not found` | Image has no `tar` | Use `kubectl exec … -- cat > file` or a debug container |
| `rollout resume` produced no change | Edits were made before `pause` | `kubectl rollout history` |
| A `node-debugger-…` Pod is left behind | `debug node/` creates it in the current namespace and it is not removed on exit | `kubectl delete pod <node-debugger-…>`, or let the namespace delete remove it |

## Task 5: Three-way merge, drift, and Server-Side Apply

<ComparisonView
  title="Client-Side Three-Way Merge vs. Server-Side Apply"
  subtitle="How kubectl apply decides what to overwrite, delete, or reject when live objects drift from YAML."
  left={{
    title: "Client-Side Apply (Default)",
    badge: "last-applied-configuration",
    tone: "workload",
    summary: "Compares local file, stored annotation, and live cluster state inside kubectl.",
    points: [
      {label: "Tracking mechanism", value: "kubectl.kubernetes.io/last-applied-configuration annotation"},
      {label: "Removed from file", value: "Deleted from live object if present in last-applied"},
      {label: "Unmentioned live edits", value: "Hotfix labels/annotations are silently left alone forever"},
      {label: "Conflict detection", value: "None — overwrites fields your file owns without warning"}
    ],
    verdict: "Works everywhere, but silent drift accumulates outside your Git files."
  }}
  right={{
    title: "Server-Side Apply (--server-side)",
    badge: "metadata.managedFields",
    tone: "control",
    summary: "API server tracks field ownership per manager (used by Argo CD in Stage 5).",
    points: [
      {label: "Tracking mechanism", value: "metadata.managedFields per field manager"},
      {label: "Concurrent edits", value: "Rejects with conflict error if another manager owns the field"},
      {label: "Conflict resolution", value: "Drop field from file or take ownership via --force-conflicts"},
      {label: "Annotation bloat", value: "No giant last-applied JSON annotation needed"}
    ],
    verdict: "Prevents GitOps and manual hotfixes from silently clobbering each other."
  }}
/>

Client-side `kubectl apply` performs a **three-way merge** between:

1. **Your file** (the new intent).
2. **The last-applied copy**, stored on the object in the `kubectl.kubernetes.io/last-applied-configuration` annotation.
3. **The live object** (including fields set by controllers or manual edits).

| Field is… | In your file | In last-applied | Result of `apply` |
|---|---|---|---|
| Changed by you | yes | yes (old value) | Set to your value |
| Removed from your file | no | yes | **Deleted** from the live object |
| Set by someone else (`edit`, controller) | no | no | **Left alone** |
| Set by someone else on a field your file sets | yes | yes | **Overwritten** with your value |

Inspect the stored annotation and test drift on `deploy/web`:

```bash
kubectl apply view-last-applied deploy/web | head -n 12
kubectl set image deploy/web nginx=nginx:1.26-alpine   # a field web-dep.yaml owns
kubectl label deploy web hotfix=true                  # a field web-dep.yaml never mentions
kubectl diff -f web-dep.yaml; echo "exit=$?"
```

Expected: `kubectl diff` shows only `image` reverting from `1.26-alpine` to `1.27-alpine` (`exit=1`). The `hotfix=true` label does **not** appear because neither the file nor `last-applied-configuration` owns it, so `kubectl apply` leaves `hotfix=true` intact forever ([Stage 5](../stage-5.md) solves this drift problem with GitOps). Clean up the drift:

```bash
kubectl apply -f web-dep.yaml
kubectl rollout status deploy/web
kubectl label deploy web hotfix-                      # trailing '-' removes the label
```

**Server-Side Apply (`--server-side`):** the API server performs the merge and records **who owns each field** in `metadata.managedFields` instead of relying on a client annotation. If another manager wrote a field your file claims, the server rejects the apply with a conflict before anything changes (Argo CD uses this mode from [Stage 5](../stage-5.md)):

```bash
kubectl apply --server-side -f web-dep.yaml
kubectl get deploy web --show-managed-fields -o jsonpath='{range .metadata.managedFields[*]}{.manager}{" "}{.operation}{"\n"}{end}'
kubectl patch deploy web --field-manager=hotfix --type=merge -p '{"spec":{"replicas":4}}'
kubectl apply --server-side --field-manager=release-bot -f web-dep.yaml
```

Expected conflict excerpt:

```text
error: Apply failed with 1 conflict: conflict with "hotfix" using apps/v1: .spec.replicas
```

Resolve ownership explicitly: drop the field from your file, or take ownership with `--force-conflicts`. Re-apply `web-dep.yaml` with `--force-conflicts` to return `replicas` to 2.

## Task 6: Reversible ConfigMap rollout

Containers read ConfigMap and Secret values injected as `env` **once, at start** ([ConfigMaps and Secrets](../learn/workloads/configmaps-and-secrets.md)). Rolling out a new key safely requires ordering the ConfigMap and Deployment in opposite directions on apply vs revert.

1. **Add a key (`LOG_LEVEL: debug`) and a consumer in order.** Edit `web-cm.yaml` to add `LOG_LEVEL: debug` under `data:`, and edit `web-dep.yaml` to add an `env:` entry referencing `configMapKeyRef: {name: web-content, key: LOG_LEVEL}`. Preview both, then apply the **ConfigMap first**:
   ```bash
   kubectl diff -f web-cm.yaml
   kubectl diff -f web-dep.yaml
   kubectl apply -f web-cm.yaml
   kubectl apply -f web-dep.yaml
   kubectl rollout status deploy/web
   kubectl exec deploy/web -- printenv LOG_LEVEL          # debug
   ```
   - Applying `web-dep.yaml` before `web-cm.yaml` has the key would stall the new Pods in `CreateContainerConfigError` while the old Pods keep serving.

2. **Change only the value (`info`).** Edit `web-cm.yaml` so `LOG_LEVEL: info`, then:
   ```bash
   kubectl diff -f web-cm.yaml
   kubectl apply -f web-cm.yaml
   kubectl exec deploy/web -- printenv LOG_LEVEL          # still debug
   kubectl rollout restart deploy/web
   kubectl rollout status deploy/web
   kubectl exec deploy/web -- printenv LOG_LEVEL          # info
   ```
   - Nothing in `web-dep.yaml` changed, so no rollout started until `rollout restart`. (Stage 5's Kustomize `configMapGenerator` automates this by hashing the ConfigMap name.)

3. **Revert in reverse order.** Remove the `LOG_LEVEL` `env:` entry from `web-dep.yaml` first, roll it out, then remove `LOG_LEVEL` from `web-cm.yaml`:
   ```bash
   kubectl diff -f web-dep.yaml
   kubectl apply -f web-dep.yaml
   kubectl rollout status deploy/web
   kubectl apply -f web-cm.yaml                          # three-way merge deletes LOG_LEVEL
   kubectl diff -f web-cm.yaml; echo "exit=$?"           # 0
   ```

| If it fails | Cause | Fix |
|---|---|---|
| `kubectl diff` exits `1` when you changed nothing | Live edit drift, or a controller defaulted a field | Check `--show-managed-fields -o yaml` to see who wrote it |
| `apply` warns `missing the kubectl.kubernetes.io/last-applied-configuration annotation` | Object was made with `create`/`run`/`expose` or `replace` | Expected once; later applies are clean |
| `Apply failed with N conflict(s)` | Server-side apply: another manager owns the field | Decide ownership; drop the field or pass `--force-conflicts` |
| New Pods `CreateContainerConfigError` after a config edit | Referenced key or object does not exist yet | `kubectl events --for pod/<pod>`; apply the ConfigMap/Secret first |

## Break and fix

Do these in `ops-lab` (reset `deploy/web` with `kubectl apply -f web-dep.yaml` at any time). Preview every change first.

1. Without editing `web-dep.yaml`, scale `web` to `1` with a JSON patch and prove with `kubectl diff` that the file and cluster disagree on exactly one field.
2. Add env var `COLOR=red` to `web` with a patch that keeps `GREETING` and `API_TOKEN`. Then remove only `COLOR` with a second patch, without knowing its list index in advance.
3. Reproduce teammate drift: make two manual changes to `deploy/web` with `kubectl edit` (one to a field `web-dep.yaml` sets, one to a label or annotation it does not mention), then find both and reconcile the cluster with `web-dep.yaml`.
4. Create Secret `web-auth` with `API_KEY=one` from a literal, wire `API_KEY` into `web-dep.yaml`, prove the container has it, then rotate `web-auth` to `API_KEY=two` and prove the running container picked up the new value.

<details>
<summary>How to check / solutions</summary>

1. `kubectl patch deploy web --type=json -p '[{"op":"replace","path":"/spec/replicas","value":1}]' --dry-run=server -o jsonpath='{.spec.replicas}'`, then apply without `--dry-run`. `kubectl diff -f web-dep.yaml` prints only `replicas` and exits `1`.
2. Add: strategic patch `-p '{"spec":{"template":{"spec":{"containers":[{"name":"nginx","env":[{"name":"COLOR","value":"red"}]}]}}}}'`. Remove without an index: strategic delete directive `-p '{"spec":{"template":{"spec":{"containers":[{"name":"nginx","env":[{"name":"COLOR","$patch":"delete"}]}]}}}}'`, or look up the index (`kubectl get deploy web -o json | jq '.spec.template.spec.containers[0].env | map(.name) | index("COLOR")'`) and send a JSON patch `remove`. Check: `kubectl get deploy web -o jsonpath='{.spec.template.spec.containers[0].env[*].name}'` lists `GREETING API_TOKEN` only.
3. `kubectl diff -f web-dep.yaml` shows owned drift; `kubectl get deploy web --show-managed-fields -o yaml` reveals fields written by `kubectl-edit` or `kubectl-patch` that the file does not own. Add wanted fields to `web-dep.yaml` or remove unwanted ones (`kubectl label deploy web <k>-`), then `kubectl apply -f web-dep.yaml` until `kubectl diff -f web-dep.yaml` exits `0`.
4. `kubectl create secret generic web-auth --from-literal=API_KEY=one`; add `{name: API_KEY, valueFrom: {secretKeyRef: {name: web-auth, key: API_KEY}}}` to `web-dep.yaml`; `diff`, `apply`, `rollout status`, then `kubectl exec deploy/web -- printenv API_KEY` prints `one`. Rotate with `kubectl create secret generic web-auth --from-literal=API_KEY=two --dry-run=client -o yaml | kubectl apply -f -`; `printenv` stays `one` until `kubectl rollout restart deploy/web`, after which it prints `two`.

</details>

## Clean up

```bash
kubectl config set-context --current --namespace=default
kubectl delete namespace ops-lab
cd - && rm -rf /tmp/ops-lab
```

## Check yourself

<details>
<summary>Which of these starts a rollout: `scale`, `label deploy`, `set env`, `annotate deploy`, `rollout restart`?</summary>

`set env` and `rollout restart`. Both change `spec.template`. `scale`, and labels or annotations on the Deployment's own metadata, do not.
</details>

<details>
<summary>You need a new ConfigMap key in running Pods that read it with `env`. What is the minimum?</summary>

Update the ConfigMap, then `kubectl rollout restart deploy/<name>`. A mounted volume would refresh by itself after about a minute; env never does.
</details>

<details>
<summary>Why is `kubectl patch --type=merge` risky on `containers`?</summary>

A JSON merge patch replaces lists whole, so every container field you did not repeat is dropped. Strategic merge patch merges containers by `name`.
</details>

<details>
<summary>You removed an env var from `web-dep.yaml` and ran `kubectl apply`. Why did it disappear from the live Deployment, when a label someone added by hand never does?</summary>

The removed env var was in the `kubectl.kubernetes.io/last-applied-configuration` annotation, so the three-way merge treats "in last-applied, not in the file" as a deletion. The hand-added label was in neither, so client-side `apply` leaves it alone.
</details>

<details>
<summary>You edited a ConfigMap value and applied it. `kubectl diff` on the ConfigMap now exits `0`. Is the change live in running containers?</summary>

In the API, yes. In running processes reading it as an `env` variable, no: environment variables are read at container start. Run `kubectl rollout restart` on every Deployment that reads the key, then prove it with `kubectl exec … -- printenv`.
</details>

Related: [kubectl: zero to hero](../flight-deck/kubectl-zero-to-hero.md) · [Contexts and a second cluster](../flight-deck/contexts-and-clusters.md) · [Rollouts and rollback](../learn/workloads/rollouts-and-rollback.md) · [Ephemeral state](../learn/workloads/ephemeral-state.md)

**Next:** put the 5-rung evidence ladder to work on hidden faults in [Debug broken workloads](./debugging-workloads.md).
