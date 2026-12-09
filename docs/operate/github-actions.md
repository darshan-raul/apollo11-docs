---
title: "Operate GitHub Actions CI"
description: "Read Apollo11's CI workflow line by line, run it in your own fork, read a failed run, fix a GHCR permission failure, publish and inspect your own images, and change the workflow safely."
---

# Operate GitHub Actions CI

*Stage 5 · Payload Integration · operating guide*

This page is the hands-on companion to [CI and image delivery](../learn/delivery/ci-and-image-delivery.md). It uses the real workflow, `.github/workflows/main.yml`, and the local equivalent, `test/ci.sh`.

**You will be able to:**

- Read a workflow file: triggers, jobs, `needs`, matrices, conditions, permissions and secrets.
- Run Apollo's pipeline in your fork and follow it from the `gh` CLI.
- Read a failed run, find the failing step and fix it.
- Publish images to your own GHCR namespace and inspect the tags.
- Change the workflow and see the effect.

:::caution[Unverified]
These tasks have not been run in a fork as written here. Job names, conditions and tags were checked against `main.yml`. Expected outputs describe what the workflow implies; GitHub's UI and `gh` output formats change over time.
:::

## Before you start

- A GitHub account, `git`, and the `gh` CLI logged in (`gh auth login`, `gh auth status`).
- Local tools for `test/ci.sh`: Helm 4, kubectl, Go, shellcheck, Python with PyYAML (see [setup](../labs/setup.md)).

## Task 1: Read the workflow

Open `.github/workflows/main.yml` and match each piece to this table.

| Workflow piece | In Apollo's file | What it does |
|---|---|---|
| `on:` | `push` to `main` and `v*` tags, `pull_request` to `main`, `workflow_dispatch` | Which events start a run. `workflow_dispatch` adds a "Run workflow" button |
| `env:` | `REGISTRY: ghcr.io`, `IMAGE_PREFIX: darshan-raul/apollo11` | Values every job can read as `${{ env.X }}` |
| `jobs.<id>.runs-on` | `ubuntu-latest` | A fresh GitHub-hosted VM per job; nothing carries over unless you pass it on |
| `needs:` | `build` needs `lint`, `publish` needs `build` | Order. If `lint` fails, no image is built |
| `strategy.matrix` | `stage: [5, 6, 7]` × six services | One job per combination: 18 build jobs and 18 publish jobs. `fail-fast: false` lets the others finish |
| `uses:` | `actions/checkout@v4`, `docker/build-push-action@v6`, `aquasecurity/trivy-action@<commit>` | Reusable actions. Trivy is pinned to a commit because tags can be moved |
| `with:` | `exit-code: '1'`, `severity: 'CRITICAL,HIGH'` | Inputs to an action |
| `if:` | `github.event_name == 'push' && (main or v* tag)` | Steps and the `publish` job run only for pushes to `main` or tags, never for PRs |
| step `id` + `outputs` | `id: vite` writes to `$GITHUB_OUTPUT`; read as `steps.vite.outputs.vite_id` | Passes values between steps in one job |
| artifacts | `upload-artifact` in `build`, `download-artifact` in `publish` | Moves the scanned image tarball to the next job, so publish pushes the exact scanned bytes |
| `permissions:` | `publish`: `contents: read`, `packages: write` | What the automatic `GITHUB_TOKEN` may do |
| `secrets.GITHUB_TOKEN` | `docker/login-action` password | A short-lived token GitHub creates per run. It can write packages only under the repository owner's namespace |
| tags | `docker/metadata-action`: `type=sha,prefix=sha-`, `latest` on the default branch, `type=ref,event=tag` | Produces `sha-<7-char commit>`, `latest`, and `v1.2.3` on tag pushes |

Run the same validation locally before any push:

```bash
bash test/ci.sh      # prints the tool versions, then runs generated.py --check, lint, renders, validate.sh, go test, shellcheck
```

## Task 2: Run the pipeline in your fork, and fix the first failure

```bash
gh repo fork darshan-raul/Apollo11 --clone=false
git remote add fork https://github.com/<you>/Apollo11.git
```

On GitHub, open your fork's **Actions** tab and enable workflows; forks start with them disabled.

To keep runs short, limit both matrices to Stage 5. In `main.yml`, change `stage: [5, 6, 7]` to `stage: [5]` in the `build` job **and** in the `publish` job. Then push to your fork's `main`:

```bash
git switch -c ci-lab
git commit -am "ci: build stage 5 only in my fork"
git push fork ci-lab:main
gh run list -R <you>/Apollo11 --workflow=main.yml --limit 3
gh run watch -R <you>/Apollo11 <run-id>
```

Expected: `Helm + Kustomize validate` passes, the six `Build stage5 …` jobs pass, and the six `Publish stage5 …` jobs **fail**.

```bash
gh run view -R <you>/Apollo11 <run-id> --log-failed | grep -iE 'denied|403|unauthorized' | head
# ... denied: permission_denied ... (or 403 Forbidden) pushing ghcr.io/darshan-raul/apollo11/stage5/...
```

`IMAGE_PREFIX` still says `darshan-raul/apollo11`. Your fork's `GITHUB_TOKEN` may write packages only under **your** namespace. Fix it, keeping the path lowercase (GHCR rejects upper-case paths):

```bash
sed -i 's|IMAGE_PREFIX: darshan-raul/apollo11|IMAGE_PREFIX: <you-lowercase>/apollo11|' .github/workflows/main.yml
git commit -am "ci: publish to my GHCR namespace" && git push fork ci-lab:main
gh run watch -R <you>/Apollo11 $(gh run list -R <you>/Apollo11 --workflow=main.yml --limit 1 --json databaseId -q '.[0].databaseId')
```

Expected: all jobs green.

## Task 3: Inspect what was published

```bash
SHA=$(git rev-parse --short=7 HEAD)
docker buildx imagetools inspect ghcr.io/<you-lowercase>/apollo11/stage5/booking:sha-$SHA
docker buildx imagetools inspect ghcr.io/<you-lowercase>/apollo11/stage5/booking:latest   # same digest
```

- Both tags point at one digest. The image is single-platform (the build loads it into the runner's Docker for scanning, then pushes), so you see one manifest, not a multi-arch index.
- On GitHub, open **your profile → Packages → apollo11/stage5/booking** and check its visibility. If it is private, anonymous pulls fail (`docker logout ghcr.io && docker pull …` gives `unauthorized`), and so would a kind node. The Stage 5 chart has an `imagePullSecrets` value, but no template uses it yet, so for kind either make the package public or keep using the locally built `apollo11/*` images.

Cut a release tag and see the extra tag appear:

```bash
git tag v0.1.0-lab && git push fork v0.1.0-lab
# after the run: ghcr.io/<you-lowercase>/apollo11/stage5/booking:v0.1.0-lab exists
```

## Task 4: Break the lint job and read it

Edit a chart template without regenerating the Kustomize base: add a label line under `apollo11.labels` in `stages/stage5/helm/apollo11/templates/_helpers.tpl` (for example `apollo.airlines/lab: "true"`).

```bash
bash test/ci.sh 2>&1 | tail -3
# stages/stage5/overlays/base/generated.yaml is stale; run python3 test/generated.py
git commit -am "chart: add lab label" && git push fork ci-lab:main
gh run view -R <you>/Apollo11 <run-id> --log-failed | tail -5     # same message in the lint job
```

The `build` and `publish` jobs show as skipped, because they `need` `lint`. Fix and push:

```bash
helm version --short                     # must be v4.x
python3 test/generated.py
git diff --stat                          # generated.yaml changed
git commit -am "regenerate kustomize base" && git push fork ci-lab:main
```

| Failed job / step | Read | Usual fix |
|---|---|---|
| `lint` → `Validate all maintained charts…` | `--log-failed`: the first `Error:` or `is stale` | Fix the chart/overlay; run `python3 test/generated.py` with Helm 4 |
| `build` → `Scan image with Trivy` | The table of CVEs, `Total: N (HIGH: …, CRITICAL: …)` | Bump the base image or dependency; check locally with `trivy image --severity CRITICAL,HIGH --ignore-unfixed` |
| `publish` → `Log in to GHCR` / `Publish…` | `denied`, `403` | `IMAGE_PREFIX` owner, `permissions: packages: write`, package access settings |
| Whole run missing | Actions disabled in the fork, or the push did not match `on:` | Enable Actions; push to `main` or a `v*` tag, or use **Run workflow** |
| `publish` jobs skipped | The event was a PR or a non-main branch | Expected: only `main` and tags publish |

## Task 5: Change the workflow

**Your task:** make a new push to `main` cancel a still-running run for the same branch, so two quick pushes do not both build.

Acceptance: push twice within a minute. `gh run list -R <you>/Apollo11 --limit 2` shows the first run as `cancelled`.

<details>
<summary>One working answer</summary>

At the top level of `main.yml`, beside `env:`:

```yaml
concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true
```
</details>

## Clean up

- Reset your fork's `main` if you want it to match upstream: `git push fork origin/main:main --force`.
- Delete lab packages and tags from your GitHub profile and with `git push fork :v0.1.0-lab`.

## Check yourself

<details>
<summary>Why do PR runs never push images?</summary>

The save, upload and `publish` steps are guarded by `if: github.event_name == 'push' && (main or v* tag)`.
</details>

<details>
<summary>Why does publish download a tarball instead of rebuilding?</summary>

So the bytes pushed to GHCR are exactly the bytes Trivy scanned in `build`.
</details>

<details>
<summary>Your fork's publish job fails with <code>denied</code>. What is the first thing to check?</summary>

`IMAGE_PREFIX`: the token can only write under your own lowercase namespace.
</details>

<details>
<summary>CI pushed new bytes to <code>:latest</code>. Does Argo CD roll out dev?</summary>

No. The Application still says `image.tag=latest`, so nothing in Git or the Application spec changed. Promote by changing the tag (for example to `sha-<commit>`).
</details>
