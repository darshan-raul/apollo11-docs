---
title: "k9s: The Same Checks in a Terminal UI"
description: "Repeat Stage 1 inspections in k9s: nodes, control-plane Pods, ownership chains, ClusterIP Services and EndpointSlices, configuration and ServiceAccount identity, Jobs, events, logs, and rollout history."
sidebar_label: "k9s tutorial"
---

# k9s: the same checks in a terminal UI

:::info[Page type · flight deck tutorial]
- **Start state:** Stage 1 running on `kind-apollo11` (or `kind-apollo11-dev`). Optional: the `apollo11-sandbox` cluster from [Contexts and a second cluster](./contexts-and-clusters) to practise switching contexts.
- **Scope:** repeats the inspections from [Ignition](../ignition) and [Stage 1](../stage-1). `k9s` runs with `--readonly` throughout; only the reversible self-healing drill triggers a Pod delete via `kubectl` and proves recovery via `curl`.
- **Builds on:** [kubectl: zero to hero](./kubectl-zero-to-hero). Each section notes the equivalent `kubectl` commands.
:::

:::caution[UI keybinding note]
Key bindings below follow the `k9s` `v0.50` series (`mise.toml` installs `k9s = "latest"`). They were not captured from a live screen recording against the pinned commit—if a key differs in your release, press `?` for that view's help.
:::

**You will be able to:** navigate Kubernetes objects by keyboard, follow `ownerReferences` and Service wiring, inspect identity and Secret boundaries, and verify live recovery with `curl`.

## How `k9s` talks to the cluster — and what it does not do

| | `kubectl` | `k9s` |
|---|---|---|
| Request model | One HTTP request per command | `client-go` list/watch informers over HTTPS to `kube-apiserver` (2 s UI refresh) |
| Navigation | Type resource names, selectors, JSONPath | Type `:resource`, `/` filter, `Enter` to drill down |
| Relationships | Query `ownerReferences` / `EndpointSlice` separately | `Shift-J` (owner), `u` (used by), `:xray` |
| Automation & scripts | **Yes** | No |
| Auth & permissions | Active `kubeconfig` context | Same `kubeconfig`, same client cert, same RBAC |

- **`--readonly` is a client-side UI lock, not RBAC:** Passing `--readonly` disables mutating hotkeys inside the `k9s` process, while `kube-apiserver` still authenticates the `kind-apollo11` admin certificate from `~/.kube/config`.
- **`Shift-F` port-forward data path:** Pressing `Shift-F` on a Pod opens a SPDY/WebSocket stream `workstation -> kube-apiserver -> kubelet -> single Pod`, bypassing `kube-proxy` Service VIP load balancing and terminating when `k9s` exits.

| Action in `k9s` | What it actually does | What it does NOT do |
|---|---|---|
| `--readonly` | Disables delete/edit/scale/shell actions in the TUI | Does **not** restrict server-side RBAC or hide Secrets (`x` still decodes base64 if your user can `get secrets`) |
| `:secrets` + `x` | Base64-decodes `Opaque` Secret `.data` values locally | Does **not** mean Secrets are encrypted in transit/storage by `k9s` |
| `:ctx` switch | Changes active cluster in `k9s` (and depending on version/config may update `current-context` in `~/.kube/config`) | Does **not** isolate shells like `export KUBECONFIG=...` in Stage 10 missions |
| `y` (View YAML) | Displays live stored object YAML from `kube-apiserver` | Does **not** show OpenAPI field docs (use `kubectl explain`) or perform admission dry-runs (`kubectl diff`, `--dry-run=server`) |
| `Shift-F` (`:pf`) | Forwards to one Pod via `kube-apiserver` | Does **not** test `kube-proxy` Service load balancing or replace `kubectl debug` ephemeral containers |

## Install and launch

```bash
mise use -g k9s          # or: brew install k9s · winget install k9s
k9s version
k9s --context kind-apollo11 -n apollo-airlines --readonly
```

- **`--context` / `-n`:** Select the starting context and namespace without relying on `current-context`.
- **Quit:** `:q` or `Ctrl-C`.

### Read the screen

```text
 Context: kind-apollo11                                  <0> all       <d> Describe  ...
 Cluster: kind-apollo11                                  <1> apollo-airlines
 User:    kind-apollo11                                  <2> default
 K9s Rev: v0.50.x
 K8s Rev: v1.3x.x
┌──────────────────────── Pods(apollo-airlines)[14] ─────────────────────────┐
│ NAME↑                     READY  STATUS     RESTARTS  IP           NODE    │
│ booking-6c9f7d…-2xk4q     1/1    Running    0         10.244.1.12  apollo… │
```

- **Top left:** `Context`, `Cluster`, `User`—always verify this first, just like `kubectl config current-context`.
- **Top middle:** Namespace shortcuts (`0` = all namespaces).
- **Top right:** Active view hotkeys.

### Essential keys

| Key | Action |
|---|---|
| `:` + resource, `Enter` | Switch view (`:pods`, `:deploy`, `:rs`, `:svc`, `:endpointslices`, `:jobs`, `:cm`, `:secrets`, `:sa`, `:events`, `:nodes`, `:ns`, `:ctx`) |
| `:pods kube-system` · `:pods app=booking` | Open a view scoped to a namespace or label selector |
| `/` + text | Filter rows (`/-l app=booking` filters by label; `Esc` clears) |
| `Enter` / `Esc` | Drill down (`Deployment` → `Pods`, `Node` → `Pods`) / back up |
| `d` · `y` | Describe (`Events:` included) · stored YAML (pair with `kubectl explain <field>` for schema docs) |
| `l` · `p` | Container logs · previous terminated container logs |
| `Shift-J` | Jump to owner (`metadata.ownerReferences`) |
| `u` | On a ConfigMap, Secret, or ServiceAccount: Pods referencing it |
| `:xray deploy apollo-airlines` | Tree view: `Deployment -> ReplicaSet -> Pod -> container` with mounted ConfigMaps, Secrets, and ServiceAccounts |
| `?` · `Ctrl-A` | Help for current view · list all API views (compare with `kubectl api-resources`) |

## Check 1: cluster context and nodes

*Ignition cluster check — `kubectl`: `kubectl config get-contexts`, `kubectl get nodes -L node-role,workload`.*

1. `:ctx` lists kubeconfig contexts (`kind-apollo11`, plus `kind-apollo11-sandbox` if created).
2. `:nodes` lists the 3 nodes in `kind-apollo11` (`apollo11-control-plane`, `apollo11-worker`, `apollo11-worker2`). *(If you deployed on single-node `kind-apollo11-dev` via `kind-config-single.yaml`, only `apollo11-dev-control-plane` appears, labeled `node-role=control-plane,workload=app`.)*
3. Select `apollo11-worker` and press `y`: `metadata.labels` shows `node-role: worker` and `workload: app`.
4. Press `Enter` on a node to list all Pods scheduled onto it across namespaces. CPU/memory metrics show `n/a` until `metrics-server` is installed in Stage 7.

## Check 2: control-plane static Pods and DaemonSets

*Ignition architecture check — `kubectl`: `kubectl -n kube-system get pods -o wide`, `kubectl -n kube-system get daemonsets`.*

1. `:pods kube-system`.
2. Inspect the four static Pods (`etcd-…`, `kube-apiserver-…`, `kube-controller-manager-…`, `kube-scheduler-…`). Select `kube-apiserver-…` and press `Shift-J`: its owner is the **Node**, proving kubelet mirrors static Pod manifests from `/etc/kubernetes/manifests/`.
3. `:ds` (`DaemonSets`): `kube-proxy` and `kindnet` show `DESIRED 3 / READY 3` on a 3-node cluster (`1/1` on `kind-apollo11-dev`).

## Check 3: Deployment → ReplicaSet → Pod ownership chain

*Stage 1 ownership check — `kubectl`: `kubectl get deploy,rs,pods -l app=booking`.*

1. `:deploy` in `apollo-airlines`: all 6 app Deployments show `READY 2/2`; all 4 infra Deployments (`identity-db`, `flight-db`, `booking-db`, `redis`) show `1/1`.
2. Select `booking`, press `Enter` to list its 2 Pods. Select one Pod and press `Shift-J` to jump to `ReplicaSet/booking-<hash>`, then press `y` to inspect `metadata.ownerReferences` pointing to `Deployment/booking`.
3. Run `:xray deploy apollo-airlines` and filter `/booking` to view the full hierarchy including `apollo-airlines-config`, `apollo-airlines-secrets`, and `ServiceAccount/booking`.

## Check 4: how Stage 1 `ClusterIP` Services select Pods

*Stage 1 Service & EndpointSlice check — `kubectl`: `kubectl get svc booking`, `kubectl get endpointslice -l kubernetes.io/service-name=booking`.*

1. `:svc`, select `booking`. All **10 Stage 1 Services** (6 apps + 3 Postgres + Redis) show **`TYPE ClusterIP`** with a virtual `CLUSTER-IP`, `PORT(S) 8082/TCP` for `booking`, and **zero `nodePort`s** (`NodePort 30080–30084` is introduced in Stage 2 Substage 2).
2. Press `d` on `booking`: `Selector: app=booking` and `Endpoints:` lists two `<pod-ip>:8082` pairs.
3. `:endpointslices`, filter `/booking`, press `y`: confirm two ready endpoints (`conditions.ready: true`) matching the `IP` column in `:pods`.
4. Check `notification` (`8084/TCP`) and `frontend` (`3000/TCP`): likewise `TYPE ClusterIP` with no node port.

```text
# Equivalent kubectl verification (ClusterIP and Pod IPs vary per run)
$ kubectl -n apollo-airlines get svc booking notification
NAME           TYPE        CLUSTER-IP     EXTERNAL-IP   PORT(S)    AGE
booking        ClusterIP   10.96.45.18    <none>        8082/TCP   5m
notification   ClusterIP   10.96.91.204   <none>        8084/TCP   5m
```

If a Service's `Endpoints` shows `<none>` while Pods are `Running`, either `spec.selector` mismatches Pod labels or the container's `/readyz` probe is failing.

## Check 5: configuration and ServiceAccount identity

*Stage 1 config & identity check — `kubectl`: `kubectl get sa -n apollo-airlines`, `kubectl auth can-i ...`.*

1. `:pods`, select a `booking` Pod, press `d`: under `Environment:`, variables reference `apollo-airlines-config` (`ConfigMap`) and `apollo-airlines-secrets` (`Secret`), while `Volumes:` shows **no** `kube-api-access-*` token projection mount.
2. `:cm`, select `apollo-airlines-config`, press `d` to inspect keys (`PORT_BOOKING`, `*_SERVICE_URL`, `REDIS_URL`). Press `u` (*used by*) to list every Pod mounting or reading it (recall env vars are read only at container startup).
3. `:secrets`, select `apollo-airlines-secrets`, press `x` to decode `POSTGRES_PASSWORD` and `JWT_SECRET`. Anyone permitted to read Secrets in the namespace can decode base64 values—Stage 8 addresses this with Vault/ESO and stricter RBAC.
4. `:sa`: shows 13 Apollo ServiceAccounts plus `default`. Select `booking` and press `y`: confirm **`automountServiceAccountToken: false`**. Stage 1 creates zero `Role` or `RoleBinding` objects (RBAC arrives in planned Stage 8). Prove API denial with `kubectl`:

```bash
kubectl auth can-i get pods --as=system:serviceaccount:apollo-airlines:booking -n apollo-airlines
```

```text
no
```

## Check 6: idempotent seed Jobs

*Stage 1 init Job check — `kubectl`: `kubectl get jobs`, `kubectl logs job/init-booking-db`.*

1. `:jobs`: `init-identity-db`, `init-flight-db`, and `init-booking-db` show `COMPLETIONS 1/1`.
2. Press `Enter` on `init-booking-db` → `Completed` Pod → `l` to read `pg_isready` waits and `psql -v ON_ERROR_STOP=1` execution. Back on the Job, `d` confirms `Backoff Limit: 3`.

## Check 7: the 5-rung evidence ladder and rollout history

*Ignition troubleshooting ladder & Stage 1 failed-rollout drill:*

| Rung | `kubectl` | `k9s` |
|---|---|---|
| 1. Snapshot | `kubectl get pod <pod> -o wide` | `:pods` row (`READY`, `STATUS`, `RESTARTS`, `IP`, `NODE`) |
| 2. Events | `kubectl events --for pod/<pod>` | `d` → `Events:`, or `:events` |
| 3. Spec & conditions | `kubectl describe pod <pod>` · `get -o yaml` | `d` (conditions/probes) · `y` (YAML) |
| 4. Logs | `kubectl logs <pod>` / `--previous` | `l` / `p` (`s` autoscroll, `w` wrap, `t` timestamps) |
| 5. Live endpoint | `kubectl port-forward svc/booking 18082:8082` + `curl` | `Shift-F` on Pod (`:pf` lists tunnels), then `curl` |

After running Stage 1's failed-rollout drill on `search` (`search:missing-stage1-demo` → `rollout undo`), open `:rs` and filter `/search`: the original ReplicaSet is back at `DESIRED 2 / READY 2` with the highest `deployment.kubernetes.io/revision` annotation, while the broken ReplicaSet sits at `0`.

## Inspect, break, recover, and prove behavior live

Keep `k9s` open on `:pods` filtered with `/-l app=booking`. In another terminal, inspect, delete one `booking` Pod, watch `k9s` reconcile, and prove HTTP readiness returns `200`:

```bash
# 1. Inspect baseline Pods
kubectl -n apollo-airlines get pods -l app=booking

# 2. Break: terminate one booking Pod asynchronously
VICTIM=$(kubectl -n apollo-airlines get pod -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl -n apollo-airlines delete pod "$VICTIM" --wait=false

# 3. Recover: wait for ReplicaSet controller to restore 2 Ready Pods
kubectl -n apollo-airlines rollout status deploy/booking --timeout=60s

# 4. Prove behavior (beyond Pod Running status): port-forward ClusterIP Service and query /readyz
kubectl -n apollo-airlines port-forward svc/booking 18082:8082 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -fsS http://127.0.0.1:18082/readyz
echo
kill "$PF_PID"
```

```text
# Watch in k9s: old row transitions Running -> Terminating, new booking-<hash> enters ContainerCreating -> Running 1/1
# Behavioral proof output:
{"status":"ok"}
```

## Interactive operations (sandbox only)

:::warning[Do not mutate live production contexts]
Always verify the top-left `Context:` header before launching `k9s` without `--readonly`. Practice mutating keys only against `kind-apollo11-sandbox` (`k9s --context kind-apollo11-sandbox -n practice`).
:::

Launch `k9s` without `--readonly` on the throwaway sandbox from [Contexts and a second cluster](./contexts-and-clusters):

```bash
k9s --context kind-apollo11-sandbox -n practice
```

| View | Key | Action |
|---|---|---|
| `:deploy` | `s` | Scale `spec.replicas` on the selected Deployment (e.g. `2` → `3`) |
| `:deploy` | `r` | Trigger a rolling restart (`kubectl rollout restart`); confirm the key with `?` in your release |
| Any resource | `e` | Open live YAML in `$EDITOR` and apply on save |
| `:pods` / any | `Ctrl-D` | Delete the selected object (prompts for confirmation) |
| `:pods` | `s` | Open an interactive shell inside the container |

To run each of these with an expected result, and to diagnose a hidden Stage 1 fault using only k9s, see [Operate with k9s and Headlamp](../operate/k9s-and-headlamp.md).

## Configuration and troubleshooting

Run `k9s info` to see the exact config, alias, plugin, and log paths on your host:

```bash
k9s info
```

```text
Config:            ~/.config/k9s/config.yaml
Plugins:           ~/.config/k9s/plugins.yaml
Aliases:           ~/.config/k9s/aliases.yaml
Logs:              ~/.local/state/k9s/k9s.log
```

| Symptom | Likely cause | Fix |
|---|---|---|
| `k9s` fails to start after `kind delete cluster` | `current-context` in `~/.kube/config` is unset or deleted | Pass `k9s --context kind-apollo11` or run `kubectl config use-context kind-apollo11` |
| CPU and MEM columns show `n/a` | Metrics API is not installed yet in Stages 1–6 | Normal until Stage 7 installs `metrics-server` |
| `:ctx` switch affects `kubectl` in other shells | `k9s` updated `current-context` in `~/.kube/config` | Re-check `kubectl config current-context` or isolate shells with `export KUBECONFIG=...` |

## Switch to the sandbox and Stage 2+ namespaces

- **Sandbox (`apollo11-sandbox`):** Press `:ctx`, select `kind-apollo11-sandbox`, press `Enter`, then `:deploy` + `0` (all namespaces) to view `practice`. Run `kubectl config current-context` afterwards to check whether `k9s` updated `~/.kube/config`, or launch a separate session with `k9s --context kind-apollo11-sandbox`.
- **Stage 2+ note:** From Stage 2 onward, `apollo-airlines` splits into `apollo-airlines-apps` and `apollo-airlines-ui`; use `0` (all namespaces) or `:pods apollo-airlines-apps`.

## Check yourself

<details>
<summary>A Service has `Running` Pods, but callers fail. What is the fastest sequence in `k9s`?</summary>

Open `:svc` and press `d` on the Service to check whether `Endpoints:` is `<none>`. If empty, compare `Selector` against the Pods' labels (`:pods`, `y`) and check the `READY` column (`0/1` means `/readyz` is failing—press `d` on the Pod for probe events).
</details>

<details>
<summary>Does `k9s --readonly` prevent a user from reading Secrets or allow safe use of an admin kubeconfig?</summary>

No. `--readonly` only disables mutating keystrokes in the `k9s` TUI. Your `kubeconfig` user still determines what `kube-apiserver` returns, and `:secrets` + `x` still decodes base64 Secrets.
</details>

**Next:** [Headlamp](./headlamp) repeats these checks in a graphical UI with a live relationship map.
