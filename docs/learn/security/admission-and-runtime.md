---
title: "Admission and runtime controls"
description: "Pod Security Admission, container securityContext hardening, native sidecars, and kubectl debug for shell-less Pods."
---

# Admission and runtime controls

*Command Module · Planned*

:::warning[Planned module — design reference (standalone lab available)]
`Apollo11/stages/stage8/` is planned, not implemented. This page covers the admission and runtime hardening design planned on top of Stage 7.
:::

RBAC only asks *who* may create a Pod—it never inspects *what is inside* the Pod spec. Without admission controls, any authorized deployment could run as UID `0`, mount the host filesystem, or keep dangerous Linux capabilities.

Stages 5–7 already build backend images with non-root users (`USER 10001:10001` in Go/Python services, `USER 101:101` in NGINX `frontend`), but the cluster does not yet enforce non-root specs or read-only root filesystems at admission time.

## Two separate boundaries: Admission vs. Node Runtime

- **Pre-persistence admission (`kube-apiserver`, `Mutating → Validating`):** Admission always runs in two sequential phases *before* `etcd` stores an object:
  1. **Mutating phase first:** Built-in controllers (like `LimitRange` default injection) and mutating webhooks (like Kyverno mutate rules) modify the incoming Pod spec.
  2. **Validating phase second:** Validating webhooks, built-in **Pod Security Admission (PSA)** (`privileged`, `baseline`, `restricted` namespace labels), and `ResourceQuota` inspect the **final mutated** Pod spec. Running mutators before validators guarantees that injected defaults or sidecars cannot bypass `restricted` or quota checks. Anything violating `restricted` (for example `runAsUser: 0` or `privileged: true`) is rejected before scheduling. Note: PSA applies to newly created Pods, not retro-killing already-running ones.
- **Runtime sandboxing (`containerd` + Linux kernel):** Executes the `securityContext` on the node.

Planned Stage 8 PSA namespace labels (`apollo-airlines-apps` and `apollo-airlines-ui`):

```yaml
# Planned / Illustrative — not yet in Apollo11
metadata:
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: latest
    pod-security.kubernetes.io/warn: restricted
    pod-security.kubernetes.io/audit: restricted
```

Even before Stage 8 lands, you can ask the API server which running Stage 7 Pods would violate `restricted`. A **server-side dry-run** of the namespace label runs the PSA check but changes nothing:

```bash
kubectl --context kind-apollo11 label --dry-run=server --overwrite namespace apollo-airlines-apps \
  pod-security.kubernetes.io/enforce=restricted
```

Expected output (excerpt; Pod suffixes vary):

```text
Warning: existing pods in namespace "apollo-airlines-apps" violate the new PodSecurity enforce level "restricted:latest"
Warning: booking-xxxxx (and N other pods): allowPrivilegeEscalation != false, unrestricted capabilities, runAsNonRoot != true, seccompProfile
namespace/apollo-airlines-apps labeled (server dry run)
```

- **What it proves:** Stage 7's Pod specs lack the fields `restricted` requires, even though the images already run as UID `10001`/`101`. Admission checks the spec, not the image's `USER`.
- **What it does not do:** the namespace is unchanged. A `kubectl apply --dry-run=server` of a root Pod into this namespace would *succeed* today, because no PSA label is set.

:::tip[Operate it: standalone lab]
To enforce `restricted`, read a real rejection, write a compliant Pod and prove what the kernel enforces, run [Operate: RBAC, Pod Security Admission and kubectl debug](../../operate/rbac-and-psa). It covers Tasks 7–10, including `kubectl debug` on a shell-less Pod and a native sidecar ending with its Job.
:::

## The four planned Pod hardening settings

| Setting | Purpose in Stage 8 |
|---|---|
| `runAsNonRoot: true` + `runAsUser: 10001` (`101` for NGINX) | Ensures the container never runs as `root` even if an image tag changes. |
| `allowPrivilegeEscalation: false` | Sets `no_new_privs` so setuid binaries cannot gain extra privileges. |
| `capabilities.drop: ["ALL"]` | Strips default Linux capabilities (`CAP_NET_RAW`, `CAP_CHOWN`, etc.) not needed by web APIs. |
| `readOnlyRootFilesystem: true` + `seccompProfile.type: RuntimeDefault` | Blocks writing malware or modified binaries into `/`; writable scratch paths like `/tmp` or `/var/cache/nginx` mount explicit `emptyDir` volumes instead. |

## Operating hardened Pods: Native sidecars and `kubectl debug`

Hardening images (distroless or read-only filesystems without `sh`, `curl`, or package managers) raises two immediate operational questions:

1. **How do sidecars start before the app and stop cleanly after `Job`s?** Kubernetes **native sidecars** (`initContainers` with `restartPolicy: Always`) start in order, pass probes before main containers start, and terminate automatically once a `Job` completes—solving classic sidecar race conditions.
2. **How do you debug a shell-less, read-only container?** Never add `curl` back into production images or relax `readOnlyRootFilesystem`. Use **ephemeral containers** via `kubectl debug --profile=restricted`. The `restricted` profile sets `runAsNonRoot: true`, and `busybox` defaults to root, so also give the debug container a non-root UID with `--custom` (kubectl 1.31 or later):

```bash
echo '{"securityContext":{"runAsUser":65534}}' > debug-nonroot.json
kubectl debug -it <pod-name> -n apollo-airlines-apps --image=busybox:1.37.0 --target=<container> \
  --profile=restricted --custom=debug-nonroot.json -- sh
```

Without `--custom`, the ephemeral container never starts: `describe pod` shows `container has runAsNonRoot and image will run as root`. Once running, the debug container shares the target's process namespace (`--target`), so `ps` shows the app's processes, without changing the runtime image or restarting the Pod.

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Where does Pod Security Admission (PSA: restricted) enforce its rules?",
      options: [
        "Inside kubelet after the container crashes.",
        "Inside kube-apiserver at admission time before a Pod spec is persisted to etcd.",
        "Inside CoreDNS."
      ],
      answer: 1,
      explanation: "PSA blocks non-compliant Pod specs before etcd writes them, though runtime changes require rolling existing Pods."
    },
    {
      question: "When readOnlyRootFilesystem: true is enabled on NGINX frontend, how does NGINX write cache or PID files?",
      options: [
        "Mount dedicated emptyDir volumes at the specific runtime directories NGINX needs.",
        "Disable readiness probes.",
        "Run as root."
      ],
      answer: 0,
      explanation: "Mounting explicit emptyDir paths keeps / immutable while allowing narrow temporary writes."
    },
    {
      question: "How should operators inspect a hardened, shell-less container under restricted PSA?",
      options: [
        "Install bash and curl into the production Dockerfile.",
        "Attach an ephemeral container with kubectl debug --profile=restricted and a non-root UID via --custom.",
        "Switch the namespace label to privileged."
      ],
      answer: 1,
      explanation: "kubectl debug provides temporary diagnostic tools without bloating or weakening production images."
    }
  ]}
/>

**Next chapter:** [Network policy](./network-policy)
