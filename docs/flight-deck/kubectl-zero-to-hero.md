---
title: "kubectl: Zero to Hero"
description: "Learn kubectl properly on the running Stage 1 airline: how it talks to the API server, how to find any resource, shape output, follow change, inspect running Pods, and preview changes before making them."
sidebar_label: "kubectl: zero to hero"
---

# kubectl: zero to hero

:::info[Page type · flight deck tutorial]
- **Start state:** Stage 1 is running on `kind-apollo11` (namespace `apollo-airlines`). If it is not, run `bash stages/stage1/scripts/apply.sh` (the first run builds and loads the six images; add `--skip-build` only if those images are already loaded into this kind cluster).
- **Builds on:** every command you ran in [Ignition](../ignition) and the [Stage 1 walkthrough](../stage-1). Sections 5 and 7 refer to the walkthrough's failed-rollout drill on `search`, so do the walkthrough first.
- **Time:** about an hour if you run every block.
- **Next in the flight deck, then the operate runbooks:** [Contexts and a second cluster](./contexts-and-clusters) · [k9s](./k9s) · [Headlamp](./headlamp) · then [Write and change workloads with kubectl](../operate/kubectl-from-blank.md) · [Debug broken workloads](../operate/debugging-workloads.md)
:::

**You will be able to:** find any object in a cluster without memorising its fields, get exactly the column you need out of it, and check a change before it reaches the cluster.

So far, `kubectl` commands have been handed to you one by one. This page explains the tool itself, so you can write your own commands. Every example runs against the Stage 1 airline. Sections 1–7 only read from the cluster (section 2 sets a default namespace on your kubeconfig context; section 6's `kubectl debug` adds an ephemeral container to one booking Pod). The final reversible drill creates and deletes its own isolated `kubectl-lab` namespace so `apollo-airlines` stays untouched. Changing objects is the subject of [Write and change workloads with kubectl](../operate/kubectl-from-blank.md).

## 1. What kubectl actually is

`kubectl` is an HTTP client for the API server. It reads a **kubeconfig** file to learn three things: which cluster (URL and CA), which user (credentials), and which namespace. It then turns your command into REST calls.

```bash
kubectl config current-context                     # kind-apollo11
kubectl get pods -n apollo-airlines -v=6 2>&1 | grep -E 'GET|Config loaded'
```

```text
Config loaded from file:  /home/you/.kube/config
GET https://127.0.0.1:6443/api/v1/namespaces/apollo-airlines/pods?limit=500 200 OK in 7 milliseconds
```

- **`-v=6`** prints each HTTP request. `-v=8` also prints response bodies. Useful when a command behaves differently than you expect.
- **One API for everything.** `get pods` is `GET …/pods`. `apply` is a `PATCH` or `POST`. `delete` is a `DELETE`. There is no other back door; [k9s](./k9s) and [Headlamp](./headlamp) make the same calls.
- **Control path vs. runtime path:** When you run `kubectl apply`, `kubectl` sends the manifest to `kube-apiserver`, which authenticates, authorizes, validates, and writes the desired state to `etcd`, then returns `200`/`201` immediately. `kubectl` does **not** wait for the `Deployment` controller, `ReplicaSet` controller, `kube-scheduler`, `kubelet`, or `containerd` to start the containers.
- **Streaming tunnels (`port-forward` and `exec`):** `kubectl port-forward` opens a SPDY/WebSocket stream `kubectl -> kube-apiserver -> kubelet -> single Pod targetPort`, bypassing `kube-proxy` iptables/IPVS Service VIP load balancing. `kubectl exec` (and `kubectl debug`) similarly streams `kubectl -> kube-apiserver -> kubelet -> containerd` into one container's Linux namespaces.
- **Which cluster and user** come from the current context. The [next page](./contexts-and-clusters) is about switching it safely.

### What `kubectl` does NOT do

| Action | What `kubectl` actually does | What it does NOT do |
|---|---|---|
| `kubectl apply -f ...` | Persists desired spec to `etcd` via `kube-apiserver` | Does **not** wait for Pods to become `Ready` (use `kubectl rollout status` or `kubectl wait`) |
| `--dry-run=client` | Parses YAML and runs client-side schema checks locally | Does **not** contact `kube-apiserver`, test RBAC, or run admission webhooks |
| `--dry-run=server` | Runs `kube-apiserver` validation, defaulting, and admission | Does **not** persist the object to `etcd` or trigger controllers |
| `kubectl port-forward svc/...` | Picks one Pod that matches the Service's **selector** (preferring running Pods), maps the Service port to its `targetPort`, and tunnels directly via `kubelet` | Does **not** load-balance via `kube-proxy`, and does **not** check readiness or EndpointSlices |
| `kubectl get all` | Queries a built-in subset (`pods`, `svc`, `deploy`, `rs`, `jobs`, ...) | Does **not** list `ConfigMap`, `Secret`, `ServiceAccount`, `EndpointSlice`, `Ingress`, or `HTTPRoute` |

## 2. Command grammar

Almost every command follows one shape:

```text
kubectl <verb> <type>[/<name>] [flags]
kubectl get    deploy/booking  -n apollo-airlines -o yaml
```

| Part | Examples | Notes |
|---|---|---|
| Verb | `get`, `describe`, `logs`, `apply`, `delete`, `explain` | `kubectl --help` lists them by group |
| Type | `pods` / `pod` / `po`, `deployments` / `deploy`, `services` / `svc` | Singular, plural and short names all work |
| Name | `booking`, `deploy/booking` | `type/name` lets you mix types: `get deploy/booking svc/booking` |
| Scope | `-n apollo-airlines`, `-A` | `-A` = all namespaces |
| Selection | `-l app=booking`, `--field-selector status.phase=Running` | Filters on the server side |
| Output | `-o wide`, `-o yaml`, `-o name`, `-o jsonpath=…` | See section 4 |

Stop typing `-n apollo-airlines` on every line by setting the namespace on the context:

```bash
kubectl config set-context --current --namespace=apollo-airlines
kubectl config view --minify -o jsonpath='{..namespace}{"\n"}'   # apollo-airlines
```

The rest of this page assumes you did this. Undo it with `--namespace=default` when you leave Stage 1.

## 3. Discover: find out what exists and what fields it has

You don't need to memorise the API. The cluster describes itself.

```bash
kubectl api-resources --namespaced=true | head -n 12   # every type, short name, API group, kind
kubectl api-resources | grep -i endpoint              # endpointslices  discovery.k8s.io/v1  true  EndpointSlice
kubectl explain deployment.spec.strategy.rollingUpdate
kubectl explain pod.spec.containers.readinessProbe --recursive | head -n 20
```

```text
# kubectl api-resources --namespaced=true | head -n 12 (excerpt; version columns vary by cluster)
NAME                              SHORTNAMES   APIVERSION                        NAMESPACED   KIND
bindings                                       v1                                true         Binding
configmaps                        cm           v1                                true         ConfigMap
endpoints                         ep           v1                                true         Endpoints
events                            ev           v1                                true         Event
limitranges                       lr           v1                                true         LimitRange
persistentvolumeclaims            pvc          v1                                true         PersistentVolumeClaim
pods                              po           v1                                true         Pod
podtemplates                                   v1                                true         PodTemplate
replicationcontrollers            rc           v1                                true         ReplicationController
resourcequotas                    quota        v1                                true         ResourceQuota
secrets                                        v1                                true         Secret
```

```text
# kubectl explain deployment.spec.strategy.rollingUpdate (excerpt)
GROUP:      apps
KIND:       Deployment
VERSION:    v1

FIELD: rollingUpdate <RollingUpdateDeployment>

DESCRIPTION:
    Rolling update config params. Present only if DeploymentStrategyType =
    RollingUpdate.

FIELDS:
  maxSurge       <IntOrString>
    The maximum number of pods that can be scheduled above the desired number
    of pods. ...
  maxUnavailable <IntOrString>
    The maximum number of pods that can be unavailable during the update. ...
```

- **`api-resources`** answers "what's the short name?" and "is it namespaced?". `NAMESPACED=false` objects (`Node`, `Namespace`, `ClusterRole`) ignore `-n`.
- **`explain`** answers "what is this field and what type does it take?". It reads the OpenAPI schema from *your* cluster's API server, so it matches your exact Kubernetes version.
- **`--dry-run=client -o yaml` generates valid manifest skeletons** so you never write boilerplate from scratch:

```bash
kubectl create deployment probe-demo --image=busybox:1.36.1 --dry-run=client -o yaml
```

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  labels:
    app: probe-demo
  name: probe-demo
spec:
  replicas: 1
  selector:
    matchLabels:
      app: probe-demo
  strategy: {}
  template:
    metadata:
      labels:
        app: probe-demo
    spec:
      containers:
      - image: busybox:1.36.1
        name: busybox
        resources: {}
```

- **Authoring practice:** to write objects from empty files with `kubectl explain` and `--dry-run=client`, see [Write and change workloads with kubectl](../operate/kubectl-from-blank.md); to write Stage 1's `booking-lab` `ConfigMap`, `Deployment`, and `ClusterIP` `Service` from starter skeletons, see `Apollo11/learner-work/stage1/` (`bash learner-work/stage1/check.sh`).
- **`get all` is not all.** It covers a fixed set (`Pod`, `Service`, `Deployment`, `ReplicaSet`, `Job`, ...). `ConfigMap`, `Secret`, `ServiceAccount`, and `EndpointSlice` are not in it.

## 4. Read: get, describe, and shaping output

### Selecting

```bash
kubectl get pods --show-labels                                 # every label as a column
kubectl get pods -L app                                        # one label as its own column
kubectl get pods -l app=booking                                # equality
kubectl get pods -l 'app in (booking,flight,search)'           # set
kubectl get pods -l 'app,app notin (redis)'                    # has the label, but not redis
kubectl get pods --field-selector=status.phase!=Running        # anything not running
kubectl get pods -o wide --sort-by=.spec.nodeName              # grouped by node
kubectl get events --sort-by=.lastTimestamp | tail             # most recent last
```

- **Label selectors** are the same language the Service and the Deployment use. `-l app=booking` selects exactly the Pods the `booking` Service sends traffic to (minus the not-Ready ones).
- **Field selectors** only support a few fields per type (`metadata.name`, `status.phase`, `spec.nodeName` for Pods). For anything else, use JSONPath or `jq`.

### Shaping

| Output | Use it for | Example |
|---|---|---|
| `-o wide` | Node, IP, selector at a glance | `kubectl get pods -o wide` |
| `-o yaml` / `-o json` | The whole stored object, including `status` | `kubectl get deploy booking -o yaml` |
| `-o name` | Feeding into another command | `kubectl get pods -l app=booking -o name` → `pod/booking-…` |
| `-o custom-columns=` | Your own table | below |
| `-o jsonpath=` | One value, or a loop | below |
| `-o json \| jq` | Anything JSONPath makes awkward | below |

```bash
# Who owns each Pod, and where does it run?
kubectl get pods -o custom-columns='POD:.metadata.name,OWNER:.metadata.ownerReferences[0].name,NODE:.spec.nodeName,IP:.status.podIP'

# Every image running in the namespace
kubectl get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.containers[*].image}{"\n"}{end}'

# Restart counts above zero (// 0 prevents jq error if a Pending Pod lacks containerStatuses)
kubectl get pods -o json | jq -r '.items[] | select((.status.containerStatuses[0].restartCount // 0) > 0) | "\(.metadata.name) \(.status.containerStatuses[0].restartCount)"'

# The Secret Stage 1 says is "only base64"
kubectl get secret apollo-airlines-secrets -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d; echo
```

```text
# custom-columns output excerpt (Pod hashes, worker names, and Pod IPs vary per run)
POD                          OWNER                 NODE              IP
booking-6c9f7d8b5c-2xk4q     booking-6c9f7d8b5c    apollo11-worker   10.244.1.12
booking-6c9f7d8b5c-9lm7p     booking-6c9f7d8b5c    apollo11-worker2  10.244.2.19
booking-db-5f8d9c4b7f-4qv8n  booking-db-5f8d9c4b7f apollo11-worker   10.244.1.7
...
```

- **JSONPath** basics: `.items[*]` loops a list, `{range …}{end}` repeats a template per item, `[?(@.type=="Ready")]` filters a list, `{"\n"}` adds a newline.
- **Find the path** to a field by reading `-o yaml` first, then trimming it into JSONPath. That is how every one-liner in the walkthroughs was written.

### describe vs get -o yaml

| | `describe` | `get -o yaml` |
|---|---|---|
| Format | Human summary | The exact stored object |
| Events | **Included** at the bottom | Not included |
| Related objects | Some (a Service's endpoints, a Deployment's ReplicaSets) | None |
| Use it for | "What is wrong?" | "What exactly is set?", writing JSONPath, copying a field |

## 5. Follow change over time

```bash
kubectl get pods -l app=booking -w                            # stream changes (Ctrl-C to stop)
kubectl get pods -l app=booking -w --output-watch-events      # prefix ADDED / MODIFIED / DELETED
kubectl events --for deploy/booking                           # events for one object
kubectl events --types=Warning                                # only warnings, whole namespace
kubectl rollout status deploy/booking                         # block until the rollout ends
kubectl rollout history deploy/search                         # revisions the Deployment kept
kubectl wait --for=condition=complete job/init-booking-db --timeout=60s
kubectl wait --for=jsonpath='{.status.readyReplicas}'=2 deploy/booking --timeout=60s
```

```text
# kubectl get pods -l app=booking -w --output-watch-events (Pod hashes, ages, and IPs vary)
EVENT      NAME                       READY   STATUS    RESTARTS   AGE
ADDED      booking-6c9f7d8b5c-2xk4q   1/1     Running   0          4m
ADDED      booking-6c9f7d8b5c-9lm7p   1/1     Running   0          4m
MODIFIED   booking-6c9f7d8b5c-2xk4q   1/1     Terminating   0      5m
ADDED      booking-6c9f7d8b5c-r4v2n   0/1     Pending       0      0s
ADDED      booking-6c9f7d8b5c-r4v2n   0/1     ContainerCreating   0   1s
MODIFIED   booking-6c9f7d8b5c-r4v2n   1/1     Running             0   7s
DELETED    booking-6c9f7d8b5c-2xk4q   1/1     Terminating         0   5m

# kubectl events --for deploy/booking (excerpt)
LAST SEEN   TYPE     REASON              OBJECT               MESSAGE
4m20s       Normal   ScalingReplicaSet   Deployment/booking   Scaled up replica set booking-6c9f7d8b5c to 2 from 0
```

- **`-w`** keeps one connection open and prints every change. `--output-watch-events` shows *why* a line appeared: it is the cleanest way to see Stage 1's self-healing (`DELETED` one Pod, `ADDED` another).
- **`kubectl events`** is the newer, friendlier form of `get events`: sorted, filterable by object (`--for`) and type.
- **`wait`** is for scripts. It is how `apply.sh` knows a phase has finished before starting the next.

## 6. Look inside running Pods

```bash
kubectl logs deploy/booking                          # one Pod of the Deployment, picked for you
kubectl logs -l app=booking --prefix --tail=20       # all booking Pods, each line tagged with its Pod
kubectl logs deploy/booking --since=10m -f           # follow, last 10 minutes
kubectl logs job/init-booking-db                     # the Job's Pod
kubectl logs <pod> --previous                        # the container before the last restart

kubectl exec deploy/booking -- env | grep SERVICE_URL     # what config actually reached the process
kubectl exec -it deploy/booking -- sh                     # if the image has a shell

kubectl port-forward svc/booking 18082:8082               # tunnel to the Service
curl -s localhost:18082/readyz
```

- **`deploy/booking` instead of a Pod name:** `logs`, `exec` and `port-forward` accept a workload and pick one of its Pods. You stop copy-pasting hash suffixes.
- **`exec … env`** is the last word on configuration: the Deployment says what *should* be injected, the process environment says what *was*.
- **`port-forward svc/…`** goes to one Pod chosen once by the Service's selector, even a not-Ready one. It is a check, not load balancing, and it does not prove the Service routes traffic.
- **Need a shell or network tool that isn't in the image?** Stage 1 containers (`alpine:3.19` for the Go services, `python:3.12-slim` for `identity`, `nginx:alpine` for `frontend`) include `sh`. The Alpine-based ones have BusyBox `wget`, `nslookup` and `netstat` but no `curl` or `ss`; `python:3.12-slim` has none of these network tools. Later hardened or distroless images omit even `sh`. Attach an ephemeral container that shares the target container's process namespace without restarting the Pod:

```bash
BOOKING_POD=$(kubectl get pod -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl debug -it "$BOOKING_POD" --image=busybox:1.36.1 --target=booking -- sh
# inside the debug shell:
ps                                   # PID 1 is the booking binary: you share its process namespace
wget -qO- http://127.0.0.1:8082/readyz; echo
nslookup flight                      # cluster DNS as booking sees it
exit
```

```text
# ps inside the ephemeral container (PIDs vary; the app runs as the non-root `apollo` user created in
# stages/stage1/code/booking/Dockerfile, shown as a numeric UID because busybox has no matching /etc/passwd entry)
PID   USER     TIME  COMMAND
    1 100       0:00 /app/booking-service
   23 root      0:00 sh
   29 root      0:00 ps
{"status":"ok"}
```

- **`--target=booking`** joins the `booking` container's process namespace, so `ps` shows its PID 1 and `/proc/1/root` exposes its filesystem. Without `--target` the debug container is isolated from the app's processes but still shares the Pod's network (so `127.0.0.1:8082` works either way).
- **Ephemeral containers cannot be removed.** The Pod keeps the terminated `debugger-xxxxx` entry under `ephemeralContainers` until the Pod is replaced. On Stage 1 that is harmless; a `rollout restart` clears it.
- **Debugging a Pod that crashes on start:** an ephemeral container cannot help if the main container keeps exiting. Make a copy instead and replace its command: `kubectl debug "$BOOKING_POD" -it --copy-to=booking-debug --container=booking -- sh`. The copy has no owner and no matching Service selector change, so delete it afterwards: `kubectl delete pod booking-debug`.
- **Debugging a node:** `kubectl debug node/apollo11-worker -it --image=busybox:1.36.1` starts a Pod on that node with the host filesystem at `/host`. `chroot /host crictl ps | head` then lists the node's containers, the same view as `docker exec apollo11-worker crictl ps` in [Ignition](../ignition). The Pod is named `node-debugger-apollo11-worker-<suffix>`, runs in your current namespace, and stays after you exit: `kubectl get pods | grep node-debugger`, then `kubectl delete pod <name>`.

:::caution[Unverified]
The `ps` listing above is illustrative and was not captured from a live run at the pinned commit; process names and PIDs depend on the image.
:::

## 7. Preview a change before making it

These commands are the "measure twice" half of changing a cluster. None of them change anything.

```bash
kubectl diff -f stages/stage1/k8s/apps/booking/booking-dep.yaml   # clean single-object diff
kubectl diff -k stages/stage1/k8s                                 # full kustomization diff
kubectl apply -k stages/stage1/k8s --dry-run=server               # what the API server would accept
kubectl set image deploy/search search=apollo11/search:v2 --dry-run=server -o yaml | grep image:
kubectl scale deploy/booking --replicas=3 --dry-run=server -o jsonpath='{.spec.replicas}{"\n"}'
kubectl auth can-i delete deployments                             # yes: the kind admin can do anything
kubectl auth can-i --list --as=system:serviceaccount:apollo-airlines:booking | head -n 10
kubectl auth whoami                                               # which user the API server thinks you are
```

```text
# kubectl auth can-i --list --as=system:serviceaccount:apollo-airlines:booking | head -n 10
Resources                                       Non-Resource URLs                     Resource Names   Verbs
selfsubjectreviews.authentication.k8s.io        []                                    []               [create]
selfsubjectaccessreviews.authorization.k8s.io   []                                    []               [create]
selfsubjectrulesreviews.authorization.k8s.io    []                                    []               [create]
                                                [/api/*]                              []               [get]
                                                [/api]                                []               [get]
...
```

- **`diff`** compares the live objects with what `apply` would produce. Exit code `0` means identical, `1` means differences were found (not a command failure), and `>1` means an error. On a live Stage 1 cluster, `kubectl diff -f stages/stage1/k8s/apps/booking/booking-dep.yaml` returns empty output (`0`) when `booking` matches disk, whereas `kubectl diff -k stages/stage1/k8s` can also surface controller-injected fields (`spec.selector` and `batch.kubernetes.io/controller-uid`) on the completed `init-*-db` Jobs—or any hand-edited field (as during Stage 1's failed-rollout drill on `search`).
- **`--dry-run=server`** runs the request through validation, defaults and admission, then throws it away. `--dry-run=client` only checks the YAML locally.
- **`auth can-i`** asks the API server whether a request would be allowed. With `--as` you can ask on behalf of a ServiceAccount, as in Stage 1's ServiceAccount check (Stage 1 defines zero `Role` or `RoleBinding` objects, so `booking` has only Kubernetes' built-in self-subject and discovery endpoints).

The commands that *do* change things, for reference. Practise them in a scratch namespace or on the [sandbox cluster](./contexts-and-clusters), not on Apollo: [Write and change workloads with kubectl, Task 4](../operate/kubectl-from-blank.md#task-4-every-mutating-verb-and-which-ones-start-a-rollout) covers every mutating verb with expected output, the diff-first workflow, and how `apply` and Server-Side Apply decide what to change.

| Command | What it changes |
|---|---|
| `apply -f` / `apply -k` | Creates or updates objects to match files |
| `create deployment` / `run` | Creates an object imperatively |
| `set image`, `set env` | Edits the Pod template, so it triggers a rollout |
| `scale` | `spec.replicas` |
| `rollout restart` / `rollout undo` | New rollout from the same template / the previous ReplicaSet |
| `label`, `annotate` | Metadata (can move a Pod out of a Service!) |
| `edit`, `patch` | Any field, in an editor or inline |
| `delete` | Removes the object; owners may recreate it |

## 8. Make it fast

```bash
# Completion (bash; use `kubectl completion zsh` for zsh)
source <(kubectl completion bash)
alias k=kubectl
complete -o default -F __start_kubectl k
```

Add those lines to `~/.bashrc`. Tab now completes verbs, types, **and live object names**: `k logs deploy/bo<Tab>`.

| Habit | Why |
|---|---|
| Namespace on the context, not `-n` on every command | Fewer typos, fewer "No resources found" |
| `deploy/x` instead of Pod names | Names with hash suffixes change on every rollout |
| `-o name` + `xargs` or `$( )` | Compose commands without parsing tables |
| `--dry-run=server` and `diff` before `apply` | You see the change before the cluster does |
| Check `kubectl config current-context` before anything destructive | The [next page](./contexts-and-clusters) shows why |

**Optional plugins.** [krew](https://krew.sigs.k8s.io/) is the kubectl plugin manager. Two plugins fit this stage: `kubectl tree deploy/booking` draws the Deployment → ReplicaSet → Pod chain, and `kubectl neat` strips status and defaults from `-o yaml`. Nothing in the course depends on them.

## Putting it together: investigate booking with one tool

The evidence ladder from Ignition, using only what this page covered:

<LayerStack
  title="The 5-Rung Evidence Ladder for Debugging Workloads"
  subtitle="Climb from top to bottom and stop at the first rung that explains the failure—never skip Rung 5 after applying a fix."
  direction="top-down"
  layers={[
    {
      id: "r1",
      name: "1. Snapshot (Status & Placement)",
      badge: "get -o wide",
      sublabel: "kubectl get deploy,rs,pods,svc -l app=booking -o wide",
      tone: "control",
      items: ["READY count", "STATUS / Phase", "RESTARTS", "NODE"],
      detail: "Tells you immediately which object is short, whether a Pod is Pending (<none> node), failing to pull an image, or missing endpoints."
    },
    {
      id: "r2",
      name: "2. Events (Control-Plane Decisions)",
      badge: "events --for",
      sublabel: "kubectl events --for deploy/booking · kubectl events --for pod/<pod>",
      tone: "warn",
      items: ["FailedScheduling", "Failed to pull image", "CreateContainerConfigError", "Unhealthy probe"],
      detail: "Chronological record written by kube-scheduler, controllers, and kubelet—essential when a container never started and has no logs."
    },
    {
      id: "r3",
      name: "3. Spec & Conditions (Stored Configuration)",
      badge: "describe / -o yaml",
      sublabel: "kubectl describe pod -l app=booking",
      tone: "edge",
      items: ["Image tag", "Env sources", "Probes & ports", "Conditions"],
      detail: "Confirms the exact image, ConfigMap/Secret key bindings, containerPort vs. Service targetPort, and Last State (e.g. OOMKilled)."
    },
    {
      id: "r4",
      name: "4. Logs (Process Output)",
      badge: "logs / --previous",
      sublabel: "kubectl logs -l app=booking --prefix --tail=50",
      tone: "workload",
      items: ["Stdout / stderr", "--previous container", "--prefix per Pod"],
      detail: "Shows what the application binary printed before crashing or failing startup—use --previous when RESTARTS > 0."
    },
    {
      id: "r5",
      name: "5. Live Endpoint (Behavioral Proof)",
      badge: "port-forward + curl",
      sublabel: "kubectl port-forward svc/booking 18082:8082 && curl localhost:18082/readyz",
      tone: "data",
      items: ["HTTP 200", "/readyz JSON detail", "End-to-end check"],
      detail: "Running 1/1 only means the process exists. Only an actual HTTP response through the Service (or Pod for 0/1 diagnostics) proves behavior."
    }
  ]}
/>

| Rung | Command | Question |
|---|---|---|
| 1. Snapshot | `kubectl get deploy,rs,pods -l app=booking -o wide` | How many, which version, which node? |
| 2. Events | `kubectl events --for deploy/booking` and `--for pod/<pod>` | What did controllers and the kubelet decide? |
| 3. Spec and conditions | `kubectl describe pod -l app=booking` | Which image, env sources, probe, conditions? |
| 4. Logs | `kubectl logs -l app=booking --prefix --tail=50` | What did the process say? |
| 5. Live endpoint | `kubectl port-forward svc/booking 18082:8082` + `curl localhost:18082/readyz` | Does a caller get the right answer? |

Plus the Service wiring, which is the most common silent failure:

```bash
kubectl get svc booking -o jsonpath='{.spec.selector}{"\n"}'
kubectl get endpointslice -l kubernetes.io/service-name=booking \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{" ready="}{.conditions.ready}{"\n"}{end}'
```

```text
# Selector and EndpointSlice output (Pod IPs vary per cluster run)
{"app":"booking"}
10.244.1.12 ready=true
10.244.2.19 ready=true
```

### Symptom-to-first-command guide

| Observed Pod / Service symptom | Likely cause | First command to run |
|---|---|---|
| `ImagePullBackOff` / `ErrImagePull` | Wrong image tag, missing image in kind, or registry auth failure | `kubectl describe pod <pod>` (read `Events:` and image name) |
| `CrashLoopBackOff` | Container process exits non-zero shortly after start | `kubectl logs <pod> --previous` |
| `CreateContainerConfigError` | Missing `ConfigMap`, `Secret`, or referenced key before container start | `kubectl events --for pod/<pod>` |
| `Pending` | Scheduler cannot place Pod (taints, selector, or resource pressure) | `kubectl events --for pod/<pod>` (`FailedScheduling`) |
| `Running`, `1/1`, but Service fails | Service `spec.selector` mismatch, wrong `targetPort`, or unready Pod | `kubectl get endpointslice -l kubernetes.io/service-name=<svc>` then `kubectl describe svc <svc>` |

### Reversible drill: inspect, break, recover, and prove a Service selector

Run this in a disposable `kubectl-lab` namespace so `apollo-airlines` stays untouched.

**1. Inspect (scaffold with `--dry-run=client` and prove HTTP 200):**

```bash
kubectl create namespace kubectl-lab
kubectl -n kubectl-lab create deployment web-lab --image=nginx:1.27-alpine --replicas=2 --dry-run=client -o yaml | kubectl apply -f -
kubectl -n kubectl-lab expose deployment/web-lab --port=80 --target-port=80 --dry-run=client -o yaml | kubectl apply -f -
kubectl -n kubectl-lab rollout status deployment/web-lab --timeout=60s

kubectl -n kubectl-lab get endpointslice -l kubernetes.io/service-name=web-lab
kubectl -n kubectl-lab port-forward svc/web-lab 18080:80 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -fsSI http://127.0.0.1:18080/ | head -n 1
kill "$PF_PID"
```

```text
# EndpointSlice and curl output (EndpointSlice suffix and Pod IPs vary)
NAME            ADDRESSTYPE   PORTS   ENDPOINTS                     AGE
web-lab-7x4kp   IPv4          80      10.244.1.24,10.244.2.31       12s
HTTP/1.1 200 OK
```

**2. Break (mismatch the Service selector) and diagnose along the ladder:**

```bash
kubectl -n kubectl-lab patch svc web-lab --type=merge -p '{"spec":{"selector":{"app":"wrong-label"}}}'
kubectl -n kubectl-lab get svc web-lab
kubectl -n kubectl-lab get endpointslice -l kubernetes.io/service-name=web-lab
kubectl -n kubectl-lab describe svc web-lab | grep -E 'Selector|Endpoints'
kubectl -n kubectl-lab get pods --show-labels
kubectl -n kubectl-lab port-forward svc/web-lab 18080:80 --pod-running-timeout=10s
```

```text
# Diagnosis: Pods are Running with app=web-lab, but the Service selects app=wrong-label
Selector:          app=wrong-label
Endpoints:         <none>
error: timed out waiting for the condition
```

- `port-forward svc/…` looks for a Pod matching the Service's selector. None matches, so it waits for `--pod-running-timeout` (default 1 minute) and gives up. The exact error text varies between kubectl versions.

:::caution[Unverified]
The `port-forward` error line has not been captured from a live run of the pinned kubectl.
:::

**3. Recover, prove HTTP behavior, and clean up:**

```bash
kubectl -n kubectl-lab patch svc web-lab --type=merge -p '{"spec":{"selector":{"app":"web-lab"}}}'
kubectl -n kubectl-lab get endpointslice -l kubernetes.io/service-name=web-lab
kubectl -n kubectl-lab port-forward svc/web-lab 18080:80 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -fsSI http://127.0.0.1:18080/ | head -n 1
kill "$PF_PID"

kubectl delete namespace kubectl-lab
```

```text
NAME            ADDRESSTYPE   PORTS   ENDPOINTS                     AGE
web-lab-7x4kp   IPv4          80      10.244.1.24,10.244.2.31       1m
HTTP/1.1 200 OK
```

## When kubectl itself fails

Before blaming a workload, make sure the client reached the right API server in the right namespace.

| You see | Likely cause | First command |
|---|---|---|
| `The connection to the server 127.0.0.1:6443 was refused` | The kind node containers stopped (Docker restarted) or the context points at a deleted cluster | `kubectl config current-context`; `docker ps -a --filter name=apollo11-control-plane`; `docker start apollo11-control-plane apollo11-worker apollo11-worker2` |
| `error: current-context is not set` or `context "…" does not exist` | `kind delete cluster` removed the active context | `kubectl config get-contexts`; `kubectl config use-context kind-apollo11` |
| `No resources found in default namespace.` | No `-n` and no namespace on the context | `kubectl config view --minify -o jsonpath='{..namespace}{"\n"}'`; add `-n apollo-airlines` |
| `x509: certificate signed by unknown authority` or `Unauthorized` | Kubeconfig entry is stale after the cluster was recreated | `kind export kubeconfig --name apollo11` |
| `Error from server (Forbidden)` | RBAC denies your user (not on the kind admin user; common on shared clusters) | `kubectl auth whoami`; `kubectl auth can-i <verb> <resource> -n <ns>` |
| `port-forward`: `bind: address already in use` | Another forward (or a local process) holds the local port | `ss -ltnp 'sport = :8082'` (Linux) or `lsof -i :8082`; choose another local port, e.g. `18082:8082` |
| `port-forward` prints `lost connection to pod` and exits | The one Pod it picked was deleted or replaced (rollout, self-healing) | Run it again; it resolves a new Ready Pod |
| `error: unable to forward port because pod is not running` | Target Pod is not in `Running` phase (or no Pods match the Service selector); note that `port-forward` does not check readiness | `kubectl get endpointslice -l kubernetes.io/service-name=<svc>` |
| `exec: "sh": executable file not found in $PATH` | The image has no shell | `kubectl debug -it <pod> --image=busybox:1.36.1 --target=<container> -- sh` |
| `Warning: v1 Endpoints is deprecated` | You queried the old `endpoints` type | Use `kubectl get endpointslice -l kubernetes.io/service-name=<svc>` |

## Operator challenges

Work these out yourself with the commands on this page, then open the answer. All are read-only against `apollo-airlines`.

1. Print one line per Pod in `apollo-airlines`: Pod name, node, and the image of its first container, sorted by node.
2. Which Deployments read `JWT_SECRET` from `apollo-airlines-secrets`? Answer with a single command, not by reading files.
3. How many old ReplicaSets will `booking` keep for rollback, and which field controls it? Find the field without a search engine.
4. Write one command that blocks until **every** Deployment in the namespace is `Available`, and fails after two minutes otherwise.
5. Show every Warning event in the namespace from the last run of the Stage 1 walkthrough's failed `search` rollout, newest last. If there are none left (events expire after an hour by default), say why.

<details>
<summary>Answers</summary>

1. `kubectl get pods -o custom-columns='POD:.metadata.name,NODE:.spec.nodeName,IMAGE:.spec.containers[0].image' --sort-by=.spec.nodeName`
2. `kubectl get deploy -o json | jq -r '.items[] | select(any(.spec.template.spec.containers[].env[]?; .valueFrom.secretKeyRef.key=="JWT_SECRET")) | .metadata.name'` prints `booking`, `flight` and `identity` at the pinned commit (check against `grep -rl JWT_SECRET stages/stage1/k8s/apps`). In k9s, `:secrets`, select `apollo-airlines-secrets`, press `u` (UsedBy) to see the Pods instead.
3. `kubectl explain deployment.spec | grep -i history` finds `revisionHistoryLimit`. Stage 1 does not set it, so `kubectl get deploy booking -o jsonpath='{.spec.revisionHistoryLimit}{"\n"}'` shows the API default, `10`.
4. `kubectl wait --for=condition=Available deployment --all --timeout=120s`. Exit code `0` means all were Available; non-zero means at least one timed out.
5. `kubectl events --types=Warning` (sorted, newest last), or `kubectl get events --field-selector type=Warning --sort-by=.lastTimestamp`. Look for `Failed`/`BackOff` on `search-…` Pods with `apollo11/search:missing-stage1-demo`. Events are kept for one hour by default (`kube-apiserver --event-ttl`), so an empty result after that is expected, not a bug.

</details>

For hidden faults you have to find on your own, continue to [Debug broken workloads](../operate/debugging-workloads.md).

## Check yourself

<details>
<summary>You need the field that sets how long a Pod gets to shut down. How do you find it without a search engine?</summary>

`kubectl explain pod.spec | grep -i grace` finds `terminationGracePeriodSeconds`; `kubectl explain pod.spec.terminationGracePeriodSeconds` explains it.
</details>

<details>
<summary>`kubectl get all` shows no ConfigMap. Is the ConfigMap missing?</summary>

No. `get all` covers a fixed list of types that doesn't include ConfigMaps, Secrets, ServiceAccounts or EndpointSlices. Ask for the type: `kubectl get cm`.
</details>

<details>
<summary>`kubectl logs deploy/booking` shows a single Pod's output, but there are two booking Pods. How do you see both?</summary>

`kubectl logs deploy/booking` picks one Pod. Select by label instead: `kubectl logs -l app=booking --prefix`. `--prefix` tags each line with the Pod it came from.
</details>

**Next:** [Contexts and a second cluster](./contexts-and-clusters): the one kubectl setting that decides *which* cluster every command hits. After the flight deck (k9s, Headlamp), [Write and change workloads with kubectl](../operate/kubectl-from-blank.md) teaches the diff-first workflow for every command that modifies the cluster.
