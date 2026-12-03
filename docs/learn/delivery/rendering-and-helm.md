---
title: "Rendering and Helm"
description: "Replace 55 raw Stage 4 YAML files with one Helm chart, render dev/staging/prod diffs offline, validate with values.schema.json, and deploy Stage 5."
---

# Rendering and Helm

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Replace Stage 4's 55 copy-pasted YAML files with **one parameterized Helm chart** (`20` templates + `_helpers.tpl`).
- Render `dev` vs. `prod` YAML completely offline (`helm template`) and catch typos early with **`values.schema.json`**.
- Deploy Stage 5 onto `kind-apollo11` via Helm and inspect where Helm stores release history (`sh.helm.release.v1.*` Secrets).
- Know why `helm upgrade` without `--wait` can say `deployed` while Pods are failing.
:::

## Step 1: Render and diff `dev` vs. `prod` offline (no cluster needed)

In Stage 4, probe paths, resource tiers, and `terminationGracePeriodSeconds` were copied across six Deployment files. Stage 5 puts shared defaults into `stages/stage5/helm/apollo11/values.yaml` and per-environment overrides into `values-dev.yaml`, `values-staging.yaml`, and `values-prod.yaml`.

Render `booking` for `dev` and `prod` side by side right now:

```bash
C=stages/stage5/helm/apollo11
helm lint "$C"
helm template apollo11 "$C" -f "$C/values-dev.yaml"  --show-only templates/apps/booking.yaml > /tmp/booking-dev.yaml
helm template apollo11 "$C" -f "$C/values-prod.yaml" --show-only templates/apps/booking.yaml > /tmp/booking-prod.yaml
diff -u /tmp/booking-dev.yaml /tmp/booking-prod.yaml || true
```

Now watch `values.schema.json` block an invalid input **client-side** before any request ever touches `kube-apiserver`:

```bash
helm template apollo11 "$C" --set apps.booking.replicas=0
```

It fails immediately with `values don't meet the specifications of the schema`.

## Step 2: Tear down Stage 4 and deploy Stage 5 with Helm

```bash
bash stages/stage4/scripts/teardown.sh
bash stages/stage5/scripts/apply.sh --env dev --mode helm
helm list -n apollo-airlines-apps
helm history apollo11 -n apollo-airlines-apps
kubectl get secret -n apollo-airlines-apps -l owner=helm
```

Notice two things:
1. **`sh.helm.release.v1.apollo11.v1`:** Helm saves each release revision as a Secret in `apollo-airlines-apps`—which is how `helm rollback` knows the exact manifests from last week. (It's also why huge CRD bundles like Envoy Gateway/MetalLB are installed outside the chart: they would exceed Kubernetes' 1 MiB Secret limit.)
2. **`helm status: deployed` ≠ healthy Pods:** Without `--wait`, Helm marks a release `deployed` as soon as `kube-apiserver` accepts the YAML. Always pass `--wait` (and run `helm test apollo11`) in automation.

*(You will run the live broken-release upgrade, `helm rollback`, and `helm test` smoke hook via `scripts/release-lab.sh` in Step 4 of the [Stage 5 walkthrough](../../stage-5).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: rendering and Helm"
  questions={[
    {
      question: "How does values.schema.json prevent deploying replicas: 0 or a typo like tier: huge?",
      options: [
        "kubelet rejects the Pod on the worker node.",
        "Helm validates merged values against values.schema.json client-side at render/install time before sending anything to kube-apiserver.",
        "Envoy Gateway checks the schema."
      ],
      answer: 1,
      explanation: "Schema errors fail immediately inside helm lint, helm template, and helm upgrade before touching the cluster."
    },
    {
      question: "Why does Stage 5 install Envoy Gateway and MetalLB CRD bundles outside the apollo11 Helm chart?",
      options: [
        "CRDs must exist before custom resources (Gateway, IPAddressPool) are applied, and massive CRD YAML would overflow the 1 MiB limit on Helm release Secrets.",
        "Helm cannot render CustomResourceDefinitions.",
        "MetalLB forbids Helm."
      ],
      answer: 0,
      explanation: "Separating heavy cluster-wide CRD bundles keeps Helm release Secrets small and ensures CRDs exist before chart objects reference them."
    },
    {
      question: "You run helm upgrade apollo11 ... --set image.tag=missing WITHOUT --wait, and helm status says deployed. Are the new Pods healthy?",
      options: [
        "Yes—deployed proves all Pods passed /healthz/ready.",
        "Not necessarily—without --wait, deployed only means kube-apiserver accepted the manifests; Pods could be stuck in ImagePullBackOff.",
        "Yes—Helm always checks Deployment rollout status."
      ],
      answer: 1,
      explanation: "Always pass --wait (and run helm test) rather than trusting STATUS: deployed alone."
    }
  ]}
/>

Next: [Kustomize comparison](./kustomize-comparison) compares Helm templates against Kustomize's template-free YAML overlays.
