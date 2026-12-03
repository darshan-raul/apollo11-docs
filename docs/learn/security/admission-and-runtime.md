---
title: "Admission and runtime controls"
description: "Pod Security Admission, container securityContext hardening, native sidecars, and kubectl debug for shell-less Pods."
---

# Admission and runtime controls

*Command Module · Planned*

:::warning[Planned module — design reference (no runnable lab yet)]
`Apollo11/stages/stage8/` is planned, not implemented. This page covers the admission and runtime hardening design planned on top of Stage 7.
:::

RBAC only asks *who* may create a Pod—it never inspects *what is inside* the Pod spec. Without admission controls, any authorized deployment could run as UID `0`, mount the host filesystem, or keep dangerous Linux capabilities.

Stages 5–7 already build backend images with non-root users (`USER 10001:10001` in Go/Python services, `USER 101:101` in NGINX `frontend`), but the cluster does not yet enforce non-root specs or read-only root filesystems at admission time.

## Two separate boundaries: Admission vs. Node Runtime

- **Pre-persistence admission (`kube-apiserver`):** Built-in **Pod Security Admission (PSA)** (`privileged`, `baseline`, `restricted` namespace labels with `enforce`/`audit`/`warn`) and webhooks like **Kyverno** inspect manifests *before* `etcd` stores them. Anything violating `restricted` (for example `runAsUser: 0` or `privileged: true`) is rejected before scheduling. Note: PSA applies to newly created Pods, not retro-killing already-running ones.
- **Runtime sandboxing (`containerd` + Linux kernel):** Executes the `securityContext` on the node.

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
2. **How do you debug a shell-less, read-only container?** Never add `curl` back into production images or relax `readOnlyRootFilesystem`. Use **ephemeral containers** via `kubectl debug --profile=restricted`:

```bash
kubectl debug -it <pod-name> -n apollo-airlines-apps --image=busybox:1.36 --target=<container> --profile=restricted
```

That attaches a temporary troubleshooting container sharing the target Pod's network/process view without changing your runtime image or restarting traffic.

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
        "Attach an ephemeral container with kubectl debug --profile=restricted.",
        "Switch the namespace label to privileged."
      ],
      answer: 1,
      explanation: "kubectl debug provides temporary diagnostic tools without bloating or weakening production images."
    }
  ]}
/>

**Next chapter:** [Network policy](./network-policy)
