---
name: eco-routes-evm-release
description: Prepare, dry-run, publish, inspect, or reproduce eco/eco-routes EVM releases, their versions, deploy tags, addresses and release assets. Use whenever an eco-routes EVM release is involved, when `release/instances.json` or `release/salts.json` changes, or when someone asks why an address moved. Deploying a published release is the routes-evm-deploy skill.
---

# Routes EVM release

Work from an `eco/eco-routes` checkout. Read `RELEASE.md`, `.releaserc.json`, `.github/workflows/release.yml`, `.github/workflows/reproduce.yml`, `.github/workflows/address-impact.yml` and `scripts/release/` before acting. The files at the selected source ref are the authority, not this skill's snapshot.

A release fixes three things for every contract it contains: its bytecode, its version, and its address on every chain. A release deploys nothing.

## Choose the path

| Situation                                                    | Path                                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Release from `main` or a `releases/<major>.<minor>.x` branch | Follow the sections below.                                                                                             |
| A run failed, or tags, a draft or a branch are left over     | Use [Failure recovery](#failure-recovery). Diagnose before any new dispatch.                                           |
| Combine assets of an earlier release with newly built ones   | This is a mixed release. Read [release-evidence.md](references/release-evidence.md). The workflow does not support it. |
| Anything else the sources do not describe                    | Collect the evidence. Report the unsupported step. Stop before any write.                                              |

## Authority and scope

Invoking this skill grants no authority. Each of these actions needs explicit human authorization in the current conversation:

- Dispatching `release.yml` with `dry_run` unticked.
- Re-running a failed publishing job.
- Pushing a tag.
- Deleting a tag or a draft release.
- Changing a repository setting.

A dry run has read-only repository permissions. Its Solana peer check uses the existing `ALCHEMY_API_KEY`, not the deployer key. Dispatch one only when the user asked for it. A request to prepare, inspect or explain authorizes read-only work only.

An authorization covers the named repository, branch and version. Do not ask again when it already covers the exact action. Do not extend it to another action.

Use the `Release` workflow. Do not build a parallel manual pipeline.

## Before anything

1. Confirm the checkout is `eco/eco-routes`: `git remote get-url origin`.
2. Record the branch and full commit (`git rev-parse HEAD`). Use `main` for a new minor or major line. For a patch, use `releases/<major>.<minor>.x` if it exists, otherwise use `main` only for its current tagged line. See [the release requirements](../../RELEASE.md#patching-an-earlier-line).
3. Read `RELEASE.md` at that commit.
4. Fetch tags: `git fetch --tags origin`. List `git tag --list 'v*' 'deploy/v*'`.
5. Read the commits since the last `v` tag. semantic-release computes the version from them: `fix:` gives a patch, `feat:` a minor, `BREAKING CHANGE` a major. Do not choose the version by hand.
6. Confirm all required inputs for `release/topology.json`. Keep Zero in the topology. If its `33002` row is missing from `release/layerzero-policy.json`, confirm EndpointV2, both libraries, executor, three required DVNs, source confirmations and message cap with Carlos Febres. Verify the reverse entries too: the other hosts use Zero's source confirmations to receive from Zero. Never substitute vendor defaults for the approved policy.
7. Run the authorized Release dry run. Verify the exact candidate addresses, runtime hashes and topology against the baseline before publishing. A green PR Address Impact check may report that the address comparison is unavailable while Zero policy is pending. It is not a Release dry run; both Release modes reject missing or invalid required inputs.

Each release has two tags:

| Tag                 | Points at                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `v<version>`        | The released commit, with the placeholder version `0.0.0` in every contract                  |
| `deploy/v<version>` | A child of the released commit that holds the stamped contracts and `release/addresses.json` |

`main` is never changed by a release.

## Dry run

`dry_run` defaults to ticked. Only the publish job has write or attestation permissions, and it waits for `release` environment approval. Neither job needs the deployer key.

The approved job rechecks finalized Solana peers against the reviewed candidate through Alchemy before remote writes. A retry of an already-published release compares tags and assets without calling RPC or writing remote state. Address Impact and Reproduce release use neither RPC nor the Alchemy secret.

The approved job also rechecks occupied EVM addresses without a prior pin
commitment. If it cannot prove the address is empty or that the published
runtime matches, it stops before writing any ref.

After authorization for this exact dispatch, set `WORKFLOW_REF` to the reviewed short branch name (`main` or `releases/<major>.<minor>.x`):

```bash
gh workflow run release.yml --repo eco/eco-routes --ref "$WORKFLOW_REF" -f dry_run=true
```

A dry run computes the version, builds every asset and prepares the stamped source patch. It pushes no tag, creates no release or branch, and skips attestation. Its summary gives the commit SHA and a digest of the asset checksums and stamped patch.

If the summary says `No release: no releasable commits since the last tag`, report that. Do not manufacture a version bump.

## Read the run summary and the dry-run artifact

The run summary has one heading `v<version>`, a line naming the previous release, and one row per instance:

| Column           | Meaning                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| Instance         | The name in `release/instances.json`. A chain with its own address has its own row, `<Instance> on chain <id>`.    |
| Contract version | What `version()` returns. This is the release in which that contract's code last changed, not always this release. |
| Address          | The address on every chain. It starts with `0xEC0`.                                                                |
| Change           | `new`, `unchanged`, or `moved (<cause>)`                                                                           |

The summary ends with the commit SHA and release candidate digest.

The candidate is attached as `release-v<version>-dry-run`. It holds the published assets under `dist/`, the stamped source patch and the generated notes. Download it into a fresh directory:

```bash
gh run download "$RUN_ID" --repo eco/eco-routes --name "release-v${VERSION}-dry-run" --dir "$EVIDENCE_DIR/dry-run"
```

Check these in the artifact:

| Check                                      | Where                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Version and previous version               | `release-manifest.json` `.version`, `.previousVersion`                                                                          |
| Released commit equals the reviewed commit | `release-manifest.json` `.source.commit`                                                                                        |
| Per-contract version                       | `release-manifest.json` `.contracts.<Contract>.codeVersion`; `addresses.json` `.production.<Instance>.codeVersion`              |
| Every address and its inputs               | `addresses.json` `.production.<Instance>`: `address`, `kind`, `salt`, `saltNumber`, `chainSaltNumber`, `dependencies`, `chains` |
| Why an unchanged contract moved            | `addresses.json` `.exceptions`                                                                                                  |
| Asset hashes                               | `dist/SHA256SUMS`: `(cd "$EVIDENCE_DIR/dry-run/dist" && shasum -a 256 -c SHA256SUMS)`                                           |

Changed bytes always give a new address. The summary shows `moved (its code changed)` for that case. A contract whose change was reverted also counts as changed: it gets this release's version, so its bytes differ from the earlier ones. An instance whose bytes did not change moves only for a listed exception:

| Rule         | Cause                                           | Example                                               |
| ------------ | ----------------------------------------------- | ----------------------------------------------------- |
| E1           | An instance it refers to moved                  | The Portal changed, so every prover moves             |
| E2           | A release argument changed                      | A bridge constructor pin or aggregator member changed |
| E3           | Its salt was raised                             | An intentional redeploy with identical inputs         |
| `derivation` | The deployer, the factory or the prefix changed | The repository variable `DEPLOYER_ADDRESS` changed    |

Each exception names the `instance`, the `chain` when it applies to one chain, the `rule` and the `cause`. Use these entries to explain why an address moved. Do not guess a cause that the file does not list.

Report every moved address and its cause to the user before publishing. A moved address is intended only when the user confirms it.

## Publish

Publish only after these hold:

- The dry run came from the same commit of the same branch. Set `REVIEWED_SHA` from its summary. Recompute and compare `REVIEWED_DIGEST` from the downloaded artifact as described in [Release evidence](references/release-evidence.md#release-and-assets).
- The user confirmed the deployer matches the intended wallet and reviewed the version, addresses and every move.
- The user authorized publication of that version from that branch in this conversation.

```bash
gh workflow run release.yml --repo eco/eco-routes --ref "$WORKFLOW_REF" \
  -f dry_run=false -f commit="$REVIEWED_SHA" -f digest="$REVIEWED_DIGEST"
```

The build checks the remote branch before computing a version and checks patch ownership before building. After approval, the publish job verifies the digest and rechecks the branch and patch owner before pushing tags. Do a new dry run if the candidate or owning branch changes. A retry with matching source and stamped deploy tags can finish the original release.

A real run does these steps in order:

| Step       | What happens                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| Preflight  | Checks the remote SHA before versioning, then checks the compiler and prior release                                    |
| Version    | Locked semantic-release computes the next version and release notes without remote write access                        |
| Build      | `yarn release:build` uses public `DEPLOYER_ADDRESS` to fix addresses, stamp contracts and write `dist/`                |
| Approval   | A reviewer approves the `release` publish job; it checks the digest and the remote SHA                                 |
| Freeze     | Before tagging a new `main` line, creates the superseded line's missing branch at its highest published stable version |
| Deploy tag | Pushes `deploy/v<version>`                                                                                             |
| Attest     | Each asset gets a GitHub build attestation                                                                             |
| Draft      | The publish job verifies or creates `v<version>` and uploads any missing draft assets                                  |
| Publish    | Compares every uploaded asset with `dist/`. Publishes the draft or leaves a matching published release unchanged       |

Record the run URL and its commit. Do not publish by hand beside a running workflow. Workflow success alone is not proof of the release. Do the checks below.

## After publishing

Set `VERSION` to the published version without `v`. Use a fresh `EVIDENCE_DIR`.
For a `main` release that advances the line, set `PREVIOUS_VERSION` from the manifest's non-null `.previousVersion`.

| Check                                                                      | Command                                                                                                                                                       | Expected                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Both tags exist                                                            | `git ls-remote origin "refs/tags/v${VERSION}" "refs/tags/deploy/v${VERSION}"`                                                                                 | Two lines                                           |
| Deploy tag is a child of the released commit                               | `git rev-parse "deploy/v${VERSION}^" "v${VERSION}^{commit}"`                                                                                                  | Two equal hashes                                    |
| Release is published                                                       | `gh release view "v${VERSION}" --repo eco/eco-routes --json tagName,isDraft,url,assets`                                                                       | `isDraft` is `false`                                |
| Assets match their hashes                                                  | `gh release download "v${VERSION}" --repo eco/eco-routes --dir "$EVIDENCE_DIR/released"`, then `(cd "$EVIDENCE_DIR/released" && shasum -a 256 -c SHA256SUMS)` | Every file `OK`                                     |
| Manifest names the released commit                                         | `jq -r .source.commit "$EVIDENCE_DIR/released/release-manifest.json"`                                                                                         | The hash of `v${VERSION}^{commit}`                  |
| Assets equal the reviewed dry run                                          | `diff -r "$EVIDENCE_DIR/dry-run/dist" "$EVIDENCE_DIR/released"`                                                                                               | No output                                           |
| Each asset is attested on the reviewed release branch                      | `gh attestation verify <asset> --repo eco/eco-routes --signer-workflow eco/eco-routes/.github/workflows/release.yml --source-ref "refs/heads/$WORKFLOW_REF"`  | Verification succeeds for every asset               |
| Superseded pipeline line has a branch (only when `main` advances the line) | `git ls-remote origin "refs/heads/releases/${PREVIOUS_VERSION%.*}.x"`                                                                                         | One exact ref. An existing branch is left untouched |

The published asset set is in the table "What gets published" of `RELEASE.md`. Only the contracts named in `release/instances.json` are published.

Report each check separately with its result. See [release-evidence.md](references/release-evidence.md) for what each check proves.

Deployment is the separate `Deploy` workflow; hand off to the [routes-evm-deploy](../routes-evm-deploy/SKILL.md) skill. Publication does not authorize deployment. `@eco-foundation/routes-ts` is published to npm by hand from the release assets; that is not part of a release.

## Reproduce

`reproduce.yml` (`Reproduce release`) takes one input, `tag`, in the form `v2.13.0`. It has read-only permissions. It builds the release again from the released commit. It requires every published asset, and the source at `deploy/v<version>`, to be byte for byte what the build produces.

Dispatch it only when the user asked for it:

```bash
gh workflow run reproduce.yml --repo eco/eco-routes -f tag="v${VERSION}"
```

A successful run ends its summary with `Every asset of v<version> and the source at deploy/v<version> were reproduced.`

For byte-for-byte reproduction, use the commands in [Reproducing a release](../../RELEASE.md#reproducing-a-release) only when asked and only in a disposable detached checkout. The build stamps that checkout.

## Change release parameters, salts, or topology

The next release picks up changes to the source files in `release/`. Before editing, follow the applicable [recipe](../../RELEASE.md#changing-what-a-release-contains): add a supported prover and its aggregator membership, add a chain, retire an instance, or bump `svmVersion`.

Rules:

- Every constructor parameter is in exactly one of `args` and `deployArgs`.
- In an argument, `@Name` is another instance's address, `@self` is this instance's address, and `$name` is a named input. Hosted constructor inputs resolve at release time.
- `svmVersion` pins the SVM release supplying `@svm:<program>` peers. The build downloads and hashes `program-ids.json` and publishes `resolved-instances.json`. Neither deploy nor verify accepts Solana peer overrides.
- `3.4.0` is a preview-only placeholder. Before the first release, publish an SVM release with fresh IDs for affected provers, leave them uninitialized, then update the pin. Finalized mainnet peer accounts must be absent or match the candidate exactly. A version bump that reuses incompatible IDs fails too.
- An SVM deploy must verify the selected EVM/Tron release's `svm.version` and `svm.programIdsSha256` before using its released EVM/Tron addresses. This reverse check belongs to the separate SVM deploy change, not the SVM release.
- `{ "$withoutOwnChain": [...] }` is a list from which a deployment drops the entry whose `chainId` is the chain it deploys to.
- A number above 2^53, such as a CCIP chain selector, is written as a string. The build refuses it as a JSON number, which would be rounded.
- An argument is part of the address as written: `"200000"` and `200000` are two different arguments.
- Every hosted `deployArgs` value must be supplied by the release. The canonical per-instance map of per-chain constructor pins is part of the shared EVM salt identity; changing a pin or adding a pinned host moves that instance and its dependents. Do not mix in operational settings or observed on-chain state.
- `release/protocol-pins.json` fixes the external bridge addresses and native aliases. `release/layerzero-policy.json` fixes the born-locked EndpointV2 and path policy: libraries, executor, three required DVNs, confirmations and message caps. Missing policy for any released path blocks the build. The prover is its own delegate at construction; there is no later configuration step.
- The pin ledger rejects changing a committed input at an unchanged address and retains retired targets. Tron native CREATE2 commits the complete constructor tuple. Keep an explicit salt raise for an intentional redeploy with identical inputs, not for ordinary source-controlled pin changes.
- The workflow uses the public repository variable `DEPLOYER_ADDRESS`. Changing it moves every address. Only deployment uses the private key, and its signer must match the manifest.
- `release/salts.json` lists every instance in `release/instances.json` with its number, including those at 0. It lists no other instance.
- Raising a number gives that instance a new address on every chain in the next release.
- `release/topology.json` fixes membership by chain. The release publishes `service-addresses.json` for services and deployment. Use it as intended topology, not as evidence of live code.
- Raising a prover's salt moves the prover, its reciprocal peer if it has one, and any aggregators that use either address. Unrelated instances do not move.
- Tron uses the pinned TVM CREATE2 factory and release-fixed constructor arguments. `@peer:Name` records a reciprocal TVM peer; a salt raise on either side moves the pair. Do not send Tron through EVM CreateX or pass a different native constructor argument.
- A number is never lowered. The build fails on a lower number.

Which contracts may differ on one chain:

| Contract                                           | Per-chain entry under `chains`                                                                                                                                     | To fix it on one chain                                                      |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `AggregatorProver`, `IntentChainer`, `LocalProver` | Allowed: a number in `release/salts.json`, or arguments in `release/instances.json`. Their entry in `release/salts.json` must have `"chains": {}` even when empty. | Add the per-chain entry. `addresses.json` then lists that chain separately. |
| Every other contract                               | Refused by the build                                                                                                                                               | Raise its salt. It moves on every chain.                                    |

No instance may refer with `@Name` to an instance of the three per-chain contracts. A per-chain argument may replace only a parameter that is already in `args`.

The build also checks contract rules in `scripts/release/rules.ts` before it compiles. They cover what a constructor would revert on, because a published release cannot be corrected. Examples: whitelist size and duplicates, aggregator members, duplicate or zero entries in a domain table, the pair caps of `CCTPProver`, the log size and Solana chain ids of `PolymerProver`. A failure lists every problem under `Invalid release configuration:`.

A pull request that touches the release inputs or tooling runs `Address impact`. It compares against the latest release reachable from the checkout when there is a deploy baseline. If the required Zero policy is the only missing input, it checks topology and reports that the exact comparison is unavailable. Preview versions and moved addresses are not release assets.

For a local review, follow [Preview Address Impact locally](../../RELEASE.md#preview-address-impact-locally). Pass the previous deploy tag's ledger and deployer when a baseline exists. Run only in a disposable detached checkout: the entrypoint may stamp scratch files. The preview grants no release or deployment authority.

Edit these files only when the user asked for the change. State which addresses the change moves and through which rule. An edit reaches a release only through a merged pull request.

## Failure recovery

Check the tags, release and branch with the read-only commands in "After publishing".
Use **Re-run failed jobs** on the original run to reuse the reviewed candidate.
The workflow checks existing tags and assets, fills missing draft assets, and
does not rewrite a matching published release or change its Latest status.
A resumed draft cannot replace a newer stable release as Latest.
It never overwrites a conflicting tag or asset. Stop on a conflict or if the
candidate artifact has expired. Do not dispatch a fresh release to resume an
existing version.

For orphaned tags, expired artifacts, or `starter` draft assets, follow [When a run fails](../../RELEASE.md#when-a-run-fails).

A maintenance release needs a previous pipeline release on its line. Follow [Patching an earlier line](../../RELEASE.md#patching-an-earlier-line) for branch creation and tag ancestry. Never cut a branch while Release is active. A missing published baseline or failed freeze blocks promotion before it writes release tags. The legacy EVM `v2.12.0` cutover reports a skip instead. If a promotion fails after freezing, leave the branch in place and retry the promotion.

Older-line patches leave GitHub's **Latest** release unchanged. A patch on
`main`'s current tagged line can still become Latest.

Get explicit authorization before retrying publication or changing any release, tag or branch by hand.

Errors that stop a run before it publishes anything:

| Message                                                                        | Meaning                                                                                 |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `A release needs v2.12.0 or later reachable from this branch`                  | The version was computed from the legacy tags. Do not release from this branch state.   |
| `Tag v<version> already exists and is not part of this branch's history`       | The version is taken elsewhere.                                                         |
| `deploy/v<last> does not exist, but other deploy tags do`                      | The previous release has no deploy tag. Continuing would move every address.            |
| `Maintenance releases need the pipeline baseline deploy/v<last>`               | The maintenance branch cannot release without the prior addresses on its line.          |
| `version() is <x>, not the placeholder 0.0.0`                                  | The source is stamped. A release is built from unstamped source.                        |
| `was compiled with solc ...`                                                   | The compiler or its settings differ from the pinned ones.                               |
| `needs a linked library`                                                       | The address derivation does not cover linked libraries.                                 |
| `its salt is lower than in v<previous>`                                        | A salt was lowered. Restore it.                                                         |
| `nothing about it changed, but it compiles to other bytes than in v<previous>` | The build is not the one that built the previous release. Investigate before any retry. |

## What this skill never does

- Dispatch `release.yml` with `dry_run` unticked without authorization for that version and branch.
- Push, move or delete a `v*` or `deploy/*` tag on its own decision.
- Delete a draft or a release, or replace a published asset, on its own decision.
- Change repository settings, the `release` environment, the tag ruleset or immutable releases.
- Read, print, copy or replace `DEPLOYER_PRIVATE_KEY`, or ask for it. A local build takes the public address from a release's `release-manifest.json`.
- Choose a version by hand, add a synthetic tag, or edit a version literal in a contract.
- Lower a salt, or add a per-chain entry for a contract that must have one address everywhere.
- Commit the stamped contracts or `release/addresses.json` to `main`.
- Assemble or publish a mixed release without Sammy's written authorization.
- Deploy. Deployment is not part of a release and has no workflow in the repository yet.
- Treat `scripts/Deploy.s.sol` as a way to reach a release's addresses. What it deploys does not land at them.

## Handoff

Return the branch, the released commit, both tag hashes, the version and previous version, the run links and the authorization each dispatch had, the per-contract versions, the addresses with every move and its cause, the asset hashes, the attestation results, the maintenance branch, and every unresolved difference.
