---
title: "Operate kind clusters"
description: "Write a kind cluster config from scratch, map host ports, label nodes, load locally built images, inspect node runtimes, export logs, and run more than one cluster safely."
---

# Operate kind clusters

*Runbook · Ignition onward (`kind-apollo11`, plus a throwaway `apollo11-ops` cluster)*

In Ignition and Stage 1, `kind create cluster --config stages/ignition/kind-config.yaml` and `build-images.sh` did the kind work for you. This page does that work by hand on a throwaway cluster.

**You will be able to:**

- Write a multi-node kind config with node labels and a host port mapping, and prove both work.
- Build an image, load it into kind with `kind load docker-image`, and roll it out.
- Explain why a `:latest` image that was reloaded does not reach running Pods.
- Collect node logs with `kind export logs` and inspect a node's container runtime with `crictl`.
- Run two clusters side by side and remove one without touching the other.

:::caution[Unverified]
Written against kind's `kind.x-k8s.io/v1alpha4` config format and the Apollo11 files at the pinned commit. Not yet run on a live cluster. Output is abbreviated; versions in the output will differ.
:::

## Before you start

- Docker running, `kind` and `kubectl` installed (`prep.sh` installs them).
- About 1.5 GB free RAM for two extra kind nodes.
- **Run commands from:** the `Apollo11` repo root.
- Stage 1 running on `kind-apollo11` is needed only for Task 3.
- Record your kind version: `kind version`. Recent kind releases (v0.24+) ship kindnet with NetworkPolicy support; older releases ignore policies.

| Piece | What it is | Where to look |
|---|---|---|
| **Node** | One Docker container from `kindest/node` running systemd, containerd and kubelet | `docker ps --filter label=io.x-k8s.kind.cluster=apollo11` |
| **Node image** | `kindest/node:vX.Y.Z`, which sets the Kubernetes version | `docker inspect apollo11-control-plane --format '{{.Config.Image}}'` |
| **Image store** | Each node's own containerd store, separate from your host Docker store | `docker exec apollo11-worker crictl images` |
| **kubeconfig entry** | Context `kind-apollo11` in `~/.kube/config` | `kubectl config get-contexts` |
| **Port mappings** | Host ports forwarded into the control-plane container at creation (6443, 30080–30084, 30443) | `docker port apollo11-control-plane` |

## Task 1: Write a two-node cluster config from scratch

Create `/tmp/apollo11-ops.yaml` yourself. The table lists only the fields you need. Check each against `stages/ignition/kind-config.yaml`, which uses the same format.

| Field | Value | Why |
|---|---|---|
| `kind` / `apiVersion` | `Cluster` / `kind.x-k8s.io/v1alpha4` | The kind config schema |
| `name` | `apollo11-ops` | The context becomes `kind-apollo11-ops` |
| `nodes[0].role` | `control-plane` | Every cluster needs one |
| `nodes[0].extraPortMappings` | `containerPort: 31080`, `hostPort: 31080` | Host ports can be mapped **only at create time**. 31080 avoids Apollo's 30080–30084 and 30443 |
| `nodes[1].role` | `worker` | A node for workloads |
| `nodes[1].labels` | `disk: ssd` | Lets Ignition's `needs-ssd` Pod schedule |

<details>
<summary>Reference answer</summary>

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: apollo11-ops
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: 31080
        hostPort: 31080
        protocol: TCP
  - role: worker
    labels:
      disk: ssd
```
</details>

```bash
kind create cluster --config /tmp/apollo11-ops.yaml
kubectl config current-context                    # kind-apollo11-ops (kind switched it)
kubectl get nodes -L disk
docker port apollo11-ops-control-plane
```

Expected:

```text
NAME                         STATUS   ROLES           AGE   VERSION   DISK
apollo11-ops-control-plane   Ready    control-plane   40s   v1.3x.x
apollo11-ops-worker          Ready    <none>          20s   v1.3x.x   ssd
31080/tcp -> 0.0.0.0:31080
6443/tcp -> 127.0.0.1:<random>
```

Prove the label: apply the `needs-ssd` Pod from the [Ignition walkthrough, Step 8](../ignition.md#step-8-see-what-a-stuck-pod-looks-like) to this cluster. It is `Running` on `apollo11-ops-worker` here, where on `kind-apollo11` it stayed `Pending`.

Prove the port mapping with a NodePort Service on 31080:

```bash
kubectl create deployment web --image=nginx:1.27-alpine
kubectl expose deployment web --type=NodePort --port=80 \
  --overrides='{"spec":{"ports":[{"port":80,"targetPort":80,"nodePort":31080}]}}'
kubectl rollout status deploy/web
curl -sI http://127.0.0.1:31080 | head -n 1        # HTTP/1.1 200 OK
```

| If it fails | Cause | Fix |
|---|---|---|
| `port is already allocated` | Something on the host uses 31080 | Pick another port in both fields and recreate (`kind delete cluster --name apollo11-ops`) |
| `node(s) already exist for a cluster with the name` | A previous attempt left the cluster | `kind delete cluster --name apollo11-ops` |
| Nodes stay `NotReady` | Still starting, or inotify limits on Linux | `kubectl get nodes -w`; see the inotify row in the [Ignition walkthrough](../ignition.md#when-something-looks-wrong) |
| `curl` refused on 31080 | Service did not get `nodePort: 31080` | `kubectl get svc web` and check `PORT(S)` shows `80:31080/TCP` |

The mapping goes host → control-plane container. It reaches the Pod on the worker because kube-proxy forwards NodePort traffic from any node.

## Task 2: Change something you can only set at create time

Try adding a second `extraPortMappings` entry to `/tmp/apollo11-ops.yaml` and re-running `kind create cluster --config /tmp/apollo11-ops.yaml`.

```text
ERROR: failed to create cluster: node(s) already exist for a cluster with the name "apollo11-ops"
```

- kind has no "update cluster". Node containers, their port mappings and mounts are fixed when Docker creates them. (If you need a fixed API server port alongside `apollo11`'s `6443`, set `networking.apiServerPort: 6444` in the kind config before creation.)
- That is why `stages/ignition/kind-config.yaml` maps Stage 2's ports (30080–30084, 30443) on day one.
- To change them: `kind delete cluster --name apollo11-ops`, edit, create again. Everything inside the cluster is lost.

**Versions and upgrades (`upgrade = recreate`):**

```bash
kind version                                                   # CLI version
kubectl version                                                # Server Version = Kubernetes version
docker inspect apollo11-control-plane --format '{{.Config.Image}}'
docker exec apollo11-control-plane kubelet --version
```

- A node's Kubernetes version comes from the `image:` field in the kind config (or the default node image compiled into your `kind` binary if `image:` is omitted).
- Upgrading Kubernetes in kind means deleting the cluster, changing `image:` (to a `kindest/node` tag built for your `kind` release), recreating the cluster, and re-applying your workloads from Git.

## Task 3: Load a locally built image

Use `kind-apollo11` with Stage 1 running. `build-images.sh` normally does this for every service.

```bash
kubectl config use-context kind-apollo11
docker build -t apollo11/search:dev1 stages/stage1/code/search
kubectl -n apollo-airlines set image deploy/search search=apollo11/search:dev1
kubectl -n apollo-airlines get pods -l app=search      # one new Pod: ErrImagePull
docker exec apollo11-worker crictl images | grep search # only :latest is on the node
```

```bash
kind load docker-image apollo11/search:dev1 --name apollo11
docker exec apollo11-worker crictl images | grep search # :dev1 and :latest
kubectl -n apollo-airlines rollout status deploy/search # completes; the kubelet retries the pull and finds the image
```

- `kind load docker-image` copies the image from your Docker daemon into **every node** of the named cluster (use `--nodes` to choose). Verify every node received it with:
  ```bash
  for n in $(kind get nodes --name apollo11); do echo "$n: $(docker exec "$n" crictl images | grep -c apollo11/search)"; done
  ```
- A new worker added later does not inherit previously loaded images, and a single-node cluster uses `--name apollo11-dev` (each stage's `build-images.sh` follows your current context unless you pass `CLUSTER=` or `--cluster`).
- The Pod spec says `imagePullPolicy: IfNotPresent`, so the kubelet uses the copy on the node and never contacts a registry. With `imagePullPolicy: Never`, a missing image fails immediately with `ErrImageNeverPull` instead of trying Docker Hub (`ErrImagePull`).

Now the trap. Rebuild under the **same** tag and load it again:

```bash
docker build -t apollo11/search:dev1 stages/stage1/code/search   # pretend you changed code
kind load docker-image apollo11/search:dev1 --name apollo11
kubectl -n apollo-airlines get pods -l app=search                 # same Pods, same AGE
```

- Nothing restarted. The Deployment's Pod template did not change, so there was no rollout. Running containers keep the image they started with.
- `kubectl rollout restart deploy/search` creates new Pods, which use the new image already on the node. With `:latest` and `imagePullPolicy: Always` the kubelet would try Docker Hub instead and fail.
- Compare host vs node vs running Pod digests when you suspect a stale image:
  ```bash
  docker image inspect apollo11/search:dev1 --format '{{.Id}}'
  docker exec apollo11-worker crictl inspecti apollo11/search:dev1 | jq -r .status.id
  kubectl -n apollo-airlines get pod -l app=search -o jsonpath='{.items[0].status.containerStatuses[0].imageID}{"\n"}'
  ```
- Unique tags per build (`dev1`, `dev2`, or a Git SHA, as Stage 5's CI does) avoid both problems.

Restore Stage 1:

```bash
kubectl -n apollo-airlines rollout undo deploy/search
kubectl -n apollo-airlines rollout status deploy/search
```

| If it fails | Cause | Fix |
|---|---|---|
| `ERROR: no nodes found for cluster "kind"` | `--name` missing; kind defaults to cluster `kind` | `--name apollo11` (or `apollo11-dev`) |
| `image: "apollo11/search:dev1" not present locally` | Build failed or wrong tag | `docker images apollo11/search` |
| Still `ImagePullBackOff` after loading | Backoff delay | Wait, or `kubectl delete pod <pod>` to retry now |

## Task 4: Inspect a node and export logs

```bash
kubectl config use-context kind-apollo11-ops
kind get nodes --name apollo11-ops
docker exec apollo11-ops-worker crictl ps                  # containers on that node
docker exec apollo11-ops-worker systemctl status kubelet --no-pager | head -n 5
docker exec apollo11-ops-control-plane journalctl -u kubelet --no-pager | tail -20
kind export kubeconfig --name apollo11-ops                  # restore a lost/overwritten context
kind export logs /tmp/apollo11-ops-logs --name apollo11-ops
ls /tmp/apollo11-ops-logs/apollo11-ops-worker/             # kubelet.log, containerd.log, containers/, pods/
grep -m3 -i 'error' /tmp/apollo11-ops-logs/apollo11-ops-worker/kubelet.log
```

- Use `kind export logs` when the API server is unreachable or a node is `NotReady`. `kubectl logs` needs a working API server and kubelet.
- `crictl` speaks to containerd directly ([Ignition walkthrough](../ignition.md#node-level-runtime-debugging-with-crictl)).
- **After a host reboot or Docker restart:** node containers restart under Docker's restart policy, can get new container IPs, and take a few minutes to become `Ready`. If nodes stay `NotReady` or the API server refuses connections, collect logs with `kind export logs` and recreate; for a learning cluster, recreating is faster than repairing.

<DiagnosticTree
  title="kind Cluster & Runtime Failure Triage"
  subtitle="Select the symptom you hit to get the owner, first diagnostic command, and recovery step."
  branches={[
    {
      id: "port-allocated",
      symptom: "port is already allocated",
      badge: "Create time",
      tone: "danger",
      owner: "Host port clash on control-plane mapping",
      command: "docker ps --format '{{.Names}} {{.Ports}}' && ss -ltnp | grep -E ':(6443|3008[0-4]|30443|31080)\\b'",
      lookFor: "Another kind cluster (apollo11 vs apollo11-dev), Launchpad, or host process holding the port.",
      fix: "Stop or delete the conflicting cluster/process, or use a free port (like 31080) and recreate."
    },
    {
      id: "wrong-cluster-name",
      symptom: 'no nodes found for cluster "kind"',
      badge: "Missing --name",
      tone: "warn",
      owner: "kind CLI default cluster name",
      command: "kind get clusters",
      lookFor: "Cluster is named apollo11 or apollo11-ops, not the default name kind.",
      fix: "Always pass --name apollo11 (or --name apollo11-ops) to kind load, kind export, and kind delete."
    },
    {
      id: "stale-latest",
      symptom: "Rebuilt image not in running Pods",
      badge: "Stale tag",
      tone: "control",
      owner: "Pod template unchanged / :latest policy",
      command: "docker exec apollo11-worker crictl images | grep apollo11",
      lookFor: "Running Pods still point to the old image digest, or :latest defaulted to imagePullPolicy: Always.",
      fix: "Run kind load docker-image <tag> --name apollo11 then kubectl rollout restart, or use unique tags per build."
    },
    {
      id: "lost-context",
      symptom: "Context kind-apollo11 missing",
      badge: "kubeconfig",
      tone: "edge",
      owner: "~/.kube/config or KUBECONFIG",
      command: "kubectl config get-contexts && kind export kubeconfig --name apollo11",
      lookFor: "Empty current-context after deleting another cluster or overwritten kubeconfig.",
      fix: "Restore the entry with kind export kubeconfig --name apollo11 and switch with kubectl config use-context."
    },
    {
      id: "not-ready",
      symptom: "Node NotReady / 6443 connection refused",
      badge: "Node / Docker",
      tone: "danger",
      owner: "Stopped node container or host Docker restart",
      command: "docker ps -a --filter label=io.x-k8s.kind.cluster=apollo11 && kind export logs /tmp/kind-logs --name apollo11",
      lookFor: "Exited kind containers, inotify limits on Linux, or kubelet failing after host sleep/reboot.",
      fix: "Start stopped containers with docker start, or inspect exported kubelet.log and recreate the cluster."
    }
  ]}
/>

| You see | Likely cause | First command |
|---|---|---|
| `The connection to the server 127.0.0.1:6443 was refused` | Node containers stopped, or Docker restarted | `docker ps -a --filter label=io.x-k8s.kind.cluster=apollo11`; `docker start apollo11-control-plane apollo11-worker apollo11-worker2` |
| Context `kind-apollo11` missing | `~/.kube/config` overwritten or `KUBECONFIG` points elsewhere | `kind export kubeconfig --name apollo11` |
| `too many open files` on Linux | inotify limits with 3 nodes | [Ignition troubleshooting](../ignition.md#when-something-looks-wrong) |

## Break and fix

Run these on `apollo11-ops` before deleting it in Task 5.

1. **Selective node load (`ErrImageNeverPull`).** Tag `busybox:1.36.1` as `apollo11/demo:dev`, run a Pod using `--image-pull-policy=Never` on `apollo11-ops-worker` (`nodeSelector: {disk: ssd}`) to observe `ErrImageNeverPull`, then load the image **only** into `apollo11-ops-worker` and prove `apollo11-ops-control-plane` still does not have it.
2. **Recover a deleted context.** Run `kubectl config delete-context kind-apollo11-ops`, then restore access without recreating the cluster.
3. **Broken node evidence.** Stop `apollo11-ops-worker` (`docker stop apollo11-ops-worker`), find the node condition and status in `kubectl`, collect a log bundle with `kind export logs`, and recover the node.

<details>
<summary>How to check / solutions</summary>

1. Load with `kind load docker-image apollo11/demo:dev --name apollo11-ops --nodes apollo11-ops-worker`, then delete and recreate the Pod. Check: `docker exec apollo11-ops-worker crictl images | grep apollo11/demo` matches while `docker exec apollo11-ops-control-plane crictl images | grep apollo11/demo` does not. Delete the demo Pod when done.
2. Run `kind export kubeconfig --name apollo11-ops`. Check: `kubectl --context kind-apollo11-ops get nodes`.
3. After about 40 s `kubectl --context kind-apollo11-ops get nodes` shows `apollo11-ops-worker` as `NotReady`, and `kubectl describe node apollo11-ops-worker` shows `NodeStatusUnknown`. `kind export logs /tmp/ops-broken-logs --name apollo11-ops` captures control-plane logs while the stopped node's section is missing or partial. `docker start apollo11-ops-worker` returns the node to `Ready`. Clean up `/tmp/ops-broken-logs`.

</details>

## Task 5: Two clusters, one delete

```bash
kind get clusters                                           # apollo11, apollo11-ops
kubectl --context kind-apollo11     get nodes
kubectl --context kind-apollo11-ops get nodes
kind delete cluster --name apollo11-ops
kubectl config get-contexts                                 # kind-apollo11-ops is gone
kubectl config current-context                              # may be unset if it was the deleted one
kubectl config use-context kind-apollo11
rm -rf /tmp/apollo11-ops.yaml /tmp/apollo11-ops-logs
```

- Always pass `--name` to `kind delete cluster`. Without it kind deletes the cluster named `kind`.
- Deleting a cluster removes its kubeconfig entries. If it was the current context, `current-context` is left empty and every tool fails until you switch.
- More on contexts: [Contexts and a second cluster](../flight-deck/contexts-and-clusters.md).

## Check yourself

<details>
<summary>You need host port 30090 on an existing kind cluster. What are your options?</summary>

You cannot add it to the running cluster. Recreate the cluster with a new `extraPortMappings` entry, or use `kubectl port-forward` for local checks.
</details>

<details>
<summary>You rebuilt `apollo11/booking:latest`, ran `kind load`, and the bug is still there. Why?</summary>

The running Pods still use the image they started with, and the Pod template did not change. Run `kubectl rollout restart deploy/booking`, or better, use a new tag and `kubectl set image`.
</details>

<details>
<summary>A node is `NotReady` and `kubectl logs` hangs. Where do you look?</summary>

`kind export logs` (or `docker exec <node> journalctl -u kubelet`) gives the kubelet and containerd logs straight from the node container.
</details>

<details>
<summary>How do you upgrade a kind cluster from one Kubernetes version to another?</summary>

You do not upgrade in place. Change the node `image:` in the kind config, delete the cluster, recreate it, and re-apply your workloads from Git.
</details>

<details>
<summary>Why does Apollo's kind config open ports 30080–30084 and 30443 in Ignition, when nothing uses them until Stage 2?</summary>

Port mappings can only be set at creation. Opening them early avoids deleting and recreating the cluster when Stage 2 adds NodePorts and Traefik.
</details>

**Next:** [Stage 1 · Liftoff briefing](../missions/liftoff.md) deploys all 10 Apollo Airlines workloads onto `kind-apollo11`.

Related: [Ignition walkthrough](../ignition.md) · [Architecture and the basic flow](../learn/cluster/architecture.md) · [Pods: more than a container](../learn/cluster/pods.md) · [The controller loop](../learn/cluster/controller-loop.md)
