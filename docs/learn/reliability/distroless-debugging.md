---
title: "Debugging distroless containers and nodes"
description: "Diagnose production Pods that have no shell or curl using kubectl debug ephemeral containers, mutated --copy-to Pods, and node debug sessions."
---

# Debugging distroless containers and nodes

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Know why hardened production images omit `sh`, `curl`, and package managers—causing `kubectl exec` to fail.
- Attach an **ephemeral container** (`kubectl debug --target`) to inspect a live Pod's `localhost` network, DNS, and process table without restarting it.
- Clone a crash-looping Pod with **`--copy-to`** to override its entrypoint or image without mutating the running `Deployment`.
- Understand the RBAC and Pod Security Admission boundaries of `kubectl debug`.
:::

In development labs, `kubectl exec -it <pod> -- sh` is your Swiss Army knife. In production, hardened containers—including distroless Go binaries or slim `FROM scratch` images—intentionally strip out `sh`, `bash`, `curl`, `ss`, and `apt`/`apk` to shrink attack surface and eliminate CVE noise.

When you run `kubectl exec` against a distroless Pod, it fails immediately:

```text
OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH
```

Restarting the Pod with a debug image loses the live bug (and changing the `Deployment` template triggers a rollout). **`kubectl debug`** solves this using Kubernetes **EphemeralContainers**.

## Three `kubectl debug` patterns

<FlowStepper
  title="Choosing the Right kubectl debug Pattern"
  subtitle="Pick ephemeral attach for live network/process inspection, --copy-to when the container keeps crashing, or node debug for host-level issues."
  viewBox="0 0 880 250"
  nodes={[
    {id: "symptom", label: "No shell in Pod", sublabel: "kubectl exec fails", x: 30, y: 92, width: 170, height: 60, tone: "danger"},
    {id: "ephem", label: "Ephemeral Container", sublabel: "--target=<container>", x: 270, y: 30, width: 225, height: 60, tone: "edge"},
    {id: "copy", label: "Pod Clone (--copy-to)", sublabel: "--copy-to + --same-node", x: 270, y: 156, width: 225, height: 60, tone: "warn"},
    {id: "live", label: "Live Pod Net/PID", sublabel: "Zero Pod restart", x: 575, y: 30, width: 225, height: 60, tone: "data"},
    {id: "crash", label: "CrashLoop Inspection", sublabel: "Overrides command / args", x: 575, y: 156, width: 225, height: 60, tone: "control"}
  ]}
  edges={[
    {id: "e1", from: "symptom", to: "ephem", label: "Pod is Running", tone: "edge"},
    {id: "e2", from: "ephem", to: "live", label: "Shares net/PID", tone: "data"},
    {id: "e3", from: "symptom", to: "copy", label: "CrashLoopBackOff", tone: "warn"},
    {id: "e4", from: "copy", to: "crash", label: "Safe clone", tone: "control"}
  ]}
  steps={[
    {
      title: "1. kubectl exec fails on a distroless image",
      badge: "Missing shell",
      description: "Production images omit sh and curl, so exec cannot spawn a shell inside the existing container.",
      activeNodes: ["symptom"],
      activeEdges: []
    },
    {
      title: "2A. Attach an ephemeral container when the Pod is alive",
      badge: "--target",
      description: "kubectl debug injects a temporary container into spec.ephemeralContainers sharing the target container's network and PID namespaces.",
      activeNodes: ["symptom", "ephem", "live"],
      activeEdges: ["e1", "e2"]
    },
    {
      title: "2B. Clone with --copy-to when the Pod crashes immediately",
      badge: "CrashLoopBackOff",
      description: "Ephemeral containers cannot keep a terminating Pod alive; --copy-to clones the Pod spec (mounts, env, ServiceAccount) with a sleep command.",
      activeNodes: ["symptom", "copy", "crash"],
      activeEdges: ["e3", "e4"]
    }
  ]}
/>

### 1. Live Pod inspection (`--target=<container>`)

Attaches a debug image (`busybox`, `nicolaka/netshoot`, or `curlimages/curl`) into the **same running Pod** without restarting it:

```bash
# Attach curl/dig/tcpdump to a running Apollo Pod in the same network namespace
kubectl debug -it deploy/booking -n apollo-airlines-apps \
  --image=nicolaka/netshoot \
  --target=booking -- sh
```

- **Why `--target=booking` matters:** Without `--target`, your ephemeral container still shares the Pod's network (`localhost` and Pod IP), **but** `--target` also enables **process namespace sharing**, letting `ps aux` or `cat /proc/<pid>/environ` see the `booking` process directly.
- **What ephemeral containers cannot do:** They cannot declare `ports`, `livenessProbe`/`readinessProbe`, or `resources`, and once added to `pod.spec.ephemeralContainers`, the entry stays in the Pod's history until that Pod is replaced (do not use this to run permanent sidecars).

### 2. CrashLoopBackOff inspection (`--copy-to`)

If a container crashes in 50ms (`CrashLoopBackOff`), attaching to the live Pod is useless because the Pod keeps restarting. Instead, clone the Pod—keeping its exact `ConfigMap`, `Secret`, `ServiceAccount`, and `PVC` mounts—and replace its entrypoint so it stays alive:

```bash
kubectl debug <crashing-pod> -n apollo-airlines-apps -it \
  --copy-to=booking-debug \
  --same-node \
  --container=booking -- sh
```

- **`--same-node`** is critical if the Pod mounts a node-local `PVC` or exhibits node-specific network/DNS behavior.
- If the image has no `sh`, add `--set-image=booking=busybox:1.36.1` to swap only the binary layer while keeping every volume mount and env var intact.
- **Clean up afterward:** `--copy-to` creates a standalone `Pod` that `Deployment` will not clean up—always run `kubectl delete pod booking-debug -n apollo-airlines-apps` when done.

### 3. Node-level debugging (`kubectl debug node/<name>`)

When kubelet, CNI, or disk pressure breaks at the host level (and SSH is disabled), launch a privileged helper Pod mounted to the node's root filesystem at `/host`:

```bash
kubectl debug node/apollo11-worker -it --image=ubuntu:24.04
# Inside the debug Pod:
# chroot /host
# crictl ps
# journalctl -u kubelet --tail=50
```

Remember to delete the created `node-debugger-*` Pod from the `default` namespace after exiting.

## Security and RBAC boundaries

`kubectl debug` is powerful enough to read mounted Secrets or host filesystems, so production clusters separate permissions carefully:

- **Dedicated subresource:** Creating an ephemeral container requires RBAC permission on `pods/ephemeralcontainers` (`create`/`update`), separate from `pods/exec`. Teams often allow `pods/log` to all developers while restricting `pods/ephemeralcontainers` and `nodes` to on-call responders.
- **Pod Security Admission (`restricted`):** Passing `--profile=restricted` ensures your debug container runs non-root with `drop: [ALL]` capabilities so admission policies do not reject it. (`kubectl debug node/...` uses `--profile=sysadmin` and fails in `restricted` namespaces.)

### Try it: Inspect a distroless-style Pod without restarting it

:::caution[Unverified]
Standalone mechanism check against Stage 4 on `kind-apollo11` (or any running `booking` Pod using a locally cached `busybox:1.36.1` image).
:::

```bash
BOOKING_POD=$(kubectl get pods -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].metadata.name}')

# 1. Inspect the Pod's localhost and cluster DNS from an ephemeral container
kubectl debug -it "$BOOKING_POD" -n apollo-airlines-apps \
  --image=busybox:1.36.1 \
  --target=booking -- sh -c "wget -qO- http://127.0.0.1:8082/readyz && echo '' && nslookup flight"

# 2. Verify the running booking container had ZERO restarts
kubectl get pod "$BOOKING_POD" -n apollo-airlines-apps
```

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why does `kubectl exec -it <pod> -- sh` fail on many production images, and what solves it without restarting the Pod?",
      options: [
        "NetworkPolicies block kubectl exec; disable Calico temporarily.",
        "Hardened/distroless images omit sh and utilities; `kubectl debug --target` attaches an ephemeral container sharing the Pod's network and PID namespaces.",
        "You must scale the Deployment to 0 first."
      ],
      answer: 1,
      explanation: "Distroless images have no shell binary inside the container rootfs. Ephemeral containers inject debug tools into the existing Pod without restarting the app container."
    },
    {
      question: "A Pod is stuck in CrashLoopBackOff and exits in 100ms. Why should you use `kubectl debug --copy-to` instead of an ephemeral container on the original Pod?",
      options: [
        "Ephemeral containers cannot inspect volumes or keep a crashing Pod open; `--copy-to` clones the Pod with its mounts/env and overrides its command.",
        "Ephemeral containers only work on StatefulSets.",
        "`--copy-to` automatically fixes the bug in Git."
      ],
      answer: 0,
      explanation: "When the main container crashes immediately, you need a cloned Pod whose entrypoint is overridden (for example to sleep or sh) while keeping the same env vars, Secrets, and mounts."
    },
    {
      question: "Which RBAC subresource controls whether a user can attach an ephemeral container to a Pod?",
      options: [
        "`pods/logs`",
        "`pods/ephemeralcontainers`",
        "`deployments/scale`"
      ],
      answer: 1,
      explanation: "Kubernetes gates ephemeral container attachment on the `pods/ephemeralcontainers` subresource, allowing clusters to grant read-only log access without permitting live Pod attachment."
    }
  ]}
/>

**Next:** Put all Stage 4 reliability controls together in the [Stage 4 walkthrough](../../stage-4).
