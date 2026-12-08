# Deployment recovery

Read after `SKILL.md` when a deploy or verify run fails, stops a chain, or leaves a state you cannot explain. The read commands below need no key. Any dispatch, approval or transaction needs its own authorization; this reference grants none.

## Reconcile before retry

1. Identify the run and attempt, the dispatch ref, version, chains, contracts, the resolved chain settings commit and the approved combined hash. Download `deploy-v<version>-production` (or `failed-plan-v<version>-production`): `gh run download "$RUN_ID" --repo eco/eco-routes --dir "$EVIDENCE_DIR/run"`.
2. Read `record.json`. Each chain has an `outcome` (`done`, `stopped`, `unknown`, `skipped`) and every send with its nonce, transaction hash and status. The record is written before each broadcast, so a hash in it may or may not have landed.
3. For every recorded hash, read the receipt on chain. A red job, a timeout or a client error is not proof that nothing landed.
4. Produce a fresh plan (`SKILL.md` section 3, with authorization for the RPC secret). It classifies every instance from chain state at one pinned block.
5. Only then decide. A fresh dispatch with the same inputs is the retry: deployed instances are `Live` and skipped, the rest `New`, under a new combined hash and a new review. "Re-run failed jobs" passes the gate only if nothing changed on any listed chain since approval; after any write, dispatch again.

Report each chain separately: deployed, verified, stopped, unknown. Do not collapse them into one result.

## Failure classes

| Class                    | Examples                                                                                    | What the deployer did                                      | Next step                                         |
| ------------------------ | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------- |
| Plan not approvable      | `Foreign`, `Pending`, `Unsupported`, underfunded chain, wrong genesis hash, missing factory | Wrote the plan and stopped; no approvable hash             | Fix the cause (below), then dispatch again        |
| Gate mismatch            | A chain or input changed between plan and approval                                          | Nothing written on any chain                               | Dispatch again and review the new plan            |
| Fail-closed check        | Attestation, checksum, draft release, key not the manifest's deployer                       | Nothing written                                            | Stop and report; never weaken the check           |
| Permanent before sending | `eth_call` revert, insufficient funds, fee cap below base fee                               | Stopped that chain; nothing sent for that instance         | Fix the cause, re-plan                            |
| Permanent on chain       | Receipt status 0; code or slots differ from the plan after confirmations                    | Stopped that chain                                         | Stop and report; investigate before anything else |
| Unknown outcome          | Sent, no receipt within the chain's timeout                                                 | Stopped that chain, signed nothing else on it              | [Unknown outcomes](#unknown-outcomes-and-pending) |
| Verification             | Explorer rate limit, indexing lag, rejected key, bytecode mismatch                          | Deployment stands; verification recorded as pending/failed | [Verification only](#verification-only)           |

Transient read errors and transport errors before a response are already retried by the deployer with the same signed bytes. `already known`, and `nonce too low` with a receipt for the recorded hash, count as accepted.

## Unknown outcomes and `Pending`

A send without a receipt is ambiguous: it may still land. The deployer stopped that chain and signed nothing else on it. The next plan shows that chain `Pending` while the deployer's pending nonce differs from its latest nonce.

- Wait. Read the recorded hash's receipt and the deployer's nonces (`eth_getTransactionCount` at `latest` and `pending`).
- When the nonces agree, plan again: the instance is `Live` if the transaction landed and `New` if it was dropped. Then dispatch again.
- Never raise its fee, replace it, or send another transaction from the deployer on that chain to clear it. A nonce stuck for long is a human decision: report the hash, the nonces and the chain.

## `Foreign`

The address is occupied, but the code or state did not verify. For a locked
LayerZero prover, read the reported runtime, domain, or pathway failure first.
An unavailable read does not prove a mismatch; re-plan after restoring RPC
access. Do not retry the constructor at an occupied address.

- Compare `deployments/chains.json` at the planned commit with the inputs the contract was built with. If the chain file is wrong and the deployed contract is right, fix the chain file by pull request and re-plan; the instance then classifies `Live`.
- If the deployed contract is wrong, the address is lost. The repair is a release that raises the instance's salt (`eco-routes-evm-release`), which moves it and what refers to it. Never change a salt, a chain setting or the release to make a plan green without that review.

## `Unsupported`

Read the instance's `reason`. A missing dependency or factory, a wrong genesis hash or a fork-replay revert (for example `MemberHasNoCode`, a zero endpoint) is fixed at its source: deploy the dependency first, correct the chain settings by pull request, or report the chain as not ready. An unchanged instance that is missing on a chain is never deployed during an upgrade; it needs its own separately authorized repair dispatch.

## Verification only

Tool-side equality is the trust check; explorer publication is not. A red
explorer verification never calls for a redeploy: a verified `Live` instance
already occupies the release address.

```bash
# WRITE (explorer submissions only, no deployer key, no approval). Needs authorization.
gh workflow run verify.yml --repo eco/eco-routes --ref main \
  -f version="$VERSION" -f environment=production -f chains="$CHAINS" \
  -f contracts="$CONTRACTS" -f chains_ref="$CHAINS_REF"
```

It plans again, requires every selected instance `Live`, then checks each explorer and submits only what is not verified. It is idempotent. A bytecode mismatch or rejected key is permanent: report the explorer's response from `verify-v<version>-production`; do not retry it blindly. The Portal's nested `Executor` and `Vault` are verified with it.

Standalone Verify writes an Actions artifact; it does not attach attested evidence to a GitHub Release. If only publication failed, inspect the companion prerelease and asset hashes first, then re-run only the failed publication job once the cause is resolved. If apply or pin collection did not produce publishable evidence, reconcile every selected instance and obtain authorization for a fresh Deploy plan. An all-`Live` selection verifies and collects evidence without sending a transaction. If the fresh plan proposes a send, stop and review the difference.

## What never to do

- Redeploy, or sign a second transaction for an instance, to repair a red job or a red verification.
- Raise the fee of, or replace, a deployer transaction.
- Continue a chain past an unknown outcome, by hand or by script.
- Edit `plan.json`, the approved hash or the gate.
- Change a salt, a chain setting or the topology to escape a mismatch without a reviewed release.
- Use local or standalone deployment commands to recover a published Routes release.

## Mixed releases

A mixed release carries artifacts copied byte for byte from an earlier published release, because the current source or toolchain can no longer reproduce them and the deployed instances must keep their addresses. The pipeline knows nothing about it: a hand-assembled release has no attestation from `release.yml`, so `deploy.yml`'s `check` refuses it. Deploying from a mixed release is a manual, separately authorized operation.

Before any step, require Sammy's written record for this mixed release: why the normal release cannot be used, the exact inherited set, the origin release of each inherited asset, who assembles and who checks. Without it, stop.

Then, with authorization for each write:

1. Check the assembled release (the release skill's reference covers assembly): every inherited asset's SHA-256 equals its origin release's; every address recomputes; `reproduce.yml` passes for the newly built subset.
2. Deploy only the newly built instances. Inherited instances must already be `Live`; never deploy, replace or re-verify them as part of this operation.
3. For each new instance and chain: confirm the chain's genesis hash and the factory's code hash, `eth_call` the factory call and compare the returned address with the release, send one transaction with an explicit nonce, the plan's gas and the chain file's fee caps, record its hash before broadcasting, and wait for the receipt and the chain's confirmations.
4. Compare deployed code and constructor-written storage with a fork replay of the same transaction, then verify on explorers with the published standard JSON inputs.
5. The same rules as the pipeline apply: one transaction per instance per chain, no fee bumps, stop a chain on an unknown outcome.

Record every transaction, comparison and verification, and who performed and who checked each step.
