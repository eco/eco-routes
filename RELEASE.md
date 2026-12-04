# Releasing eco-routes

A release is published by the `Release` workflow
([`.github/workflows/release.yml`](.github/workflows/release.yml)), which a
person starts. Nothing is released on a push to `main`.

A release fixes every contract's bytecode, version, address and the chains
where it belongs. It deploys nothing.

Before the first manual release, complete [one-time setup](#one-time-setup)
and review the proposed production inputs. A release changes no live
deployment: the `Deploy` workflow deploys a published release.

## How to release

Before the first release, confirm all required inputs for the selected topology.
Zero stays in the topology, but its LayerZero policy row (chain/EID `33002`)
is not yet approved. Confirm the local endpoint, libraries, executor, three
required DVNs, source confirmations and message cap with Carlos Febres.
Check both directions: the other hosts use Zero's source confirmations for
incoming Zero messages. The Release dry run and publication both reject
missing or invalid policy. A PR Address Impact summary that says the address
comparison is unavailable is not a successful release dry run.

1. Open **Actions → Release → Run workflow**. Select `main` for a new release
   line, or use the branch that [owns patches for this line](#patching-an-earlier-line).
   Leave `dry_run` ticked. It uses `ALCHEMY_API_KEY` for read-only Solana RPC,
   but needs no approval, write permissions, or deployer key.
2. Confirm the deployer matches the intended wallet. Review the addresses and
   changes. The `release-v<version>-dry-run` artifact has the assets under `dist/`.
3. Run the workflow again from the same branch with `dry_run` unticked. Copy
   the summary's commit SHA into `commit` and its candidate digest into `digest`.
4. A `release` environment reviewer approves the publish job. It verifies the
   rebuilt assets, stamped source, and release ref. It rechecks Solana peers
   from the reviewed candidate before any remote write. If the branch or
   candidate changed, review a new dry run.

### Coordinate with the Solana release

Publish the SVM release first, with fresh program IDs for provers whose
immutable peers will change. Do not initialize those provers yet. Set
`svmVersion` in `release/instances.json` to that exact version, without `v`.
The EVM/Tron release build downloads its public `program-ids.json` without
credentials and fixes the Solana peers for every chain.

**`3.4.0` is a placeholder for address-impact previews only.** Its mainnet
provers already have immutable peers that do not match this rollout, including
no Tron LayerZero peer. The Release workflow fails before uploading a candidate
until the pin points to a new SVM release with fresh program IDs for the
affected provers. A new version that reuses incompatible IDs still fails.

Both checks read finalized mainnet Hyperlane, LayerZero and CCTP peer accounts
through Alchemy, using the existing `ALCHEMY_API_KEY` secret. The approved job
checks the exact SVM bytes against the reviewed manifest. Those bytes stay in
the workflow candidate as build evidence, outside the EVM release assets.
Uninitialized accounts pass. Initialized peers must match the candidate
exactly, regardless of order. An RPC failure blocks the run; HTTP 429 and
5xx responses get at most two retries. An already-published retry verifies its
tags and assets without calling Solana RPC or writing remote state. Address
Impact and Reproduce release do not call chain RPC or use this API key.

The Release workflow reads runtime bytecode with block-pinned `eth_getCode`
for EVM addresses without pin commitments. It hashes non-empty bytecode locally
with Keccak-256 and compares it with the candidate's expected runtime hash.
It repeats this read-only check after approval. An unreadable account or a
runtime mismatch blocks publication; a confirmed empty address may take the
new commitment.

After both releases exist, deploy both sides. EVM/Tron deployment
([`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), see
[`skills/routes-evm-deploy`](skills/routes-evm-deploy/SKILL.md)) uses the
released `resolved-instances.json`, not operator-supplied Solana IDs. The SVM
deploy workflow takes `evm_version`, verifies that EVM/Tron release, and
requires its `svm.version` and `svm.programIdsSha256` to match the SVM release
being deployed before taking peers from the manifest's `svm.readiness`
entries. Verify both sides before enabling routes.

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

Each released instance has a default address starting with `0xEC0`; some
instances override it on one chain. Neither implies deployment there:
`service-addresses.json` lists only the contracts intended for each chain.

An instance keeps its address when none of these changed:

| Input                                       | Where it comes from                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The contract's bytes                        | `contracts/`, the compiler settings in `foundry.toml`, the Solidity dependencies in `yarn.lock`. A contract's version is in its bytes, and it changes only when the rest of them does |
| Its release arguments                       | `args` in [`release/instances.json`](release/instances.json), including resolved SVM peers, plus each hosted chain's release-owned constructor pins                                   |
| The addresses of the instances it refers to | For example the Portal that a prover is bound to                                                                                                                                      |
| Its salt                                    | [`release/salts.json`](release/salts.json)                                                                                                                                            |
| The deployer                                | Repository variable `DEPLOYER_ADDRESS`                                                                                                                                                |

Changed bytes always give a new address. Unchanged bytes keep the address
except in three cases, which the run summary and `addresses.json` list under
`exceptions`:

|     | Case                           | Example                                               |
| --- | ------------------------------ | ----------------------------------------------------- |
| E1  | An instance it refers to moved | The Portal changed, so every prover moves             |
| E2  | A release argument changed     | A bridge constructor pin or aggregator member changed |
| E3  | Its salt was raised            | An intentional redeploy with identical inputs         |

EVM addresses come from [CreateX](https://github.com/pcaversaccio/createx)
(`0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed`), called by the deployer:

- `create2` for an instance whose constructor input is the same on every
  chain. The address commits to the code.
- `create3` for an instance that takes a per-chain parameter or names its own
  address. CreateX does not derive this address from the code. The release
  derives the salt from the compiled bytes and the release identity, which
  commits the canonical per-chain constructor pin map and dependencies. A pin
  change or a new pinned host moves the shared instance on every host.

On Tron mainnet, `tron-create2` uses the pinned `Create2Factory_Tron`
and TVM's `0x41` prefix. All constructor inputs are fixed by the release.
No CREATE3 or `@self`: TVM CREATE uses the deploying transaction ID, and
TVM CREATE2 hashes the full init code. The manifest identifies the factory
and its runtime code hash. The address map uses 20-byte `0x` hex on both VMs.

Tron Hyperlane, LayerZero and Polymer trust their matching EVM prover.
The EVM CREATE3 address first commits to the Tron peer's inputs, excluding
the EVM address being derived. The Tron CREATE2 address then commits to the
actual EVM peer. The EVM constructor uses that resolved Tron address from
the same release. A change to either side moves the pair.

The Tron Hyperlane and LayerZero provers also trust the pinned Solana peers.
Changing a resolved Solana peer moves the affected instance, its reciprocal
Tron/EVM peer if present, and their aggregators. Changing only the SVM
version while the resolved peers stay the same does not move addresses.

`LocalProverTron` handles same-chain intents and Tron USDT transfers. The
Tron aggregator uses Hyperlane and LayerZero only.

Only listed instances have frozen addresses. The `Executor` and `VaultTron`
created inside `PortalTron` have transaction-specific addresses and must be
verified after deployment.

The salt contains a counter. The build takes the lowest counter whose address
starts with `0xEC0`, so anyone can recompute it.

## Changing what a release contains

Edit the source-controlled inputs below. Changes take effect in the next release.
Run the [local Address Impact preview](#preview-address-impact-locally) after
each recipe.

### Add a supported prover to an aggregator

1. Add or reuse a `release/instances.json` entry for a
   [supported bridge prover](scripts/release/rules.ts). Set its constructor
   arguments, peer references and any explicit domain mappings. Add a
   `release/salts.json` entry with `salt: 0` for a new instance.
2. Add the instance to each intended host in `release/topology.json`. Supply
   any required constructor pins and update the prover's domain tables on
   both sides of any reciprocal lane.
3. Update each affected aggregator's `members`, using its per-chain `args`
   override where needed. List exactly the host's supported bridge prover
   instances, as `@Name` references. Do not list the local prover.

### Add a chain

1. Add its chain ID, display name and intended instance names in
   `release/topology.json`. List the local prover separately from the
   aggregator. Set or override the aggregator's `members` to match that host.
2. Supply all hosted constructor inputs in `release/protocol-pins.json` or
   `release/layerzero-policy.json` as applicable. For LayerZero, review the
   host and both directions of every new lane before release.
3. Update affected bridge domain tables in `release/instances.json`,
   including reciprocal peers. Check address moves on existing hosts too:
   a new constructor pin can move a shared instance across all its hosts.

### Retire an instance

1. Remove it from the intended hosts in `release/topology.json`. Remove
   obsolete aggregator members, peer references, domain entries and pins.
   Remove the aggregator from a host if no bridge members remain.
2. If the instance should no longer ship, remove its definition and salt
   entry together. To keep shipping it without targets, keep both entries.
   Do not edit the previous deploy ledger: it preserves historical pin
   commitments.
3. Check that the target is absent from the new host map. Removing a target
   from the release does not remove its deployed code.

### Bump `svmVersion`

1. Identify the published SVM release supplying the intended program IDs.
   If immutable peers will change, use fresh program IDs for affected provers
   and leave them uninitialized. Follow [Solana release coordination](#coordinate-with-the-solana-release).
2. Set `svmVersion` in `release/instances.json` to that exact version without
   `v`. Preview with that release's raw `program-ids.json`. Check moves of
   affected provers, reciprocal EVM/Tron peers and their aggregators.
   A version-only change with identical resolved peers does not move addresses.

### Preview Address Impact locally

Use a disposable detached checkout of the exact candidate commit with the
pinned Node, Foundry and Yarn dependencies installed. The preview can
rewrite version literals and create local build files. It does not publish,
push, deploy or call chain RPC. Set `SVM_PROGRAM_IDS` to the absolute path of
the original `program-ids.json` from the exact SVM release pinned by the
candidate.

Run this with Bash from the disposable checkout. Fetch the repository's tags
first. Set `FIRST_PIPELINE_PREVIEW=1` only if you have confirmed there is no
published pipeline baseline and want the first-release placeholder preview.

```bash
set -e
last=$(git tag --merged HEAD --list 'v[0-9]*' --sort=-v:refname | head -1)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if git rev-parse -q --verify "refs/tags/deploy/${last}" >/dev/null; then
  git show "refs/tags/deploy/${last}:release/addresses.json" > "$tmp/previous.json"
  test "$(jq -er .version "$tmp/previous.json")" = "${last#v}"
  deployer=$(jq -er .deployer "$tmp/previous.json")
  previous=(--previous "$tmp/previous.json")
elif [ "${FIRST_PIPELINE_PREVIEW:-0}" = 1 ] && [ -z "$(git tag --list 'deploy/v*')" ]; then
  # First pipeline preview only: every instance is new.
  deployer=0x000000000000000000000000000000000000dEaD
  previous=()
else
  echo "Missing deploy baseline for ${last:-the selected commit}" >&2
  exit 1
fi

yarn release:build --address-impact --version 0.0.0 --commit "$(git rev-parse HEAD)" \
  --deployer "$deployer" "${previous[@]}" --svm-program-ids "$SVM_PROGRAM_IDS"
```

Missing Zero policy may make the comparison unavailable; this is not a
successful Release dry run. Otherwise review the summary and compare
`dist/service-addresses.json` with the previous release's host map for
removals. Changed versions and moved addresses are preview values, not release
outputs. Discard the scratch checkout after review.

### Release input reference

### `release/instances.json`

| Field                              | Meaning                                                                                                                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `interfaces`                       | Interfaces whose ABI is published for integrators                                                                                                                                 |
| `svmVersion`                       | Exact `eco/eco-routes-svm` release version for `@svm` peers (without `v`)                                                                                                         |
| `production.<Instance>.contract`   | `<source path>:<contract name>`                                                                                                                                                   |
| `production.<Instance>.tvm`        | `true` for a native Tron-mainnet instance                                                                                                                                         |
| `production.<Instance>.args`       | Constructor arguments fixed by the release, by parameter name                                                                                                                     |
| `production.<Instance>.deployArgs` | Constructor parameters supplied from the per-chain pins for hosted instances; missing values block release. Packaged but unhosted contracts can still declare unbound parameters. |
| `production.<Instance>.chains`     | Arguments that replace `args` entries on one chain                                                                                                                                |

Every constructor parameter must be in exactly one of `args` and `deployArgs`.
In an argument:

| Written                         | Means                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `@Name`                         | The address of another instance                                                                                                  |
| `@peer:Name`                    | The reciprocal Tron peer address, resolved by the release                                                                        |
| `@svm:<program>`                | A 32-byte peer derived from the pinned SVM program ID: Hyperlane dispatcher PDA, LayerZero Store PDA, or Polymer/CCTP program ID |
| `$deployer`                     | On Tron, the public release deployer; not a dispatch input                                                                       |
| `@self`                         | The instance's own address                                                                                                       |
| `$name`                         | A named constructor input. The release fills hosted instances from its pins; deploy cannot replace them.                         |
| `{ "$withoutOwnChain": [...] }` | The list without the entry whose `chainId` is the chain deployed to. A strict domain table lists every other chain               |
| A number                        | Itself. Write a number above 2^53 as a string, such as a CCIP chain selector: JSON would round it                                |

### `release/salts.json`

Every instance is listed with its number, including those at 0. Raising a
number gives that instance a new address on every chain in the next release.
A number is never lowered.

### `release/topology.json`

Each chain ID maps to a display `name` and a list of released `instances`.
If an aggregator is listed, the chain must also list its member provers.
The build also requires `release/instances.json` to agree with this file:

- each chain's aggregator members are exactly the bridge provers it lists;
- an EVM prover's domain table lists exactly the chains that host it, plus
  Tron when its Tron peer is hosted and Solana when it trusts an `@svm:`
  program;
- a Tron prover's table is its EVM peer's without Tron.

Adding a host moves a shared address if it adds a constructor pin, even
when the host has no bridge prover. Hosting a bridge prover on a new chain
also changes its peers' domain tables. RPC, confirmation and fee settings
are still deployment inputs.

The launch topology lists each chain's local prover separately from its
aggregator members. Polymer and Meta artifacts ship without deployment targets.

The release publishes `service-addresses.json` with the resolved addresses,
including chain overrides. Services can stage config from that file, but
should activate it only after deployment verifies the targets they use.

Raising `HyperProver`'s salt moves its EVM addresses, its reciprocal Tron
peer, and every aggregator that uses it. No unrelated address moves. An
upgrade deploys only the new targets; a missing unchanged contract needs
a separate repair rather than a write during the upgrade.

### `release/protocol-pins.json`

Pin the EVM Portal native-token alias, Hyperlane Mailbox, Circle CCTP
addresses and CCIP Router on the chains hosting each instance.
Zero is allowed for the Portal alias only. The build takes Tron's Mailbox
from `HyperProverTron` constructor arguments.

### `release/layerzero-policy.json`

Pin each host's EndpointV2, explicit send and receive libraries, executor,
three required DVNs, and source confirmations. The released domain tables
set the order of per-peer confirmations and message caps. The Solana peer
address still comes from the pinned SVM release, not this policy.
The build requires a reviewed policy for every released host and peer.

Each LayerZero prover sets itself as delegate at construction and locks the
path configuration. There is no post-deployment configuration or delegate
revocation step. Confirm the full policy before release and verify both
directions before enabling a lane.

The release commits only constructor inputs to salt derivation, not other
protocol metadata or observed on-chain state. `addresses.json` retains pin
commitments by chain and address, including retired targets, as a backstop
against reusing an address with different inputs. The EVM instance retains
its shared CREATE3 address formula; Tron's native CREATE2 calculation commits
the complete constructor tuple in its init code.

### One chain only

`AggregatorProver`, `IntentChainer` and `LocalProver` may differ on one chain:
through a number under `chains` in `release/salts.json`, or through arguments
under `chains` in `release/instances.json`. `addresses.json` then lists that
chain separately.

Other EVM instances have one address across the EVM chains that list them.
Tron uses separate instance names with native addresses. A prover is bound
to its chain's Portal; a salt raise moves it where the release lists it.

## What gets published

| Asset                                           | Content                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release-manifest.json`                         | Version, released commit, deploy tag, toolchain, compiler settings, deployer, factories, SVM version and peer provenance, asset hashes                                                                                                                                                                                                               |
| `addresses.json`                                | Instance addresses, salts, code versions, derivation inputs, exceptions, and historical per-chain pin commitments                                                                                                                                                                                                                                    |
| `service-addresses.json`                        | Version and address by chain ID and instance name, restricted to the released topology                                                                                                                                                                                                                                                               |
| `protocol-pins.json`                            | Portal aliases, Hyperlane mailboxes, Circle CCTP V2 addresses, CCIP routers, and resolved LayerZero endpoints, EIDs and constructor policies                                                                                                                                                                                                         |
| `wiring.json`                                   | Addresses, versions, constructor arguments, expected EVM runtime hashes, Portal child hashes and the vault address formula. Includes only the remote SVM peers used by EVM and Tron. Offline replay derives expected EVM bytecode without proving live bridge state. Tron runtime hashes and locked pathway readbacks are recorded after deployment. |
| `<Contract>.artifact.json`                      | ABI, creation and runtime bytecode, immutable references, storage layout                                                                                                                                                                                                                                                                             |
| `<Contract>.abi.json`                           | ABI alone. Also published for the interfaces listed in `release/instances.json`                                                                                                                                                                                                                                                                      |
| `<Contract>.standard-json-input.json`           | The compiler input an explorer needs to verify the contract. The build compiles it with solc alone and requires the released bytes                                                                                                                                                                                                                   |
| `instances.json`, `salts.json`, `topology.json` | The three release inputs as published                                                                                                                                                                                                                                                                                                                |
| `resolved-instances.json`                       | Released constructor config with all `@svm` references replaced by 32-byte peer values                                                                                                                                                                                                                                                               |
| `SHA256SUMS`                                    | The hash of every other asset                                                                                                                                                                                                                                                                                                                        |

Only the contracts named in `release/instances.json` are published.

## Reproducing a release

Run **Actions → Reproduce release** with the release tag. It builds the
release again from the released commit and requires every published asset, and
the source at `deploy/v<version>`, to be byte for byte what the build
produces.
The rebuild fetches `program-ids.json` from the exact SVM release pinned in
source and checks its raw SHA-256 against the EVM manifest before resolving
peers. It does not read current Solana peer accounts.

Locally, in a disposable detached checkout of the released commit:

```bash
# The first pipeline release has no previous one: leave out this line and --previous.
# Pass the exact SHA from the EVM release manifest, not from a new download.
git show deploy/v<previous>:release/addresses.json > /tmp/previous.json
yarn release:build --version <version> --commit "$(git rev-parse HEAD)" \
  --deployer <deployer in the release's release-manifest.json> --previous /tmp/previous.json \
  --svm-sha256 "$(jq -er .svm.programIdsSha256 /tmp/released/release-manifest.json)"
```

The build stamps the scratch checkout. Discard it after comparing the results.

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
- **Repository secret `ALCHEMY_API_KEY`**: grants read access to Solana mainnet
  for the two Release peer checks. No alternative RPC is used.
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
  address rules: a new Portal moves its provers, and reciprocal EVM/Tron
  whitelists are fixed together in the same release.
