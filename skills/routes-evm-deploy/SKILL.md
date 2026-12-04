---
name: eco-routes-evm-deploy
description: Plan, deploy, verify, inspect or recover deployments of published eco/eco-routes EVM and Tron releases through the Deploy workflow, and onboard a chain through `deployments/chains.json`. Use whenever an eco-routes release is to reach a chain, a deploy or verify run failed, a plan needs reading, or someone asks which contract is live where. Invoking this skill grants no authority for any live operation.
---

# Routes EVM deploy

Work from an `eco/eco-routes` checkout. Before acting, read `.github/workflows/deploy.yml`, `.github/workflows/verify.yml`, `scripts/deployer/`, `deployments/chains.json` and `RELEASE.md`, at the ref you will use. They are the authority, not this skill's snapshot. For building or publishing a release, use `eco-routes-evm-release` (`skills/routes-evm-release/SKILL.md`).

A release fixes every contract's bytes, address and chains. A deployment puts exactly those bytes at exactly those addresses. It never chooses an address, a chain membership or a Solana peer.

## Choose the path

| Situation                                                               | Path                                                                           |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Deploy a published release, or rerun one after a failure                | Sections 1 to 5.                                                               |
| A run failed, a send has no receipt, a status is `Pending` or `Foreign` | [recovery.md](references/recovery.md). Reconcile before any new dispatch.      |
| Deployment succeeded, explorer verification did not                     | [recovery.md](references/recovery.md#verification-only). Never redeploy.       |
| Add a chain, or a prover on a chain                                     | Section 6.                                                                     |
| The release holds assets copied from an earlier release (mixed release) | [recovery.md](references/recovery.md#mixed-releases). The workflow refuses it. |
| Anything the sources do not describe                                    | Collect the evidence, report the unsupported step, stop before any write.      |

## Authorization and scope

Invoking this skill grants no authority. Each of these needs explicit human authorization in the current conversation, naming the release version, the environment, the chains and the contracts:

- Dispatching `deploy.yml` or `verify.yml`. A dispatch is a write even though its first job only reads.
- Running `yarn -s deployer plan` or `inventory` with the real `ALCHEMY_API_KEY`: it uses the RPC secret.
- Approving or rejecting a pending `release` environment job.
- Funding the deployer, editing `deployments/chains.json`, or changing any repository setting, secret or environment.

Never approve a job you dispatched or whose plan you produced, and never bypass required reviewers. An authorization covers the named action and scope only. A request to inspect, explain or prepare authorizes read-only work without secrets.

## 1. Establish immutable identity

Record each of these before planning:

| Item                     | How                                                                                                                                                                                                                                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version                  | Without `v`. `gh release view "v${VERSION}" --repo eco/eco-routes --json isDraft,tagName,assets` must show `isDraft: false`.                                                                                                                                                                                                       |
| Released commit          | `jq -r .source.commit release-manifest.json`; equals `git rev-parse "v${VERSION}^{commit}"`.                                                                                                                                                                                                                                       |
| Deploy tag               | `git rev-parse "deploy/v${VERSION}"`; its parent is the released commit, on `main` or a `releases/<major>.<minor>.x` branch, and `git diff --name-only HEAD^ HEAD` lists only `.sol` files under `contracts/` and `release/addresses.json`. The deployer runs from this commit; every job checks both before any of its code runs. |
| Publishing ref           | The release run's branch. `check` accepts only `refs/heads/main` or `refs/heads/releases/<major>.<minor>.x`, whatever branch dispatches the deploy.                                                                                                                                                                                |
| Chain settings commit    | `git rev-parse "$CHAINS_REF"` at dispatch time. It must be on `main`, or the plan job fails; a `releases/*` branch does not count, because anyone with write access can create one. The plan job resolves `chains_ref` to this commit and the approved job reads the same commit.                                                  |
| Deployer                 | `jq -r .deployer release-manifest.json`. `apply` refuses any key whose address differs.                                                                                                                                                                                                                                            |
| Previous release, if any | `jq -r .previousVersion release-manifest.json`; its manifest, `SHA256SUMS` and `service-addresses.json` are checked too.                                                                                                                                                                                                           |

Download into a fresh directory: `gh release download "v${VERSION}" --repo eco/eco-routes --dir "$EVIDENCE_DIR/release-assets"`. Never substitute a local build.

Only a release whose deploy tag contains `scripts/deployer` can be deployed, because the deployer runs from that tag. The first deployable release must be cut after the pull request that adds the deployer (eco/eco-routes#495) merges. A release cut from the release pipeline alone (#493) has no deployer: its plan job fails at `yarn -s deployer check`, before any key is used. Do not work around this by running the deployer from another ref; cut a new release.

For rollout preparation, follow [the release preflight](../routes-evm-release/SKILL.md#before-anything) before any publication: confirm all required topology inputs, Zero's LayerZero policy and both directions with Carlos Febres, then review the exact address impact from a successful Release dry run. Deploy only the resulting published assets. A PR preview with unresolved policy is not deployable evidence.

## 2. Review environment and keys without exposing them

| Location                                                                        | Required                                                                                                      |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Environment `release`                                                           | Required reviewers, self-review prevented, allowed refs `main` and the protected `releases/<major>.<minor>.x` |
| Environment secret `DEPLOYER_PRIVATE_KEY`                                       | Received only by the deploy job's `Apply` step, written to a 0600 file that is deleted on every outcome       |
| Repository variable `DEPLOYER_ADDRESS`                                          | Equals the manifest's `deployer`                                                                              |
| Repository secrets `ALCHEMY_API_KEY`, `ETHERSCAN_API_KEY`, `BLOCKSCOUT_API_KEY` | RPC and explorer access; never printed. Every deployer output passes `yarn -s deployer redact`                |

Read-only checks: `gh api repos/eco/eco-routes/environments/release --jq '{protection_rules,deployment_branch_policy}'`, `gh variable get DEPLOYER_ADDRESS --repo eco/eco-routes`, `gh secret list --repo eco/eco-routes`. A secret's name does not prove its value. Ask its holder to confirm the key's address. Never print, copy or ask for a key, and never run `gh auth token`. Unreadable environment policy blocks dispatch, not local reading.

## 3. Produce and read a plan

The plan job's step summary is the plan reviewers approve. With authorization for the RPC secret, the same plan runs locally in a clean checkout of `deploy/v${VERSION}`, after `npx -y yarn@1.22.22 install --frozen-lockfile`:

```bash
# READ (uses ALCHEMY_API_KEY). CHAINS_COMMIT is the resolved chains_ref commit; chains/ is that checkout.
yarn -s deployer check --version "$VERSION" --release release-assets 2>&1 | yarn -s deployer redact
yarn -s deployer plan --release release-assets --chains-file chains/deployments/chains.json \
  --chains-ref "$CHAINS_COMMIT" --environment production --chains "$CHAINS" --contracts "$CONTRACTS" \
  --out "$EVIDENCE_DIR/plan" --summary "$EVIDENCE_DIR/plan/summary.md" 2>&1 | yarn -s deployer redact
```

Add `--previous previous-assets` to both when the manifest's `previousVersion` is not null. A local plan is readiness evidence, not an approval.

Read every chain's table:

| Status        | Meaning                                                                            | Action               |
| ------------- | ---------------------------------------------------------------------------------- | -------------------- |
| `New`         | No code at the address; the fork replay deployed it                                | `Deploy`, `Verify`   |
| `Live`        | Code and constructor state match the release                                       | `Verify`             |
| `Foreign`     | Other code at the address, or the same code with other deployment inputs           | None. The plan fails |
| `Pending`     | The deployer has an unconfirmed transaction on the chain                           | None. The plan fails |
| `Unsupported` | Preflight, fork replay or a dependency failed, or an unchanged instance is missing | None. The plan fails |

For occupied LayerZero addresses, the plan checks the released runtime hash,
the prover's domain mappings, and the locked EndpointV2 pathways at the same
block. It does not replay the constructor: EndpointV2 rejects setting an
already-pinned library to the same value.

Also check, per chain and instance: one address per instance across chains, the decoded constructor arguments against `deployments/chains.json` and the release, the fork-replay `reason` of any failure, `external` storage the constructor writes elsewhere (for example a LayerZero delegate), gas and the required balance against the deployer's balance. The plan ends with `combined hash: 0x…`. A plan that fails on any chain has no approvable hash: the list is reviewed and deployed as a whole. Report every non-`New`, non-`Live` row and its reason.

## 4. Execute only the authorized scope

Dispatch from `main` unless the user authorized a protected maintenance branch. The workflow file runs from the dispatch ref; the deployer runs from `deploy/v${VERSION}`. Confirm no `deploy-production` run is active or waiting.

```bash
# WRITE: creates a deployment run. Needs authorization for this version, chains and contracts.
gh workflow run deploy.yml --repo eco/eco-routes --ref main \
  -f version="$VERSION" -f environment=production -f chains="$CHAINS" \
  -f contracts="$CONTRACTS" -f chains_ref="$CHAINS_REF"
```

- A human reviewer approves the `deploy` job after reading the plan job's summary. One approval covers every listed chain.
- A dispatch made only to read the plan must be rejected at the gate. A run waiting for approval holds the `deploy-production` concurrency slot. A second dispatch waits for it; a third replaces the waiting second.
- The approved job plans again and stops before any write on any chain unless the combined hash is unchanged. Never edit the hash or bypass the gate; dispatch again and review the new plan.
- `apply` processes chains in list order, one signed transaction per `Deploy`. A stopped chain does not stop the others. The job ends red if any chain stopped.
- The deploy job uploads `deploy-v<version>-production-<run>-<attempt>` with `approved-plan.json`, the fresh `plan.json`, `record.json` and redacted logs as available.
- After successful apply, verification and pin collection, the publish job attests `pins-production-<run>-<attempt>.json` and `record-production-<run>-<attempt>.json`. It attaches them to the companion `deploy/v<version>` prerelease, never to the checksummed `v<version>` release assets.
- LayerZero evidence is published only when readback matches the released policy: self-delegation, explicit send and receive libraries, no receive-library grace, required DVNs, confirmations, executor and message caps on every selected prover path. Hyperlane aggregate ISM evidence includes the threshold and ordered member tree for an empty message.

Each LayerZero prover locks its release policy at construction. Neither Deploy nor Verify can reconfigure it. Verify both directions before enabling a lane; correcting the policy requires a new release and address.

After the run, report per chain: outcome, each transaction hash, each instance's status in a fresh plan, and each explorer's verification. Link the attested deployment evidence if published; distinguish the approved pre-apply plan from the post-deploy observation.

## 5. Recovery

Read [recovery.md](references/recovery.md) before any retry. It covers unknown outcomes, `Pending`, `Foreign`, verification-only recovery, what never to do, and manual operation of a mixed release.

## 6. Onboard a chain or add a prover to a chain

Membership and addresses come from the release, never from the chain file or a dispatch input.

1. If the release does not list the instance on that chain, the change is a release change: `release/topology.json` (and `release/instances.json` for a new deployment input name), merged by pull request, then a new release. Hosting a bridge prover on a new chain changes its peers' domain tables, so the release moves them; read the `Address impact` summary.
2. Open a pull request to `deployments/chains.json` with the chain's entry: `name`, `genesisHash` (`eth_getBlockByNumber("0x0")` from a trusted RPC), `rpc`, `confirmations`, `receiptTimeoutSeconds`, `gas` (or `tron`), `explorers` with `required` set, and the released instances. Constructor pins come from the release, not this file. Never invent a value: leave a chain out until every value has a source.
3. Check that CreateX is deployed at its canonical address on the chain, or, on Tron, the release's pinned `tronCreate2` factory. A plan reports a missing factory as `Unsupported`.
4. After both merge and the release is published, dispatch with that chain in `chains` (section 4).

## 7. Cross-repository hand-off

A moved EVM or Tron prover is trusted on Solana only after the SVM side deploys with this release: the SVM deploy takes `evm_version`, checks the manifest's `svm.version` and `svm.programIdsSha256`, and reads peers from `svm.readiness`. Report every moved prover to the SVM operator. Services should activate addresses from `service-addresses.json` only after a fresh plan shows them `Live` and verified on every chain they use.

## What this skill never does

- Dispatch, approve, fund or edit settings without the authorization above, or approve its own job.
- Deploy with `scripts/Deploy.s.sol`, `forge script`, `cast send` or any path but the Deploy workflow. Foundry deploy scripts are for local networks; they do not reach a release's addresses.
- Raise a fee, replace a pending transaction or sign a second deployment for the same instance on a chain.
- Redeploy because verification is red, or change a salt or chain setting to escape a `Foreign` without a new reviewed release.
- Accept Solana peer IDs, chain membership or addresses from a person or a dispatch input.
- Print, copy or upload a key, an RPC URL or an unredacted log.

## Handoff

Return the version, released commit, deploy tag commit, chain settings commit, run URLs and the authorization each had, the approved combined hash, per-chain outcomes and transaction hashes, per-instance statuses from a fresh plan, explorer results, the artifact names, and every unresolved difference.
