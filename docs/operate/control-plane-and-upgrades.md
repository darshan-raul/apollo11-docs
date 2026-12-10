---
title: "Operate: Control plane, etcd, and upgrades"
description: "Standalone kind lab: inspect static Pod control-plane manifests, check kubeadm certificate expiry, take and verify an etcd snapshot, audit deprecated APIs before upgrades, and recover a broken kube-scheduler."
---

# Operate: Control plane, etcd, and upgrades

:::info[Standalone mechanism lab, not an Apollo implementation]
- This lab builds its own throwaway cluster, `apollo11-controlplane`, with a private kubeconfig. It never touches `kind-apollo11`.
- Managed services like Amazon EKS run the control plane (`kube-apiserver`, `etcd`, `kube-scheduler`, `kube-controller-manager`) for you; this lab exposes how those components actually run on self-managed `kubeadm` / `kind` nodes so you can recover control-plane failures and plan minor-version upgrades safely.
- Concepts: [Cluster architecture](../learn/cluster/architecture) · [Local to cloud](../learn/cloud/local-to-cloud) · [Topology, scaling, and upgrades](../learn/cloud/topology-scaling-and-upgrades).
:::

:::caution[Unverified]
Written against `kindest/node:v1.34.0` and `kubeadm` / `etcd` static-Pod layout, not run end to end on a live cluster. Verify exact binary flags inside the container with `--help` if a command differs.
:::

**You will be able to:**

- Locate the control-plane static Pod manifests (`/etc/kubernetes/manifests/`) and explain why `kubelet`—not a `Deployment`—keeps `kube-apiserver` and `etcd` running.
- Check control-plane TLS certificate expiration with `kubeadm certs check-expiration`.
- Capture an `etcd` snapshot (`etcdctl snapshot save`) and inspect its integrity (`etcdutl snapshot status`).
- Audit Kubernetes version skew rules and deprecated API usage before a minor-version upgrade.
- Break and recover `kube-scheduler` via its static Pod manifest.

**Pinned tools:**

- Docker, `kind` (`kindest/node:v1.34.0`), `kubectl`.

Budget about 1.5 GiB of free RAM and 35 minutes.

## Task 1: Inspect control-plane static Pods and certificates

Create the isolated throwaway cluster:

```bash
mkdir -p ~/apollo11-labs/controlplane && cd ~/apollo11-labs/controlplane
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-controlplane --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s
kubectl get pods -n kube-system -o wide
```

Notice the `-apollo11-controlplane-control-plane` suffix on `etcd`, `kube-apiserver`, `kube-controller-manager`, and `kube-scheduler`. Those are **mirror Pods** created by `kubelet` from YAML files on the control-plane node's local disk—if you run `kubectl delete pod kube-scheduler-... -n kube-system`, `kubelet` immediately recreates it from `/etc/kubernetes/manifests/`.

Shell into the control-plane node container and inspect the manifests and certificate dates:

```bash
docker exec -it apollo11-controlplane-control-plane ls -la /etc/kubernetes/manifests/
docker exec -it apollo11-controlplane-control-plane kubeadm certs check-expiration
```

Expected output includes:
- Four static Pod manifests: `etcd.yaml`, `kube-apiserver.yaml`, `kube-controller-manager.yaml`, `kube-scheduler.yaml`.
- `kubeadm certs check-expiration` listing `apiserver`, `apiserver-kubelet-client`, `front-proxy-client`, `etcd-server`, etc. with ~1 year validity and the CA expiry (~10 years).

| If you see | Cause | Fix |
|---|---|---|
| `kubeadm: command not found` | Ran outside the `kind` control-plane container | Prefix with `docker exec apollo11-controlplane-control-plane ...` |
| Expired `apiserver` cert on a `kubeadm` cluster | `kubeadm upgrade` skipped for &gt; 1 year | Renew certs with `kubeadm certs renew all` and restart static Pods |

## Task 2: Take and verify an `etcd` snapshot

Every Kubernetes object (`Deployment`, `Secret`, `CRD`, `PVC`) lives inside `etcd`. Backups of app databases (Stage 3 / Velero) do not protect `etcd` if you lose a self-managed control plane.

:::note[etcd Raft quorum math & loss of quorum]
`etcd` requires a strict Raft majority of **`(N / 2) + 1`** members healthy to accept writes (`3` nodes tolerate `1` failure; `5` tolerate `2`; **never** run `2` `etcd` nodes—both must be healthy, giving *worse* availability than `1`). If `etcd` loses quorum, `kube-apiserver` stops accepting cluster state writes (`create`/`update`/`scale`), while existing containers keep running on worker nodes until quorum is restored.
:::

Look at the certificate flags passed to `etcd` inside `/etc/kubernetes/manifests/etcd.yaml`, then run `etcdctl` inside the `etcd` Pod (or on the control-plane node if `etcdctl` is installed):

```bash
ETCD_POD="etcd-apollo11-controlplane-control-plane"

# Check cluster member health
kubectl -n kube-system exec "$ETCD_POD" -- \
  etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  endpoint health

# Save a consistent snapshot inside the Pod and copy it out to your laptop
kubectl -n kube-system exec "$ETCD_POD" -- \
  etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save /var/lib/etcd/snapshot.db

kubectl -n kube-system cp "$ETCD_POD":/var/lib/etcd/snapshot.db ./etcd-snapshot.db
ls -lh ./etcd-snapshot.db
```

Verify the snapshot's revision and key count using `etcdutl` (or `etcdctl snapshot status` on older etcd builds):

```bash
kubectl -n kube-system exec "$ETCD_POD" -- \
  etcdutl snapshot status /var/lib/etcd/snapshot.db --write-out=table
```

- **What this proves:** The snapshot file is non-empty, checksummed, and holds the live cluster revision. On a real `kubeadm` host, restoring runs `etcdutl snapshot restore /path/snapshot.db --data-dir /var/lib/etcd-restored` while `kube-apiserver` and `etcd` manifests are temporarily moved out of `/etc/kubernetes/manifests/`, then `etcd.yaml` is pointed at the restored data directory.

## Task 3: Pre-upgrade checks (version skew & deprecated APIs)

Before upgrading any cluster (self-managed or EKS) to a new Kubernetes minor version, check two boundaries:

1. **Kubernetes version skew policy:**
   - Never skip minor versions on `kube-apiserver` (`1.33` → `1.34`, never `1.32` → `1.34`).
   - Always upgrade **control plane first**, then **worker `kubelet`s** (`kubelet` may be up to 3 minor versions older than `kube-apiserver`, never newer).
   - `kubectl` stays supported within ±1 minor version of `kube-apiserver`.
2. **Audit removed / deprecated APIs live from `kube-apiserver` metrics:**

```bash
# Query raw API server metrics for any client calling deprecated GVKs
kubectl get --raw /metrics | grep '^apiserver_requested_deprecated_apis' || echo "no deprecated API calls recorded"
```

If that metric returns non-zero counts (for example, an old Helm chart or CronJob calling a deprecated `v1beta1` API), update those manifests before upgrading or `kube-apiserver` will reject them after the bump.

## Break and fix

Inject a control-plane fault on your throwaway cluster by introducing a typo into `kube-scheduler`'s static Pod manifest, then prove why `kubectl get nodes` looks healthy while new Pods hang in `Pending`:

```bash
# Back up the manifest on the node first, then break the scheduler image tag
docker exec apollo11-controlplane-control-plane cp /etc/kubernetes/manifests/kube-scheduler.yaml /tmp/kube-scheduler.yaml.bak
docker exec apollo11-controlplane-control-plane sed -i 's|image: registry.k8s.io/kube-scheduler:|image: registry.k8s.io/kube-scheduler-broken:|' /etc/kubernetes/manifests/kube-scheduler.yaml

# Try creating a new Pod
kubectl run canary --image=busybox:1.36.1 -- sleep 300
kubectl get pods -A
```

<details>
<summary>Hint and recovery steps</summary>

1. **What you observe:** `canary` stays `Pending` indefinitely with **no `FailedScheduling` event** (`kubectl describe pod canary` shows zero scheduling events, because `kube-scheduler` itself is in `ImagePullBackOff` / `ErrImagePull` in `kube-system`). Existing workloads keep running normally!
2. **Recover:** Restore the original manifest in `/etc/kubernetes/manifests/` and watch `kubelet` restart `kube-scheduler` and schedule `canary`:

```bash
docker exec apollo11-controlplane-control-plane mv /tmp/kube-scheduler.yaml.bak /etc/kubernetes/manifests/kube-scheduler.yaml
kubectl wait --for=condition=Ready pod/canary --timeout=60s
kubectl delete pod canary
```

</details>

## Clean up

```bash
kind delete cluster --name apollo11-controlplane
cd ~ && rm -rf ~/apollo11-labs/controlplane
```

## Check yourself

<details>
<summary>If kube-apiserver crashes, why can you not fix it by editing a Deployment with kubectl?</summary>

`kube-apiserver` is the front door for `kubectl`. When it is down, `kubectl` refuses connections (`connection refused`), and control-plane Pods are managed directly by `kubelet` from `/etc/kubernetes/manifests/` on the control-plane host—not by a Deployment controller. Recovery means SSHing/execing onto the control-plane node and fixing the static Pod YAML or restoring `etcd`.

</details>

<details>
<summary>You upgrade worker node kubelets from 1.33 to 1.35 while kube-apiserver is still on 1.34. Does Kubernetes support this?</summary>

No. `kubelet` must never be newer than `kube-apiserver`. Always upgrade `kube-apiserver` (and the rest of the control plane) first, one minor version at a time, then cordon, drain, and upgrade worker nodes.

</details>

**Next:** [Capstone: A booking through Kubernetes](../learn/capstone/a-booking-through-kubernetes)
