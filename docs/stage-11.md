---
title: "Stage 11 — Platform Engineering Specializations"
description: "Planned specialization catalog and its implementation boundary."
sidebar_label: "Stage 11: Specializations (Planned)"
---

# Stage 11: Platform engineering specializations

:::warning[Status: not implemented]
- **Do not apply** anything from `stages/stage11/`. Legacy scaffolding was **removed** in `Apollo11` commit `18c887e`; `stages/stage11/` now holds **only `README.md`** (catalog only, no runnable manifests).
- Any CRD/CR YAML shown on this page is **Planned / Illustrative — not yet in Apollo11**.
- Sources: `stages/stage11/README.md`, Stage 11 section of `ROADMAP.md`.
:::

**You will be able to:** explain what a CRD is and is not, map each track to its Stage 1–9 prerequisites, and verify `stages/stage11/` on disk.

## Where we left off

- By Stage 10 you operate a platform. Stage 11 is about **building platforms for others**:
  - your own Kubernetes API types (CRDs and controllers),
  - event-driven scaling,
  - developer portals,
  - cost visibility,
  - clusters that create clusters.

## Planned independent tracks

| Track | Idea | Stage 1–9 prerequisite / extension |
|---|---|---|
| CRD + controller | Apollo flight-status custom resource | Extends Ignition/Stage 1 controller reconciliation into a custom operator |
| KEDA | Scale `booking` from an event source | Extends Stage 7's `HorizontalPodAutoscaler` (`autoscaling/v2`) |
| k3s | Run Apollo on a homelab/edge cluster | Ports Stage 5–7 Helm + Gateway baseline off `kind` |
| Backstage | Paved developer workflow | Surfaces Stage 5 Helm/Argo CD templates and Stage 6 telemetry |
| Kubecost | Inspect and reduce cost | Builds directly on Stage 4 `requests` and Stage 6 Prometheus metrics |
| Cluster API | Disposable management + workload clusters | Applies controller reconciliation to cluster infrastructure beyond Stage 9 Terraform |

- These are plans. Any YAML for a future custom resource is illustration only: no real source file or verified controller exists.

## How a CRD and controller split the work

Because `stages/stage11/` has no runnable manifests yet, separate the two Kubernetes mechanisms before authoring an operator:

1. **API registration (`CustomResourceDefinition` → `kube-apiserver` + `etcd`):** Applying a `CRD` registers a new Group/Version/Kind (`GVK`) and OpenAPI v3 validation schema inside `kube-apiserver`. Clients can immediately `CREATE`, `GET`, and `PATCH` custom resources, and `kube-apiserver` persists them in `etcd`.
2. **Active reconciliation (custom controller):** A separate Deployment runs an **Informer** + **Workqueue** loop watching the CR and owned child resources (`Deployment`, `Job`, `Service`), reconciling `.spec` against live state and writing `.status` via the `/status` subresource.

| Component | What it does | What it does NOT do |
|---|---|---|
| **CRD** | Registers GVK, plural/singular names, OpenAPI schema, and `/status` subresource in `kube-apiserver` | Does **not** launch Pods or reconcile `.spec` changes on its own |
| **Custom Resource (CR)** | Stores desired `.spec` and observed `.status` in `etcd` | Does **not** trigger any runtime effect if no controller watches it |
| **Controller + RBAC** | Watches CRs via Informer, creates/updates child objects, updates `.status` | Cannot watch or update CRs without `Role`/`ClusterRole` + `ServiceAccount` permissions |

:::note[Planned / Illustrative — not yet in Apollo11]
Condensed CRD/CR contract illustration only; neither manifest exists in `Apollo11`:
:::

```yaml
# Planned / Illustrative — not yet in Apollo11
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: flightschedules.apollo.example.com
spec:
  group: apollo.example.com
  scope: Namespaced
  names:
    plural: flightschedules
    singular: flightschedule
    kind: FlightSchedule
  versions:
    - name: v1alpha1
      served: true
      storage: true
      subresources:
        status: {}
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: [flightNumber, seats]
              properties:
                flightNumber: { type: string }
                seats: { type: integer, minimum: 1 }
            status:
              type: object
              properties:
                readyReplicas: { type: integer }
---
apiVersion: apollo.example.com/v1alpha1
kind: FlightSchedule
metadata:
  name: aa101
  namespace: apollo-airlines-apps
spec:
  flightNumber: "AA101"
  seats: 180
```

Once a CRD is established, `kubectl api-resources` lists the new kind and `kubectl explain flightschedule.spec` inspects its OpenAPI schema straight from `kube-apiserver`. Every Stage 11 track is held to the same evidence standard: status, events, logs/metrics, application behaviour, failure recovery, and clean-up.

### Try it: a CRD with no controller (throwaway cluster)

:::caution[Unverified]
A standalone mechanism check on its own `apollo11-crd` kind cluster with a private kubeconfig. It is not an Apollo implementation and was not run live.
:::

```bash
bash
mkdir -p ~/apollo11-labs/crd && cd ~/apollo11-labs/crd
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-crd --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s
# Save the CRD from the excerpt above (first document only) as crd.yaml, then:
kubectl apply -f crd.yaml
kubectl wait --for=condition=Established crd/flightschedules.apollo.example.com --timeout=30s
kubectl api-resources --api-group=apollo.example.com
kubectl create -f - <<'YAML'
apiVersion: apollo.example.com/v1alpha1
kind: FlightSchedule
metadata: {name: bad, namespace: default}
spec: {flightNumber: "AA102", seats: 0}
YAML
kubectl create -f - <<'YAML'
apiVersion: apollo.example.com/v1alpha1
kind: FlightSchedule
metadata: {name: aa101, namespace: default}
spec: {flightNumber: "AA101", seats: 180}
YAML
kubectl get flightschedule aa101 -o jsonpath='{.status}'; echo "<- empty status"
kind delete cluster --name apollo11-crd --kubeconfig "$KUBECONFIG"; exit
```

Expected output (excerpt):

```text
customresourcedefinition.apiextensions.k8s.io/flightschedules.apollo.example.com condition met
NAME              SHORTNAMES   APIVERSION                    NAMESPACED   KIND
flightschedules                apollo.example.com/v1alpha1   true         FlightSchedule
The FlightSchedule "bad" is invalid: spec.seats: Invalid value: 0: spec.seats in body should be greater than or equal to 1
flightschedule.apollo.example.com/aa101 created
<- empty status
```

- The API server validates the object against the schema and stores it.
- Nothing ever fills `.status` or creates a child object, because no controller is watching. That is the split the table above describes.

## Check the repo's status

```bash
ls -la stages/stage11
sed -n '1,30p' stages/stage11/README.md
grep -n "Legacy scaffolding has been removed" stages/stage11/README.md
```

Expected output excerpt:

```text
total 4
drwxr-xr-x 1 darshan darshan  ... .
drwxr-xr-x 1 darshan darshan  ... ..
-rw-r--r-- 1 darshan darshan 1133 ... README.md
...
13:Legacy scaffolding has been removed. Future specializations will be built
```

- The README marks it not implemented (`Status: not implemented. Catalog only`). None of the three pieces a CRD track needs exists as Apollo files: the CRD, the controller Deployment, and the controller's RBAC.

## You should now be able to explain

- Separate "adds a kind" from "builds a working controller".
- Refuse to invent manifests for unimplemented stages.

You have reached the end of the Apollo 11 Flight Plan. Return to the [Flight Plan & Overview](./index.md) or revisit the [Incident Simulation](./capstone-incident) anytime to sharpen your triage speed.
