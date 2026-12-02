# Releasing eco-routes

A release is published by the `Release` workflow
([`.github/workflows/release.yml`](.github/workflows/release.yml)), which a
person starts. Nothing is released on a push to `main`.

A release fixes three things for every contract it contains: its bytecode, its
version, and its address on every chain. It deploys nothing.

## How to release

1. Open **Actions → Release → Run workflow** on `main`. Leave `dry_run`
   ticked. A reviewer of the `release` environment approves the run.
2. Read the run summary: the version, each instance's address, and what moved
   since the previous release and why. The assets are attached to the run as
   `release-v<version>-dry-run`.
3. Run the workflow again with `dry_run` unticked and `commit` set to the
   commit SHA that the dry run's summary shows.

A dry run publishes nothing: no tag, no release, no branch. Its version and
addresses are exactly what a real run from the same commit publishes. A real
run stops before it pushes anything when the branch is no longer at `commit`,
so what is published is what was reviewed.

PR titles must follow the conventional-commit format (enforced by
`.github/workflows/pr-title-check.yml`): the squash-merge commits decide the
next version (`fix:` → patch, `feat:` → minor, `BREAKING CHANGE` → major).

## What a release run does

| Step       | What happens                                                                                                                                     | Dry run           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| Version    | semantic-release computes the next version from the commits since the last tag                                                                   | Same              |
| Deployer   | A job of its own derives the deployer's address from the secret `PRIVATE_KEY`. It runs no code of this repository, and no other job uses the key | Same              |
| Build      | `yarn release:build` compiles the contracts, writes each contract's version, fixes every address and writes every asset into `dist/`             | Same              |
| Deploy tag | A commit with the stamped contracts and `release/addresses.json` is tagged `deploy/v<version>` and pushed                                        | Built, not pushed |
| Attest     | Each asset gets a GitHub build attestation                                                                                                       | Skipped           |
| Draft      | semantic-release tags `v<version>` and creates a draft GitHub release with the assets                                                            | Skipped           |
| Publish    | The draft's assets are compared byte for byte with `dist/`, then the release is published                                                        | Skipped           |
| Branch     | `releases/<major>.<minor>.x` is created at the release, or moved up to it                                                                        | Skipped           |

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
| The deployer                                | The address of the repository secret `PRIVATE_KEY`                                                                                                                                    |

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

| Failed                                                     | State left                    | What to do                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the deploy tag is pushed                            | Nothing                       | Run again                                                                                                                                                                                                                              |
| After the deploy tag, before `v<version>` exists           | `deploy/v<version>`           | Run again from the same commit. The run requires the existing tag to hold the same source on the same parent                                                                                                                           |
| After `v<version>` exists, before the release is published | Both tags and a draft release | The version is used up. Delete the draft. The next release takes the next version and continues from `deploy/v<version>`: its summary compares with that unpublished version, and an unchanged contract keeps the version it got there |
| Updating the maintenance branch                            | A published release           | Create `releases/<major>.<minor>.x` from the tag by hand, or merge the tag into it                                                                                                                                                     |

A run never overwrites a tag or a release. If a deploy tag was pushed and the
branch has moved since, the computed version is the same but the tag's parent
is not; an administrator removes that deploy tag.

## Patching an earlier line

Each release creates `releases/<major>.<minor>.x`, or moves it up to the
release. Merge a fix into that branch and run `Release` on it: the release
continues from that line's last deploy tag.

- semantic-release allows a release from that branch only after `main` has
  released a later line. Until then, release the patch from `main`.
- A branch that has commits of its own is not moved by a release from `main`.
  The run warns; merge the release tag into the branch before releasing
  from it.

## One-time setup

A repository administrator sets these once:

- **Environment `release`** with required reviewers, limited to `main` and
  `releases/**`. The release's first job runs in it, so its approval starts
  every run.
- **Repository secret `PRIVATE_KEY`**: the key of the one account that deploys
  every instance. A release reads it only to derive that account's address;
  the deployment signs with it. Replacing the key moves every address in the
  next release. It is a repository secret, so a workflow on any branch can
  read it: keep write access to this repository narrow, and keep no branch
  whose workflows use it.
- **Tag ruleset** that forbids updating or deleting `v*` and `deploy/*`.
- **Immutable releases**, so a published asset cannot be replaced.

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
