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

- kind has no "update cluster". Node containers, their port mappings and mounts are fixed when Docker creates them.
- That is why `stages/ignition/kind-config.yaml` maps Stage 2's ports (30080–30084, 30443) on day one.
- To change them: `kind delete cluster --name apollo11-ops`, edit, create again. Everything inside the cluster is lost.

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

- `kind load docker-image` copies the image from your Docker daemon into **every node** of the named cluster (use `--nodes` to choose).
- The Pod spec says `imagePullPolicy: IfNotPresent`, so the kubelet uses the copy on the node and never contacts a registry.

Now the trap. Rebuild under the **same** tag and load it again:

```bash
docker build -t apollo11/search:dev1 stages/stage1/code/search   # pretend you changed code
kind load docker-image apollo11/search:dev1 --name apollo11
kubectl -n apollo-airlines get pods -l app=search                 # same Pods, same AGE
```

- Nothing restarted. The Deployment's Pod template did not change, so there was no rollout. Running containers keep the image they started with.
- `kubectl rollout restart deploy/search` creates new Pods, which use the new image already on the node. With `:latest` and `imagePullPolicy: Always` the kubelet would try Docker Hub instead and fail.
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
kind export logs /tmp/apollo11-ops-logs --name apollo11-ops
ls /tmp/apollo11-ops-logs/apollo11-ops-worker/             # kubelet.log, containerd.log, containers/, pods/
grep -m3 -i 'error' /tmp/apollo11-ops-logs/apollo11-ops-worker/kubelet.log
```

- Use `kind export logs` when the API server is unreachable or a node is `NotReady`. `kubectl logs` needs a working API server and kubelet.
- `crictl` speaks to containerd directly ([Ignition walkthrough](../ignition.md#node-level-runtime-debugging-with-crictl)).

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
