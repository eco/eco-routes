# Releasing eco-routes

A release is published by the `Release` workflow
([`.github/workflows/release.yml`](.github/workflows/release.yml)), which a
person starts. Nothing is released on a push to `main`.

A release fixes three things for every contract it contains: its bytecode, its
version, and its address on every chain. It deploys nothing.

Before the first manual release, complete [one-time setup](#one-time-setup)
and review the proposed production inputs. Wait for the deployment pipeline
to land; this workflow does not change the live deployment configuration.

## How to release

1. Open **Actions → Release → Run workflow**. Select `main` for a new release
   line, or use the branch that [owns patches for this line](#patching-an-earlier-line).
   Leave `dry_run` ticked. The build needs no approval or write permissions.
2. Confirm the deployer matches the intended wallet. Review the addresses and
   changes. The `release-v<version>-dry-run` artifact has the assets under `dist/`.
3. Run the workflow again from the same branch with `dry_run` unticked. Copy
   the summary's commit SHA into `commit` and its candidate digest into `digest`.
4. A `release` environment reviewer approves the publish job. It verifies the
   rebuilt assets and stamped source against the reviewed digest before
   pushing any tag. If the branch or candidate changed, review a new dry run.

PR titles must follow the conventional-commit format (enforced by
`.github/workflows/pr-title-check.yml`): the squash-merge commits decide the
next version (`fix:` → patch, `feat:` → minor, `BREAKING CHANGE` → major).

## What a release run does

| Step       | What happens                                                                                                                         | Dry run                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| Version    | Locked semantic-release computes the next version and release notes from the commits since the last tag                              | Same                    |
| Deployer   | The build reads the public repository variable `DEPLOYER_ADDRESS`. No release step reads the signing key                             | Same                    |
| Build      | `yarn release:build` compiles the contracts, writes each contract's version, fixes every address and writes every asset into `dist/` | Same                    |
| Freeze     | Before tagging a new `main` line, creates the superseded line's missing branch at its highest published stable version               | Skipped                 |
| Deploy tag | A commit with the stamped contracts and `release/addresses.json` is tagged `deploy/v<version>` and pushed                            | Patch built, not pushed |
| Attest     | Each asset gets a GitHub build attestation                                                                                           | Skipped                 |
| Draft      | The publish job tags `v<version>` and creates a draft GitHub release with the verified assets                                        | Skipped                 |
| Publish    | The draft's assets are compared byte for byte with `dist/`, then the release is published                                            | Skipped                 |

`main` is never changed. The stamped source reaches git only through the
`deploy/v<version>` tag, whose parent is the released commit.

## Versions

- Every released contract returns its own version from `version()`. On `main`
  it is the placeholder `0.0.0`.
- A release writes its version into the contracts whose compiled bytes changed
  since the previous release, and into new contracts. Every other contract
  gets the version it already had.
- So `version()` is the release in which that contract's code last changed,
  not the latest release.

## Addresses

Every instance has one address on every chain, starting with `0xEC0`. It is
fixed by the release, before anything is deployed.

An instance keeps its address when none of these changed:

| Input                                       | Where it comes from                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The contract's bytes                        | `contracts/`, the compiler settings in `foundry.toml`, the Solidity dependencies in `yarn.lock`. A contract's version is in its bytes, and it changes only when the rest of them does |
| Its release arguments                       | `args` in [`release/instances.json`](release/instances.json), as written: `"200000"` and `200000` are two different arguments                                                         |
| The addresses of the instances it refers to | For example the Portal that a prover is bound to                                                                                                                                      |
| Its salt                                    | [`release/salts.json`](release/salts.json)                                                                                                                                            |
| The deployer                                | Repository variable `DEPLOYER_ADDRESS`                                                                                                                                                |

Changed bytes always give a new address. Unchanged bytes keep the address
except in three cases, which the run summary and `addresses.json` list under
`exceptions`:

|     | Case                           | Example                                           |
| --- | ------------------------------ | ------------------------------------------------- |
| E1  | An instance it refers to moved | The Portal changed, so every prover moves         |
| E2  | A release argument changed     | An aggregator's members changed                   |
| E3  | Its salt was raised            | A deployed prover needs another Solana program id |

Addresses come from [CreateX](https://github.com/pcaversaccio/createx)
(`0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed`), called by the deployer:

- `create2` for an instance whose constructor input is the same on every
  chain. The address commits to the code.
- `create3` for an instance that takes a per-chain parameter or names its own
  address. CreateX does not derive this address from the code, so the release
  does: the salt commits to the contract's bytes.

The salt contains a counter. The build takes the lowest counter whose address
starts with `0xEC0`, so anyone can recompute it.

## Changing what a release contains

Both files are read at release time. A change to either takes effect in the
next release.

### `release/instances.json`

| Field                              | Meaning                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `interfaces`                       | Interfaces whose ABI is published for integrators                                                                        |
| `production.<Instance>.contract`   | `<source path>:<contract name>`                                                                                          |
| `production.<Instance>.args`       | Constructor arguments fixed by the release, by parameter name                                                            |
| `production.<Instance>.deployArgs` | Constructor parameters that a deployment supplies per chain, such as a bridge endpoint. They are not part of the address |
| `production.<Instance>.chains`     | Arguments that replace `args` entries on one chain                                                                       |

Every constructor parameter must be in exactly one of `args` and `deployArgs`.
In an argument:

| Written                         | Means                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `@Name`                         | The address of another instance                                                                                    |
| `@self`                         | The instance's own address                                                                                         |
| `$name`                         | A value only a deployment knows, such as a Solana program id                                                       |
| `{ "$withoutOwnChain": [...] }` | The list without the entry whose `chainId` is the chain deployed to. A strict domain table lists every other chain |
| A number                        | Itself. Write a number above 2^53 as a string, such as a CCIP chain selector: JSON would round it                  |

### `release/salts.json`

Every instance is listed with its number, including those at 0. Raising a
number gives that instance a new address on every chain in the next release.
A number is never lowered.

### One chain only

`AggregatorProver`, `IntentChainer` and `LocalProver` may differ on one chain:
through a number under `chains` in `release/salts.json`, or through arguments
under `chains` in `release/instances.json`. `addresses.json` then lists that
chain separately.

Every other contract must have one address everywhere, and the build refuses a
per-chain entry for it. A bridge prover whitelists its own address as its peer
on the other chains, and every prover is bound to the Portal. To fix one of
those on one chain, raise its salt: it moves on every chain.

## What gets published

| Asset                                 | Content                                                                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `release-manifest.json`               | Version, released commit, deploy tag, toolchain, compiler settings, deployer, factory, and the hash of every other asset           |
| `addresses.json`                      | Every instance's address, salt, version and the inputs of its address; `exceptions`                                                |
| `<Contract>.artifact.json`            | ABI, creation and runtime bytecode, immutable references, storage layout                                                           |
| `<Contract>.abi.json`                 | ABI alone. Also published for the interfaces listed in `release/instances.json`                                                    |
| `<Contract>.standard-json-input.json` | The compiler input an explorer needs to verify the contract. The build compiles it with solc alone and requires the released bytes |
| `instances.json`, `salts.json`        | The two files as released                                                                                                          |
| `SHA256SUMS`                          | The hash of every other asset                                                                                                      |

Only the contracts named in `release/instances.json` are published.

## Reproducing a release

Run **Actions → Reproduce release** with the release tag. It builds the
release again from the released commit and requires every published asset, and
the source at `deploy/v<version>`, to be byte for byte what the build
produces.

Locally, from the released commit:

```bash
# The first pipeline release has no previous one: leave out this line and --previous.
git show deploy/v<previous>:release/addresses.json > /tmp/previous.json
yarn release:build --version <version> --commit "$(git rev-parse HEAD)" \
  --deployer <deployer in the release's release-manifest.json> --previous /tmp/previous.json
```

The build stamps the working tree. `git checkout -- contracts && rm -r release/addresses.json dist` undoes it.

## When a run fails

Use **Re-run failed jobs** on the original publishing run. This reuses the
successful build's candidate, including its reviewed digest and version.
Do not dispatch a fresh release to resume after `v<version>` exists.

| State left               | What the retry does                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| No tags                  | Requires the reviewed commit to still be the branch head, then publishes                           |
| Only `deploy/v<version>` | Requires the same stamped tree and parent and the same branch head                                 |
| Both tags; no release    | Checks both tags and creates the draft                                                             |
| Draft with some assets   | Checks existing assets, uploads only missing files, then verifies the full draft before publishing |
| Already published        | Checks the published assets without changing the release or moving GitHub Latest                   |

The job stops on conflicting tags or assets. It never overwrites them.
If the candidate artifact has expired, the workflow cannot resume that run.
If a promotion stops after creating its maintenance branch, leave that branch
in place. It owns patches for the previous line; retry the promotion from `main`.
A resumed draft older than an already published stable version publishes
without moving GitHub Latest.

- **Only the deploy tag exists and the branch moved:** an administrator must
  clear the orphaned deploy tag before starting a fresh dry run for that version.
- **Both tags exist and an unpublished run cannot be retried:** that version is
  used up. After an administrator removes any unpublished draft, the next
  release needs a new releasable commit and uses the tagged deployment as its baseline.
  If that was the first tag on a new line, publish a stable release on that
  line before advancing again. A promotion cannot freeze an unpublished line.
- **An upload left a `starter` asset:** confirm the state via the GitHub release
  assets API. Remove only the incomplete asset from the draft, then retry the
  original run. Do not replace a completed asset to make a retry pass.

## Patching an earlier line

`main` can publish a minor or major release. It can also publish a patch of
its last tagged line until `refs/heads/releases/<major>.<minor>.x` exists.
After that, only that maintenance branch can publish patches for the line,
even if `main` has not published a newer line yet.

Only the current line can update GitHub's **Latest** release. A maintenance
patch on another line publishes without moving that alias. The current line
comes from the highest stable version tag reachable from `main`.

- To cut a maintenance branch early, create `releases/<major>.<minor>.x` at
  the latest published `v<version>` tag for the line. Review the workflow on
  that branch before dispatching.
  Merge only fixes through reviewed PRs and forward-port those fixes to `main`.
  A release needs a reachable version tag on the branch's line and its
  `deploy/v<version>` address baseline. Feature and breaking bumps are rejected.
- Before `main` publishes a newer line, the workflow creates the superseded
  line's branch at its highest published stable `v<version>` tag, even if that
  tag is not reachable from `main`. It leaves an existing branch untouched.
  A missing published baseline, mismatched deploy tag or failed branch creation
  stops publication. The first pipeline release may start at legacy `v2.12.0`
  without a deploy baseline; the run reports that it skipped the legacy freeze.
  Do not manually cut a branch while a release run is active: Git cannot
  atomically check branch absence and push a separate tag.
- If an existing branch lacks the latest published source tag in its ancestry,
  stop before releasing. Squash merging copies changes but not tag ancestry.
  Maintainers must first arrange a reviewed merge commit under compatible
  maintenance-branch merge rules. Do not reset the branch or move the tag.

## One-time setup

A repository administrator sets these once:

- **Environment `release`** allows `main` and `releases/*`, requires reviewers
  and prevents self-review. Maintenance branches can also be created manually.
  The branch ruleset requires `Eslint, prettier and solhint` and `Test Suite`;
  both checks must pass on the tagged commit when creating a protected branch.
- **Repository variable `DEPLOYER_ADDRESS`**: the public address of the
  deployer. Release uses only this address. Keep `DEPLOYER_PRIVATE_KEY` in
  `release` for deployment, which must verify its signer against the release
  manifest before broadcasting. Changing the public address moves every
  instance in the next release.
- **Tag ruleset** that forbids updating or deleting `v*` and `deploy/*`.
  This does not restrict tag creation. GitHub releases remain mutable;
  the workflow does not replace published assets.
- **Legacy release cutover.** Do not merge the superseded release PR #461.
  Close it and retire the old release branch and credentials with a maintainer.
  Coordinate retirement of legacy deploy automation before any production deployment.

## Not part of a release

- **Deployment.** A release deploys nothing. `scripts/Deploy.s.sol` remains
  for local use; what it deploys does not land at a release's addresses.
- **npm.** `@eco-foundation/routes-ts` is published by hand from the release
  assets.

### Manual deployments with `scripts/Deploy.s.sol`

- **New root `SALT` for every Portal.** That script derives each prover's
  CREATE3 address from the deployer and `SALT` alone. With an unchanged `SALT`
  every prover lands on the previous address, where a prover bound to the old
  Portal already lives. The script fails before broadcast in that case; the
  fix is a new root `SALT`, not an override.
- **Never cross prover generations (burn risk).** The proven-cancellation
  sentinel `CANCELLED` (the low 20 bytes of
  `keccak256("eco.portal.intent.cancelled")`,
  `0xe685056aEc77686A83E2a6bDf37c6f71dD2fdB5f`) is deliberately a valid EVM
  address. A source prover from a release before proven cancellation, EVM or
  SVM, records it as an ordinary claimant, and that release's permissionless
  `withdraw` would pay the reward to the sentinel address, where no key can
  reach it. A new-generation destination prover must therefore never be able
  to message an old-generation source prover: prover whitelists are wired
  generation to generation, never across. In a release this follows from the
  address rules: a new Portal moves every prover, and each prover whitelists
  only its own address and its Solana peer.
