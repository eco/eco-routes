# HyperCore transfers

Two HyperEVM-only add-on contracts move linked HyperCore spot tokens into and out of
intents without changing `Portal` or `Vault`:

- `HyperCoreVaultFunder` (one clone per intent vault): HyperCore → the vault on HyperEVM.
- `HyperCoreDepositor` (one clone per HyperCore recipient): HyperEVM → the recipient's
  HyperCore spot balance.

Neither contract holds an owner, an allowlist or caller-chosen destinations. A funder only
ever pays its vault; a depositor only ever pays its recipient. Every entry point is
therefore permissionless, and the shared destination `Executor` never holds a HyperCore
balance.

## Withdrawal: funder

```text
user signs a HyperCore spot transfer of token T to the funder's address (predicted)
  -> HyperCore credits the funder's HyperCore account
anyone: HyperCoreVaultFunderFactory.sweepToEvm(vault, T){value: fee}   (deploys if needed)
  -> fee HYPE moves to the funder's HyperCore balance; CoreWriter send-asset of the
     whole start-of-block spot balance (total minus hold, floored) to T's system address
  -> next HyperEVM block: T's linked contract transfers T to the funder (HYPE: native)
anyone: HyperCoreVaultFunderFactory.forward(vault, erc20) / forwardNative(vault)
  -> the funder's whole balance is paid to the vault; the existing intent flow continues
```

`sweepToEvm` sweeps the whole available balance — the amount is not caller-chosen — so a
third-party sweep cannot strand a partial deposit. The caller pays the Core→EVM fee in
native HYPE (`coreToEvmFeeFloor()`: 200k gas × the next block's base fee × 9/8, rounded up
to a whole core wei of HYPE); because the precompile reads start-of-block state, the
caller's own fee HYPE is never swept by its own transaction, and one sweep per token per
block keeps two requests from sharing one fee payment. `sweepToEvm` refuses to act before
the funder's HyperCore account exists (`coreUserExists`). Sub-unit remainders (with a
negative `evmExtraWeiDecimals`) stay on Core — a known limitation: the funder has no exit
for wrong-token or sub-unit Core balances, which needs Portal intent types to refund.

`CoreToEvmRequested` is a request, not a completion: CoreWriter actions run on HyperCore
after the transaction and can be rejected. Prove completion from balance reads (the
spot-balance precompile or the info API), never from events.

## Deposit: depositor

```text
destination route calls: erc20.transfer(depositor, amount)
                         HyperCoreDepositorFactory.bridgeToCore(recipient, erc20, coreToken)
  -> the depositor's balance moves to its own HyperCore account
anyone, a later block:   HyperCoreDepositorFactory.forwardToCore(recipient, coreToken, coreAmount)
  -> CoreWriter send-asset: depositor's spot -> recipient's spot
```

`bridgeToCore` checks with the token-info precompile that `erc20` is the contract HyperCore
links to `coreToken`; any other token would be sent to a system address that never credits
it (this includes Circle USDC: index 0 links to Circle's CoreDepositWallet, not the USDC
ERC-20). HYPE must use `bridgeNativeToCore`. Unmovable HyperEVM balances (unlinked tokens,
dust) are recovered by `rescueToRecipient` / `rescueNativeToRecipient`, callable only by
the recipient — a permissionless rescue would let anyone divert a pending deposit from
Core back to HyperEVM.

### Activation prerequisite

Both the depositor and the recipient must exist on HyperCore before any entry point works:
an account that did not exist when the HyperEVM block was built cannot submit CoreWriter
actions, and a first inbound transaction to a fresh account costs a quote token. Activate
each side with a Core-side transfer before first use. The entry points read
`coreUserExists` and refuse (`CoreAccountMissing`) instead of letting the deposit be held
latent on HyperCore. `ForwardToCoreRequested` and `BridgedToCore` are likewise
request/step markers, not completions.

Spot only: HyperCore moves only a perp dex's collateral token into that dex. USDC keeps
Circle's `CoreDepositWallet` path.

## Protocol rules relied on

From Hyperliquid's documentation
([transfers](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/hypercore-less-than-greater-than-hyperevm-transfers),
[CoreWriter](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore),
[timings](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interaction-timings),
[activation](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/activation-gas-fee)):

| Rule                                                                                                                     | Used by                        |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| A token's system address is `0x20`, zeros, then the token index big-endian; HYPE's is `0x2222…2222`                      | both                           |
| HyperCore → HyperEVM credits the sender's own HyperEVM address                                                           | funder                         |
| HyperEVM → HyperCore credits from the linked contract's `Transfer` log; HYPE via `0x2222…2222`'s `receive()`             | depositor, funder gas          |
| CoreWriter action 13 is `(destination, subAccount, source_dex, destination_dex, token, wei)`; `uint32::MAX` selects spot | both                           |
| Within a block, HyperEVM → HyperCore transfers are processed before CoreWriter actions                                   | funder gas, `bridgeAndForward` |
| A CoreWriter caller must exist on HyperCore before the HyperEVM block is built; unactivated accounts cannot send actions | both (enforced)                |
| A new HyperCore account's first inbound transaction costs 1 quote token                                                  | both                           |
| HyperCore → HyperEVM costs 200k gas at the next HyperEVM block's base fee, in HYPE on HyperCore                          | funder (caller pays)           |
| An amount that does not convert exactly loses the remainder                                                              | both                           |

Read precompiles (from Hyperliquid's published `L1Read.sol`): token info at `0x…080C`,
spot balance at `0x…0801`, account existence at `0x…0810`; all return start-of-block state.

## Units

A HyperCore amount ("core wei") uses the token's `weiDecimals`; its HyperEVM amount has
`weiDecimals + evmExtraWeiDecimals` decimals (native HYPE: 8 and 18). `HyperCoreLib`
converts between them and never rounds silently.

## Deployment

`scripts/DeployHyperCoreTransfers.s.sol` deploys both factories with CREATE3, from the
broadcaster. It refuses any chain but HyperEVM testnet (998) or mainnet (999), picks the
network's HYPE token index from `spotMeta` (testnet `1105`, mainnet `150`), and fails
closed unless the token-info precompile (`0x…080C`, read through `vm.rpc("eth_call")`)
reports name `HYPE` for that index on the running chain. Pre-broadcast verification is
simulated against forge's EVM; run the read-only `verify()` entry point after the
broadcast for the on-chain check: it re-reads both implementations' pinned HYPE index and
confirms each factory's clone prediction matches this build's own CREATE2 prediction.
Every factory entry point refuses zero, precompile (`<= 0xffff`), HyperCore system
(`0x20…index`) and HyperEVM system (`0x2222…`, `0x3333…`) addresses. Clone addresses are
CREATE2 addresses of the factory: `getFunderAddress(vault)` and
`getDepositorAddress(recipient)`.
