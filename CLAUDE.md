# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## ⛔ Security: never publish a fix for deployed code

The contracts here are **deployed on-chain and hold user funds.** You usually **cannot tell** whether a given contract is already deployed — so do not try to guess. Treat **every security-relevant fix** as if it touches deployed code: **STOP and do not open or push a pull request**, even if the user instructs you to, until a human explicitly confirms the affected code is not deployed (and is not about to be).

Until a human has confirmed the code is undeployed, do **not**: open or push a pull request with the fix, push a branch/commit/diff or proof-of-concept to any remote (including forks), or describe the issue in a public issue, PR, comment, or commit message.

Instead: stop, tell the human in plain language that this is a security fix and that you cannot verify whether the affected code is deployed, and ask them to confirm. If it is deployed — or they are unsure — it must go through **private** disclosure via the [Security tab → "Report a vulnerability"](https://github.com/eco/eco-routes/security), not the normal PR flow. The exposure happens at the **push** to a public remote, not the merge, and a later revert does not undo it — a fix for deployed code is developed only in the private advisory fork, never pushed here. Full policy: [`SECURITY.md`](./SECURITY.md). This is a hard safety constraint.

## Commands

### Build and Test

- `yarn build` - Build all contracts (Hardhat + Foundry)
- `forge build` - Foundry-only build
- `yarn test` - Complete test suite (Hardhat + TypeScript + Forge)
- `forge test` - Foundry tests only
- `forge test -vvv` - Verbose Foundry testing
- `forge test --match-contract PortalTest` - Run specific contract tests
- `yarn test:hardhat` - Hardhat tests only
- `yarn test:ts` - TypeScript/Jest tests only

### Code Quality

- `yarn format` - Format all code (ESLint + Prettier + Solhint)
- `yarn lint` - Same as format
- `yarn format:solhint` - Solidity linting specifically
- `yarn format` / `yarn lint` / `yarn format:solhint` run `solhint --fix` over all of `contracts/**` and will silently rename contracts in `contracts/deposit/` (e.g. `DepositAddress_CCTPMint_Arc` -> `DepositAddressCCTPMintArc`) without touching filenames or call sites. Use check-only: `npx solhint contracts/prover/PolymerProver.sol` and `npx prettier --check <files>` (or `npx prettier --write <touched files only>`).

### Development

- Run `forge test` for isolated contract tests. See [Local development](./README.md#local-development) for manual Anvil setup and the cross-chain deployer test command.

### Releases

- A release is published by the manually started `Release` workflow
  (`.github/workflows/release.yml`); nothing is released on a push to `main`.
  It defaults to a dry run. `yarn release:build` (`scripts/release/`) writes
  each changed contract's version, fixes every address for every chain and
  builds the assets; the stamped source is tagged `deploy/v<version>` and
  `main` is never changed. No deploys; no npm publish. PR titles must be
  conventional commits (enforced in CI). Details: [`RELEASE.md`](./RELEASE.md).
- `release/instances.json` (which contracts a release contains, their
  release-time constructor arguments) and `release/salts.json`
  (one number per instance) decide addresses together with the compiled
  bytes and the deployer. The build reads the public repository variable
  `DEPLOYER_ADDRESS`; release jobs do not use the private key.
  A change to a contract, to `foundry.toml`, to a Solidity dependency
  in `yarn.lock`, or to either file can move addresses in the next release;
  the `Address impact` check on a pull request shows which.
- Never commit a real version into a contract: `main` carries `0.0.0`, and
  the release build refuses stamped source.

### Deployments

- Production deployments go only through the manually started `Deploy`
  workflow (`.github/workflows/deploy.yml`): a keyless `plan` job, then one
  `deploy` job approved in the `release` environment. It deploys a published
  release with `yarn -s deployer` (`scripts/deployer/`) from that release's
  `deploy/v<version>` tag. `.github/workflows/verify.yml` repeats explorer
  verification without a key.
- `deployments/chains.json` holds per-chain operational settings and
  deployment inputs only. Chain membership and addresses come from the
  release (`release/topology.json`), never from the chain file or a dispatch input.
- Skills in `skills/` describe these operations. Invoking a skill grants no
  authority for a live operation: dispatching a workflow, approving a job,
  publishing, tagging or sending a transaction each needs a human's explicit
  authorization.

## Architecture Overview

**Eco Routes** is a cross-chain intent protocol implementing ERC-7683 for standardized cross-chain orders. The system uses a modular architecture with multiple bridge integrations.

### Core Architecture Pattern

The system centers around the **Portal contract** which inherits from both **IntentSource** and **Inbox**:

```
Portal (Main Contract)
├── IntentSource (Source chain operations)
│   └── OriginSettler (ERC-7683 entry point)
├── Inbox (Destination chain operations)
│   └── DestinationSettler (ERC-7683 fulfillment)
└── ISemver (version(), defined in Portal itself)
```

Every released contract defines its own `version()`. `LocalProverTron` overrides `LocalProver.version()` so the release can stamp either one without changing the other's bytecode. `VERSIONED_CONTRACTS` in `scripts/release/versions.ts` lists the versioned contracts. A release stamps only those named in `release/instances.json`.

**Portal** serves as a unified entry point combining source chain (intent creation/funding) and destination chain (fulfillment) functionality in a single contract.

### Intent Lifecycle

1. **Publishing**: User creates intent on source chain via `IntentSource`
2. **Funding**: Reward tokens escrowed in deterministic Vault (CREATE2)
3. **Fulfillment**: Solver executes intent on destination chain via `Inbox`
4. **Proving**: Cross-chain proof sent via bridge-specific prover
5. **Settlement**: Solver withdraws rewards after proof validation
6. **Cancellation** (optional): after `route.deadline`, anyone may `cancel` an unfulfilled intent on the destination `Inbox` (`cancelAndProve` also sends the proof). The destination records the `CANCELLED_CLAIMANT` sentinel (the low 20 bytes of `keccak256("eco.portal.intent.cancelled")`, a valid EVM address no key controls) in `claimants`, so it can never be fulfilled; every prover carries and records it like any claimant. The source refunds a proven cancellation immediately and `withdraw` reverts `CancelledIntent` on it; `reward.deadline` remains the timeout fallback. Old-generation provers would treat the sentinel as payable, so prover generations must never be cross-whitelisted (see `RELEASE.md`).

### Multi-Prover Architecture

The system supports multiple bridge protocols through specialized prover contracts (`contracts/prover/`):

- **HyperProver**: Hyperlane integration via `IMessageRecipient`
- **LayerZeroProver**: LayerZero v2 via `ILayerZeroReceiver`
- **MetaProver**: Metalayer router integration
- **PolymerProver**: Polymer cross-chain verification
- **CCIPProver**: Chainlink CCIP integration
- **CCTPProver**: Circle CCTP V2 generic messages via `IMessageHandlerV2`. Always sends at
  `minFinalityThreshold = 1000` (Fast) with `destinationCaller = 0`, and accepts Fast or
  Finalized from any configured peer — there is deliberately no finality allowlist: a
  receiver refusing Fast would need every message on that lane re-attested at Finalized
  (Iris `POST /v2/reattest`) before delivery, and a sender/receiver policy pair can drift. No
  bridge fee; nobody auto-relays, so a relayer submits `receiveMessage` and pays gas
  (`scripts/cctp/relay.ts`; measured on a Base fork against the live transmitter at 86,604 gas
  for 1 pair, plus about 21.8k per extra pair). Strict domain map with **domain 0 = Ethereum allowed** (its own
  registration loop; `MessageBridgeProver` is unchanged). Bridge-attested destination, so a
  valid `AggregatorProver` member (strict class, like LayerZero). Whitelist EVM peers
  **left-padded** (`bytes32(uint256(uint160(a)))`) and the Solana `cctp-prover` **program
  ID** raw. The Solana lane needs a `maxPairs` cap (`CCTP_MAX_PAIRS_CONFIG`). Accepted risk:
  Ethereum/Solana origins are trusted after Circle's fast confirmation (~2 blocks on
  Ethereum vs Hyperlane's 15).
- **LocalProver**: Same-chain proof handling (with a `LocalProverTron` variant for TRON)
- **AggregatorProver**: Read-only 1-of-N union over other provers on the same
  chain. Records no proofs and dispatches no messages — `prove()` reverts;
  solvers prove through a concrete member. Reports an intent as proven when any
  member has proven it, so a creator can name a set of bridges at publish time
  and the solver picks a live one at fulfillment time. Security floor is the
  weakest member, and membership is immutable. Emits no `IntentProven` /
  `IntentProofInvalidated`: **indexers must watch the member provers, not this
  address.** Membership requires an **attested** `destination`, because a
  member that can record a wrong `destination` shadows valid proofs held by
  lower-priority members, and the refund path cannot recover from that.
  `MessageBridgeProver` descendants (`HyperProver`, `MetaProver`,
  `LayerZeroProver`, `CCTPProver`) qualify: their destination is cross-checked
  against the bridge origin domain in `_handleCrossChainMessage`. `PolymerProver`
  qualifies too: `validate` reverts `InvalidDestinationChain` unless the chain
  Polymer attributes the event to equals the 8-byte chain-ID header the
  destination Portal wrote, and that Portal hashes every intent it fulfills with
  the same `CHAIN_ID`, so its destination cannot disagree with the intent hash.
  `CCIPProver` also qualifies as a `MessageBridgeProver`; `LocalProver` does not.
  Release validation requires member references from the release inventory and
  compares their domains with the topology. Deployment verifies released code
  and constructor state before accepting an existing member. The aggregator
  constructor itself rejects members without code (`MemberHasNoCode`).
  Including `CCTPProver` lowers the security floor to Circle's Fast confirmation
  for Ethereum and Solana origins (spec D2).
  Even with a fully validated member set, a shadowing entry (e.g. a genuinely
  wrong-destination proof from a live bridge) makes the **first** `withdraw`
  succeed while paying nothing: it forwards the challenge to every member and
  returns, and only a second `withdraw` call actually pays. Do not read a
  no-op `withdraw` as a bug by itself — check whether an earlier member's
  proof was just challenged out.

Provers share a common base: `BaseProver` (implements `IProver`, `ERC165`) is the root, and the message-bridge provers extend `MessageBridgeProver` (which itself extends `BaseProver`). All of those follow the standardized `(intentHash, claimant)` message format, using `bytes32` addresses for cross-VM compatibility. **`AggregatorProver` is the exception**: it is `IProver, ERC165, Whitelist` directly, does not extend `BaseProver` or `MessageBridgeProver`, and handles no message format at all — it dispatches no messages and has no `handle`/`lzReceive`/fallback. Do not assume `BaseProver` semantics for it: its `challengeIntentProof` is a blanket forwarder to every member (see its own NatSpec), not a delete-and-emit like `BaseProver`'s.

### Key Components

**IntentSource** (`contracts/IntentSource.sol`):

- Abstract contract handling intent publishing, funding, reward settlement
- Uses CREATE2 for deterministic vault addresses (with TRON compatibility)
- Status-based state machine: `Initial → Funded → Withdrawn/Refunded`

**Inbox** (`contracts/Inbox.sol`):

- Abstract contract handling intent fulfillment on destination chains
- Uses immutable `Executor` contract for secure batch call execution
- Tracks claimants and manages fulfillment state

**Vault System**:

- Deterministic addresses via CREATE2 with configurable salt
- Supports native ETH and ERC20 tokens
- Handles TRON's different CREATE2 prefix (0x41 vs 0xff)

### Cross-Chain Integration

**Bridge Abstraction**: Each bridge uses custom domain ID mappings (not chain IDs). The system provides a unified interface while bridges handle their own:

- Message routing and validation
- Fee calculation and payment
- Security module validation

**ERC-7683 Compliance**: Full implementation with:

- `OriginSettler`: Entry point with `open()` and gasless `openFor()`
- `DestinationSettler`: Standardized `fill()` fulfillment
- EIP-712 structured data signing for orders
- Intent → ERC-7683 Order format conversion

### Testing Architecture

**Multi-Language Testing**:

- **Foundry** (Solidity): Core contract logic and security tests
- **Hardhat** (TypeScript): Integration and deployment tests
- **Jest**: Unit tests for utilities and scripts

**Test Structure**:

- All Solidity tests extend `BaseTest` for common infrastructure
- Organized by functionality: `core/`, `prover/`, `security/`
- Comprehensive mocks for external protocols (`TestMailbox`, etc.)

### Development Patterns

**Smart Contract Patterns**:

- **Modular Inheritance**: Portal combines specialized components
- **Deterministic Deployment**: CREATE2 for consistent cross-chain addresses
- **Cross-VM Compatibility**: `bytes32` identifiers for non-EVM chains
- **Security-First**: Immutable addresses, status-based state machines

**Configuration**:

- Solidity 0.8.27 with Paris EVM and via-IR optimization (TRON contracts use solc 0.4.25)
- Support for 15+ networks including TRON with special handling
- Environment-based deployment with semantic versioning

### Deployment configuration

- Set release topology, constructor inputs, and salts through the files documented in [`RELEASE.md`](./RELEASE.md). The Deploy workflow uses `DEPLOYER_PRIVATE_KEY` from its environment; it does not read bridge settings from `.env`.
- [`deployments/chains.json`](./deployments/chains.json) holds operating settings such as RPC provider, fee caps, and explorer verification.
- Standalone gateway-factory and Tron tools have separate inputs; see [`scripts/README.md`](./scripts/README.md).

## Integration Notes

- **Bridge Trust Model**: Multi-bridge architecture reduces single points of failure
- **Domain ID Mapping**: Careful distinction between chain IDs and bridge domain IDs
- **Vault Security**: Deterministic address calculation with replay protection
- **Execution Safety**: Isolated Executor prevents dangerous calls to EOAs
- **Gas Optimization**: Via-IR compilation and efficient storage layouts

When adding new bridge integrations, follow the `MessageBridgeProver` pattern and ensure proper domain ID mapping and message format standardization.
