---
title: "Command Module — Decide Who Can Act"
sidebar_label: "Mission briefing"
---

# Command Module: security

:::warning[Planned module — conceptual only]
- **Status:** Conceptual curriculum only. `Apollo11/stages/stage8/` is a `README.md`-only placeholder for a **clean rebuild from the verified Stage 7 Helm baseline** with zero trust inheritance from legacy security manifests (see [Stage 8 status & plan](../stage-8)).
- **Prerequisites:** [Stage 7 · Orbital Maneuvering](./orbital-maneuvering) (full local Apollo stack, ServiceAccounts, namespaces, CI/GHCR)
- **Estimated study time:** 2.5–3.5 hours (4 conceptual chapters)
- **Planned architectural shift:** Open `kindnet` networking + static Kubernetes Secrets + unguarded admission → layered defense-in-depth with RBAC, Pod Security Admission (`restricted`), native sidecars + `kubectl debug`, Calico-enforced NetworkPolicies, External Secrets / Vault + opt-in Stakater Reloader (`v1.4.22`), and Kyverno + Trivy/Cosign supply-chain verification
:::

## The mission problem

Through Stage 7, Apollo Airlines is resilient, observable, and elastic—but its security boundaries are still thin. Any Pod in the cluster can open a TCP connection to `booking-db:5432` because `kindnet` does not enforce `NetworkPolicy`. Credentials live in base64-encoded Kubernetes `Secret` manifests, no admission policy rejects privileged Pods or unsigned images, and the 13 `ServiceAccount`s created in Stage 1 have no `Role`/`RoleBinding` rules yet.

Security in Kubernetes is never a single switch. Each control guards a different boundary: **who may call the Kubernetes API**, **what manifests may enter the cluster**, **which Pods may talk over the network**, and **how secrets and container images are verified before execution**. Command Module teaches those four layers cleanly so you can reason about every boundary before Stage 8's runnable rebuild lands.

## What changes in this module (planned architecture)

```mermaid
flowchart TB
  API["1. API Boundary<br/>Authn + RBAC (ServiceAccount -> Role -> RoleBinding)"]
  ADM["2. Admission & Runtime Boundary<br/>Pod Security Admission (Restricted) + Kyverno + seccomp/non-root"]
  NET["3. Network Boundary<br/>Calico CNI + default-deny & per-service NetworkPolicies"]
  SEC["4. Secrets & Supply Chain<br/>Vault / External Secrets Operator + Trivy / Cosign signatures"]
  API --> ADM --> NET --> SEC
```

### Four security boundaries (planned Stage 8 target)

| Boundary | Planned mechanism | Threat it mitigates |
|---|---|---|
| **API access** | RBAC (`Role`, `ClusterRole`, `RoleBinding`) + `automountServiceAccountToken: false` | Compromised workload or over-privileged user reading/mutating cluster resources |
| **Admission & runtime** | Pod Security Admission (`restricted`) + Kyverno + non-root/seccomp/`readOnlyRootFilesystem: true` + native sidecars (`initContainers` with `restartPolicy: Always`) + `kubectl debug` | Privileged container escapes, hostPath mounts, non-compliant manifests, and blind shell-less container debugging |
| **East-west traffic** | Calico CNI + default-deny & per-service `NetworkPolicy` allowlists | Lateral movement from a compromised frontend/app Pod directly to PostgreSQL |
| **Secrets & supply chain** | Vault + External Secrets Operator + opt-in Stakater Reloader (`v1.4.22`) + Trivy/Cosign verification | Plaintext secrets in Git, stale `env`-injected credentials (Git changes use `checksum/*`; external Vault rotations use Reloader; Postgres StatefulSets excluded), and unsigned images |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Identity and authorization](../learn/security/identity-and-authorization) | Users vs `ServiceAccount`s, authentication vs RBAC (`Role`/`ClusterRole`, `RoleBinding`), and least-privilege API access | 35 min |
| 2 | [Admission and runtime](../learn/security/admission-and-runtime) | Validating/mutating admission webhooks, Pod Security Admission (`baseline`/`restricted`), `securityContext`, seccomp, native sidecars, and `kubectl debug` ephemeral containers | 35 min |
| 3 | [Network policy](../learn/security/network-policy) | Why `kindnet` ignores `NetworkPolicy`, CNI enforcement (Calico), default-deny ingress/egress, and DNS egress rules | 35 min |
| 4 | [Secrets and supply chain](../learn/security/secrets-and-supply-chain) | Why base64 `Secret`s are not encryption, Vault + ESO, opt-in Reloader `v1.4.22` (`secret.reloader.stakater.com/reload`, Postgres excluded) vs `checksum/*`, Trivy scanning, and Cosign signing | 35 min |

## Ground rules & planned lab boundary

- **No single layer replaces another.** RBAC does not stop a compromised Pod from scanning `booking-db` over the network, and a `NetworkPolicy` does not stop a leaked kubeconfig from reading Secrets via `kube-apiserver`.
- **Honest status boundary:** `Apollo11/stages/stage8/` contains only `README.md`; planned controls stay explicitly labelled *planned* until the clean rebuild from the Stage 7 Helm baseline lands and demonstrates live enforcement (for example, denying an unauthorized Pod-to-DB connection on a policy-enforcing CNI). Review the [Stage 8 roadmap and clean-rebuild scope](../stage-8) for what is planned next.

## Readiness gate: before you move on

You are ready for Lunar Orbit when you can answer these without checking notes:

1. A Pod has `automountServiceAccountToken: false`. What attack surface does that eliminate, and what still works inside the Pod?
2. Why does a Kubernetes `NetworkPolicy` manifest in Stage 2 have zero runtime effect on a default `kind` cluster?
3. When you apply a `default-deny` egress `NetworkPolicy` in `apollo-airlines-apps`, why does `booking` suddenly fail to reach `flight` even if you allow port `8081`?
4. What is the difference between what Pod Security Admission enforces at object creation time vs what a container runtime enforces via Linux namespaces and capabilities?
5. Why does encoding a database password in a Kubernetes `Secret` not make it safe to commit to Git, and what role does External Secrets Operator play instead?
