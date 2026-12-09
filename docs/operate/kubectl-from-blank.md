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

- `--from-file` makes the file name the key. `--from-literal` makes one key per flag.
- The Secret YAML holds base64. Anyone who can read the file or `get secrets` can decode it.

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

Validate, preview, apply, prove:

```bash
kubectl apply --dry-run=server -f web-dep.yaml -f web-svc.yaml
kubectl diff -f web-dep.yaml -f web-svc.yaml          # everything shows as new
kubectl apply -f web-dep.yaml -f web-svc.yaml
kubectl rollout status deploy/web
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

| Type | Lists are | Example |
|---|---|---|
| `strategic` (default) | Merged by key (containers by `name`) | Above: touched only `resources` on `nginx` |
| `merge` | **Replaced whole** | `-p '{"spec":{"template":{"spec":{"containers":[{"name":"nginx","image":"nginx:1.27-alpine"}]}}}}'` drops ports, probes, env and mounts. Try it with `--dry-run=server -o yaml` and see |
| `json` | Addressed by index | `--type=json -p '[{"op":"replace","path":"/spec/replicas","value":2}]'` |

`edit` opens the live object in `$EDITOR`. Saving sends the change; a syntax error reopens the editor:

```bash
KUBE_EDITOR=nano kubectl edit deploy/web        # change replicas to 2, save, exit
kubectl get deploy web                          # READY 2/2
```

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

Replace an immutable object:

```bash
kubectl apply -f job.yaml                         # after editing the command: "field is immutable"
kubectl replace --force -f job.yaml               # deletes and recreates the Job
```

| If it fails | Cause | Fix |
|---|---|---|
| `error: unable to upgrade connection` on `debug`/`exec` | API server cannot reach the kubelet | `kubectl get nodes`; retry |
| `kubectl cp` says `tar: not found` | Image has no `tar` | Use `kubectl exec … -- cat > file` or a debug container |
| `rollout resume` produced no change | Edits were made before `pause` | `kubectl rollout history` |
| A `node-debugger-…` Pod is left behind | `debug node/` creates it in the current namespace and it is not removed on exit | `kubectl delete pod <node-debugger-…>`, or let the namespace delete remove it |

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
