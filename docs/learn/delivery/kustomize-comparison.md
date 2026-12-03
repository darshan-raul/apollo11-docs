---
title: "Kustomize comparison"
description: "Compare Helm templates with Kustomize base + environment overlays, run compare-lab.sh offline, and know when to pick each tool."
---

# Kustomize comparison

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Understand how **Kustomize** customizes environments (`dev`, `staging`, `prod`) using pure YAML patches instead of `{{ }}` Go templates.
- Run `stages/stage5/scripts/compare-lab.sh` to verify that Apollo's Kustomize overlays render the same workloads as the Helm chart.
- Decide clearly when to choose Helm vs. Kustomize (or combine both).
:::

Helm wraps YAML in Go templates (`{{ .Values.apps.booking.replicas }}`). **Kustomize** (built directly into `kubectl` via `kubectl apply -k` / `kubectl kustomize`) takes the opposite approach: start with plain, valid Kubernetes YAML in `overlays/base/`, and layer small strategic-merge patches in `overlays/dev/`, `overlays/staging/`, and `overlays/prod/`.

## Helm vs. Kustomize at a glance

| Dimension | Helm (`stages/stage5/helm/apollo11/`) | Kustomize (`stages/stage5/overlays/`) |
|---|---|---|
| **Syntax** | YAML + Go template expressions (`{{ }}`) | 100% valid Kubernetes YAML + patch files |
| **Release tracking & rollback** | Built-in (`sh.helm.release.v1.*` Secrets, `helm rollback`) | None (`kubectl kustomize` only renders YAML; Git/Argo CD tracks history) |
| **Input validation** | `values.schema.json` checks types/ranges | Relies on `kube-apiserver` / `--dry-run=server` |
| **Best fit** | Distributing reusable charts with many knobs (`values.yaml`) | Tailoring manifests you own (or third-party output) per environment |

## Step 1: Compare Helm and Kustomize outputs offline

Run Apollo's comparison script from the repo root—it renders both `helm template` and `kubectl kustomize` for `dev`, `staging`, and `prod` and checks that they align:

```bash
bash stages/stage5/scripts/compare-lab.sh
```

Look inside `stages/stage5/overlays/prod/` (`kustomization.yaml` + `pdb.yaml`) to see how Kustomize expresses the `prod` environment without writing a single `{{ }}` template: it references `../base`, patches `replicas: 3` and GHCR image tags, and appends `PodDisruptionBudget` manifests.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Kustomize comparison"
  questions={[
    {
      question: "What is the biggest built-in operational difference between Helm and Kustomize?",
      options: [
        "Kustomize uses pure YAML patches with no template syntax, whereas Helm adds template parameterization plus cluster-stored release history (helm rollback).",
        "Kustomize only works for ConfigMaps.",
        "Helm cannot set replicas."
      ],
      answer: 0,
      explanation: "Kustomize is a pure YAML patch renderer built into kubectl; Helm adds both templating and release revision management."
    },
    {
      question: "How do you render a Kustomize overlay locally to inspect the exact YAML before applying?",
      options: [
        "kubectl kustomize stages/stage5/overlays/prod",
        "kubectl explain kustomize",
        "helm rollback prod"
      ],
      answer: 0,
      explanation: "kubectl kustomize (or kustomize build) outputs the complete merged YAML to stdout without touching the cluster."
    },
    {
      question: "If you deploy via kubectl apply -k stages/stage5/overlays/prod, does Kustomize create a helm rollback history?",
      options: [
        "Yes—kubectl saves Kustomize revisions automatically.",
        "No—Kustomize is stateless rendering only; rollback relies on Git revert or Argo CD.",
        "Only when PDBs are included."
      ],
      answer: 1,
      explanation: "Unlike Helm, Kustomize stores no release records inside the cluster."
    }
  ]}
/>

Next: [CI and image delivery](./ci-and-image-delivery) shows how Apollo builds, Trivy-scans, and tags immutable container images for `staging` and `prod`.
