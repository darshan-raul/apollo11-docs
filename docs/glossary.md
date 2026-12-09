---
title: "The Apollo11 Kubernetes Glossary"
description: "Plain-language, technically precise definitions of every Kubernetes and cloud-native concept encountered across the Apollo11 curriculum."
sidebar_label: "Kubernetes Glossary"
---

# The Apollo11 Kubernetes Glossary

One-line definitions of the terms used across Apollo11, with the stage that introduces each.

---

### A

#### Alertmanager
A Prometheus component that deduplicates alerts by exact label fingerprint, evaluates hierarchical `route` trees (`continue: false`/`true`), applies `group_wait`/`group_interval`/`repeat_interval` timers, `inhibit_rules`, and active silences, and routes notifications to receivers (`alert-receiver` in Apollo). Supports multi-replica HA coordination via a `--cluster.listen-address` gossip mesh. *(Introduced in [Stage 6](./stage-6))*

#### `allowEmptyServices` (Traefik)
Traefik Ingress provider flag, `false` by default. With `false`, an Ingress whose Service has no ready endpoints is dropped, and clients get `404`. With `true`, they get `503`. Stage 2's Traefik leaves it at the default. *(Introduced in [Stage 2](./stage-2))*

#### Alloy (Grafana Alloy)
An OpenTelemetry Collector distribution and telemetry pipeline agent running as a `DaemonSet` on every node. Collects container logs directly via the Kubernetes API (`loki.source.kubernetes` / `pods/log`)—not host-filesystem log mounts—maps Pod label `app` to `service` via `discovery.relabel`, and ships structured JSON logs to Loki. *(Introduced in [Stage 6](./stage-6))*

#### Application (Argo CD)
Argo CD object naming one source (repo, revision, path, Helm values/parameters) and one destination, plus a sync policy. Apollo has `apollo11-dev`, `-staging`, `-prod`. *(Introduced in [Stage 5](./stage-5))*

#### AppProject
Argo CD object that limits which repos an Application may read from, which cluster/namespaces it may deploy to, and which kinds it may create. Apollo's `apollo-airlines` allows six tenant namespaces and denies all cluster-scoped kinds. *(Introduced in [Stage 5](./stage-5))*

#### Argo CD
A declarative GitOps continuous-delivery controller (`argocd-server`, `argocd-repo-server`, `argocd-application-controller`) that reconciles `Application` and `AppProject` resources against Git. Separates **Sync** status (`Synced` vs. `OutOfSync`) from **Health** (`Healthy` vs. `Degraded`), supports `selfHeal` drift correction and `ServerSideApply`, and renders Helm charts via `helm template` without Helm release Secrets. *(Introduced in [Stage 5](./stage-5))*

#### Arrival-rate executor (k6)
A k6 executor (`constant-arrival-rate`, `ramping-arrival-rate`) that starts iterations at a fixed rate whatever the response time (open model), so a slow server shows up as latency and `dropped_iterations` instead of fewer requests. See [Operate k6](./operate/k6.md). *(Introduced in [Stage 7](./stage-7))*

---

### B

#### Blackbox Exporter
A stateless multi-target synthetic probe exporter that runs HTTP, HTTPS (verifying TLS chains, SNI, and `Host` headers), TCP, or DNS checks on demand when Prometheus scrapes `?target=...&module=...` from `Probe` CRDs (`monitoring.coreos.com/v1`). *(Introduced in [Stage 6](./stage-6))*

#### Build context
The directory sent to the image builder with `docker build`; `.dockerignore` filters it. *(Introduced in [Launchpad](./launchpad))*

---

### C

#### Cardinality
The number of distinct label combinations of a metric, which is the number of series (or, in Loki, streams). Unbounded label values such as raw URL paths make it explode. *(Introduced in [Stage 6](./stage-6))*

#### Chart (Helm)
A directory or `.tgz` of templates, `values.yaml`, optional `values.schema.json` and `Chart.yaml`. Apollo's is `stages/stage5/helm/apollo11`. *(Introduced in [Stage 5](./stage-5))*

#### CloudNativePG (CNPG)
A Kubernetes-native PostgreSQL operator that manages primary and standby instances directly via `Cluster` CRDs (without external Pacemaker/Patroni), automating asynchronous WAL streaming, automated primary failover (`status.currentPrimary`), and object-store backups/restores. *(Introduced in [Stage 10](./stage-10))*

#### Cluster
A set of physical or virtual worker machines (nodes) that run containerized applications managed by a control plane. *(Introduced in [Ignition](./ignition))*

#### ClusterIP
The default Kubernetes Service type. Allocates an internal, virtual IP address reachable only from within the cluster. *(Introduced in [Stage 1](./stage-1), expanded in [Stage 2](./stage-2))*

#### Component (Kustomize)
A `kind: Component` kustomization that overlays opt into with `components:`; a reusable bundle of resources and patches. *(Introduced in [Stage 5](./stage-5))*

#### ConfigMap
An API object used to store non-confidential configuration data in key-value pairs. Pods can consume ConfigMaps as environment variables, command-line arguments, or mounted configuration files. *(Introduced in [Stage 1](./stage-1))*

#### `conntrack`
The Linux kernel netfilter connection-tracking table used by `kube-proxy` (`iptables`/`IPVS`) to record NAT mappings (`DNAT` to Pod IPs and `SNAT`/`MASQUERADE`) so return packets route back cleanly; stale `conntrack` entries (especially for UDP/DNS or terminated endpoints) can misroute packets until flushed or expired. *(Introduced in [Stage 2](./stage-2))*

#### Container
An isolated Linux process running directly on the host operating system kernel, constrained by **namespaces** (for process and network isolation) and **cgroups** (for CPU and memory limits). *(Introduced in [Launchpad](./launchpad))*

#### Control Plane
The collection of master processes (`kube-apiserver`, `etcd`, `kube-scheduler`, `kube-controller-manager`) that control, schedule, and maintain desired cluster state. *(Introduced in [Ignition](./ignition))*

#### Coordinated Omission
A load-testing measurement bias in closed-loop benchmarks that pause or slow down when the server stalls, hiding queue-wait latency; avoided in `k6` by using open-loop `constant-arrival-rate` executors. *(Introduced in [Stage 7](./stage-7))*

#### CoreDNS
The internal DNS server running in the cluster that automatically resolves Service names to virtual ClusterIPs (e.g. `booking.apollo-airlines-apps.svc.cluster.local`). *(Introduced in [Stage 2](./stage-2))*

#### CRD (Custom Resource Definition)
An extension mechanism that lets developers define custom API resource types in Kubernetes beyond built-in objects like Pods and Deployments. *(Introduced in [Stage 6](./stage-6) with ServiceMonitors; expanded in [Stage 11](./stage-11))*

#### CreateContainerConfigError
Waiting reason when a referenced ConfigMap/Secret/key is missing; the container never starts, so there are no logs. Diagnose with `kubectl events --for pod/<pod>`. *(Introduced in [Stage 1](./stage-1))*

#### CSI (`VolumeAttachment` & Reclaim States)
The Container Storage Interface standard decoupling storage drivers from Kubernetes. Handles volume provisioning (`CreateVolume`), block attachment to nodes via **`VolumeAttachment`** objects (`attachdetach-controller`), node staging/mounting (`NodeStageVolume` → `NodePublishVolume`), and PV reclaim lifecycle states (`Available` → `Bound` → `Released` under `Retain` vs. removal under `Delete`). *(Introduced in [Stage 3](./stage-3), expanded in [Stage 9](./stage-9))*

---

### D

#### DaemonSet
A controller that ensures a copy of a specific Pod runs on **all (or selected) worker nodes**. Used for system infrastructure like log collection (Alloy), monitoring agents (Node Exporter), and network proxies. *(Introduced in [Stage 6](./stage-6))*

#### Deployment
A declarative controller that manages the creation, scaling, and rolling updates of identical, stateless Pods via ReplicaSets. *(Introduced in [Stage 1](./stage-1))*

#### Desired State vs. Observed State
The core philosophy of Kubernetes: You declare your **desired state** in YAML (e.g. "run 3 replicas of booking"). The controller continuously monitors the **observed state** (e.g. "only 2 are running") and executes actions to align observed state with desired state (**Reconciliation**). *(Introduced in [Ignition](./ignition))*

#### Digest
The `sha256` hash of an image manifest (`image@sha256:...`); immutable, unlike a tag. See also [OCI Digests, SBOM & Cosign](#oci-digests-sbom--cosign). *(Introduced in [Launchpad](./launchpad))*

#### `dropped_iterations` (k6)
k6 counter of iterations an arrival-rate executor could not start because it ran out of VUs. Non-zero means the load generator, not only the server, fell behind; read it with `jq '(.metrics.dropped_iterations.count // 0)'` on a summary export. *(Introduced in [Stage 7](./stage-7))*

---

### E

#### `emptyDir`
An ephemeral volume created when a Pod is assigned to a node and deleted when the Pod terminates. Useful for scratch space and temporary buffers, but unsuitable for database persistence. *(Introduced in [Stage 1](./stage-1))*

#### Endpoints & EndpointSlice
Kubernetes objects dynamically generated by the EndpointSlice controller that track the IP addresses and ports of Pods matching a Service's label selector. Each endpoint carries `conditions.ready`; not-ready Pods stay listed with `ready: false` (legacy `Endpoints`, deprecated in 1.33, lists them under `notReadyAddresses`). kube-proxy routes only to ready ones. *(Introduced in [Stage 2](./stage-2))*

#### Envoy Gateway
An open-source Gateway API implementation powered by the Envoy proxy. In the
verified Apollo11 local path, it is the canonical Layer 7 routing edge; that
does not alone make the local cluster production-ready. *(Introduced in [Stage 2](./stage-2))*

#### Envoy `xDS` & SNI
- **`xDS`:** Envoy's gRPC discovery protocol family (`LDS` listeners, `RDS` routes, `CDS` clusters, `EDS` endpoints) streamed dynamically into Envoy's memory so route and EndpointSlice changes take effect without restarting proxy Pods.
- **SNI (Server Name Indication):** The unencrypted TLS `ClientHello` hostname extension inspected before HTTP decryption so Envoy selects the matching certificate and listener. *(Introduced in [Stage 2](./stage-2))*

#### Ephemeral container
A temporary container added to a running Pod by `kubectl debug`. Under the `restricted` Pod Security level it also needs a non-root UID. *(Introduced in [Stage 1](./stage-1))*

#### `etcd`
The consistent, distributed key-value store used as Kubernetes' backing database for all cluster state and metadata. *(Introduced in [Ignition](./ignition))*

#### Eviction API
An API endpoint used by administrators or controllers (`kubectl drain`, Karpenter) to voluntarily terminate Pods in an orderly fashion while respecting `PodDisruptionBudgets`. *(Introduced in [Stage 4](./stage-4))*

#### Exec form / shell form
`CMD ["bin"]` (exec form) runs the binary as PID 1, so it receives `SIGTERM`; `CMD bin` (shell form) runs `/bin/sh -c bin`. *(Introduced in [Launchpad](./launchpad))*

#### Exemplars
Optional trace-ID references attached directly to Prometheus Histogram samples so dashboards can jump from a metric bucket spike straight to a sample trace. Not wired in Stage 6 (Apollo joins metrics, traces, and logs via `trace_id` in Loki JSON logs instead). *(Discussed in [Stage 6](./stage-6))*

#### ExternalSecret / SecretStore (ESO)
External Secrets Operator objects: a `SecretStore`/`ClusterSecretStore` says how to reach a secret backend (for example Vault); an `ExternalSecret` says which keys to copy into a Kubernetes Secret and how often. See [Operate Secrets, Vault and ESO](./operate/secrets-vault-eso.md). *(Planned in [Stage 8](./stage-8))*

---

### F

#### Falco (`modern_ebpf`)
A cloud-native runtime security `DaemonSet` that reads Linux kernel syscall tracepoints via eBPF ring buffers (`modern_ebpf`, requiring no kernel module) to emit alerts on unexpected file writes, shell spawns, or privilege escalations—detecting actions asynchronously without blocking syscalls. *(Introduced in [Stage 10](./stage-10))*

---

### G

#### Gateway API
The modern official Kubernetes networking standard that replaces the legacy Ingress API. Separates routing into `GatewayClass` (infrastructure implementation), `Gateway` (listener configuration), `HTTPRoute` (routing rules), and `ReferenceGrant` (cross-namespace security). *(Introduced in [Stage 2](./stage-2))*

#### GHCR (GitHub Container Registry)
`ghcr.io`, where Apollo's CI publishes `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>`. *(Introduced in [Stage 5](./stage-5))*

#### GitHub Actions workflow
A YAML file under `.github/workflows/` with triggers (`on:`), jobs (fresh runner each), steps and optional matrices; Apollo's is `main.yml`. *(Introduced in [Stage 5](./stage-5))*

#### GitOps
An operational pattern where Git repositories serve as the single source of truth for declared infrastructure and application configuration, automated by tools like Argo CD. *(Introduced in [Stage 5](./stage-5))*

#### Grafana
Query and visualization front end; stores dashboards and datasources, but no telemetry itself (it queries Prometheus, Loki and Tempo). *(Introduced in [Stage 6](./stage-6))*

#### Guaranteed QoS
The highest Quality of Service class in Kubernetes, achieved when a container sets **`requests == limits`** for both CPU and memory. Guaranteed Pods are given the highest eviction resistance under node memory starvation. *(Introduced in [Stage 4](./stage-4))*

---

### H

#### Headless Service
A Service with `clusterIP: None`. Instead of returning a single load-balanced virtual IP, CoreDNS returns direct DNS A-records for backing Pods. Required by StatefulSets for predictable per-pod network identity. *(Introduced in [Stage 3](./stage-3))*

#### Helm
The package manager for Kubernetes. Packages Go templates into versioned **Charts**, validates inputs with `values.schema.json`, stores release revision history in cluster Secrets (`sh.helm.release.v1.*`), and supports dry rendering (`helm template`), `--rollback-on-failure` upgrades (`--atomic` in Helm 3), `helm rollback`, and `helm test` smoke hooks. *(Introduced in [Stage 5](./stage-5))*

#### Horizontal Pod Autoscaler (HPA)
A controller that automatically scales the replica count of a Deployment based on observed CPU utilization, memory, or custom metrics. Custom metrics need an adapter serving `custom.metrics.k8s.io`, which Apollo does not install; `search-hpa` scales on CPU. See [Operate HPA and VPA](./operate/hpa-and-vpa.md). *(Introduced in [Stage 7](./stage-7))*

#### HTTPRoute
A Gateway API resource that specifies routing rules (hostnames, path prefixes, headers) and forwards traffic to backend Kubernetes Services. *(Introduced in [Stage 2](./stage-2))*

---

### I

#### Ingress
A legacy Kubernetes API object that manages external HTTP/HTTPS access to cluster services, typically using host and path-based routing rules. *(Introduced in [Stage 2](./stage-2))*

#### IRSA vs EKS Pod Identity
Two supported ways to give a Pod's ServiceAccount AWS IAM credentials on EKS: IRSA (OIDC-federated role trust) and EKS Pod Identity (agent plus `PodIdentityAssociation`). Pod Identity does not make IRSA legacy, and IRSA is required on Fargate. See [Operate EKS basics](./operate/eks-basics.md). *(Planned in [Stage 9](./stage-9))*

---

### J

#### Job
A controller that runs a finite task to completion (e.g. database schema migrations or batch reports) and terminates, contrasting with Deployments which run indefinitely. *(Introduced in [Stage 1](./stage-1))*

---

### K

#### k6 threshold
A pass/fail rule on a k6 metric (for example `http_req_duration: ['p(95)<300']`); a breached threshold makes `k6 run` exit with code `99`. See [Operate k6](./operate/k6.md). *(Introduced in [Stage 7](./stage-7))*

#### kind (Kubernetes in Docker)
A tool for running local multi-node Kubernetes clusters where each cluster node is simulated by a Docker container. *(Introduced in [Ignition](./ignition))*

#### kubelet
The primary agent that runs on every node in the cluster. It receives Pod specifications from the API server, ensures containers are running via the container runtime, executes health probes, and restarts failed processes. *(Introduced in [Ignition](./ignition))*

#### kube-prometheus-stack
Community Helm chart bundling the Prometheus Operator, kube-state-metrics, node-exporter, Grafana and default rules. Apollo does not use it; Stage 6 ships its own smaller stack. *(Introduced in [Stage 6](./stage-6))*

#### kube-proxy
A network daemon running on each node that configures host packet filtering rules (`iptables` or `IPVS`) to implement virtual Service routing. *(Introduced in [Ignition](./ignition))*

#### Kustomize
A template-free declarative configuration tool built into `kubectl` (`kubectl apply -k`). Composes shared `base` manifests with environment overlays via strategic merge patches, JSON 6902 patches, `images`/`replicas` transformers, and content-hashed `configMapGenerator`/`secretGenerator` names that automatically trigger Pod rollouts on config edits. *(Introduced in [Stage 5](./stage-5))*

---

### L

#### L2Advertisement
MetalLB object that tells the speaker Pods to answer ARP/NDP for the IPs of the listed `IPAddressPool`s. Without it, Services still get an `EXTERNAL-IP` but nothing on the network can reach it. Apollo's is `apollo-l2` in `metallb-system`. *(Introduced in [Stage 2](./stage-2))*

#### Labels and Selectors
Key-value pairs attached to objects (`labels`) and queried by controllers and Services (`selectors`) to establish dynamic ownership and routing contracts. *(Introduced in [Stage 1](./stage-1))*

#### Liveness Probe
A health check probe run periodically by the kubelet. If it fails, the kubelet **kills and restarts the container**. *(Introduced in [Stage 4](./stage-4))*

#### LoadBalancer Service
A Service type that requests an external load-balancer address. A controller
must fulfil that request: Apollo11's local kind path uses MetalLB, while cloud
behaviour depends on the installed provider integration. *(Introduced in [Stage 2](./stage-2))*

#### Loki (LogQL & Label Cardinality)
A horizontally scalable log aggregation store that indexes only low-cardinality stream labels (`namespace`, `service`, `pod`) while compressing log chunks and parsing JSON fields (`{namespace="apollo-airlines-apps"} | json | trace_id="..."`) at query time with **LogQL**. High-cardinality fields like `trace_id` or `request_id` stay in the JSON body to avoid index explosion. *(Introduced in [Stage 6](./stage-6))*

---

### M

#### MetalLB
A bare-metal load-balancer implementation for `type: LoadBalancer` Services that splits IP allocation (`controller` managing `IPAddressPool` ranges) from network advertisement (`speaker` DaemonSet). Supports **L2 mode** (single-leader ARP/NDP failover; non-routable from macOS/Windows Docker Desktop hosts) and **BGP mode** (multi-node ECMP peering). *(Introduced in [Stage 2](./stage-2))*

#### metrics-server
Cluster add-on that scrapes CPU/memory from each kubelet and serves them as the `metrics.k8s.io` API used by `kubectl top` and resource-based HPAs. It keeps no history. *(Introduced in [Stage 7](./stage-7))*

#### Multi-stage build
Several `FROM` stages in one Dockerfile; only the last stage ships, so compilers and build caches stay out of the final image. *(Introduced in [Launchpad](./launchpad))*

---

### N

#### Namespace
A virtual cluster mechanism used to organize, group, and isolate resources, quotas, and access control policies within a single physical cluster. *(Introduced in [Stage 1](./stage-1))*

#### Native sidecar
An init container with `restartPolicy: Always`. It starts before the app containers and stops after they finish, including in Jobs. *(Planned in [Stage 8](./stage-8))*

#### `ndots:5`
The default Kubernetes `/etc/resolv.conf` setting (`options ndots:5`) that causes Pod DNS resolvers to append every `search` domain (`<ns>.svc.cluster.local`, `svc.cluster.local`, `cluster.local`) before querying external hostnames with fewer than five dots—multiplying DNS lookups unless external FQDNs end with a trailing dot or override `dnsConfig`. *(Introduced in [Stage 2](./stage-2))*

#### NetworkPolicy
An API specification that acts as an in-cluster firewall, controlling ingress and egress network traffic between Pods based on label selectors and CIDRs. Requires a policy-enforcing network plugin: kind v0.24.0+ ships kindnet with NetworkPolicy support, older kind releases ignore policies (check `kind version`). The course does not rely on kind's built-in support; Stage 8 installs Calico. See [NetworkPolicy on kind](./learn/networking/pod-network-and-cni.md#networkpolicy-on-kind). *(Planned in [Stage 8](./stage-8))*

#### NodePort
A Service type that exposes an application on a high port (`30000–32767`) across every node in the cluster. *(Introduced in [Stage 1](./stage-1), expanded in [Stage 2](./stage-2))*

---

### O

#### OCI Digests, SBOM & Cosign
Supply-chain integrity primitives for container images:
- **OCI digest (`@sha256:...`):** Content-addressed immutable pin of exact manifest and layer bytes, unlike mutable tags such as `:latest`.
- **SBOM (Software Bill of Materials):** Machine-readable SPDX or CycloneDX inventory of all OS and language packages inside an image.
- **Cosign:** Cryptographic signing and verification tool for OCI image digests at build and admission time. *(Introduced in [Stage 5](./stage-5), enforcement planned in [Stage 8](./stage-8))*

#### OOMKilled (Exit Code 137)
An event where the Linux kernel Out-Of-Memory killer abruptly terminates a container process because its physical memory usage exceeded its declared `resources.limits.memory`. *(Introduced in [Stage 4](./stage-4))*

#### OpenTelemetry (OTel)
A vendor-neutral observability framework providing standardized APIs, SDKs (`BatchSpanProcessor`, `TraceContext` propagation), OTLP gRPC (`:4317`)/HTTP (`:4318`) transport, and the **OTel Collector** pipeline (receivers → `memory_limiter`/`batch` processors → exporters) decoupling instrumented Pods from backends such as Tempo. *(Introduced in [Stage 6](./stage-6))*

#### OTLP
OpenTelemetry's wire protocol for traces, metrics and logs (gRPC on `4317`, HTTP on `4318`). *(Introduced in [Stage 6](./stage-6))*

#### Overlay / base / patch (Kustomize)
A base is plain YAML; an overlay references it and changes it with transformers (`images`, `replicas`, `labels`) and patches (strategic-merge or JSON 6902). *(Introduced in [Stage 5](./stage-5))*

---

### P

#### PersistentVolume (PV) & PersistentVolumeClaim (PVC)
- **PVC**: An application's claim/request for persistent storage.
- **PV**: A piece of storage in the cluster provisioned statically by an admin or dynamically by a StorageClass. *(Introduced in [Stage 3](./stage-3))*

#### Pod
The atomic scheduling unit in Kubernetes consisting of one or more co-located containers sharing a network namespace, IP, and storage volumes. *(Introduced in [Ignition](./ignition))*

#### PodDisruptionBudget (PDB)
A policy that limits the number of replicas of a workload that can be simultaneously unavailable during voluntary disruptions (e.g. node drains or cluster upgrades). *(Introduced in [Stage 4](./stage-4))*

#### Pod Security Admission (PSA)
Built-in admission check, configured per namespace with `pod-security.kubernetes.io/{enforce,warn,audit}` labels at levels `privileged`, `baseline` or `restricted`. It only checks Pods at admission; running Pods are not evicted. See [Operate RBAC and PSA](./operate/rbac-and-psa.md). *(Planned in [Stage 8](./stage-8))*

#### `preStop` Hook
A lifecycle command executed by the kubelet inside a container before sending
the `SIGTERM` termination signal. Apollo11 uses a short delay to give endpoint
and proxy updates time to propagate; it reduces rather than guarantees the
elimination of traffic races. *(Introduced in [Stage 4](./stage-4))*

#### PriorityClass
A cluster-scoped object that defines numerical scheduling priorities. High-priority pods can preempt (evict) lower-priority pods when a node runs out of resources. *(Introduced in [Stage 4](./stage-4))*

#### Prometheus (TSDB, Summary vs. Histogram, Relabeling)
A pull-based time-series monitoring engine storing `(metric_name, labels)` series in a local WAL + block **TSDB**. Scrapes Counters, Gauges, **Histograms** (cumulative `le` buckets that sum cleanly across replicas for server-side `histogram_quantile()`), and **Summaries** (client-side quantiles that cannot be aggregated across Pods), applying two-stage **relabeling** (`relabel_configs` pre-scrape, `metric_relabel_configs` post-scrape). *(Introduced in [Stage 6](./stage-6))*

#### Prometheus Operator
Controller that turns `Prometheus`, `ServiceMonitor`, `PodMonitor`, `Probe` and `PrometheusRule` resources into Prometheus configuration. *(Introduced in [Stage 6](./stage-6))*

#### PrometheusRule
Prometheus Operator CRD holding groups of recording and alerting rules. *(Introduced in [Stage 6](./stage-6))*

#### PromQL
Prometheus's query language: instant and range vectors, functions such as `rate` and `histogram_quantile`, and aggregation (`sum by (service)`). *(Introduced in [Stage 6](./stage-6))*

#### Prune (Argo CD)
Deleting live objects that are no longer in the rendered Git source (`syncPolicy.automated.prune: true`). *(Introduced in [Stage 5](./stage-5))*

---

### R

#### Readiness Probe
A health check probe run periodically by the kubelet. If it fails, Kubernetes **removes the Pod from Service endpoints**, stopping traffic without killing the process. *(Introduced in [Launchpad](./launchpad) conceptually, Kubernetes in [Stage 4](./stage-4))*

#### Recording rule
A PromQL expression evaluated on a schedule and stored as a new series (for example `apollo:booking_error_ratio:5m`). *(Introduced in [Stage 6](./stage-6))*

#### Redis (Eviction Policies, RDB vs. AOF)
An in-memory key-value store backing Apollo's async notification queue and `search` cache-aside (`300s` TTL). Persists state via **RDB** (periodic snapshots) and **AOF** (append-only command log, `--appendfsync everysec` in Stage 3); under `maxmemory`, eviction policies (`allkeys-lru` vs. `volatile-lru` vs. `noeviction`) determine whether un-TTLed queue keys can be evicted. *(Persistence in [Stage 3](./stage-3), cache-aside in [Stage 7](./stage-7))*

#### ReferenceGrant
A Gateway API security resource in a target namespace that explicitly authorizes routes from another namespace to bind to its Services. *(Introduced in [Stage 2](./stage-2))*

#### Release / revision (Helm)
One installed copy of a chart (`apollo11`) and each numbered install/upgrade/rollback of it, stored as Secret `sh.helm.release.v1.apollo11.vN`. Status is `deployed`, `superseded`, `failed` or `pending-*`. *(Introduced in [Stage 5](./stage-5))*

#### ReplicaSet
A controller that maintains a stable number of identical running Pods matching a label selector at all times. *(Introduced in [Stage 1](./stage-1))*

#### Response flags (Envoy)
Short codes in Envoy's access log explaining a response: `NR` no route matched, `UH` no healthy upstream, `UF` upstream connection failure. Envoy Gateway logs them as `response_flags` in JSON on the proxy's stdout. *(Introduced in [Stage 2](./stage-2))*

#### Restart policy
Docker daemon rule (`restart: always`) that restarts *exited* containers, not removed ones. (In Kubernetes, `restartPolicy` is a Pod field enforced by the kubelet.) *(Introduced in [Launchpad](./launchpad))*

#### Rolling Update
A Deployment strategy that incrementally replaces old Pod instances with new
Pod instances, subject to `maxSurge`, `maxUnavailable`, readiness, and available
capacity. It can reduce disruption but is not an unconditional no-downtime
guarantee. *(Introduced in [Stage 1](./stage-1))*

#### RPO / RTO
Recovery point objective (how much data a restore can lose, for example everything since the last `pg-backup` dump) and recovery time objective (how long recovery takes). *(Introduced in [Stage 3](./learn/storage/recovery-boundaries.md))*

---

### S

#### Secret
A Kubernetes API object designed to store sensitive data (passwords, tokens, keys). Base64-encoded by default. *(Introduced in [Stage 1](./stage-1))*

#### Self-heal (Argo CD)
Re-applying Git when live objects drift (`selfHeal: true`); triggered by watching live objects, not by the 3-minute Git poll. *(Introduced in [Stage 5](./stage-5))*

#### Service
An abstract API object that defines a logical set of Pods and a policy by which to access them (via a stable virtual IP and DNS name). *(Introduced in [Stage 1](./stage-1))*

#### ServiceAccount
An identity attached to a Pod providing authentication credentials for interacting with the Kubernetes API server. Token automount can be disabled for least-privilege security. *(Introduced in [Stage 1](./stage-1))*

#### ServiceMonitor
A Custom Resource Definition (CRD) installed by the Prometheus Operator that declaratively specifies how groups of Kubernetes Services should be discovered and scraped by Prometheus. *(Introduced in [Stage 6](./stage-6))*

#### Silence and Inhibition (Alertmanager)
A **silence** is a time-boxed manual mute matching alert labels; an **inhibition** is a config rule that mutes symptom alerts while a cause alert fires. *(Introduced in [Stage 6](./stage-6))*

#### SLI / SLO / error budget / burn rate
An SLI measures service health (Apollo: booking request success ratio); an SLO is its target (99.5%); the error budget is what the SLO allows to fail (0.005); burn rate is how fast that budget is being spent (Apollo pages at 14.4×, which exhausts a 30-day budget in about 2 days). *(Introduced in [Stage 6](./stage-6))*

#### Span
One timed operation in a trace, with trace and parent IDs, attributes, events and status. *(Introduced in [Stage 6](./stage-6))*

#### Startup Probe
A probe that checks whether an application has finished its initial boot process. Suspends liveness and readiness checks until it passes. *(Introduced in [Stage 4](./stage-4))*

#### StatefulSet
A controller designed for stateful applications (databases, clustered stores) requiring stable unique network identities (`app-0`), ordered deployments, and persistent dedicated storage. *(Introduced in [Stage 3](./stage-3))*

#### StorageClass
A Kubernetes object describing the provisioner, parameters, and volume binding mode (`WaitForFirstConsumer`) used to dynamically create PersistentVolumes. *(Introduced in [Stage 3](./stage-3))*

#### Sync status vs health status (Argo CD)
Sync = does live equal Git (`Synced`/`OutOfSync`); Health = is it working (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`). *(Introduced in [Stage 5](./stage-5))*

#### Sync wave / hook (Argo CD)
`argocd.argoproj.io/sync-wave` orders resources within a sync phase; `argocd.argoproj.io/hook` runs resources in `PreSync`/`Sync`/`PostSync`/`SyncFail`. Helm `pre-*`/`post-*` hooks are mapped onto these. *(Introduced in [Stage 5](./stage-5))*

---

### T

#### Taints and Tolerations
- **Taint:** A node attribute that repels Pods (`NoSchedule`, `PreferNoSchedule`, `NoExecute`).
- **Toleration:** A Pod attribute that permits the Pod to schedule onto a matching tainted node. *(Introduced in [Stage 4](./stage-4), exercised live in [Stage 7](./stage-7))*

#### Tempo (Grafana Tempo)
A distributed tracing backend storing traces by `trace_id` in object or local storage without requiring full-text tag indexes. Buffers incoming spans across `trace_idle_period` in its distributor/ingester before compacting blocks, supports **TraceQL**, and links spans back to Loki via Grafana `tracesToLogsV2`. *(Introduced in [Stage 6](./stage-6))*

#### Topology Spread Constraints
A Pod specification field (`topologySpreadConstraints`) that directs the scheduler to distribute replicas evenly across failure domains (nodes, availability zones). *(Introduced in [Stage 4](./stage-4))*

---

### V

#### Velero BackupStorageLocation / file-system backup
A `BackupStorageLocation` tells Velero where to write backups (an object-store bucket). File-system backup (Kopia) copies volume contents from inside the node instead of taking CSI snapshots. See [Operate Velero](./operate/velero-backup-restore.md). *(Planned in [Stage 9](./stage-9))*

#### Vertical Pod Autoscaler (VPA)
A controller split into `recommender`, `updater`, and `admission-controller` that analyzes Pod CPU/memory history and recommends or applies updated requests/limits (`updateMode: Off` vs. `Auto`/`Recreate`/`Initial`). Apollo runs `search-vpa` in **`Off` mode** outside dev so advisory recommendations never fight `search-hpa`'s CPU scaling loop. See [Operate HPA and VPA](./operate/hpa-and-vpa.md). *(Introduced in [Stage 7](./stage-7))*

#### VolumeClaimTemplate
A template embedded in a StatefulSet manifest that automatically generates a unique, persistent PVC for each ordinal replica. *(Introduced in [Stage 3](./stage-3))*

#### Volume node affinity
A PV's `spec.nodeAffinity`, which restricts it to the node that holds its data. local-path PVs always have it, so their Pods can only run on that node. *(Introduced in [Stage 3](./stage-3))*

---

### W

#### W3C `traceparent`
The standard distributed-tracing HTTP header (`00-<trace-id>-<parent-span-id>-<flags>`) propagated across service calls (`booking` → `identity`, `flight`, `notification`) so downstream spans attach to one end-to-end trace waterfall and honor the root head-sampling decision (`-01`). *(Introduced in [Stage 6](./stage-6))*
