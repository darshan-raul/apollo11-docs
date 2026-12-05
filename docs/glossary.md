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

#### Alloy (Grafana Alloy)
An OpenTelemetry Collector distribution and telemetry pipeline agent running as a `DaemonSet` on every node. Collects container logs directly via the Kubernetes API (`loki.source.kubernetes` / `pods/log`)—not host-filesystem log mounts—maps Pod label `app` to `service` via `discovery.relabel`, and ships structured JSON logs to Loki. *(Introduced in [Stage 6](./stage-6))*

#### Argo CD
A declarative GitOps continuous-delivery controller (`argocd-server`, `argocd-repo-server`, `argocd-application-controller`) that reconciles `Application` and `AppProject` resources against Git. Separates **Sync** status (`Synced` vs. `OutOfSync`) from **Health** (`Healthy` vs. `Degraded`), supports `selfHeal` drift correction and `ServerSideApply`, and renders Helm charts via `helm template` without Helm release Secrets. *(Introduced in [Stage 5](./stage-5))*

---

### B

#### Blackbox Exporter
A stateless multi-target synthetic probe exporter that runs HTTP, HTTPS (verifying TLS chains, SNI, and `Host` headers), TCP, or DNS checks on demand when Prometheus scrapes `?target=...&module=...` from `Probe` CRDs (`monitoring.coreos.com/v1`). *(Introduced in [Stage 6](./stage-6))*

---

### C

#### CloudNativePG (CNPG)
A Kubernetes-native PostgreSQL operator that manages primary and standby instances directly via `Cluster` CRDs (without external Pacemaker/Patroni), automating asynchronous WAL streaming, automated primary failover (`status.currentPrimary`), and object-store backups/restores. *(Introduced in [Stage 10](./stage-10))*

#### Cluster
A set of physical or virtual worker machines (nodes) that run containerized applications managed by a control plane. *(Introduced in [Ignition](./ignition))*

#### ClusterIP
The default Kubernetes Service type. Allocates an internal, virtual IP address reachable only from within the cluster. *(Introduced in [Stage 1](./stage-1), expanded in [Stage 2](./stage-2))*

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

---

### E

#### `emptyDir`
An ephemeral volume created when a Pod is assigned to a node and deleted when the Pod terminates. Useful for scratch space and temporary buffers, but unsuitable for database persistence. *(Introduced in [Stage 1](./stage-1))*

#### Endpoints & EndpointSlice
Kubernetes objects dynamically generated by the EndpointSlice controller that track the real, live IP addresses and ports of healthy Pods matching a Service's label selector. *(Introduced in [Stage 2](./stage-2))*

#### Envoy Gateway
An open-source Gateway API implementation powered by the Envoy proxy. In the
verified Apollo11 local path, it is the canonical Layer 7 routing edge; that
does not alone make the local cluster production-ready. *(Introduced in [Stage 2](./stage-2))*

#### Envoy `xDS` & SNI
- **`xDS`:** Envoy's gRPC discovery protocol family (`LDS` listeners, `RDS` routes, `CDS` clusters, `EDS` endpoints) streamed dynamically into Envoy's memory so route and EndpointSlice changes take effect without restarting proxy Pods.
- **SNI (Server Name Indication):** The unencrypted TLS `ClientHello` hostname extension inspected before HTTP decryption so Envoy selects the matching certificate and listener. *(Introduced in [Stage 2](./stage-2))*

#### `etcd`
The consistent, distributed key-value store used as Kubernetes' backing database for all cluster state and metadata. *(Introduced in [Ignition](./ignition))*

#### Eviction API
An API endpoint used by administrators or controllers (`kubectl drain`, Karpenter) to voluntarily terminate Pods in an orderly fashion while respecting `PodDisruptionBudgets`. *(Introduced in [Stage 4](./stage-4))*

#### Exemplars
Optional trace-ID references attached directly to Prometheus Histogram samples so dashboards can jump from a metric bucket spike straight to a sample trace. Not wired in Stage 6 (Apollo joins metrics, traces, and logs via `trace_id` in Loki JSON logs instead). *(Discussed in [Stage 6](./stage-6))*

---

### F

#### Falco (`modern_ebpf`)
A cloud-native runtime security `DaemonSet` that reads Linux kernel syscall tracepoints via eBPF ring buffers (`modern_ebpf`, requiring no kernel module) to emit alerts on unexpected file writes, shell spawns, or privilege escalations—detecting actions asynchronously without blocking syscalls. *(Introduced in [Stage 10](./stage-10))*

---

### G

#### Gateway API
The modern official Kubernetes networking standard that replaces the legacy Ingress API. Separates routing into `GatewayClass` (infrastructure implementation), `Gateway` (listener configuration), `HTTPRoute` (routing rules), and `ReferenceGrant` (cross-namespace security). *(Introduced in [Stage 2](./stage-2))*

#### GitOps
An operational pattern where Git repositories serve as the single source of truth for declared infrastructure and application configuration, automated by tools like Argo CD. *(Introduced in [Stage 5](./stage-5))*

#### Guaranteed QoS
The highest Quality of Service class in Kubernetes, achieved when a container sets **`requests == limits`** for both CPU and memory. Guaranteed Pods are given the highest eviction resistance under node memory starvation. *(Introduced in [Stage 4](./stage-4))*

---

### H

#### Headless Service
A Service with `clusterIP: None`. Instead of returning a single load-balanced virtual IP, CoreDNS returns direct DNS A-records for backing Pods. Required by StatefulSets for predictable per-pod network identity. *(Introduced in [Stage 3](./stage-3))*

#### Helm
The package manager for Kubernetes. Packages Go templates into versioned **Charts**, validates inputs with `values.schema.json`, stores release revision history in cluster Secrets (`sh.helm.release.v1.*`), and supports dry rendering (`helm template`), `--atomic` upgrades, `helm rollback`, and `helm test` smoke hooks. *(Introduced in [Stage 5](./stage-5))*

#### Horizontal Pod Autoscaler (HPA)
A controller that automatically scales the replica count of a Deployment based on observed CPU utilization, memory, or custom metrics. *(Introduced in [Stage 7](./stage-7))*

#### HTTPRoute
A Gateway API resource that specifies routing rules (hostnames, path prefixes, headers) and forwards traffic to backend Kubernetes Services. *(Introduced in [Stage 2](./stage-2))*

---

### I

#### Ingress
A legacy Kubernetes API object that manages external HTTP/HTTPS access to cluster services, typically using host and path-based routing rules. *(Introduced in [Stage 2](./stage-2))*

---

### J

#### Job
A controller that runs a finite task to completion (e.g. database schema migrations or batch reports) and terminates, contrasting with Deployments which run indefinitely. *(Introduced in [Stage 1](./stage-1))*

---

### K

#### kind (Kubernetes in Docker)
A tool for running local multi-node Kubernetes clusters where each cluster node is simulated by a Docker container. *(Introduced in [Ignition](./ignition))*

#### kubelet
The primary agent that runs on every node in the cluster. It receives Pod specifications from the API server, ensures containers are running via the container runtime, executes health probes, and restarts failed processes. *(Introduced in [Ignition](./ignition))*

#### kube-proxy
A network daemon running on each node that configures host packet filtering rules (`iptables` or `IPVS`) to implement virtual Service routing. *(Introduced in [Ignition](./ignition))*

#### Kustomize
A template-free declarative configuration tool built into `kubectl` (`kubectl apply -k`). Composes shared `base` manifests with environment overlays via strategic merge patches, JSON 6902 patches, `images`/`replicas` transformers, and content-hashed `configMapGenerator`/`secretGenerator` names that automatically trigger Pod rollouts on config edits. *(Introduced in [Stage 5](./stage-5))*

---

### L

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

---

### N

#### Namespace
A virtual cluster mechanism used to organize, group, and isolate resources, quotas, and access control policies within a single physical cluster. *(Introduced in [Stage 1](./stage-1))*

#### `ndots:5`
The default Kubernetes `/etc/resolv.conf` setting (`options ndots:5`) that causes Pod DNS resolvers to append every `search` domain (`<ns>.svc.cluster.local`, `svc.cluster.local`, `cluster.local`) before querying external hostnames with fewer than five dots—multiplying DNS lookups unless external FQDNs end with a trailing dot or override `dnsConfig`. *(Introduced in [Stage 2](./stage-2))*

#### NetworkPolicy
An API specification that acts as an in-cluster firewall, controlling ingress and egress network traffic between Pods based on label selectors and CIDRs. Requires a policy-enforcing CNI such as Calico. *(Planned in [Stage 8](./stage-8); deferred from Stage 2 because kindnet does not enforce policies)*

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

---

### P

#### PersistentVolume (PV) & PersistentVolumeClaim (PVC)
- **PVC**: An application's claim/request for persistent storage.
- **PV**: A piece of storage in the cluster provisioned statically by an admin or dynamically by a StorageClass. *(Introduced in [Stage 3](./stage-3))*

#### Pod
The atomic scheduling unit in Kubernetes consisting of one or more co-located containers sharing a network namespace, IP, and storage volumes. *(Introduced in [Ignition](./ignition))*

#### PodDisruptionBudget (PDB)
A policy that limits the number of replicas of a workload that can be simultaneously unavailable during voluntary disruptions (e.g. node drains or cluster upgrades). *(Introduced in [Stage 4](./stage-4))*

#### `preStop` Hook
A lifecycle command executed by the kubelet inside a container before sending
the `SIGTERM` termination signal. Apollo11 uses a short delay to give endpoint
and proxy updates time to propagate; it reduces rather than guarantees the
elimination of traffic races. *(Introduced in [Stage 4](./stage-4))*

#### PriorityClass
A cluster-scoped object that defines numerical scheduling priorities. High-priority pods can preempt (evict) lower-priority pods when a node runs out of resources. *(Introduced in [Stage 4](./stage-4))*

#### Prometheus (TSDB, Summary vs. Histogram, Relabeling)
A pull-based time-series monitoring engine storing `(metric_name, labels)` series in a local WAL + block **TSDB**. Scrapes Counters, Gauges, **Histograms** (cumulative `le` buckets that sum cleanly across replicas for server-side `histogram_quantile()`), and **Summaries** (client-side quantiles that cannot be aggregated across Pods), applying two-stage **relabeling** (`relabel_configs` pre-scrape, `metric_relabel_configs` post-scrape). *(Introduced in [Stage 6](./stage-6))*

---

### R

#### Readiness Probe
A health check probe run periodically by the kubelet. If it fails, Kubernetes **removes the Pod from Service endpoints**, stopping traffic without killing the process. *(Introduced in [Launchpad](./launchpad) conceptually, Kubernetes in [Stage 4](./stage-4))*

#### Redis (Eviction Policies, RDB vs. AOF)
An in-memory key-value store backing Apollo's async notification queue and `search` cache-aside (`300s` TTL). Persists state via **RDB** (periodic snapshots) and **AOF** (append-only command log, `--appendfsync everysec` in Stage 3); under `maxmemory`, eviction policies (`allkeys-lru` vs. `volatile-lru` vs. `noeviction`) determine whether un-TTLed queue keys can be evicted. *(Persistence in [Stage 3](./stage-3), cache-aside in [Stage 7](./stage-7))*

#### ReferenceGrant
A Gateway API security resource in a target namespace that explicitly authorizes routes from another namespace to bind to its Services. *(Introduced in [Stage 2](./stage-2))*

#### ReplicaSet
A controller that maintains a stable number of identical running Pods matching a label selector at all times. *(Introduced in [Stage 1](./stage-1))*

#### Rolling Update
A Deployment strategy that incrementally replaces old Pod instances with new
Pod instances, subject to `maxSurge`, `maxUnavailable`, readiness, and available
capacity. It can reduce disruption but is not an unconditional no-downtime
guarantee. *(Introduced in [Stage 1](./stage-1))*

---

### S

#### Secret
A Kubernetes API object designed to store sensitive data (passwords, tokens, keys). Base64-encoded by default. *(Introduced in [Stage 1](./stage-1))*

#### Service
An abstract API object that defines a logical set of Pods and a policy by which to access them (via a stable virtual IP and DNS name). *(Introduced in [Stage 1](./stage-1))*

#### ServiceAccount
An identity attached to a Pod providing authentication credentials for interacting with the Kubernetes API server. Token automount can be disabled for least-privilege security. *(Introduced in [Stage 1](./stage-1))*

#### ServiceMonitor
A Custom Resource Definition (CRD) installed by the Prometheus Operator that declaratively specifies how groups of Kubernetes Services should be discovered and scraped by Prometheus. *(Introduced in [Stage 6](./stage-6))*

#### Startup Probe
A probe that checks whether an application has finished its initial boot process. Suspends liveness and readiness checks until it passes. *(Introduced in [Stage 4](./stage-4))*

#### StatefulSet
A controller designed for stateful applications (databases, clustered stores) requiring stable unique network identities (`app-0`), ordered deployments, and persistent dedicated storage. *(Introduced in [Stage 3](./stage-3))*

#### StorageClass
A Kubernetes object describing the provisioner, parameters, and volume binding mode (`WaitForFirstConsumer`) used to dynamically create PersistentVolumes. *(Introduced in [Stage 3](./stage-3))*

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

#### Vertical Pod Autoscaler (VPA)
A controller split into `recommender`, `updater`, and `admission-controller` that analyzes Pod CPU/memory history and recommends or applies updated requests/limits (`updateMode: Off` vs. `Auto`/`Recreate`/`Initial`). Apollo runs `search-vpa` in **`Off` mode** outside dev so advisory recommendations never fight `search-hpa`'s CPU scaling loop. *(Introduced in [Stage 7](./stage-7))*

#### VolumeClaimTemplate
A template embedded in a StatefulSet manifest that automatically generates a unique, persistent PVC for each ordinal replica. *(Introduced in [Stage 3](./stage-3))*

---

### W

#### W3C `traceparent`
The standard distributed-tracing HTTP header (`00-<trace-id>-<parent-span-id>-<flags>`) propagated across service calls (`booking` → `identity`, `flight`, `notification`) so downstream spans attach to one end-to-end trace waterfall and honor the root head-sampling decision (`-01`). *(Introduced in [Stage 6](./stage-6))*
