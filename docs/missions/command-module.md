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

<ArchitectureCanvas
  title="Stage 8 (Planned): Four-Layer Security Defense-in-Depth"
  subtitle="Planned clean rebuild from Stage 7 Helm baseline—each layer protects a distinct boundary that the others cannot cover."
  flow={["1. API RBAC", "2. Admission & PSA + Kyverno", "3. Calico NetworkPolicy", "4. Vault · ESO · Reloader · Cosign"]}
  zones={[
    {
      id: "api",
      title: "Layer 1 · API & Identity",
      subtitle: "kube-apiserver boundary",
      tone: "control",
      items: [
        {
          id: "rbac",
          name: "RBAC & ServiceAccounts",
          badge: "Planned",
          sublabel: "Role · RoleBinding · least privilege",
          tone: "control",
          detail: "Restricts who can read Secrets or mutate Deployments via kube-apiserver, while automountServiceAccountToken: false keeps unused JWTs out of app Pods."
        }
      ]
    },
    {
      id: "runtime",
      title: "Layer 2 · Admission & Runtime",
      subtitle: "Object & kernel boundary",
      tone: "worker",
      items: [
        {
          id: "psa",
          name: "PSA Restricted + Kyverno",
          badge: "Admission",
          sublabel: "Non-root · seccomp · readOnlyRootfs",
          tone: "workload",
          detail: "Enforces Restricted Pod Security Admission and Kyverno policies at admission time, paired with native sidecars and kubectl debug for shell-less containers."
        }
      ]
    },
    {
      id: "net",
      title: "Layer 3 · Network Isolation",
      subtitle: "Calico CNI enforcement",
      tone: "edge",
      items: [
        {
          id: "calico",
          name: "Calico NetworkPolicies",
          badge: "East-West",
          sublabel: "Default-deny + explicit allowlists",
          tone: "edge",
          detail: "Replaces kindnet so NetworkPolicies actually enforce L3/L4 packet filtering—blocking lateral frontend-to-DB connections while allowing CoreDNS :53."
        }
      ]
    },
    {
      id: "supply",
      title: "Layer 4 · Secrets & Supply Chain",
      subtitle: "External secrets + signatures",
      tone: "data",
      items: [
        {
          id: "vault",
          name: "Vault + ESO + Reloader",
          badge: "Rotation",
          sublabel: "Reloader v1.4.22 (opt-in, no PG)",
          tone: "warn",
          detail: "External Secrets Operator syncs secrets from Vault without committing plaintext to Git; opt-in Reloader rolls app Deployments on external Secret rotation."
        },
        {
          id: "cosign",
          name: "Trivy + Cosign Verification",
          badge: "Supply chain",
          sublabel: "Verify signed GHCR images",
          tone: "data",
          detail: "Blocks vulnerable or unsigned container images before deployment by verifying Cosign signatures and Trivy scan gates."
        }
      ]
    }
  ]}
/>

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

<LabCard
  title="Stage 8 (Planned): Review Clean Security Rebuild Scope"
  badge="PLANNED"
  directory="Apollo11/stages/stage8"
  command="cat stages/stage8/README.md"
  environment="Design & architecture review (no runnable cluster manifests yet)"
  duration="15–20 min"
  verify="Understand the 4 planned security tracks: RBAC/PSA, Calico NetworkPolicy, Vault/ESO/Reloader, Kyverno/Cosign."
  walkthroughTo="/docs/stage-8"
  walkthroughLabel="Open Stage 8 plan →"
/>

## Readiness gate: before you move on

<KnowledgeCheck
  title="Command Module readiness check"
  questions={[
    {
      question: "Why does a Kubernetes NetworkPolicy manifest have zero runtime effect on a default kind cluster?",
      options: [
        "NetworkPolicies only work on LoadBalancer Services.",
        "Default kind uses kindnet, which does not implement NetworkPolicy enforcement; a policy-capable CNI such as Calico or Cilium is required.",
        "NetworkPolicies require PodDisruptionBudgets first."
      ],
      answer: 1,
      explanation: "NetworkPolicy is just an API spec until a CNI plugin (like Calico) enforces packet filtering on the nodes."
    },
    {
      question: "When you apply a default-deny egress NetworkPolicy in apollo-airlines-apps and allow port 8081 to flight, why can booking still fail?",
      options: [
        "Because default-deny egress also blocks UDP/TCP port 53 to CoreDNS unless DNS egress is explicitly allowed.",
        "Because kube-apiserver blocks Service IPs.",
        "Because ClusterIP Services require ingress TLS."
      ],
      answer: 0,
      explanation: "A Pod cannot resolve flight's hostname to a ClusterIP without explicit egress permission to CoreDNS on port 53."
    },
    {
      question: "What does automountServiceAccountToken: false protect against?",
      options: [
        "External traffic reaching the Pod over MetalLB.",
        "A compromised container reading a mounted ServiceAccount JWT at /var/run/secrets/kubernetes.io/serviceaccount/token to query kube-apiserver.",
        "PostgreSQL password guessing."
      ],
      answer: 1,
      explanation: "Workloads that never call the Kubernetes API should not carry an API bearer token on disk."
    }
  ]}
/>
