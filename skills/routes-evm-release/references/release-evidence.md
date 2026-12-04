# Release evidence and mixed releases

## Sources

Re-read these at the intended release ref before you act:

| File                                                    | What it decides                                                                                      |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `RELEASE.md`                                            | The release contract: steps, versions, address rules, assets, recovery                               |
| `.github/workflows/release.yml`                         | Dry-run default, pins, preflight, deploy-tag guard, attestation, draft check, maintenance branch     |
| `.releaserc.json`, `scripts/release/plan.mjs`           | Release branches, conventional-commit versioning and notes generation                                |
| `.github/workflows/reproduce.yml`                       | Tag validation, rebuild, byte-for-byte comparison                                                    |
| `.github/workflows/address-impact.yml`                  | What a pull request would move                                                                       |
| `scripts/release/build.ts`                              | Compiler pins, stamping, asset set, `release-manifest.json`, `SHA256SUMS`, the self-check of `dist/` |
| `scripts/release/derive.ts`                             | Address derivation, per-contract versions, `exceptions`                                              |
| `scripts/release/config.ts`, `scripts/release/rules.ts` | What `release/instances.json` and `release/salts.json` must satisfy                                  |
| `scripts/release/versions.ts`                           | The placeholder version and the version literal                                                      |

## Evidence to collect for a release

Set `VERSION` to the version without `v`. Set `WORKFLOW_REF` to the short branch name from the reviewed publishing run, not from the downloaded assets. Use a fresh `EVIDENCE_DIR`. Every command below only reads.

### Source and tags

| Command                                                                       | What it proves                                                                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `git rev-parse "v${VERSION}^{commit}"`                                        | The released commit                                                                                                |
| `git rev-parse "deploy/v${VERSION}"`                                          | The commit that holds the stamped source                                                                           |
| `git rev-parse "deploy/v${VERSION}^"`                                         | The deploy commit's parent. It must equal the released commit                                                      |
| `git diff --stat "v${VERSION}^{commit}" "deploy/v${VERSION}"`                 | What the deploy commit changed. Expect only version literals under `contracts/` and `release/addresses.json`       |
| `git ls-remote origin "refs/tags/v${VERSION}" "refs/tags/deploy/v${VERSION}"` | Both tags exist on the remote, not only locally                                                                    |
| `git ls-remote origin "refs/heads/releases/${PREVIOUS_VERSION%.*}.x"`         | If `main` advanced from a prior pipeline release, that line has a branch. Set `PREVIOUS_VERSION` from the manifest |

### Release and assets

| Command                                                                                                          | What it proves                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `gh release view "v${VERSION}" --repo eco/eco-routes --json tagName,isDraft,url,assets`                          | The release exists and is published, not a draft. It lists the asset names                                          |
| `gh release download "v${VERSION}" --repo eco/eco-routes --dir "$EVIDENCE_DIR/released"`                         | Gives a local copy for the checks below. A local copy is not publication                                            |
| `(cd "$EVIDENCE_DIR/released" && shasum -a 256 -c SHA256SUMS)`                                                   | Every asset listed in `SHA256SUMS` has the listed hash                                                              |
| `ls "$EVIDENCE_DIR/released"` compared with the names in `SHA256SUMS`                                            | No asset is missing and none is extra. `SHA256SUMS` lists every asset except itself                                 |
| `jq -r '.assets' "$EVIDENCE_DIR/released/release-manifest.json"`                                                 | The manifest's own hash of every asset except itself and `SHA256SUMS`                                               |
| `jq -r '.source' "$EVIDENCE_DIR/released/release-manifest.json"`                                                 | The repository, the released commit and the deploy tag the assets claim. Compare `.commit` with the released commit |
| `jq '.toolchain, .compiler' "$EVIDENCE_DIR/released/release-manifest.json"`                                      | The solc version, the Foundry version, the hash of `yarn.lock` and the compiler settings that built the bytes       |
| `git show "deploy/v${VERSION}:release/addresses.json" \| diff - "$EVIDENCE_DIR/released/addresses.json"`         | The addresses in the deploy tag are the published addresses                                                         |
| `diff -r "$EVIDENCE_DIR/dry-run/dist" "$EVIDENCE_DIR/released"`                                                  | The published assets match the reviewed dry run                                                                     |
| `(cd "$EVIDENCE_DIR/dry-run" && shasum -a 256 dist/SHA256SUMS stamped.patch \| shasum -a 256 \| cut -d ' ' -f1)` | Recomputes the reviewed digest; compare it with the dry-run summary                                                 |

### Versions and addresses

| Command                                                                                                   | What it proves                                                                           |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `jq '.contracts \| map_values(.codeVersion)' "$EVIDENCE_DIR/released/release-manifest.json"`              | Each contract's version. A contract whose bytes did not change keeps its earlier version |
| `jq '.chains' "$EVIDENCE_DIR/released/service-addresses.json"`                                            | Frozen membership and addresses by chain; not proof of deployment                        |
| `jq '.production \| map_values(.address)' "$EVIDENCE_DIR/released/addresses.json"`                        | Each instance's default address, whether listed for deployment or not                    |
| `jq '.production \| map_values(.chains \| map_values(.address))' "$EVIDENCE_DIR/released/addresses.json"` | The chains on which an instance has its own address                                      |
| `jq '.exceptions' "$EVIDENCE_DIR/released/addresses.json"`                                                | Every instance that moved without a code change, with its rule and cause                 |
| `jq '.previousVersion' "$EVIDENCE_DIR/released/addresses.json"`                                           | The release the moves are measured against                                               |

### Provenance

| Command                                                                                                                                                                      | What it proves                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `gh attestation verify <asset> --repo eco/eco-routes --signer-workflow eco/eco-routes/.github/workflows/release.yml --source-ref "refs/heads/$WORKFLOW_REF"`, for each asset | The asset was attested by the `Release` workflow on the reviewed branch                                                           |
| A successful `Reproduce release` run for `v${VERSION}`                                                                                                                       | Every published asset, and the source at `deploy/v${VERSION}`, are byte for byte what the build produces from the released commit |

### Report

Report these, each with its command result:

- Branch, released commit, deploy commit and its parent.
- Version and previous version.
- Run links, and whether each run was a dry run.
- The authorization each dispatch had.
- Asset list and `SHA256SUMS` result.
- Per-contract versions.
- Addresses, every move, and the rule and cause of each move.
- Attestation result per asset.
- Reproduction result, if a reproduction ran.
- Maintenance branch.
- Every check that failed or did not run.

Mark evidence you did not collect yourself as inherited.

## Mixed releases

### What it is

A mixed release deliberately combines assets of an earlier published release with newly built ones.

A normal release builds every asset from one commit in one run. A mixed release does not.

### What does not support it

- `release.yml` has no support for it.
- `scripts/release` has no support for it. `yarn release:build` builds every contract in `release/instances.json` from the working tree.
- The workflow does not attest a mixed release.
- The future deploy workflow will refuse unattested releases. Deployment of a mixed release is therefore manual too.
- `Reproduce release` rebuilds every asset from one commit and requires byte-for-byte equality. It does not validate a mixed release.

A normal release already keeps what did not change: a contract with unchanged bytes keeps its version and its address. Check whether a normal release gives the wanted result before you consider a mixed release.

### Authorization

Each mixed release needs Sammy's written authorization. The authorization must name:

- The new version.
- The earlier release and each asset taken from it.
- Each asset that is newly built, and its source commit.
- Each write: tags, the release, asset uploads.

Invoking this skill is not that authorization. An authorization for one mixed release does not cover another. A failed normal run does not authorize a mixed release.

### Manual steps

The sources define no procedure. The steps below state what the sources let you check. Every step marked "design case by case" has no command in the sources; design it for the case, have it reviewed, and get it authorized before you run it.

1. Record the new source commit and the approved version. Record the earlier release: its version, its released commit and its `deploy/v<version>` commit.
2. Download the earlier release into a fresh directory with `gh release download`. Check it with `shasum -a 256 -c SHA256SUMS`. Verify each asset's attestation with `gh attestation verify`. Record each inherited asset's name and hash.
3. Record the exact partition: which contracts are inherited and which are newly built. For each inherited contract, the per-contract assets are `<Contract>.artifact.json`, `<Contract>.abi.json` and `<Contract>.standard-json-input.json`.
4. Record why the combination is correct. The address of an instance depends on the addresses of the instances it refers to. A prover is bound to the Portal. A bridge prover whitelists its own address. State the effect on every instance of the partition.
5. Build the new assets. How to build only part of a release is not in the sources: design case by case. Record the compiler and Foundry versions that built them. The pinned values are in `release.yml` and `scripts/release/build.ts`.
6. Keep every inherited asset byte for byte. Compare each one with its hash in the earlier release's `SHA256SUMS`.
7. Assemble `addresses.json`. In a normal release it follows from `instances.json`, `salts.json`, the artifacts and the manifest's `contracts` entries; the build fails when it does not. How to keep that true for a mixed set is not in the sources: design case by case. Do not hand-edit an address.
8. Assemble `release-manifest.json`. Its `assets` field holds the SHA-256 hash of every asset except itself and `SHA256SUMS`. Its `source`, `toolchain` and `contracts` fields describe one commit and one build. How to record two origins in it is not in the sources: design case by case.
9. Write `SHA256SUMS` last. It holds one line per asset except itself: the SHA-256 hash, two spaces, the file name, sorted by file name.
10. Check the assembled directory: every file is listed in `SHA256SUMS` and in the manifest with its hash, and nothing else is there.
11. Decide the stamped source for `deploy/v<version>`. A normal deploy tag is a child of the released commit and holds the stamped contracts and `release/addresses.json`. What a mixed release tags is not in the sources: design case by case.
12. Make sure no `Release` run is in progress or starts during the assembly. Runs use the concurrency group `release`.
13. Publish only through the reviewed and authorized recipe. Never overwrite a tag or a published asset. A tag ruleset can forbid tag updates and deletions. GitHub releases remain mutable.
14. Record a provenance table: each asset, its hash, and whether it is inherited (from which release) or newly built (from which commit).

If a reviewed recipe for a "design case by case" step does not exist, deliver the evidence and name the missing step. Do not publish.

### After a mixed release

- State in the report that the release is mixed and is not attested by the workflow.
- Do not run `Reproduce release` to validate it, and do not treat its failure as a defect of the inherited assets.
- Hand off the provenance table with the release. Deployment of a mixed release is manual and needs its own authorization.
