---
name: eco-routes-evm-release
description: Prepare, dry-run, publish, inspect, or reproduce eco/eco-routes EVM releases, their versions, deploy tags, addresses and release assets. Use whenever an eco-routes EVM release is involved, when `release/instances.json` or `release/salts.json` changes, or when someone asks why an address moved. Deployment is a separate workflow that is not yet in the repository.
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
- Pushing a tag.
- Deleting a tag or a draft release.
- Changing a repository setting.

A dry run publishes nothing, but it is still a workflow dispatch in the `release` environment, which holds the deployer key. Dispatch one only when the user asked for it. A request to prepare, inspect or explain authorizes read-only work only.

An authorization covers the named repository, branch and version. Do not ask again when it already covers the exact action. Do not extend it to another action.

Use the `Release` workflow. Do not build a parallel manual pipeline.

## Before anything

1. Confirm the checkout is `eco/eco-routes`: `git remote get-url origin`.
2. Record the branch and the full commit: `git rev-parse HEAD`. A release runs on `main` or on `releases/<major>.<minor>.x`.
3. Read `RELEASE.md` at that commit.
4. Fetch tags: `git fetch --tags origin`. List `git tag --list 'v*' 'deploy/v*'`.
5. Read the commits since the last `v` tag. semantic-release computes the version from them: `fix:` gives a patch, `feat:` a minor, `BREAKING CHANGE` a major. Do not choose the version by hand.

Each release has two tags:

| Tag                 | Points at                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `v<version>`        | The released commit, with the placeholder version `0.0.0` in every contract                  |
| `deploy/v<version>` | A child of the released commit that holds the stamped contracts and `release/addresses.json` |

`main` is never changed by a release.

## Dry run

The workflow is started by a person. `dry_run` defaults to ticked. Its first job, `deployer`, is in the `release` environment: a reviewer approves it in every run, including a dry run, and only that job can read the deployer key. Runs share the concurrency group `release` and do not cancel each other.

After authorization for this exact dispatch, set `WORKFLOW_REF` to the reviewed release branch:

```bash
gh workflow run release.yml --repo eco/eco-routes --ref "$WORKFLOW_REF" -f dry_run=true
```

A dry run computes the version, builds every asset and builds the deploy commit. It pushes no tag, creates no release and creates no branch. It skips attestation. Its version and addresses are exactly what a real run from the same commit publishes. Its summary ends with the commit SHA that a real run needs as `commit`.

If the summary says `No release: no releasable commits since the last tag`, report that. Do not manufacture a version bump.

## Read the run summary and the dry-run artifact

The run summary has one heading `v<version>`, a line naming the previous release, and one row per instance:

| Column           | Meaning                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| Instance         | The name in `release/instances.json`. A chain with its own address has its own row, `<Instance> on chain <id>`.    |
| Contract version | What `version()` returns. This is the release in which that contract's code last changed, not always this release. |
| Address          | The address on every chain. It starts with `0xEC0`.                                                                |
| Change           | `new`, `unchanged`, or `moved (<cause>)`                                                                           |

A dry run ends the summary with `Dry run: nothing was published.`

The assets are attached to the run as `release-v<version>-dry-run`. Download them into a fresh directory:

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
| Asset hashes                               | `SHA256SUMS`: `(cd "$EVIDENCE_DIR/dry-run" && shasum -a 256 -c SHA256SUMS)`                                                     |

Changed bytes always give a new address. The summary shows `moved (its code changed)` for that case. A contract whose change was reverted also counts as changed: it gets this release's version, so its bytes differ from the earlier ones. An instance whose bytes did not change moves only for a listed exception:

| Rule         | Cause                                           | Example                                                          |
| ------------ | ----------------------------------------------- | ---------------------------------------------------------------- |
| E1           | An instance it refers to moved                  | The Portal changed, so every prover moves                        |
| E2           | A release argument changed                      | An aggregator's members changed                                  |
| E3           | Its salt was raised                             | A deployed prover needs another Solana program id                |
| `derivation` | The deployer, the factory or the prefix changed | `DEPLOYER_PRIVATE_KEY` in the `release` environment was replaced |

Each exception names the `instance`, the `chain` when it applies to one chain, the `rule` and the `cause`. Use these entries to explain why an address moved. Do not guess a cause that the file does not list.

Report every moved address and its cause to the user before publishing. A moved address is intended only when the user confirms it.

## Publish

Publish only after these hold:

- The dry run came from the same commit of the same branch. Set `REVIEWED_SHA` to the full SHA its summary shows.
- The user reviewed the version, the addresses and every move.
- The user authorized publication of that version from that branch in this conversation.

```bash
gh workflow run release.yml --repo eco/eco-routes --ref "$WORKFLOW_REF" -f dry_run=false -f commit="$REVIEWED_SHA"
```

The run stops in preflight, before it pushes anything, when the branch is no longer at `commit`. Do a new dry run then; do not pass the new SHA without a review.

A real run does these steps in order:

| Step       | What happens                                                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployer   | A job of its own derives the deployer's address from `DEPLOYER_PRIVATE_KEY`. It runs no code of this repository                                                   |
| Version    | semantic-release computes the next version                                                                                                                        |
| Preflight  | Checks the Foundry version, that the branch is at `commit`, that the last release is `v2.12.0` or later, and that `v<version>` does not exist outside this branch |
| Build      | `yarn release:build` stamps the contracts, fixes every address and writes every asset into `dist/`                                                                |
| Deploy tag | Pushes `deploy/v<version>`                                                                                                                                        |
| Attest     | Each asset gets a GitHub build attestation                                                                                                                        |
| Draft      | semantic-release tags `v<version>` and creates a draft release with the assets                                                                                    |
| Publish    | Compares the draft's assets byte for byte with `dist/`, then publishes the release                                                                                |
| Branch     | Creates `releases/<major>.<minor>.x` at the release, or moves it up to the release. Warns and leaves a branch with commits of its own                             |

Record the run URL and its commit. Do not publish by hand beside a running workflow. Workflow success alone is not proof of the release. Do the checks below.

## After publishing

Set `VERSION` to the published version without `v`. Use a fresh `EVIDENCE_DIR`.

| Check                                          | Command                                                                                                                                                       | Expected                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Both tags exist                                | `git ls-remote origin "refs/tags/v${VERSION}" "refs/tags/deploy/v${VERSION}"`                                                                                 | Two lines                             |
| Deploy tag is a child of the released commit   | `git rev-parse "deploy/v${VERSION}^" "v${VERSION}^{commit}"`                                                                                                  | Two equal hashes                      |
| Release is published                           | `gh release view "v${VERSION}" --repo eco/eco-routes --json tagName,isDraft,url,assets`                                                                       | `isDraft` is `false`                  |
| Assets match their hashes                      | `gh release download "v${VERSION}" --repo eco/eco-routes --dir "$EVIDENCE_DIR/released"`, then `(cd "$EVIDENCE_DIR/released" && shasum -a 256 -c SHA256SUMS)` | Every file `OK`                       |
| Manifest names the released commit             | `jq -r .source.commit "$EVIDENCE_DIR/released/release-manifest.json"`                                                                                         | The hash of `v${VERSION}^{commit}`    |
| Assets equal the reviewed dry run              | `diff -r "$EVIDENCE_DIR/dry-run" "$EVIDENCE_DIR/released"`                                                                                                    | No output                             |
| Each asset is attested by the release workflow | `gh attestation verify <asset> --repo eco/eco-routes --signer-workflow eco/eco-routes/.github/workflows/release.yml`                                          | Verification succeeds for every asset |
| Maintenance branch exists                      | `git ls-remote origin "refs/heads/releases/${VERSION%.*}.x"`                                                                                                  | One line                              |

The published asset set is in the table "What gets published" of `RELEASE.md`. Only the contracts named in `release/instances.json` are published.

Report each check separately with its result. See [release-evidence.md](references/release-evidence.md) for what each check proves.

Deployment is a separate workflow. It is not yet in the repository. Publication does not authorize deployment. `@eco-foundation/routes-ts` is published to npm by hand from the release assets; that is not part of a release.

## Reproduce

`reproduce.yml` (`Reproduce release`) takes one input, `tag`, in the form `v2.13.0`. It has read-only permissions. It builds the release again from the released commit. It requires every published asset, and the source at `deploy/v<version>`, to be byte for byte what the build produces.

Dispatch it only when the user asked for it:

```bash
gh workflow run reproduce.yml --repo eco/eco-routes -f tag="v${VERSION}"
```

A successful run ends its summary with `Every asset of v<version> and the source at deploy/v<version> were reproduced.`

The local commands are in `RELEASE.md` under "Reproducing a release". The local build stamps the working tree. `RELEASE.md` gives the command that undoes it. Run a local build only when the user asked for it and the working tree holds no other work.

## Change release parameters and salts

Both files are read at release time. A change to either takes effect in the next release. The field reference is in `RELEASE.md` under "Changing what a release contains".

Rules:

- Every constructor parameter is in exactly one of `args` and `deployArgs`.
- In an argument, `@Name` is the address of another instance, `@self` is the instance's own address, and `$name` is a value only a deployment knows.
- `{ "$withoutOwnChain": [...] }` is a list from which a deployment drops the entry whose `chainId` is the chain it deploys to.
- A number above 2^53, such as a CCIP chain selector, is written as a string. The build refuses it as a JSON number, which would be rounded.
- An argument is part of the address as written: `"200000"` and `200000` are two different arguments.
- `deployArgs` are not part of the address.
- The deployer is in neither file. The workflow derives its address from the `DEPLOYER_PRIVATE_KEY` secret of the `release` environment. Replacing that key moves every address.
- `release/salts.json` lists every instance in `release/instances.json` with its number, including those at 0. It lists no other instance.
- Raising a number gives that instance a new address on every chain in the next release.
- A number is never lowered. The build fails on a lower number.

Which contracts may differ on one chain:

| Contract                                           | Per-chain entry under `chains`                                                                                                                                     | To fix it on one chain                                                      |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `AggregatorProver`, `IntentChainer`, `LocalProver` | Allowed: a number in `release/salts.json`, or arguments in `release/instances.json`. Their entry in `release/salts.json` must have `"chains": {}` even when empty. | Add the per-chain entry. `addresses.json` then lists that chain separately. |
| Every other contract                               | Refused by the build                                                                                                                                               | Raise its salt. It moves on every chain.                                    |

No instance may refer with `@Name` to an instance of the three per-chain contracts. A per-chain argument may replace only a parameter that is already in `args`.

The build also checks contract rules in `scripts/release/rules.ts` before it compiles. They cover what a constructor would revert on, because a published release cannot be corrected. Examples: whitelist size and duplicates, aggregator members, duplicate or zero entries in a domain table, the pair caps of `CCTPProver`, the log size and Solana chain ids of `PolymerProver`. A failure lists every problem under `Invalid release configuration:`.

A pull request that touches `contracts/`, `release/`, `scripts/release/`, `foundry.toml`, `remappings.txt`, `yarn.lock`, `package.json` or `release.yml` runs the `Address impact` workflow. Its summary shows what a release from that pull request would move, compared with the latest release its base descends from and built with that release's deployer. Before the first release it builds the release and only says that every instance is new. Its versions are placeholders: a changed contract shows `0.0.0`, and a moved address is not the one the release will fix. Read that summary before you approve a parameter or salt change.

Edit these files only when the user asked for the change. State which addresses the change moves and through which rule. An edit reaches a release only through a merged pull request.

## Failure recovery

First find what state the failed run left. Check the tags, the releases and the branch with the read-only commands in "After publishing".

| Failed                                                     | State left                    | What to do                                                                                                                                                                   |
| ---------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the deploy tag is pushed                            | Nothing                       | Run again                                                                                                                                                                    |
| After the deploy tag, before `v<version>` exists           | `deploy/v<version>`           | Run again from the same commit. The run requires the existing tag to hold the same source on the same parent                                                                 |
| After `v<version>` exists, before the release is published | Both tags and a draft release | The version is used up. Delete the draft. The next release takes the next version and continues from `deploy/v<version>`. Its summary compares with that unpublished version |
| Updating the maintenance branch                            | A published release           | Create `releases/<major>.<minor>.x` from the tag by hand, or merge the tag into it                                                                                           |

A run never overwrites a tag or a release. If a deploy tag was pushed and the branch has moved since, the computed version is the same but the tag's parent is not. An administrator removes that deploy tag.

A release from `releases/<major>.<minor>.x` works only after `main` has released a later line; semantic-release refuses it before that. Until then, release the patch from `main`.

Every recovery write needs its own authorization: a new dispatch with `dry_run` unticked, deleting a draft, pushing a branch, removing a tag. Propose the action from the table and wait.

Errors that stop a run before it publishes anything:

| Message                                                                        | Meaning                                                                                 |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `A release needs v2.12.0 or later reachable from this branch`                  | The version was computed from the legacy tags. Do not release from this branch state.   |
| `Tag v<version> already exists and is not part of this branch's history`       | The version is taken elsewhere.                                                         |
| `deploy/v<last> does not exist, but other deploy tags do`                      | The previous release has no deploy tag. Continuing would move every address.            |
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
