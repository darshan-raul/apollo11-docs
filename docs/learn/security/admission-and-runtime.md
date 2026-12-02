---
title: "Admission and runtime controls"
description: "Pre-persistence admission versus runtime sandboxing, and the four core Pod security settings."
---

# Admission and runtime controls

*Command Module · Planned*

:::note[Conceptual chapter · Stage 8 planned]
Apollo11 does not have a runnable Stage 8 implementation yet (`stages/stage8/` is a status placeholder). This chapter compares **what Stage 7 actually deploys today** against the **planned Stage 8 admission and runtime hardening** defined in `ROADMAP.md`.
:::

:::info[What you will learn]
- The strict boundary between **pre-persistence admission control** (`kube-apiserver` + webhooks) and **runtime sandboxing** (`containerd` + Linux kernel).
- How Kubernetes **Pod Security Admission (PSA)** enforces the `privileged`, `baseline`, and `restricted` profiles at the namespace level using `enforce`, `audit`, and `warn` modes.
- What each `securityContext` field (`runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation`, `capabilities.drop`, `seccompProfile`) does in the Linux kernel—and why Stage 7 already uses numeric `USER 10001:10001` on backends and `USER 101:101` on `frontend`.
- How **native sidecars** (`initContainers` with `restartPolicy: Always`), **Kyverno**, and **`kubectl debug --profile=restricted`** work under `restricted` PSA policies.
:::

## Why RBAC still allows root containers and writable filesystems

Authorization (RBAC) only verifies that a CI pipeline or Deployment controller is allowed to `create` a Pod. It does **not** inspect *what is inside* the Pod spec. A legitimate developer or a misconfigured Helm chart can deploy a container running as UID `0`, with a writable root filesystem, default Linux capabilities (`CAP_NET_RAW`, `CAP_CHOWN`, `CAP_SETUID`), and `seccompProfile: Unconfined`.

If an attacker exploits a vulnerability in `booking` or `identity` under those defaults, they can:
1. Overwrite binaries or drop reconnaissance tools into `/tmp` or `/app`.
2. Exploit setuid binaries to escalate privileges inside the container.
3. Abuse kernel syscalls or raw sockets (`CAP_NET_RAW`) to probe the node or attempt container escape.

Look at where Apollo Airlines stands today:
- **Launchpad** (`stages/launchpad/docker-compose.yml`) already sets `read_only: true`, `cap_drop: [ALL]`, and `no-new-privileges:true`.
- **Stage 7 Dockerfiles** already build all five backend images (`booking`, `flight`, `identity`, `search`, `notification`) with numeric `USER 10001:10001`, and build `frontend` (`nginx:1.30.6-alpine3.24`) with numeric `USER 101:101` and `pid /tmp/nginx.pid` plus `/tmp/*_temp` paths in `stages/stage7/code/frontend/nginx.conf`.
- **Stage 7 Kubernetes Deployments** (`stages/stage7/helm/apollo11/templates/apps/*.yaml` and `templates/ui/frontend.yaml`) do **not** declare `securityContext` fields yet, and the namespaces do **not** carry Pod Security Admission labels. Closing that gap—without breaking `booking`, `frontend` (NGINX), or `postgres`—is Stage 8's first workload hardening step.

## Pre-persistence admission gates vs. Linux kernel runtime sandboxing

These two layers operate at different points in a Pod's lifecycle and along distinct paths:
- **Control path (admission before etcd):** `kube-apiserver` executes mutating admission webhooks, validates the OpenAPI schema, and runs validating admission (built-in `PodSecurity` + webhooks like Kyverno) *before* storing the Pod object in etcd.
- **Data path (node runtime sandboxing):** Once the Pod is persisted and scheduled, `kubelet` calls `containerd` over CRI (`RunPodSandbox` / `CreateContainer`), translating `securityContext` into OCI runtime settings enforced by the Linux kernel on every process and syscall.

<LayerStack
  title="Pod Security Enforcement Pipeline: Admission Gates -> Kernel Sandbox"
  subtitle="Security policy is enforced twice: rejected upfront before etcd persistence during Admission, then jailed in Linux kernel primitives at container startup."
  direction="top-down"
  layers={[
    {
      id: "sec-mut",
      name: "1. Mutating Admission (Kyverno / Defaults)",
      badge: "Modifies incoming YAML",
      sublabel: "Applies secure defaults or injects labels",
      tone: "edge",
      detail: "Runs before Validating Admission so mutated fields are validated by downstream policies.",
      items: ["Mutates Pod/Deployment", "Runs before Validating"],
    },
    {
      id: "sec-val",
      name: "2. Validating Admission (Pod Security Admission + Kyverno)",
      badge: "enforce -> 403 Forbidden",
      sublabel: "Evaluates Restricted profile & custom rules",
      tone: "danger",
      detail: "Non-compliant manifests in enforce mode are rejected with 403 Forbidden and never stored in etcd. Compliant manifests persist to etcd.",
      items: ["403 Forbidden if non-compliant", "Compliant -> stored in etcd"],
    },
    {
      id: "sec-cri",
      name: "3. Kubelet + containerd (CRI Runtime)",
      badge: "RunPodSandbox / CreateContainer",
      sublabel: "Translates securityContext to OCI spec",
      tone: "control",
      detail: "Watches etcd Pod bindings and constructs the low-level Linux container config.",
      items: ["CRI gRPC", "Passes UID/cap/seccomp config"],
    },
    {
      id: "sec-kern",
      name: "4. Linux Kernel Sandbox",
      badge: "Runtime enforcement",
      sublabel: "Non-root UID/GID · RO rootfs · NoNewPrivs · Cap drop · Seccomp",
      tone: "workload",
      detail: "Linux kernel isolates process UID/GID, MS_RDONLY root filesystem, PR_SET_NO_NEW_PRIVS, dropped capabilities, and seccomp BPF syscall filters.",
      items: ["UID/GID != 0", "readOnlyRootFilesystem", "Seccomp RuntimeDefault"],
    },
  ]}
/>

| Dimension | Admission Control (PSA / Kyverno) | Runtime Sandboxing (`containerd` + Linux Kernel) |
|---|---|---|
| **When it runs** | Synchronous HTTP gate inside `kube-apiserver` **before** persistence to etcd | At container start and on every syscall **while** the process runs |
| **Enforcing component** | Built-in `PodSecurity` admission plugin; external admission webhooks (Kyverno) | `containerd` (OCI runtime spec) + Linux kernel (namespaces, VFS mount flags, capability sets, seccomp-bpf) |
| **What it prevents** | Creation or update of Pods that violate policy (e.g. missing `runAsNonRoot: true`) | A compromised process from escalating privileges, writing to rootfs, or invoking dangerous syscalls |
| **Blind spot** | Does **not** retroactively kill already-running Pods when a policy is tightened | Cannot stop someone from submitting an unhardened Pod if `securityContext` is omitted |

### Pod Security Admission (PSA) Profiles and Modes

Kubernetes ships a built-in validating admission controller—**Pod Security Admission**—configured entirely via namespace labels. It evaluates Pods against three standardized Pod Security Standards (PSS):

- **`privileged`**: Unrestricted (intended for system namespaces like `kube-system` or CNI daemons).
- **`baseline`**: Prevents known privilege escalations (blocks `hostNetwork`, `hostPID`, `hostIPC`, `privileged: true`, dangerous `hostPath` and `capabilities`).
- **`restricted`**: Enforces current Pod hardening best practices—requires `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile.type: RuntimeDefault` (or `Localhost`), and restricts volume types.

Each profile can be applied independently in three **modes**:
- **`enforce`**: Rejects non-compliant Pods at admission time (`403 Forbidden`).
- **`audit`**: Admits the Pod, but records an audit annotation in the API server audit log.
- **`warn`**: Admits the Pod, but prints a user-facing warning in `kubectl` output.

:::tip[Rollout discipline: warn + audit before enforce]
Never flip `pod-security.kubernetes.io/enforce: restricted` onto a live namespace without testing `warn` and `audit` first. Notice also that PSA checks **Pods**, not Deployments: a Deployment object itself may be admitted even when its Pod template violates `restricted`, and the failure only appears when the ReplicaSet controller tries to create Pods (`FailedCreate` events).
:::

### What Each `securityContext` Setting Does in the Linux Kernel

| Field | Scope | Kernel Mechanism | Practical Impact on Apollo Airlines |
|---|---|---|---|
| `runAsNonRoot: true` | Pod or Container | Kubelet refuses to start the container if effective UID is `0` **or** if the image's `USER` is a non-numeric name without an explicit `runAsUser` | Stage 7 backend Dockerfiles set `USER 10001:10001` (`frontend` sets `USER 101:101`) so kubelet can verify non-root UIDs without parsing `/etc/passwd` |
| `readOnlyRootFilesystem: true` | Container | Mounts the container's overlayfs root with `MS_RDONLY` | Prevents dropping binaries or modifying `/app`. `frontend`'s `nginx.conf` routes `pid /tmp/nginx.pid` and all five `*_temp_path` dirs under `/tmp/`, so mounting a size-limited `emptyDir` on `/tmp` keeps NGINX happy on a read-only rootfs |
| `allowPrivilegeEscalation: false` | Container | Sets the Linux process flag `PR_SET_NO_NEW_PRIVS` (`no_new_privs=1`) | Even if a setuid-root binary exists in the image, `execve()` cannot elevate the process's effective UID or capabilities |
| `capabilities.drop: ["ALL"]` | Container | Clears the bounding, effective, permitted, and inheritable Linux capability sets | Strips `CAP_NET_RAW`, `CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_SETUID`, etc. Go/Python services on ports `8080–8084` and NGINX on port `3000` need zero capabilities (unprivileged ports `> 1024`) |
| `seccompProfile.type: RuntimeDefault` | Pod or Container | Loads `containerd`'s default seccomp-BPF filter into the kernel for the container's processes | Blocks ~40+ dangerous syscalls (`kexec_load`, `mount`, `ptrace`, `bpf`, `reboot`) with `EPERM`, drastically shrinking kernel attack surface |

### Native sidecars (`initContainers` with `restartPolicy: Always`)

Traditional `initContainers` (like Stage 3–7's `wait-for-booking-db`) run to completion and exit before any main container starts. Kubernetes 1.29+ native sidecars place long-running helpers (such as log forwarders or Vault secret-agent proxies) in `spec.initContainers` with **`restartPolicy: Always`**:

1. **Startup ordering:** `kubelet` starts the native sidecar *before* main application containers and waits until its `startupProbe`/`readinessProbe` succeeds before starting `booking`.
2. **Lifecycle coupling:** Unlike a standard init container, the native sidecar stays running alongside the main containers; unlike a second entry in `spec.containers`, it does **not** block a Kubernetes `Job` (such as `seed-booking-db`) from reaching `Completed` when the main container exits.
3. **Reverse shutdown:** During Pod termination, `kubelet` sends `SIGTERM` to main containers first and terminates native sidecars *after* main containers exit, so telemetry or proxy helpers stay available while `booking` drains in-flight requests.
4. **PSA `restricted` rule:** Pod Security Admission validates **every** container list (`containers`, `initContainers`, and `ephemeralContainers`). A native sidecar in `apollo-airlines-apps` must satisfy the same `restricted` `securityContext` rules so a helper sidecar never becomes a root escape hatch.

### Kyverno and Ephemeral Debugging (`kubectl debug --profile=restricted`)

PSA is intentionally narrow: it only checks the three built-in Pod Security Standards. It cannot enforce organization rules such as *"every Deployment must carry `app.kubernetes.io/part-of: apollo-airlines`"* or *"reject unsigned images"* (covered in [Secrets and supply chain](./secrets-and-supply-chain)). Stage 8 introduces **Kyverno** as a validating/mutating admission webhook, rolled out in `Audit` mode first and promoted to `Enforce` once violations are zero.

Hardening containers also changes how you debug them. When a container runs with `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`, and minimal Alpine/distroless images, you should **not** install `curl`, `tcpdump`, or `strace` into the production image. Instead, Stage 8 pairs hardened Pods with **ephemeral containers** (`kubectl debug`) using `--profile=restricted`:

```bash
# Attach a temporary debug container matching PSA 'restricted' rules
kubectl debug -it -n apollo-airlines-apps deploy/booking \
  --image=nicolaka/netshoot --target=booking --profile=restricted
```

Why `--profile=restricted` matters: in a namespace labeled `pod-security.kubernetes.io/enforce: restricted`, PSA rejects `kubectl debug` if the injected ephemeral container omits `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `runAsNonRoot: true`, or `seccompProfile`. Passing `--profile=restricted` tells `kubectl` to populate compliant `securityContext` fields on the ephemeral container automatically, while still sharing the target's network (and optionally PID) namespace without restarting `booking`.

### What each admission and runtime control does NOT do

| Control | What it enforces | What it does **NOT** do |
|---|---|---|
| **Pod Security Admission (PSA)** | Validates Pod `securityContext` and volume fields against `baseline`/`restricted` at admission | Does **not** reject a non-compliant Deployment object itself (Pods fail later in ReplicaSet `FailedCreate`) and does **not** terminate already-running Pods |
| **Dockerfile `USER 10001:10001` / `101:101`** | Sets default numeric UID/GID in OCI image metadata | Does **not** stop a manifest from setting `runAsUser: 0` unless `runAsNonRoot: true` or PSA `restricted` is enforced |
| **`readOnlyRootFilesystem: true`** | Mounts the container rootfs with `MS_RDONLY` | Does **not** prevent writes inside mounted `emptyDir` volumes or PVCs (always set `emptyDir.sizeLimit`) |
| **`capabilities.drop: ["ALL"]`** | Strips Linux capability bitmasks (`CAP_NET_RAW`, `CAP_SETUID`, etc.) | Does **not** filter dangerous kernel syscalls (`ptrace`, `bpf`, `kexec_load`) without `seccompProfile: RuntimeDefault` |
| **Kyverno (`Audit` mode)** | Records `PolicyReport` violations for non-compliant resources | Does **not** block admission until `validationFailureAction` is switched from `Audit` to `Enforce` |

## From Stage 7 numeric Dockerfile UIDs to Stage 8 PSA, securityContext, and native sidecars

### What exists today in Stage 7

Stage 7's `booking` Dockerfile (`stages/stage7/code/booking/Dockerfile`) already prepares the numeric non-root user:

```dockerfile
# Real Stage 7 Dockerfile: stages/stage7/code/booking/Dockerfile
RUN apk upgrade --no-cache && apk --no-cache add ca-certificates \
    && addgroup -S -g 10001 apollo \
    && adduser -S -D -H -u 10001 -G apollo apollo
...
# Numeric UID so Kubernetes runAsNonRoot can verify it (Stage 8).
USER 10001:10001
```

However, `stages/stage7/helm/apollo11/templates/apps/booking.yaml` and `templates/ui/frontend.yaml` currently have **no** `securityContext` block at either the Pod or container level. (On `frontend`, `USER 101:101` matches the official `nginx:1.30.6-alpine3.24` `nginx` UID, and `nginx.conf` already redirects `/tmp/nginx.pid` and temp paths under `/tmp/`.)

### What Stage 8 adds: Namespace PSA, Hardened `securityContext`, and Native Sidecars

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: v1
kind: Namespace
metadata:
  name: apollo-airlines-apps
  labels:
    # Enforce the 'restricted' Pod Security Standard on all new Pods in this namespace
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: latest
    # Also emit warnings and audit events during transitions
    pod-security.kubernetes.io/warn: restricted
    pod-security.kubernetes.io/audit: restricted
```

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
# Pod & container securityContext for booking Deployment
spec:
  template:
    spec:
      serviceAccountName: booking
      securityContext:
        runAsNonRoot: true            # Pod-level baseline: no container may run as UID 0
        runAsUser: 10001              # Matches Dockerfile USER 10001:10001
        runAsGroup: 10001
        fsGroup: 10001                # Mounted volumes (e.g. emptyDir) owned by GID 10001
        seccompProfile:
          type: RuntimeDefault        # Applies containerd's default seccomp-BPF syscall filter
      containers:
        - name: booking
          image: ghcr.io/darshan-raul/apollo11/stage7/booking:latest
          securityContext:
            allowPrivilegeEscalation: false   # Sets PR_SET_NO_NEW_PRIVS in kernel
            readOnlyRootFilesystem: true      # Mounts container rootfs read-only
            capabilities:
              drop:
                - ALL                         # Drops all Linux capabilities
          volumeMounts:
            - name: tmp
              mountPath: /tmp                 # Explicit writable scratch space if needed
      volumes:
        - name: tmp
          emptyDir:
            sizeLimit: 64Mi                   # Bounded so a bug cannot fill node disk
```

And an illustrative Stage 8 native sidecar (`initContainers` with `restartPolicy: Always`), inheriting PSA `restricted` compliance:

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
spec:
  template:
    spec:
      initContainers:
        - name: policy-helper
          image: ghcr.io/darshan-raul/apollo11/stage7/notification:latest
          restartPolicy: Always               # Native sidecar: starts first, stops last
          securityContext:
            runAsNonRoot: true
            runAsUser: 10001
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
            seccompProfile:
              type: RuntimeDefault
```

## Auditing Stage 7 gaps and proving Stage 8 runtime confinement

### Inspecting `securityContext` and native sidecar fields with `kubectl explain`

Before patching Deployments or labeling namespaces, inspect the exact field schema on the live cluster and dry-run PSA namespace labels with `--dry-run=server`:

```bash
kubectl explain pod.spec.securityContext
kubectl explain pod.spec.containers.securityContext
kubectl explain pod.spec.initContainers.restartPolicy
kubectl explain pod.spec.ephemeralContainers

# Test PSA warnings against existing Stage 7 Pods without mutating the Namespace
kubectl label namespace apollo-airlines-apps \
  pod-security.kubernetes.io/warn=restricted --dry-run=server
```

### Read-only checks you can run on Stage 7 today

Confirm that Stage 7's Helm chart currently omits `securityContext` hardening fields while the Dockerfiles already declare `USER 10001:10001` (backends) and `USER 101:101` (`frontend`):

```bash
# Repo checks (no cluster required)
grep -R -n -E "runAsNonRoot|seccompProfile|readOnlyRootFilesystem|allowPrivilegeEscalation" \
  stages/stage7/helm/apollo11/templates/apps stages/stage7/helm/apollo11/templates/ui \
  || echo "no hardening fields in Stage 7"

grep -n "^USER " stages/stage7/code/*/Dockerfile
```

Expected output:

```text
no hardening fields in Stage 7
stages/stage7/code/booking/Dockerfile:26:USER 10001:10001
stages/stage7/code/flight/Dockerfile:26:USER 10001:10001
stages/stage7/code/frontend/Dockerfile:37:USER 101:101
stages/stage7/code/identity/Dockerfile:19:USER 10001:10001
stages/stage7/code/notification/Dockerfile:26:USER 10001:10001
stages/stage7/code/search/Dockerfile:26:USER 10001:10001
```

### Target verification for Stage 8 (planned)

In Stage 8, verification must prove **both** layers: admission rejects non-compliant Pods *and* running containers enforce the kernel sandbox:

```bash
# Illustrative Stage 8 verification — target behavior
# 1. Inspect runtime UID and verify rootfs is read-only inside booking
kubectl exec -n apollo-airlines-apps deploy/booking -- id
kubectl exec -n apollo-airlines-apps deploy/booking -- touch /app/test-write 2>&1 || true

# 2. Break test: attempt to schedule a root Pod into the 'restricted' namespace
kubectl run root-test -n apollo-airlines-apps \
  --image=alpine:3.24.2 --restart=Never --overrides='{"spec":{"containers":[{"name":"root-test","image":"alpine:3.24.2","command":["sleep","30"],"securityContext":{"runAsUser":0}}]}}' 2>&1 || true
```

Expected Stage 8 output:

```text
uid=10001(apollo) gid=10001(apollo) groups=10001(apollo)
touch: /app/test-write: Read-only file system
Error from server (Forbidden): pods "root-test" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "root-test" must set securityContext.allowPrivilegeEscalation=false), unrestricted capabilities (container "root-test" must set securityContext.capabilities.drop=["ALL"]), runAsNonRoot != true (pod or container "root-test" must set securityContext.runAsNonRoot=true), runAsUser=0 (container "root-test" must not set runAsUser=0), seccompProfile (pod or container "root-test" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
```

## Admission rejections and read-only container failure modes

| Symptom / Error Message | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| `CreateContainerConfigError: container has runAsNonRoot and image has non-numeric user (apollo), cannot verify user is non-root` | Dockerfile used `USER apollo` instead of numeric `USER 10001`, and Pod spec omitted `runAsUser` | `kubectl describe pod <pod> -n apollo-airlines-apps` | Use numeric `USER 10001:10001` (`101:101` for NGINX) in Dockerfile and/or set `runAsUser` in `securityContext` |
| Deployment applies cleanly (`deployment.apps/booking configured`), but `READY` stays `0/2` | PSA rejected Pod creation in the ReplicaSet; Deployments themselves are not blocked by PSA | `kubectl get events -n apollo-airlines-apps --field-selector reason=FailedCreate` | Inspect the `FailedCreate` message for exact missing `restricted` fields and patch the Pod template |
| `CrashLoopBackOff`: NGINX (`frontend`) fails with `mkdir() "/var/cache/nginx/client_temp" failed (30: Read-only file system)` | `readOnlyRootFilesystem: true` blocked NGINX from writing cache/PID files | `kubectl logs -n apollo-airlines-ui deploy/frontend --previous` | Mount a bounded writable `emptyDir` on `/tmp` (Stage 7 `nginx.conf` already sets `pid /tmp/nginx.pid` and all 5 `*_temp_path` dirs under `/tmp/`) |
| `kubectl debug` fails with `violates PodSecurity "restricted:latest"` | Ephemeral container omitted `restricted` `securityContext` fields | `kubectl describe pod <pod> -n apollo-airlines-apps` | Re-run `kubectl debug` with `--profile=restricted` |
| `bind: permission denied` on port `80` or `443` | Container dropped `CAP_NET_BIND_SERVICE` and runs as non-root UID `10001`/`101`, which cannot bind privileged ports `< 1024` | `kubectl logs <pod>` | Listen on an unprivileged port (`3000`, `8080–8084`) as Apollo's services already do, and let Service/Gateway map external ports |
| Kyverno webhook blocks cluster-wide workloads or times out | Overly broad `ClusterPolicy` matched `kube-system` or `failurePolicy: Fail` triggered while Kyverno Pods were down | `kubectl get clusterpolicy,policyreport -A` | Exclude system namespaces in Kyverno's webhook `namespaceSelector`, test in `Audit` mode first, and run HA Kyverno replicas |

## Admission and runtime security misconceptions

- **"Setting `USER 10001` in the Dockerfile is enough; I don't need `securityContext`."** Without `runAsNonRoot: true` and PSA `restricted`, anyone with deploy access can override the image's user with `runAsUser: 0` in the Pod spec, and the container still keeps default capabilities and a writable root filesystem.
- **"Enabling Pod Security Admission `enforce: restricted` immediately hardens all running Pods."** Admission control only runs on **create/update** requests. Existing Pods keep running with their old `securityContext` until a rollout or eviction replaces them.
- **"`readOnlyRootFilesystem: true` makes it impossible to run real applications."** Well-behaved services do not modify their own binaries or `/etc` at runtime. Mounting targeted, size-limited `emptyDir` volumes for `/tmp` or cache directories keeps the binary tree immutable while allowing legitimate scratch writes.
- **"Disabling `seccomp` or leaving it `Unconfined` only matters for privileged containers."** Unprivileged processes still invoke hundreds of Linux syscalls directly against the host kernel. `RuntimeDefault` blocks dozens of historically exploitable syscalls with negligible CPU overhead.

## Check Your Understanding

<details>
<summary>1. You add <code>pod-security.kubernetes.io/enforce: restricted</code> to <code>apollo-airlines-apps</code> while Stage 7's unhardened <code>booking</code> Pods are already running. What happens immediately, and what happens when you later run <code>kubectl rollout restart deploy/booking</code>?</summary>

Immediately after labeling the namespace, **nothing happens to the running `booking` Pods**—admission control only evaluates new API writes, not existing objects in etcd. When you run `kubectl rollout restart`, the Deployment updates its Pod template annotation, the ReplicaSet controller attempts to create a new Pod, and `kube-apiserver`'s PSA plugin **rejects** the new Pod with `FailedCreate` events. Because `maxUnavailable` keeps the old Pods alive when new Pods fail to create, the rollout stalls while the old Pods remain running.
</details>

<details>
<summary>2. Why did Stage 7's <code>booking/Dockerfile</code> specify <code>USER 10001:10001</code> instead of <code>USER apollo</code>?</summary>

When `runAsNonRoot: true` is set without an explicit `runAsUser`, kubelet inspects the OCI image metadata (`USER`) before launching the container. Kubelet cannot resolve a username string against `/etc/passwd` inside the container image before starting it, so a non-numeric `USER apollo` fails with `CreateContainerConfigError`. A numeric UID (`10001`) lets kubelet deterministically verify `UID != 0`.
</details>

<details>
<summary>3. A developer removes <code>curl</code> and <code>sh</code> from the <code>booking</code> image and enables <code>readOnlyRootFilesystem: true</code>. During an incident, how can an engineer still inspect network connectivity from inside <code>booking</code>'s network namespace without redeploying the Pod?</summary>

By attaching an **ephemeral container** with `kubectl debug -it -n apollo-airlines-apps <booking-pod> --image=nicolaka/netshoot --target=booking --profile=restricted`. `--profile=restricted` populates the `restricted`-compliant `securityContext` fields required by PSA, and the ephemeral container shares the Pod's network namespace (and target process namespace) for troubleshooting while the production image stays minimal and immutable.
</details>

<details>
<summary>4. Why does `ROADMAP.md` require rolling out Kyverno policies in <code>Audit</code> mode before <code>Enforce</code> mode?</summary>

Admission enforcement is a synchronous gate in front of etcd. A policy with an unexpected selector or a missing exception (for example, forgetting `postgres:15-alpine` UID requirements or an init Job) can block legitimate rollouts, HPA scale-ups, or self-healing Pod replacements. Running in `Audit` mode first generates `PolicyReport` findings against real workloads without causing an outage, letting you fix manifests before flipping to `Enforce`.
</details>

## Where This Leads

Admission and runtime sandboxing constrain what a single Pod can do on its host node—but on a flat Pod network, a compromised `frontend` Pod can still open a TCP socket directly to `booking-db:5432`. The next chapter, [NetworkPolicy](./network-policy), covers replacing `kindnet` with Calico and enforcing default-deny east-west network isolation.

## References

- [Kubernetes Documentation: Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/)
- [Kubernetes Documentation: Pod Security Admission](https://kubernetes.io/docs/concepts/security/pod-security-admission/)
- [Kubernetes Documentation: Configure a Security Context for a Pod or Container](https://kubernetes.io/docs/tasks/configure-pod-container/security-context/)
- [Kubernetes Documentation: Debugging with Ephemeral Containers](https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/#ephemeral-container)
- [Kyverno Documentation: Policy Validation Modes](https://kyverno.io/docs/writing-policies/validate/)
