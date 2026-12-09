---
title: "Headlamp: The Same Checks in a Graphical UI"
description: "Repeat Stage 1 inspections in Headlamp: desktop vs. in-cluster auth, nodes and control plane, the resource map, ClusterIP Services, ServiceAccount identity, Jobs, logs, and live HTTP recovery."
sidebar_label: "Headlamp tutorial"
---

# Headlamp: the same checks in a graphical UI

:::info[Page type · flight deck tutorial]
- **Start state:** Stage 1 running on `kind-apollo11` (or `kind-apollo11-dev`). Optional: `apollo11-sandbox` from [Contexts and a second cluster](./contexts-and-clusters).
- **Scope:** repeats the inspections from [Ignition](../ignition) and [Stage 1](../stage-1) without using Edit, Scale, or Delete buttons in the UI (only a terminal `kubectl delete pod` drill proves live self-healing and `/readyz` recovery).
- **Builds on:** [kubectl: zero to hero](./kubectl-zero-to-hero) and [k9s](./k9s).
:::

:::caution[UI label note]
Install commands follow Headlamp documentation, and menu labels follow recent Headlamp releases (Headlamp is not managed by `Apollo11/mise.toml`). If a section moves in your release, use Headlamp's top search box.
:::

**You will be able to:** inspect Stage 1 clusters without mutating `current-context`, trace Deployment/Service topology on the Map view, verify tokenless ServiceAccounts, and prove recovery over `ClusterIP`.

## Desktop vs. in-cluster control path — and what Headlamp does NOT do

| | Desktop app (recommended) | In-cluster Helm deployment |
|---|---|---|
| API endpoint | `https://127.0.0.1:6443` from `~/.kube/config` | `https://kubernetes.default.svc` inside `kube-system` |
| Credential mechanism | Your `kubeconfig` client cert / exec plugin | Short-lived bound JWT issued by the **TokenRequest API** (`kubectl -n kube-system create token headlamp`) |
| Default permissions | Whatever your `kubeconfig` context holds (`cluster-admin` on `kind`) | Chart binds `headlamp` ServiceAccount to `cluster-admin` by default (contrast with Stage 1's 13 tokenless Apollo SAs) |
| Context switching | Multi-cluster UI state; **never edits `current-context`** | Sees only the single cluster it runs in |
| Port-forwarding | Built-in port-forward button (`kube-apiserver -> kubelet -> single Pod`) | Use `kubectl port-forward` in a terminal |

| Headlamp feature | What it does | What it does NOT do |
|---|---|---|
| **Desktop / In-cluster UI** | Renders Kubernetes objects from `kube-apiserver` | Has **no `--readonly` lock**—Edit/Delete buttons are active whenever RBAC permits |
| **Secret eye icon** | Masks decoded Secret fields in browser DOM until clicked | Does **not** encrypt Secrets at rest or restrict access via RBAC |
| **Map view** | Draws static `ownerReferences` (`Deployment -> ReplicaSet -> Pod`) and `Service.spec.selector` links | Does **not** measure live HTTP traffic, latency, or distributed traces (those arrive in Stage 6) |
| **View YAML** | Displays stored object YAML from `etcd` | Does **not** provide OpenAPI field docs (`kubectl explain`), dry-run diffs, RBAC checks (`kubectl auth can-i`), or `kubectl debug` |

## Install and launch

Use the desktop app so nothing is installed inside the cluster:

| OS | Command |
|---|---|
| macOS | `brew install --cask headlamp` |
| Windows | `winget install headlamp` (or `choco install headlamp`) |
| Linux | `flatpak install io.kinvolk.Headlamp`, then `flatpak run io.kinvolk.Headlamp`; or AppImage/tarball from [releases](https://github.com/kubernetes-sigs/headlamp/releases/latest) |

- **WSL2:** Run the Linux build under WSLg, or in Windows Headlamp select **Add Cluster → Load from KubeConfig** and pick `\\wsl$\<distro>\home\<you>\.kube\config` (`127.0.0.1:6443` forwards from WSL2).

### Alternative: run Headlamp inside the cluster

Install into `kube-system` only if a desktop app is unavailable, and uninstall afterwards because its default Helm chart binds `headlamp` to `cluster-admin`:

```bash
helm repo add headlamp https://kubernetes-sigs.github.io/headlamp/
helm repo update
helm install headlamp headlamp/headlamp --namespace kube-system
kubectl -n kube-system rollout status deploy/headlamp
kubectl -n kube-system create token headlamp
# Port 8080 collides with Stage 1 svc/identity port-forward (8080:8080); use 18080:80 instead:
kubectl -n kube-system port-forward svc/headlamp 18080:80
# Open http://localhost:18080 and paste the ServiceAccount token
# Cleanup: helm uninstall headlamp --namespace kube-system
```

For read-only inspection without `cluster-admin`, create a separate ServiceAccount bound to the built-in `view` ClusterRole and mint its token instead:

```bash
kubectl -n kube-system create serviceaccount headlamp-ro
kubectl create clusterrolebinding headlamp-ro-view \
  --clusterrole=view \
  --serviceaccount=kube-system:headlamp-ro
kubectl -n kube-system create token headlamp-ro --duration=1h
```

*(Read-only `view` lets you browse Pods, Deployments, Services, ConfigMaps, and logs, while hiding Secrets and blocking edits/deletes. Clean up both objects alongside `helm uninstall`: `kubectl delete clusterrolebinding headlamp-ro-view && kubectl -n kube-system delete sa headlamp-ro`.)*

### Navigate the layout

- **Cluster list:** lists contexts from `~/.kube/config` (`kind-apollo11`, plus `kind-apollo11-sandbox`).
- **Namespace filter:** top bar; set to `apollo-airlines` for Stage 1 (Stage 2+ splits into `apollo-airlines-apps` and `apollo-airlines-ui`).
- **Details header:** includes **View YAML** (stored object state; pair with `kubectl explain <field>` for schema definitions).

## Check 1: cluster and nodes

*Ignition cluster check — `kubectl`: `kubectl get nodes -L node-role,workload`. `k9s`: `:ctx`, `:nodes`.*

1. Open `kind-apollo11`.
2. **Cluster → Overview:** node count, Pod count, capacity, and recent warning events.
3. **Cluster → Nodes:** `apollo11-control-plane`, `apollo11-worker`, and `apollo11-worker2` (`Ready`). *(On single-node `kind-apollo11-dev`, only `apollo11-dev-control-plane` appears, labeled `node-role=control-plane,workload=app`.)*
4. Open `apollo11-control-plane`: confirm taint `node-role.kubernetes.io/control-plane:NoSchedule`. Open `apollo11-worker`: confirm labels `node-role: worker`, `workload: app`.

## Check 2: control-plane static Pods and DaemonSets

*Ignition architecture check — `kubectl`: `kubectl -n kube-system get pods -o wide`, `get ds`. `k9s`: `:pods kube-system`, `:ds`.*

1. Filter namespace `kube-system` → **Workloads → Pods**: inspect the four static Pods (`-apollo11-control-plane`); `kube-apiserver-…` shows **Node** ownership rather than a ReplicaSet.
2. **Workloads → DaemonSets:** `kube-proxy` and `kindnet`, one Pod per node.

## Check 3: Deployment → ReplicaSet → Pod ownership and Map view

*Stage 1 ownership check — `kubectl`: `kubectl get deploy,rs,pods -l app=booking`. `k9s`: `Enter`, `Shift-J`, `:xray deploy`.*

1. Filter namespace `apollo-airlines` → **Workloads → Deployments**: 10 Deployments (6 apps at `2/2`, 3 Postgres + Redis at `1/1`).
2. Walk `Deployment/booking` → `ReplicaSet/booking-<hash>` → `Pod/booking-...` via owner links.
3. Open **Map** grouped by namespace: Headlamp draws `Deployment -> ReplicaSet -> Pod` alongside the `Service -> Pod` selector edges. A Service drawn isolated from Pods indicates a selector mismatch or unready endpoints.

## Check 4: Stage 1 `ClusterIP` Services and endpoints

*Stage 1 Service & EndpointSlice check — `kubectl`: `get svc`, `get endpointslice -l kubernetes.io/service-name=booking`. `k9s`: `:svc` + `d`, `:endpointslices`.*

1. **Network → Services**, open `booking`: all **10 Stage 1 Services** are **`type: ClusterIP`**. `booking` shows its cluster IP, port `8082 → targetPort 8082`, **no node port**, and selector `app=booking` (`NodePort 30080–30084` begins in Stage 2 Substage 2).
2. Confirm its two endpoints on port `8082` (**Network → Endpoints** or **EndpointSlices**) match the `booking` Pod IPs under **Workloads → Pods**.
3. Open `notification` (`8084`) and `frontend` (`3000`): likewise `type: ClusterIP`, no node port.

## Check 5: configuration, secrets, and tokenless ServiceAccounts

*Stage 1 config & identity check — `kubectl`: `get sa`, `auth can-i`, `exec ... test ! -e ...`. `k9s`: `d`, `:cm`, `:secrets` + `x`, `:sa` + `y`.*

1. Open a `booking` Pod: environment variables reference `ConfigMap/apollo-airlines-config` and `Secret/apollo-airlines-secrets`, `Service Account` is `booking`, and no `kube-api-access-*` token volume is mounted.
2. **Configuration → Config Maps** / **Secrets**: clicking the reveal icon on `apollo-airlines-secrets` displays decoded base64 plaintext (proving RBAC, not UI masking, protects Secrets).
3. **Security → Service Accounts**: 13 Apollo ServiceAccounts plus `default`. Open `booking` → **View YAML** to verify **`automountServiceAccountToken: false`**. **Security → Roles** and **Role Bindings** in `apollo-airlines` are empty in Stage 1 (RBAC arrives in planned Stage 8). Confirm API denial and token absence in a terminal:

```bash
kubectl auth can-i get pods --as=system:serviceaccount:apollo-airlines:booking -n apollo-airlines
BOOKING_POD=$(kubectl -n apollo-airlines get pod -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl -n apollo-airlines exec "$BOOKING_POD" -- sh -c 'test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token && echo "no mounted API token"'
```

```text
no
no mounted API token
```

## Check 6 & 7: Jobs, rollout history, and the 5-rung ladder

- **Workloads → Jobs:** `init-identity-db`, `init-flight-db`, `init-booking-db` (`1/1` Complete, `backoffLimit: 3`); view Pod logs for `pg_isready` + `psql`.
- **Workloads → ReplicaSets** (after Stage 1's failed-rollout drill on `search`): the original ReplicaSet holds the highest `deployment.kubernetes.io/revision` annotation at `2/2`, while `search:missing-stage1-demo` sits at `0`.

| Rung | `kubectl` | `k9s` | Headlamp |
|---|---|---|---|
| 1. Snapshot | `get pod -o wide` | `:pods` row | **Pods** table (`Ready`, `Status`, `Restarts`, `IP`, `Node`) |
| 2. Events | `kubectl events --for pod/<pod>` | `d` → `Events:` · `:events` | Pod **Events** section · **Cluster → Overview** warnings |
| 3. Spec & conditions | `describe` · `get -o yaml` | `d` · `y` | Pod details page · **View YAML** |
| 4. Logs | `logs` · `logs --previous` | `l` · `p` | Pod **Logs** panel (container selector, timestamps, previous) |
| 5. Live endpoint | `kubectl port-forward` + `curl` | `Shift-F` + `curl` | Desktop port-forward button (or `kubectl port-forward` if in-cluster) + `curl` |

## Inspect, break, recover, and prove behavior live

Keep **Workloads → Pods** (or **Map**) open on `apollo-airlines`. In a terminal, inspect baseline Pods, delete one `booking` Pod, watch Headlamp update live, and prove `/readyz` recovers over `ClusterIP`:

```bash
kubectl -n apollo-airlines get pods -l app=booking
VICTIM=$(kubectl -n apollo-airlines get pod -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl -n apollo-airlines delete pod "$VICTIM" --wait=false
kubectl -n apollo-airlines rollout status deploy/booking --timeout=60s

kubectl -n apollo-airlines port-forward svc/booking 18082:8082 >/dev/null 2>&1 &
PF_PID=$!
sleep 2
curl -fsS http://127.0.0.1:18082/readyz
echo
kill "$PF_PID"
```

```text
# Headlamp Pods table & Map briefly show the replacement Pod entering Running -> Ready (2/2)
{"status":"ok"}
```

To use Headlamp's Scale, Restart, Edit, Terminal and port-forward actions on a sandbox, and to diagnose a hidden Stage 1 fault from the Map and Pod pages, see [Operate with k9s and Headlamp](../operate/k9s-and-headlamp.md).

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| In-cluster UI returns `401 Unauthorized` | Short-lived ServiceAccount JWT expired | Mint a fresh token with `kubectl -n kube-system create token headlamp --duration=1h` (or `headlamp-ro` for read-only) and sign in again |
| Windows Headlamp cannot reach `127.0.0.1:6443` in WSL2 | Stale kubeconfig port after WSL/Docker restart, or Windows cannot reach WSL2 loopback forwarding | Confirm `kubectl --context kind-apollo11 get nodes` inside WSL2, re-import `\\wsl$\<distro>\home\<you>\.kube\config`, or run Linux Headlamp under WSLg |
| Port `8080` already in use during `port-forward` | Stage 1 `svc/identity` already forwards `8080:8080` | Forward Headlamp on `18080:80` and open `http://localhost:18080` |

## Switch to the sandbox without mutating `~/.kube/config`

With the desktop app and `apollo11-sandbox`:

1. Use Headlamp's cluster selector to open `kind-apollo11-sandbox`.
2. View **Workloads → Deployments** across all namespaces to inspect CoreDNS, `local-path-provisioner`, and `practice`.
3. Run `kubectl config current-context` in your terminal: it stays `kind-apollo11` because desktop Headlamp keeps active-cluster state in memory rather than editing `~/.kube/config`.

Remove the sandbox when finished via [Contexts: Clean up](./contexts-and-clusters#clean-up).

## Check yourself

<details>
<summary>On Headlamp's Map, a Service is drawn disconnected from Ready Pods. What do you check first?</summary>

Open the Service details page and verify its `Selector` matches the Pod labels and that `Endpoints` / `EndpointSlices` are populated (or check Pod readiness if `0/1`).
</details>

<details>
<summary>You switch to `kind-apollo11-sandbox` in desktop Headlamp, then run `bash stages/stage1/scripts/teardown.sh` in a terminal. Which cluster does the script target?</summary>

Whichever `current-context` is set in `~/.kube/config` (`kind-apollo11`), because desktop Headlamp does not mutate `current-context`—unlike `kubectl config use-context` or `k9s` `:ctx`.
</details>

**Next:** return to [Stage 1: Clean up](../stage-1#clean-up), then continue to [Stage 2: Guidance](../stage-2).
