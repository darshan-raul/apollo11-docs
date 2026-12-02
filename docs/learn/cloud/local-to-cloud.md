---
title: From local clusters to cloud
description: "Which system fulfils each Kubernetes request locally versus in a cloud, and what 'portable' means."
---

# From local clusters to cloud

:::note[Conceptual chapter · Stage 9 planned]
Stage 9 (*Lunar Orbit*) is **planned** in [`ROADMAP.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/ROADMAP.md) and is not yet a verified runnable stage in Apollo11. The repository includes a structurally reviewed AWS prototype under `stages/eks/` (see the [EKS boundary](../../eks)), which has **not** yet passed a live AWS `apply → verify → destroy` lifecycle. Excerpts from `stages/eks/` below are shown as prototype architecture references, not verified production manifests.
:::

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Identify the exact controller and external provider API that fulfils each Kubernetes object locally (`kind`) versus in a managed cloud (Amazon EKS).
- Explain why identical Kubernetes YAML can succeed on `kind` and fail or hang `Pending` on EKS (for example, missing default `StorageClass`, VPC CNI IP routing, and IAM permissions).
- Evaluate workload portability across four concrete layers: **Artifact**, **API**, **Behavioral**, and **Operational**.
- Trace a cloud booking request across external DNS, cloud load balancer, Gateway proxy, Service, Pod, and zonal block storage, identifying the evidence source at each boundary.
:::

## Why identical YAML behaves differently on kind and EKS

Through Stages 1–7, Apollo Airlines runs on `kind`: Kubernetes control-plane and worker nodes are Docker containers sharing one Linux kernel, one loopback/bridge network, and one host filesystem. That environment is ideal for isolating Kubernetes control loops, but it collapses four production realities into zero-cost approximations:

1. **Failure domains:** Every `kind` node dies together when the laptop sleeps or Docker restarts. A cloud region spans multiple independent Availability Zones (AZs) with separate power, cooling, and network fabrics.
2. **External networking:** MetalLB hands out unused IPv4 addresses from the local Docker bridge subnet (`172.18.0.50–100`) using L2 ARP. In a cloud VPC, `type: LoadBalancer` invokes a cloud API to provision billable load balancers, Elastic Network Interfaces (ENIs), security group rules, and public IPv4 addresses.
3. **Storage attachment:** `local-path-provisioner` binds a PersistentVolume to a directory on one host disk. In AWS, `aws-ebs-csi-driver` provisions an Elastic Block Store (EBS) volume in a single AZ and calls EC2 `AttachVolume` against the worker node's instance ID.
4. **Identity and billing:** Local `kubeconfig` grants cluster-admin via client certificates, and idle resources cost nothing. In AWS, API access combines IAM authentication with EKS Access Entries, workloads require IAM roles via **EKS Pod Identity** to call AWS APIs, and every idle NAT Gateway, NLB, and unattached EBS volume accrues hourly charges.

When Apollo Airlines moves from `kind` to EKS, the Deployment, Service, StatefulSet, and HTTPRoute manifests may apply without a single schema error—yet the runtime behavior, failure modes, and operational boundaries change completely.

## How Kubernetes splits declarative intent from cloud fulfillment

Kubernetes separates **declarative intent** (API objects persisted in etcd) from **infrastructure realization** (controllers watching those objects and calling external APIs). The Kubernetes API schema remains identical across clusters, but the controller watching that schema is swapped out at the cloud boundary.

<ComparisonView
  title="Same Kubernetes API Objects, Different Underlying Infrastructure Drivers"
  subtitle="Your Helm manifests declare identical LoadBalancer Services, 1Gi PVCs, and Pods — kind vs. Amazon EKS swap only the infrastructure controllers fulfilling them."
  left={{
    title: "Local Fulfillment (kind)",
    badge: "Zero cloud spend",
    tone: "workload",
    summary: "Local Docker-backed controllers emulate load balancers, host volumes, and overlay Pod networking on your laptop.",
    points: [
      {label: "Service type: LoadBalancer", value: "MetalLB Controller assigns Docker Bridge IP (L2 ARP, zero cost)"},
      {label: "PersistentVolumeClaim 1Gi", value: "local-path-provisioner binds /var/local-path-provisioner host directory"},
      {label: "Pod Network (booking / identity-db-0)", value: "kindnet CNI routes overlay Pod CIDR 10.244.0.0/16"},
    ],
    verdict: "Zero-dollar local fidelity using exact upstream Kubernetes resource schemas.",
  }}
  right={{
    title: "Cloud Fulfillment (Amazon EKS Prototype)",
    badge: "Managed AWS primitives",
    tone: "control",
    summary: "Cloud-native AWS controllers translate the exact same Kubernetes objects into billable VPC, NLB, and EBS resources.",
    points: [
      {label: "Service type: LoadBalancer", value: "AWS Load Balancer Controller provisions AWS NLB + Target Group (ENIs + Public IPv4)"},
      {label: "PersistentVolumeClaim 1Gi", value: "aws-ebs-csi-driver allocates single-AZ EBS gp3 volume + EC2 AttachVolume"},
      {label: "Pod Network (booking / identity-db-0)", value: "AWS VPC CNI assigns directly routable VPC ENI secondary IPs"},
    ],
    verdict: "Application manifests stay portable; infrastructure drivers absorb cloud-specific wiring.",
  }}
/>

### Fulfillment comparison: `kind` vs. Amazon EKS

| Kubernetes Request | Local (`kind`) Fulfiller | Cloud (Amazon EKS Prototype) Fulfiller | Operational Delta |
|---|---|---|---|
| Control plane | `kindest/node` container running static Pods | AWS-managed EKS control plane (multi-AZ etcd + API servers) | Fixed hourly fee (~$73/mo), AWS-managed etcd/API upgrades |
| Worker node | Docker container on host | EC2 instance (`t3.small` spot or On-Demand) in Managed Node Group | Real VM boot time, AMI patching, spot interruption notices |
| Pod IP networking | `kindnet` CNI (`10.244.0.0/16`) | AWS VPC CNI (`10.0.16.0/22` VPC subnets, prefix delegation) | Pods receive real VPC IPs; NLB can route directly to Pod IPs (`target-type: ip`) |
| Container image pull | `kind load docker-image` into node containerd cache | `docker push` to Amazon ECR; kubelet pulls via node IAM role | Requires `AmazonEC2ContainerRegistryReadOnly` IAM policy and registry lifecycle |
| `Service type: LoadBalancer` | MetalLB L2 speaker (ARP) | AWS Load Balancer Controller (LBC) → Network Load Balancer | Requires subnet tags (`kubernetes.io/role/elb=1`), IAM role, and NLB target health checks |
| `PersistentVolumeClaim` | `standard` default `StorageClass` (`rancher.io/local-path`) | `aws-ebs-csi-driver` addon + explicit `ebs-gp3` `StorageClass` | EKS ships with **no** default `StorageClass`; EBS volumes are strictly AZ-bound |
| Cluster authentication | Local client cert in `~/.kube/config` | AWS IAM principal mapped via EKS Access Entry + `aws eks get-token` | Short-lived bearer tokens; IAM and Kubernetes RBAC must both allow the action |

### What each cloud boundary does NOT do

| Component | What It Does | What It Does NOT Do |
|---|---|---|
| `aws-ebs-csi-driver` EKS addon | Deploys CSI controller/node Pods and exposes the `ebs.csi.aws.com` provisioner | Does **not** create a `StorageClass` object |
| `EnvoyProxy` (`target-type: ip`) | Injects AWS Load Balancer Controller annotations onto the Envoy Service | Does **not** create Route 53 DNS records or open VPC security group rules by itself |
| `Gateway` (`Programmed=True`) | Confirms Envoy Gateway reconciled the Service and listener | Does **not** prove AWS NLB target health checks are passing |
| `WaitForFirstConsumer` | Delays initial EBS volume creation until Pod placement | Does **not** replicate or move EBS volumes across Availability Zones |

### Extended request path in the cloud

In `kind` (Stage 2 Substage 5), a booking request crosses `curl/browser → MetalLB IP → Envoy Gateway Pod → booking Service → booking Pod → booking-db Pod`. In EKS, external cloud boundaries sit in front of the cluster and beneath the storage layer:

<FlowStepper
  title="Production EKS Request Path: Browser -> Route 53 -> NLB -> Envoy -> Pod -> EBS"
  subtitle="Trace one booking request across public ingress, VPC target-type: ip routing, private worker execution, and AZ-pinned EBS storage."
  viewBox="0 0 780 220"
  nodes={[
    {id: "edge", label: "Browser -> Route 53", sublabel: "Public DNS A / ALIAS", x: 90, y: 110, width: 155, height: 64, tone: "edge"},
    {id: "nlb", label: "AWS NLB + Envoy Proxy", sublabel: "L4 public -> target-type: ip", x: 295, y: 110, width: 175, height: 64, tone: "control"},
    {id: "app", label: "booking Service -> Pod", sublabel: "kube-proxy -> Private Worker", x: 505, y: 110, width: 170, height: 64, tone: "workload"},
    {id: "db", label: "booking-db-0 -> EBS gp3", sublabel: "StatefulSet + AZ Block Disk", x: 695, y: 110, width: 145, height: 64, tone: "data"},
  ]}
  edges={[
    {id: "e1", from: "edge", to: "nlb", label: "Public TLS", tone: "edge"},
    {id: "e2", from: "nlb", to: "app", label: "ClusterIP routing", tone: "control"},
    {id: "e3", from: "app", to: "db", label: "SQL -> EBS block", tone: "data"},
  ]}
  steps={[
    {
      title: "1. Passenger Browser resolves Route 53 A / ALIAS record",
      badge: "Public DNS",
      description: "Route 53 resolves booking hostname directly to the AWS Network Load Balancer endpoints in public subnets.",
      activeNodes: ["edge"],
      activeEdges: ["e1"],
    },
    {
      title: "2. AWS NLB forwards L4 TCP directly to Envoy Gateway Pod IPs",
      badge: "target-type: ip",
      description: "AWS Load Balancer Controller registers Envoy Gateway VPC Pod IPs directly as NLB targets, skipping unnecessary NodePort hops.",
      activeNodes: ["nlb"],
      activeEdges: ["e2"],
    },
    {
      title: "3. Envoy routes HTTP via booking ClusterIP Service to Private Worker Pod",
      badge: "Private subnet",
      description: "Envoy matches HTTPRoute rules and sends traffic over ClusterIP / EndpointSlice to Ready booking Pods on private EC2 workers.",
      activeNodes: ["app"],
      activeEdges: ["e3"],
    },
    {
      title: "4. booking commits transaction to booking-db-0 backed by EBS gp3",
      badge: "AZ-bound disk",
      description: "StatefulSet Pod writes Postgres WAL and data pages to its attached single-AZ EBS gp3 volume.",
      activeNodes: ["db"],
      activeEdges: [],
    },
  ]}
/>

Every hop introduces an independent control plane and diagnostic surface:
- A `Ready` `booking` Pod does not prove the NLB target group considers Envoy healthy.
- An `active` NLB does not prove public DNS resolves `booking.apollo.local` (or a real domain) to the NLB hostname.
- A `Programmed` Envoy `Gateway` does not prove security groups allow traffic from the NLB subnets to the Envoy Pod's port.

## Prototype divergence: EnvoyProxy NLB annotations and ebs-gp3 StorageClass

Two real prototype files in `stages/eks/terraform/` illustrate why "just apply the `kind` manifests" fails on EKS.

### 1. Bridging Envoy Gateway to AWS NLB (`EnvoyProxy`)

In `stages/stage2/`, `EnvoyProxy` simply sets `envoyService.type: LoadBalancer` and lets MetalLB assign an IP. In `stages/eks/terraform/gateway/envoyproxy.yaml.tftpl`, the same `GatewayClass`, `Gateway`, `ReferenceGrant`, and 6 `HTTPRoute` manifests are reused, but `EnvoyProxy` must pass five AWS Load Balancer Controller annotations onto the auto-generated Envoy Service:

```yaml
# Prototype reference from stages/eks/terraform/gateway/envoyproxy.yaml.tftpl
# (Not yet verified by a live AWS lifecycle)
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: EnvoyProxy
metadata:
  name: envoyproxy-lb-config
  namespace: apollo-airlines-apps
spec:
  provider:
    type: Kubernetes
    kubernetes:
      envoyService:
        type: LoadBalancer
        annotations:
          # Delegate provisioning to AWS Load Balancer Controller (not removed in-tree cloud provider)
          service.beta.kubernetes.io/aws-load-balancer-type: "external"
          # Route NLB directly to Envoy Pod IPs via VPC CNI, avoiding extra NodePort kube-proxy hops
          service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: "${nlb_ip_target_type}"
          # "internet-facing" (public subnets + public IPv4 fees) or "internal" (VPC-only)
          service.beta.kubernetes.io/aws-load-balancer-scheme: "${nlb_scheme}"
          service.beta.kubernetes.io/aws-load-balancer-ip-address-type: "ipv4"
          # Deterministic NLB name so re-applies reconcile instead of creating duplicate NLBs
          service.beta.kubernetes.io/aws-load-balancer-name: "${nlb_name}"
```

:::warning[Hidden coupling: `target-type: ip` requires VPC CNI]
Setting `aws-load-balancer-nlb-target-type: "ip"` tells AWS NLB to send packets directly to Envoy Pod IPs. That only works because EKS uses the **AWS VPC CNI**, which allocates real VPC subnet IPs to Pods. On an overlay CNI (like `kindnet` or Flannel without VPC routing), the NLB would not know how to route to Pod IPs and every target health check would time out.
:::

### 2. Why fresh EKS clusters leave Stage 3 StatefulSets `Pending`

`kind` pre-installs a default `StorageClass` named **`standard`** (provisioner `rancher.io/local-path`), and `minikube` also pre-installs `standard`. A fresh EKS cluster ships with **zero** `StorageClass` objects. Installing the `aws-ebs-csi-driver` EKS addon deploys the controller and node DaemonSet that register the `ebs.csi.aws.com` provisioner, but it does **not** create a `StorageClass`.

Without a default `StorageClass`, Stage 3's StatefulSet `volumeClaimTemplates` (which omit `storageClassName`) remain `Pending` indefinitely. The prototype defines `ebs-gp3` explicitly:

```hcl
# Prototype reference from stages/eks/terraform/storage/storageclass.tf
# (Not yet verified by a live AWS lifecycle)
resource "kubernetes_manifest" "ebs_gp3_storageclass" {
  manifest = {
    apiVersion = "storage.k8s.io/v1"
    kind       = "StorageClass"
    metadata = {
      name = "ebs-gp3"
      annotations = {
        # Makes Stage 3 PVCs without an explicit storageClassName bind automatically
        "storageclass.kubernetes.io/is-default-class" = "true"
      }
    }
    provisioner          = "ebs.csi.aws.com"
    reclaimPolicy        = "Delete"
    allowVolumeExpansion = true
    # Critical on multi-AZ EKS: delay EBS creation until scheduler picks a node's AZ
    volumeBindingMode    = "WaitForFirstConsumer"
    parameters = {
      type      = "gp3"
      encrypted = "true"
    }
    mountOptions = [
      "debug",
    ]
  }
}
```

## Four levels of portability

Saying "Kubernetes makes Apollo Airlines cloud-portable" is too vague to engineer against. Break portability into four testable levels:

| Level | Question | Apollo Airlines Example |
|---|---|---|
| **1. Artifact portability** | Does the same OCI container image run without code changes? | Yes—the 6 Go/Python/NGINX images built for `kind` run on EKS `AL2023_x86_64_STANDARD` nodes (matching CPU architecture `amd64`). |
| **2. API portability** | Does the Kubernetes API server accept the same manifests? | Mostly—Deployments, Services, StatefulSets, PDBs, HPAs, and HTTPRoutes apply unchanged, but cloud-specific `StorageClass` and `EnvoyProxy` annotations diverge. |
| **3. Behavioral portability** | Does the application meet the same availability, latency, and durability semantics? | Partially—EBS `WaitForFirstConsumer` pins StatefulSets to one AZ; cross-AZ traffic adds latency and data-transfer cost; NLB health checks behave differently from MetalLB ARP. |
| **4. Operational portability** | Can the team authenticate, observe, back up, upgrade, and control spend under the new provider? | Not automatic—IAM/Pod Identity (AWS) vs. Workload Identity Federation (GKE), ECR vs. Artifact Registry, EBS CSI vs. GCE PD CSI, and provider billing models all require distinct runbooks. |

In Stage 9's planned curriculum, Apollo11 treats **AWS/EKS** as the primary hands-on cloud target and follows it with a required **EKS-to-GKE portability analysis** specifically to expose where Level 2 (API) stays identical while Levels 3 and 4 diverge (for example, EKS `aws-load-balancer-controller` annotations vs. GKE Gateway/ILB controllers, and EKS Pod Identity vs. GKE Workload Identity).

## Inspecting StorageClass locally and proving cloud realization

Before moving to a cloud cluster, inspect the live API schema and default `StorageClass` on your local `kind-apollo11` cluster:

```bash
# 1. Discover StorageClass and Gateway API resource definitions in the cluster
kubectl --context kind-apollo11 api-resources | grep -E 'storage|gateway'

# 2. Inspect field contracts before writing or overriding cloud manifests
kubectl --context kind-apollo11 explain storageclass.volumeBindingMode
kubectl --context kind-apollo11 explain gateway.spec.infrastructure

# 3. Inspect the pre-installed kind StorageClass
kubectl --context kind-apollo11 get storageclass
```

```text
NAME                 PROVISIONER             RECLAIMPOLICY   VOLUMEBINDINGMODE      ALLOWVOLUMEEXPANSION   AGE
standard (default)   rancher.io/local-path   Delete          WaitForFirstConsumer   false                  25m
```

When validating a cloud migration, never stop at `kubectl get pods`. Verify both Kubernetes reconciliation **and** provider-side realization (conceptual EKS commands below):

```bash
# 1. Confirm a default StorageClass exists and uses WaitForFirstConsumer
kubectl get storageclass
```

```text
NAME                PROVISIONER       RECLAIMPOLICY   VOLUMEBINDINGMODE      ALLOWVOLUMEEXPANSION   AGE
ebs-gp3 (default)   ebs.csi.aws.com   Delete          WaitForFirstConsumer   true                   12m
```

```bash
# 2. Confirm the Envoy data-plane Service received an external NLB hostname (not <pending>)
kubectl get svc -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway
```

```text
NAME                                        TYPE           CLUSTER-IP      EXTERNAL-IP                                                          PORT(S)        AGE
envoy-apollo-airlines-apps-apollo-gateway   LoadBalancer   172.20.114.22   apollo11-dev-envoy-nlb-a1b2c3d4.us-east-1.elb.amazonaws.com          80:31204/TCP   10m
```

Notice that `stages/eks/terraform/gateway/gateway.yaml` exposes HTTP port `80` (matching the Stage 2 Substage 5 / Stage 3 baseline), whereas Stage 5–7 local Helm/Kustomize adds HTTPS port `443` (`apollo-edge-tls`) and Stage 9 plans `cert-manager` TLS on top of DNS.

```bash
# 3. Verify provider-side NLB target health (proves NLB can reach Envoy Pod IPs)
aws elbv2 describe-target-health \
  --target-group-arn arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/k8s-envoygat-envoyapo/9f8e7d6c5b4a3210 \
  --region us-east-1
```

```json
{
  "TargetHealthDescriptions": [
    {
      "Target": { "Id": "10.0.17.42", "Port": 80 },
      "HealthCheckPort": "80",
      "TargetHealth": { "State": "healthy" }
    }
  ]
}
```

Notice the target ID `10.0.17.42`—that is a **VPC Pod IP** from private subnet `10.0.16.0/22`, proving both VPC CNI allocation and LBC `target-type: ip` registration.

## Cloud realization failure matrix

| Symptom | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| StatefulSet PVCs (`pg-data-booking-db-0`) stay `Pending` forever | Fresh EKS cluster has no default `StorageClass` | `kubectl describe pvc pg-data-booking-db-0 -n apollo-airlines-apps` | Apply `ebs-gp3` `StorageClass` with `is-default-class: "true"` and verify `aws-ebs-csi-driver` addon is `ACTIVE` |
| Envoy `Service` stays `EXTERNAL-IP: <pending>` | LBC missing IAM permissions, wrong `aws-load-balancer-type`, or public subnets missing `kubernetes.io/role/elb=1` tag | `kubectl logs -n kube-system -l app.kubernetes.io/name=aws-load-balancer-controller --tail=50` | Fix subnet discovery tags or LBC Pod Identity / IAM policy; re-reconcile Service |
| NLB is `active`, but `curl` returns `502` or times out | NLB target group has `0` healthy targets (security group blocks NLB health checks to Envoy Pod IP) | `aws elbv2 describe-target-health --target-group-arn <ARN>` | Ensure worker/Pod security group permits ingress from NLB/VPC CIDR on Envoy's listener port |
| `ImagePullBackOff` on EKS when images worked on `kind` | Manifests still reference local `apollo11/booking:latest` instead of ECR URI, or node role lacks `AmazonEC2ContainerRegistryReadOnly` | `kubectl describe pod -l app=booking -n apollo-airlines-apps` | Push images to ECR, rewrite image tags to `<acct>.dkr.ecr.<region>.amazonaws.com/...`, and verify node IAM role |

## Cloud portability misconceptions

- **"If the YAML applies cleanly on EKS, the workload is portable."** Schema acceptance only proves *API portability*. Missing default `StorageClass` objects, VPC CNI IP constraints, IAM bindings, and AZ-pinned volumes still break runtime behavior.
- **"Installing the EBS CSI addon gives me dynamic storage automatically."** The addon deploys the CSI driver pods (`ebs.csi.aws.com`), not a `StorageClass`. Without a `StorageClass` object, PVCs have no provisioner contract to bind against.
- **"Cloud Kubernetes is just `kind` with bigger nodes."** Cloud clusters add external control planes (VPC, ELB, EBS, IAM, KMS) whose state is not stored in Kubernetes etcd and whose failures are invisible to `kubectl get pods` alone.

## Check your understanding

<details>
<summary>1. You apply Stage 3's StatefulSets to a brand-new EKS cluster that has the <code>aws-ebs-csi-driver</code> addon in <code>ACTIVE</code> state. All four database PVCs remain <code>Pending</code> with no provisioner errors in the CSI driver logs. Why?</summary>

A fresh EKS cluster has no `StorageClass` object, and Stage 3's `volumeClaimTemplates` do not specify an explicit `storageClassName`. Because no default `StorageClass` exists, the persistent volume controller never selects `ebs.csi.aws.com`, so the CSI driver never receives a provisioning request. Creating a default `ebs-gp3` `StorageClass` resolves the binding gap.
</details>

<details>
<summary>2. Why does the EKS prototype set <code>aws-load-balancer-nlb-target-type: "ip"</code> on <code>EnvoyProxy</code>, and what underlying CNI property makes it possible?</summary>

`target-type: ip` instructs the AWS Load Balancer Controller to register Envoy Pod IPs directly in the NLB target group rather than registering EC2 worker node IPs on a NodePort. This eliminates an extra kube-proxy NodePort hop and preserves cleaner routing. It works only because EKS runs the **AWS VPC CNI**, which assigns real, VPC-routable subnet IPs to Pods so the NLB can reach them directly.
</details>

<details>
<summary>3. Your team deploys Apollo Airlines to EKS using the exact same Helm chart and OCI images used on <code>kind</code>, and <code>POST /api/bookings</code> succeeds. Which portability levels have you proven, and which remain unproven?</summary>

You have proven **Artifact** portability (images run), **API** portability (manifests reconcile), and basic **Behavioral** portability (booking works). You have **not** yet proven **Operational** portability—IAM least-privilege access, automated TLS/DNS, multi-AZ node/zone failure recovery, backup/restore, cluster upgrades, and cost/teardown controls.
</details>

<details>
<summary>4. A passenger reports timeouts reaching <code>booking</code> on EKS, yet <code>kubectl get pods -n apollo-airlines-apps</code> shows all <code>booking</code> Pods <code>1/1 Running</code> and <code>Ready</code>. What are the first three cloud-side boundaries you must check outside the Pod?</summary>

1. **Public DNS:** Confirm the hostname resolves to the NLB's DNS/IP addresses.
2. **NLB state & target health:** Run `aws elbv2 describe-target-health` to verify Envoy data-plane Pod IPs are `healthy` in the target group (and security groups permit traffic).
3. **Gateway & HTTPRoute status:** Check `Gateway` (`Programmed=True`) and `HTTPRoute` (`Accepted=True`) to confirm Envoy actually has a listener and route matching the `Host` header.
</details>

## Where this leads

Moving to a cloud provider splits your stack across multiple control planes and teams. Before you can debug a 3 a.m. outage or approve a Terraform plan, you need a clear model of who configures, operates, secures, and pays for every layer. Continue to [Infrastructure and ownership](./infrastructure-and-ownership).

## References

- [Kubernetes Documentation: Cloud Controller Manager](https://kubernetes.io/docs/concepts/architecture/cloud-controller/)
- [Kubernetes Documentation: Storage Classes](https://kubernetes.io/docs/concepts/storage/storage-classes/)
- [AWS Load Balancer Controller: Network Load Balancing](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/service/nlb/)
- [Apollo11 EKS Prototype Boundary](../../eks)
