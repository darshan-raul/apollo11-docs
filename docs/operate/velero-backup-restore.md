---
title: "Operate: Velero backup and restore"
description: "Standalone kind lab: install Velero against in-cluster MinIO, back up a namespace with its volume data, delete it, restore it, restore into a clean namespace, and break the backup location."
---

# Operate: Velero backup and rehearsed restore

:::info[Standalone mechanism lab, not an Apollo implementation]
- This lab builds its own throwaway cluster, `apollo11-velero`, with a private kubeconfig. It never touches `kind-apollo11`.
- MinIO runs **inside** the same cluster as the S3-compatible object store. That is fine for learning the mechanism, but it is not a real backup: losing the cluster loses the backups too. Real use needs object storage outside the cluster.
- Passing this lab is **not** the Stage 9 Velero evidence ([Stage 9](../stage-9)), which must restore Apollo's data on the cloud cluster.
- Concepts: [Backup, restore and teardown](../learn/cloud/backup-restore-and-teardown).
:::

:::caution[Unverified]
Written against the pinned versions but not run live. The MinIO quick-start manifest comes from Velero's own examples at the pinned tag. It uses unpinned `minio/minio` and `minio/mc` images, so treat it as lab-only.
:::

**You will be able to:**
- install Velero with an S3-compatible backup location and file-system (Kopia) volume backup;
- back up a namespace including its PersistentVolume data, and read the backup's details;
- delete the namespace, restore it, and verify the **data**, not just the objects;
- restore into a clean namespace with `--namespace-mappings`, and explain why restoring over live objects skips them;
- break the backup location and read the failure.

**Pinned tools:**
- Docker, `kind` (`kindest/node:v1.34.0`), `kubectl`;
- Velero CLI and server **v1.16.0**;
- `velero/velero-plugin-for-aws` **v1.12.0**.

Budget about 2 GiB of free RAM and 40 minutes.

| Term | Meaning |
|---|---|
| **BackupStorageLocation (BSL)** | Where Velero writes backup tarballs and metadata (here, bucket `velero` in MinIO). |
| **File-system backup (FSB)** | Velero's node agent copies files out of a mounted Pod volume with Kopia. It is used here because kind's `local-path` volumes have no CSI snapshots. |
| **RPO / RTO** | Recovery point objective (how much data you can lose) and recovery time objective (how long a restore may take). |

## Task 1 (Build): cluster, MinIO and Velero

```bash
bash
mkdir -p ~/apollo11-labs/velero && cd ~/apollo11-labs/velero
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-velero --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s

kubectl apply -f https://raw.githubusercontent.com/vmware-tanzu/velero/v1.16.0/examples/minio/00-minio-deployment.yaml
kubectl -n velero wait --for=condition=complete job/minio-setup --timeout=180s

cat > credentials-velero <<'EOF'
[default]
aws_access_key_id = minio
aws_secret_access_key = minio123
EOF
velero version --client-only
velero install \
  --provider aws \
  --plugins velero/velero-plugin-for-aws:v1.12.0 \
  --bucket velero \
  --secret-file ./credentials-velero \
  --use-volume-snapshots=false \
  --backup-location-config region=minio,s3ForcePathStyle="true",s3Url=http://minio.velero.svc:9000 \
  --use-node-agent \
  --default-volumes-to-fs-backup \
  --wait
velero backup-location get
```

Expected output (excerpt):

```text
job.batch/minio-setup condition met
Client:
	Version: v1.16.0
Velero is installed! ⛵ Use 'kubectl logs deployment/velero -n velero' to view the status.
NAME      PROVIDER   BUCKET/PREFIX   PHASE       LAST VALIDATED   ACCESS MODE   DEFAULT
default   aws        velero          Available   5s               ReadWrite     true
```

- `--use-volume-snapshots=false` is used because kind has no snapshot-capable storage.
- `--use-node-agent` and `--default-volumes-to-fs-backup` copy volume files instead.

| If it fails | Likely cause | First check |
|---|---|---|
| `PHASE Unavailable` | The bucket was not created, or `s3Url` is wrong | `kubectl -n velero logs job/minio-setup`; `kubectl -n velero logs deploy/velero \| grep -i error` |
| The node agent is not running | `--use-node-agent` was missing | `kubectl -n velero get ds node-agent` |

## Task 2 (Build): a workload with data

File-system backup reads the volume through the Pod's mount path. A `hostPath`-type volume is not backed up, so the claim asks kind's local-path provisioner for a `local` volume instead.

```bash
kubectl create namespace booking-lab
cat > bookings.yaml <<'EOF'
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: bookings
  namespace: booking-lab
spec:
  serviceName: bookings
  replicas: 1
  selector: {matchLabels: {app: bookings}}
  template:
    metadata: {labels: {app: bookings}}
    spec:
      containers:
        - name: db
          image: busybox:1.37.0
          command: ["sh", "-c", "touch /data/bookings.txt; sleep 36000"]
          volumeMounts: [{name: data, mountPath: /data}]
  volumeClaimTemplates:
    - metadata:
        name: data
        annotations:
          volumeType: local          # local-path: create a 'local' PV, not hostPath
      spec:
        accessModes: ["ReadWriteOnce"]
        resources: {requests: {storage: 100Mi}}
EOF
kubectl apply -f bookings.yaml
kubectl -n booking-lab wait --for=condition=Ready pod/bookings-0 --timeout=120s
kubectl get pv -o custom-columns=NAME:.metadata.name,LOCAL:.spec.local.path,HOSTPATH:.spec.hostPath.path
for s in 12A 14C; do kubectl -n booking-lab exec bookings-0 -- sh -c "echo 'AA101 seat $s' >> /data/bookings.txt"; done
kubectl -n booking-lab exec bookings-0 -- cat /data/bookings.txt
```

Expected output (excerpt):

```text
NAME          LOCAL                          HOSTPATH
pvc-3f1e...   /var/local-path-provisioner/...  <none>
AA101 seat 12A
AA101 seat 14C
```

| If it fails | Likely cause | First check |
|---|---|---|
| `HOSTPATH` is set and `LOCAL` is `<none>` | Your local-path provisioner ignores the annotation | Record it. Task 3 will report the volume as skipped; the object restore still works, but the data does not |

## Task 3 (Build + Inspect): back up

```bash
velero backup create b1 --include-namespaces booking-lab --wait
velero backup describe b1 --details | sed -n '/Phase/p;/Pod Volume Backups/,/^$/p'
```

Expected output (excerpt):

```text
Backup completed with status: Completed. You may check for more information using the commands `velero backup describe b1` and `velero backup logs b1`.
Phase:  Completed
Pod Volume Backups - kopia:
  Completed:
    booking-lab/bookings-0: data
```

`Completed` proves the files were uploaded. It does **not** prove you can restore them. Only Task 4 proves that.

## Task 4 (Break → Recover): lose the namespace, restore it

```bash
kubectl delete namespace booking-lab --wait
kubectl get ns booking-lab
time velero restore create r1 --from-backup b1 --wait
kubectl -n booking-lab wait --for=condition=Ready pod/bookings-0 --timeout=180s
kubectl -n booking-lab exec bookings-0 -- cat /data/bookings.txt
```

Expected output (excerpt):

```text
Error from server (NotFound): namespaces "booking-lab" not found
Restore completed with status: Completed. ...
real	0m25s
AA101 seat 12A
AA101 seat 14C
```

- The `real` time is a first, rough **RTO** measurement for this workload.
- The **RPO** is the time since `b1` was taken. Anything written after it is gone.
- Velero restores in dependency order (namespaces, then PVCs, then Pods), and an init container (`restore-wait`) copies the volume data in before the app container starts.

## Task 5 (Inspect): restoring over live objects is a no-op

```bash
kubectl -n booking-lab exec bookings-0 -- sh -c "echo 'AA999 seat 1A (after backup)' >> /data/bookings.txt"
velero restore create r2 --from-backup b1 --wait
velero restore describe r2 | sed -n '/Warnings/,/^$/p'
kubectl -n booking-lab exec bookings-0 -- tail -1 /data/bookings.txt
```

Expected output (excerpt):

```text
Warnings:
  Namespaces:
    booking-lab:  could not restore, StatefulSet "bookings" already exists. Warning: the in-cluster version is different than the backed-up version
                  could not restore, PersistentVolumeClaim "data-bookings-0" already exists. ...
AA999 seat 1A (after backup)
```

A restore does **not** overwrite existing objects or roll back data. A "rehearsal" run into the live namespace proves nothing. Rehearse into a clean namespace:

```bash
velero restore create r3 --from-backup b1 --namespace-mappings booking-lab:booking-restored --wait
kubectl -n booking-restored wait --for=condition=Ready pod/bookings-0 --timeout=180s
kubectl -n booking-restored exec bookings-0 -- cat /data/bookings.txt
```

Expected output: the two backed-up rows, without the `AA999` row.

## Task 6 (Break → Recover): an unavailable backup location

```bash
kubectl -n velero patch backupstoragelocation default --type=merge -p '{"spec":{"objectStorage":{"bucket":"does-not-exist"}}}'
sleep 70
velero backup-location get
velero backup create b2 --include-namespaces booking-lab --wait
velero backup describe b2 | grep -E 'Phase|Validation'
```

Expected output (excerpt):

```text
default   aws   does-not-exist   Unavailable   ...
Phase:  FailedValidation
Validation errors:  backup can't be created because BackupStorageLocation default is in Unavailable status.
```

Scheduled backups fail the same way, silently, unless someone alerts on BSL phase or backup failures.

```bash
kubectl -n velero patch backupstoragelocation default --type=merge -p '{"spec":{"objectStorage":{"bucket":"velero"}}}'
sleep 70
velero backup-location get
velero backup create b3 --include-namespaces booking-lab --wait
```

Expected output: `Available`, then `Backup completed with status: Completed.`

## Explain

- Why is a `Completed` backup not evidence of recoverability?
- Why did Task 5's restore leave the post-backup row in place?
- Where should MinIO (or S3) live relative to the cluster for this to survive losing the whole cluster?
- On EKS with the EBS CSI driver, what would replace file-system backup, and what new constraint do EBS snapshots add? (Hint: they are regional, but a volume restored from one is zonal.)

## Teardown

```bash
kind delete cluster --name apollo11-velero --kubeconfig "$KUBECONFIG"
kind get clusters
rm -f credentials-velero
exit
```

## Check yourself

<details>
<summary>`velero backup describe` lists no Pod volume backups, but the restore "worked". What did you actually restore?</summary>

Only the Kubernetes objects. The PVC was re-provisioned empty. Check `velero backup describe --details` for `Pod Volume Backups`, and verify by reading data, not by Pod status.
</details>

<details>
<summary>How do you rehearse a restore without touching production?</summary>

Restore into a different namespace with `--namespace-mappings`, or into a separate cluster that points at the same BSL (read-only). Then query the restored data through the application.
</details>

**Next:** [Operate: EKS basics (cost-guarded)](./eks-basics).
