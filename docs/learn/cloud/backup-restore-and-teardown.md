---
title: Backup, restore, and teardown
description: "RPO/RTO, ordered restore, and complete teardown across Kubernetes and provider resources."
---

# Backup, restore, and teardown

:::note[Conceptual chapter · Stage 9 planned]
Stage 9 (*Lunar Orbit*) is **planned** in [`ROADMAP.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/ROADMAP.md), including a required **Velero backup and restore** exercise and an **ownership-scoped teardown and residue audit**. The teardown scripts referenced below (`stages/eks/scripts/down.sh` and `ebs-sweep.sh`) are structurally reviewed prototypes from `stages/eks/` (see the [EKS boundary](../../eks)) and have not yet been verified in a live AWS account.
:::

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Match each Apollo Airlines failure boundary (Pod, Volume, Logical data, AZ, Cluster) to the exact protection mechanism that actually survives it, framed by **RPO** and **RTO**.
- Explain why synchronous replication does **not** protect against accidental `DROP TABLE` or bad migrations, and why crash-consistent EBS snapshots differ from application-consistent PostgreSQL backups.
- Inspect Stage 3's local in-cluster `CronJob/pg-backup` and schema contracts (`kubectl explain` / `--dry-run=client`) to see why off-cluster Velero backups are required in Stage 9.
- Design and execute an **ordered, isolated restore** and an **ordered, ownership-scoped cloud teardown** that prevents NLB/security-group deadlocks and leaves zero billable residue.
:::

## Why green backup jobs and naive terraform destroy both fail

Two operational failures silently destroy production teams and cloud budgets:

1. **Unverified backups:** A nightly snapshot cronjob exits `0` for eight months. On the day a faulty migration corrupts the `bookings` table in `booking-db`, the team discovers the snapshots were taken without pausing writes, the KMS key policy blocks cross-AZ restore, or the restored schema is incompatible with the currently deployed `booking` image.
2. **Incomplete cloud teardown:** An engineer runs `kubectl delete ns apollo-airlines-apps` or `terraform destroy` out of order. The AWS Load Balancer Controller still holds an NLB ENI inside the cluster security group, causing `terraform destroy` to hang for 20 minutes and fail mid-way—leaving behind an active NLB, a NAT Gateway, an unattached Elastic IP, and four `available` EBS volumes that bill quietly for months.

Both failures stem from the same mistake: **treating the existence of a job or the exit of one CLI command as proof of the outcome**.

## Classifying failure boundaries, RPO/RTO, and snapshot consistency

Before choosing a backup tool, classify the failure boundary you must survive and set two measurable targets:

- **RPO (Recovery Point Objective):** The maximum age of data you can afford to lose (e.g., *15 minutes* of passenger bookings).
- **RTO (Recovery Time Objective):** The maximum wall-clock time from incident declaration until `POST /api/bookings` works again (e.g., *30 minutes*).

### Matching failure events to protection mechanisms

| Failure Event | Boundary Crossed | What Survives It | What Fails to Protect You |
|---|---|---|---|
| `booking` container crashes or node reboots | Pod / Node | ReplicaSet + PDB + multi-AZ spread | Single-replica Deployment |
| EBS volume deleted or corrupted | Volume | EBS Snapshot / Velero CSI backup / `pg_dump` | StatefulSet controller (recreates empty PVC or hangs on missing PV) |
| Accidental `DELETE FROM bookings` (missing `WHERE`) | Logical data | Point-in-Time Recovery (WAL archiving) or logical dump (`pg_dump`) | **Streaming replication** (replicates the `DELETE` to standbys in milliseconds) |
| Entire `us-east-1a` Availability Zone lost | Availability Zone | Multi-AZ replicated DB (e.g., CloudNativePG / RDS Multi-AZ) or snapshot restored in `us-east-1b` | Single-AZ EBS volume (`WaitForFirstConsumer` cannot move an existing volume) |
| Cluster deleted or control plane unrecoverable | Cluster | Off-cluster Velero backup (manifests + snapshots in S3) + GitOps/IaC repo | In-cluster etcd or local PV snapshots stored only inside the cluster |

### What each recovery or teardown mechanism does NOT do

| Mechanism | What It Does | What It Does NOT Do |
|---|---|---|
| PostgreSQL streaming replication | Provides high-availability failover to a standby replica | Does **not** undo `DROP TABLE` or unfiltered `DELETE` statements |
| Stage 3 `CronJob/pg-backup` (`pg-backups` PVC) | Writes compressed `pg_dump` `.sql.gz` files inside `apollo-airlines-apps` | Does **not** survive cluster deletion or single-AZ volume loss |
| EBS CSI `VolumeSnapshot` | Captures crash-consistent per-volume point-in-time block state | Does **not** guarantee cross-database transaction consistency across `identity-db`, `flight-db`, and `booking-db` |
| `velero backup describe` (`Phase: Completed`) | Confirms Kubernetes objects and volume snapshots were written | Does **not** prove restored application compatibility or RTO compliance |
| `terraform destroy` alone | Destroys Terraform-managed AWS resources | Does **not** avoid `DependencyViolation` if LBC-managed NLBs/ENIs remain, and does **not** delete `Retain` PVs or orphaned EBS volumes |

### Crash-consistent vs. application-consistent backups

An **EBS VolumeSnapshot** (or Velero CSI snapshot) freezes the block device at a single instant. For PostgreSQL (`identity-db`, `flight-db`, `booking-db`), that snapshot is **crash-consistent**: when Postgres boots from the restored disk, it replays its Write-Ahead Log (WAL) just as after a sudden power loss. While Postgres handles crash recovery well for a single volume, a block snapshot alone cannot guarantee cross-database consistency (for example, `flight-db` seat count matching `booking-db` reservation count at the exact same millisecond) and does not validate logical corruption inside pages.

For **application-consistent** logical recovery, run `pg_dump` / `pg_basebackup` + continuous WAL archiving (or use a Postgres operator such as CloudNativePG in Stage 10) alongside Velero for Kubernetes manifests (`Deployments`, `HTTPRoutes`, `ConfigMaps`, `Secrets`).

## Ordered restore workflow

A restore is never "click restore and hope." Restoring Apollo Airlines requires reconstructing dependencies in order into an **isolated target** (a separate namespace or fresh cluster) so a flawed restore never overwrites forensic evidence or live traffic:

<TimelineViz
  title="Disaster Recovery Game-Day Restore Drill (Steps 1–8)"
  subtitle="Never trust unverified backups: rehearse restoring into an isolated cluster, verify database invariants, test real bookings, and measure actual RTO/RPO."
  stages={[
    {
      id: "dr-1",
      time: "Steps 1–2",
      title: "Select Known-Good Snapshot & Provision Isolated Target",
      badge: "Clean sandbox",
      tone: "control",
      description: "Identify the known-good backup + timestamp, then stand up a clean isolated target namespace or DR cluster before touching production.",
      metrics: [
        {label: "Drill Progress", value: "25% (Target ready)", percent: 25, tone: "control"},
      ],
    },
    {
      id: "dr-2",
      time: "Steps 3–4",
      title: "Restore Secrets, ConfigMaps, StorageClass & Database PVs / Dumps",
      badge: "booking-db restored",
      tone: "data",
      description: "Restore cluster credentials and StorageClass prerequisites first, then replay database PVs or logical dumps (booking-db).",
      metrics: [
        {label: "Drill Progress", value: "50% (State loaded)", percent: 50, tone: "data"},
      ],
    },
    {
      id: "dr-3",
      time: "Steps 5–6",
      title: "Verify Schema/Row Counts in psql -> Boot Matching App Version",
      badge: "Integrity verified",
      tone: "warn",
      description: "Inspect Postgres schema & table row counts with psql before starting application Deployments pinned to the matching schema version.",
      metrics: [
        {label: "Drill Progress", value: "75% (Apps online)", percent: 75, tone: "warn"},
      ],
    },
    {
      id: "dr-4",
      time: "Steps 7–8",
      title: "End-to-End Smoke Check (GET + POST /api/bookings) & Record RTO/RPO",
      badge: "Drill signed off",
      tone: "workload",
      description: "Verify live read + write API paths succeed cleanly, then record actual elapsed RTO, recovered RPO data loss window, and runbook gaps.",
      metrics: [
        {label: "Drill Progress", value: "100% (Verified)", percent: 100, tone: "workload"},
      ],
    },
  ]}
/>

### Inspecting Stage 3's local backup bridge on `kind-apollo11`

Before adopting off-cluster cloud backups, inspect the Kubernetes backup and snapshot contracts on your local `kind-apollo11` cluster. In **Stage 3 only** (`stages/stage3/k8s/jobs/pg-backup-cronjob.yaml` — not carried into Stages 4–7), Apollo11 defines `CronJob/pg-backup` and a `1Gi` `ReadWriteOnce` `PersistentVolumeClaim/pg-backups` in `apollo-airlines-apps` that runs `pg_dump` + `gzip` for `identity-db`, `flight-db`, and `booking-db` onto `/backups`:

```bash
# 1. Inspect snapshot/cronjob resources and PVC restore/reclaim fields
kubectl --context kind-apollo11 api-resources | grep -iE 'snapshot|cronjob'
kubectl --context kind-apollo11 explain storageclass.reclaimPolicy
kubectl --context kind-apollo11 explain pvc.spec.dataSource

# 2. On a Stage 3 cluster, inspect CronJob/pg-backup and test manual Job scaffolding without mutating state
kubectl --context kind-apollo11 get cronjob pg-backup -n apollo-airlines-apps
kubectl --context kind-apollo11 get pvc pg-backups -n apollo-airlines-apps
kubectl --context kind-apollo11 create job --from=cronjob/pg-backup pg-backup-manual -n apollo-airlines-apps --dry-run=client -o yaml
```

Because Stage 3's `CronJob/pg-backup` writes to an in-cluster PVC (`pg-backups`), deleting the namespace or losing the cluster destroys both the databases and their backups—which is why Stage 9 plans off-cluster **Velero** backups to object storage plus CSI snapshots.

### Illustrative Velero backup and restore commands (Stage 9 planned)

```bash
# Illustrative example — Stage 9 planned Velero workflow (not yet runnable in Apollo11)
# 1. Trigger an on-demand backup of the application namespace including CSI volume snapshots
velero backup create apollo-pre-upgrade \
  --include-namespaces apollo-airlines-apps \
  --snapshot-volumes=true \
  --wait

# 2. Verify backup phase and snapshot completion
velero backup describe apollo-pre-upgrade --details
```

```text
Name:         apollo-pre-upgrade
Namespace:    velero
Phase:        Completed
Errors:       0
Warnings:     0
Namespaces:
  Included:  apollo-airlines-apps
CSI Volume Snapshots:
  pg-data-booking-db-0:  Completed (snap-0a1b2c3d4e5f67890)
  pg-data-flight-db-0:   Completed (snap-0b2c3d4e5f6789012)
  pg-data-identity-db-0: Completed (snap-0c3d4e5f678901234)
```

```bash
# 3. Restore into an isolated verification namespace to prove recoverability safely
velero restore create apollo-restore-drill \
  --from-backup apollo-pre-upgrade \
  --namespace-mappings apollo-airlines-apps:apollo-restore-verify \
  --wait
```

Only after querying the restored `bookings` table **and** executing a live API check against the restored `booking` Service do you have evidence that the backup meets its RPO and RTO.

## Why terraform destroy deadlocks on controller-created cloud resources

On `kind`, `kind delete cluster` destroys everything in 5 seconds. On AWS, Kubernetes controllers create **external cloud resources** (NLBs, target groups, security groups, EBS volumes, ENIs) that Terraform did not directly create and that Kubernetes namespace deletion may not finish cleaning up before Terraform tries to delete the VPC.

If you run `terraform destroy` while the Envoy Gateway NLB still exists, AWS refuses to delete the cluster security group and subnets (`DependencyViolation`), leaving the cluster half-destroyed.

<LayerStack
  title="Ordered Cloud Teardown: Preventing Orphaned NLBs, ENIs, and EBS Volumes"
  subtitle="Delete Kubernetes workloads and Gateways first so controllers clean up load balancers before Terraform destroys the underlying VPC."
  direction="top-down"
  layers={[
    {
      id: "td-1",
      name: "1–2. Delete App Namespaces & Envoy Gateway Stack",
      badge: "Workloads -> Gateway",
      sublabel: "kubectl delete ns (apps/ui) -> HTTPRoutes -> Gateway -> EnvoyProxy",
      tone: "edge",
      detail: "Triggers Kubernetes finalizers so AWS Load Balancer Controller deregisters targets and begins deleting the AWS NLB.",
    },
    {
      id: "td-2",
      name: "3. Poll AWS ELB API Until NLB + ENIs Fully Delete",
      badge: "Wait before Terraform",
      sublabel: "Prevents VPC DependencyViolation errors",
      tone: "warn",
      detail: "Terraform destroy fails on subnets/security groups if any NLB network interface (ENI) still lingers in EC2.",
    },
    {
      id: "td-3",
      name: "4–5. terraform destroy + Optional ECR Purge (PURGE_ECR=1)",
      badge: "EKS · VPC · NAT · IAM",
      sublabel: "Removes cluster control plane, node groups, NAT gateways, and container registry",
      tone: "control",
      detail: "Tears down EKS, managed node groups, add-ons, NAT gateways, VPC, IAM roles, and optionally private ECR images.",
    },
    {
      id: "td-4",
      name: "6–7. Ownership-Scoped EBS & ENI Sweep -> Billing Audit = 0",
      badge: "Dry-run first · Verify $0 spend",
      sublabel: "Catch leaked Available EBS gp3 volumes or orphaned IPs",
      tone: "workload",
      detail: "Scans only tagged cluster resources in dry-run first, cleans stray disks/ENIs, and confirms zero ongoing cloud charges.",
    },
  ]}
/>

### Annotated prototype teardown & ownership-scoped EBS sweep

Look at how `stages/eks/scripts/down.sh` sequences deletion to avoid the NLB → Security Group deadlock:

```bash
# Prototype excerpt from stages/eks/scripts/down.sh
# (Not yet verified by a live AWS lifecycle)

# Step 2: Remove Envoy Gateway manifests via Terraform target destroy so LBC tears down the NLB
terraform apply -destroy -auto-approve -input=false \
  -target 'kubectl_manifest.httproutes' \
  -target 'kubectl_manifest.reference_grant' \
  -target 'kubectl_manifest.gateway' \
  -target 'kubectl_manifest.envoyproxy_lb_config' \
  -target 'kubectl_manifest.gatewayclass' \
  -target 'kubectl_manifest.envoy_gateway_install'

# Step 3: Poll AWS up to 60 x 5s (300s / 5 min max) until the NLB disappears before running full terraform destroy
# (Note: down.sh's log line estimates 30-60s, but the actual retry loop waits up to 300s)
for _ in $(seq 1 60); do
  state=$(aws elbv2 describe-load-balancers \
    --names "${CLUSTER_NAME}-envoy-nlb" \
    --region "$REGION" \
    --query 'LoadBalancers[0].State.Code' \
    --output text 2>/dev/null || echo "")
  [[ -z "$state" ]] && break
  sleep 5
done

# Step 4: Now safe to destroy EKS control plane, node groups, NAT Gateway, and VPC
terraform destroy -auto-approve -input=false
```

And critically, never run a region-wide `delete all available EBS volumes` command—that would wipe unrelated volumes in a shared AWS account! Notice how `stages/eks/scripts/ebs-sweep.sh` enforces **ANDed ownership tags** and **dry-run by default**:

```bash
# Prototype excerpt from stages/eks/scripts/ebs-sweep.sh
# Dry-run by default; requires BOTH cluster ownership AND Apollo PVC namespace tags
VOLS=$(aws ec2 describe-volumes --region "$REGION" \
  --filters 'Name=status,Values=available' \
    "Name=tag:kubernetes.io/cluster/${CLUSTER_NAME},Values=owned" \
    'Name=tag:kubernetes.io/created-for/pvc/namespace,Values=apollo-airlines,apollo-airlines-apps,apollo-airlines-ui' \
  --query 'Volumes[].VolumeId' --output text)
```

Before deleting any volume, `ebs-sweep.sh` re-queries the exact same ownership filters immediately prior to `aws ec2 delete-volume` so a race condition cannot delete a newly attached or foreign volume.

## Post-teardown residue audit commands

After teardown finishes, always query the cloud provider API directly—empty output on every billable resource class is your proof of `$0/mo` residue:

```bash
# 1. Check for orphaned unattached EBS volumes owned by this cluster
aws ec2 describe-volumes --region us-east-1 \
  --filters Name=status,Values=available Name=tag:kubernetes.io/cluster/apollo11-dev,Values=owned \
  --query 'Volumes[].{ID:VolumeId,SizeGB:Size,AZ:AvailabilityZone}' --output table

# 2. Check for lingering NLBs
aws elbv2 describe-load-balancers --region us-east-1 \
  --query 'LoadBalancers[?contains(LoadBalancerName, `apollo11-dev`)].{Name:LoadBalancerName,State:State.Code}' --output table

# 3. Check for active NAT Gateways and unallocated Elastic IPs
aws ec2 describe-nat-gateways --region us-east-1 \
  --filter Name=state,Values=available \
  --query 'NatGateways[].{ID:NatGatewayId,VpcId:VpcId}' --output table

aws ec2 describe-addresses --region us-east-1 \
  --query 'Addresses[?AssociationId==null].{AllocationId:AllocationId,PublicIp:PublicIp}' --output table
```

```text
# Expected result for every command above after a clean teardown:
(empty / no rows returned)
```

## Restore and teardown failure modes

| Symptom | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| `terraform destroy` hangs on `aws_security_group` or `aws_subnet` with `DependencyViolation` | NLB or VPC CNI ENIs still attached inside the VPC | `aws ec2 describe-network-interfaces --filters Name=vpc-id,Values=<vpc>` | Delete `LoadBalancer` Services / `EnvoyProxy` first, wait for LBC to delete NLB, sweep `available` ENIs, re-run `terraform destroy` |
| Restored `booking-db-0` boots, but `booking` returns `500` on queries | Schema version in restored backup lags behind the deployed `booking` image | `kubectl logs -l app=booking -n apollo-restore-verify` | Deploy the matching image tag or run forward migrations against the isolated restore |
| EBS volumes remain in `available` state after cluster deletion | `reclaimPolicy: Retain` on `StorageClass`, or cluster deleted before CSI driver processed PV deletion | `stages/eks/scripts/ebs-sweep.sh us-east-1 apollo11-dev` (dry-run) | Verify ownership tags, then re-run with `--delete` |
| Monthly bill shows unexpected ~$36/mo after cluster teardown | Orphaned NAT Gateway or unassociated Elastic IP left behind by partial destroy | `aws ec2 describe-nat-gateways` + `aws ec2 describe-addresses` | Release unassociated EIPs and delete orphaned NAT Gateways; verify in AWS Cost Explorer |

## Backup and teardown misconceptions

- **"The nightly backup CronJob exited `0`, so Apollo Airlines is recoverable."** Exit code `0` only proves the backup script finished. Recoverability is proven only by restoring into an isolated target and passing an application-level booking check within RTO.
- **"PostgreSQL streaming replication is our backup strategy."** Replication improves availability during node or AZ loss, but it propagates accidental `DROP TABLE` or bad `UPDATE` statements to replicas almost instantaneously.
- **"Deleting the EKS cluster stops all AWS billing."** Provider-side resources created out-of-band by controllers (NLBs, EBS volumes with `Retain`, EBS snapshots, unassociated EIPs, CloudWatch log groups, ECR images) can survive cluster deletion and continue billing indefinitely.

## Check your understanding

<details>
<summary>1. An engineer accidentally runs an unfiltered <code>DELETE FROM bookings;</code> on <code>booking-db</code>. Your cluster runs a Multi-AZ PostgreSQL primary with a synchronous standby replica in <code>us-east-1b</code>. Does the standby save the data? What actually recovers it?</summary>

**No.** Synchronous replication replicates the `DELETE` transaction to the standby immediately. Recovering logical data corruption requires a **point-in-time recovery (PITR)** from WAL archives or a **logical/snapshot backup** taken prior to the bad statement, restored into an isolated instance first.
</details>

<details>
<summary>2. Why does <code>stages/eks/scripts/down.sh</code> delete the Envoy Gateway stack and poll AWS until the NLB disappears <em>before</em> running <code>terraform destroy</code> on the VPC and EKS cluster?</summary>

The NLB was provisioned by the AWS Load Balancer Controller (not directly by Terraform's VPC module) and attaches ENIs referencing the cluster's subnets and security groups. If Terraform attempts to delete the VPC or security groups while the NLB still exists, AWS rejects the deletion with `DependencyViolation` and leaves the teardown half-broken.
</details>

<details>
<summary>3. Why is running <code>aws ec2 delete-volume</code> on all <code>status=available</code> EBS volumes in <code>us-east-1</code> dangerous, and how does <code>ebs-sweep.sh</code> mitigate that risk?</summary>

A region-wide sweep would destroy unrelated unattached volumes belonging to other teams, other clusters, or temporarily stopped instances in the same AWS account. `ebs-sweep.sh` defaults to **dry-run**, requires **both** `kubernetes.io/cluster/<cluster>=owned` **and** Apollo's PVC namespace tag (ANDed filters), and re-verifies ownership immediately before each `delete-volume` call.
</details>

<details>
<summary>4. Apollo Airlines commits to an RPO of 15 minutes and an RTO of 30 minutes for <code>booking-db</code>. A nightly 02:00 UTC Velero snapshot takes 12 minutes to restore. Does this meet both objectives?</summary>

It meets the **RTO** (12 minutes ≤ 30 minutes), assuming full app verification also finishes under 30 minutes. It **fails the RPO** catastrophically: an outage at 01:55 UTC would lose nearly **24 hours** of passenger bookings, not 15 minutes. Meeting a 15-minute RPO requires continuous WAL archiving (PITR) or 15-minute snapshot/backup intervals.
</details>

## Where this leads

That completes the conceptual cloud path across all four Stage 9 themes. Now bring every layer from Launchpad through Stage 7 (and the cloud boundary) together by tracing a single passenger booking end to end in the [Capstone — A Passenger's Booking](../capstone/a-booking-through-kubernetes).

## References

- [Velero Documentation: How Velero Works](https://velero.io/docs/main/how-velero-works/)
- [Kubernetes Documentation: Volume Snapshots](https://kubernetes.io/docs/concepts/storage/volume-snapshots/)
- [PostgreSQL Documentation: Continuous Archiving and Point-in-Time Recovery (PITR)](https://www.postgresql.org/docs/15/continuous-archiving.html)
- [Apollo11 EKS Prototype Boundary](../../eks)
