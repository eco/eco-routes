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

- `forge script scripts/Deploy.s.sol --broadcast --rpc-url $RPC_URL` - Deploy contracts to a local or test network. Not the production path: `Deploy.s.sol` and the other Foundry deploy scripts do not deploy at a release's addresses.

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
  The deploy validator admits only the run's own `PolymerProver`
  (`ctx.polymerProver`, built from this source; every release since v2.9.0 has
  the check). `CCIPProver` qualifies as a `MessageBridgeProver` but is never
  deployed by `Deploy.s.sol` (the live ones come from `DeployCCIPProver.s.sol` at
  vanity addresses), so it is admitted by address: `CCIP_PROVER` names it and the
  validator requires `getProofType() == "CCIP"`, `PORTAL()` equal to this run's
  Portal, `ROUTER()` equal to `CCIP_ROUTER` (with code), and every
  `CCIP_DOMAIN_CONFIG` lane to round-trip through `chainIdByDomain`. Its map is
  strict, but the config is still mandatory for a CCIP member: the map was not
  built by this run, so the lanes are the only check of it, and 64-bit chain
  selectors cannot be enumerated. Two things are not compared (no expected value
  exists for a prover this script did not deploy), so audit both out of band: its
  whitelist (`getWhitelist()`), and any lane it registered that
  `CCIP_DOMAIN_CONFIG` omits (its constructor's `DomainRegistered` events). A
  wrong chainId on an unlisted lane records a wrong destination, which can shadow
  another member's valid proof. A lane configured with chainId 0 is refused: it
  would match any unregistered selector. `LocalProver` does not qualify and is rejected at deploy time.
  Including `CCTPProver` lowers the security floor to Circle's Fast confirmation for Ethereum and Solana origins (spec D2).
  `HyperProver`/`MetaProver` members additionally **require a non-empty
  `HYPER_DOMAIN_CONFIG`/`META_DOMAIN_CONFIG`**: their resolvers fall back to
  `chainId != 0 ? chainId : originDomain`, so an omitted lane records a
  wrong-but-plausible `destination` rather than failing closed, which is a
  shadowing entry reachable from a config omission alone. `LayerZeroProver` and `CCTPProver` are
  exempt (strict map, reverts `UnregisteredDomain`). Note this requirement
  applies only when the prover is an aggregator **member** — those two configs
  remain exceptions-only for an ordinary deploy. Members are also required to
  have **code on this chain at construction**: the constructor reverts
  `MemberHasNoCode` rather than silently skipping them at runtime, so deploying
  on a chain where a member is not live yet fails rather than quietly shrinking
  the trust set. Even
  with a fully validated member set, a shadowing entry (e.g. a genuinely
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

### Key Environment Variables

- `DEPLOYER_PRIVATE_KEY` - Deployment account
- `SALT` - CREATE2 salt for deterministic addresses
- `MAILBOX_CONTRACT` - Hyperlane mailbox address
- `ROUTER_CONTRACT` - Metalayer router address
- `LAYERZERO_ENDPOINT` - LayerZero endpoint address
- LayerZeroProver pathway security (required when `LAYERZERO_ENDPOINT` is set). The prover is **born locked**: its constructor pins the libraries, executor and ULN of every `LAYERZERO_DOMAIN_CONFIG` domain, then makes the prover its own endpoint delegate, so nothing can change a pathway afterwards (there is no delegate to configure or revoke). Unset values reach the constructor as zero, which it rejects by name rather than inheriting LayerZero's mutable defaults:
  - `LAYERZERO_SEND_LIBRARY`, `LAYERZERO_RECEIVE_LIBRARY` - SendUln302 / ReceiveUln302
  - `LAYERZERO_EXECUTOR`
  - `LAYERZERO_MAX_MESSAGE_SIZES` - `eid:maxMessageSize` pairs (any order) naming exactly the `LAYERZERO_DOMAIN_CONFIG` domains; the executor cap for messages sent TO that domain. Per destination because receivers differ: an EVM prover takes 10000 bytes (156 proofs), the Solana layerzero_prover only 392 (8-byte header + 6 pairs): the LayerZero executor's delivery transaction costs ~95 bytes per pair, and 7 pairs measured 1227 bytes against its 1220-byte Solana limit (devnet E2E, 2026-10-08), a failure the send library cannot see. The send library enforces it at quote time, so an oversized batch reverts `LZ_MessageLib_InvalidMessageSize` in `fetchFee`/`prove` rather than reaching a receiver that cannot process it
  - `LAYERZERO_REQUIRED_DVNS` - comma-separated, strictly ascending; all required, no optional DVNs
  - `LAYERZERO_SEND_CONFIRMATIONS` - this chain's block confirmations
  - `LAYERZERO_RECEIVE_CONFIRMATIONS` - `eid:confirmations` pairs (any order) naming exactly the `LAYERZERO_DOMAIN_CONFIG` domains
- `POLYMER_CROSS_L2_PROVER_V2` - Polymer CrossL2ProverV2 address
- `POLYMER_MAX_LOG_DATA_SIZE` - max `encodedProofs` size in bytes accepted by `PolymerProver.prove` (optional; defaults to `2048`). Fixed at deploy time (constructor-only, no setter); the constructor rejects `0` and anything above `MAX_LOG_DATA_SIZE_GUARD` (32 KiB). The 32 KiB guard is a sanity bound, not the operational ceiling: `encodedProofs` is `8 + 64*n` bytes for an n-intent `Inbox.prove` batch, so 2048 allows 31 intents per batch (a 32-intent batch reverts `MaxDataSizeExceeded`); Polymer's `unindexed_data` cap (~3000 bytes, ~45 pairs) bounds any event; and a Solana consumer drains at most `MAX_INTENTS_PER_PROVE` (24 pairs, 1544 bytes) in one legacy transaction with no resume mode, so an oversized Solana-bound event costs a wasted Polymer proof and an `Inbox.prove` retry with a smaller batch.
- `POLYMER_SOLANA_CHAIN_ID` - Polymer's own chain identifier for Solana, stored as `SOLANA_POLYMER_CHAIN_ID` and used to gate which emitting chain's logs are treated as Solana (documented as `2`; confirm with Polymer per environment). **Required when deploying PolymerProver**, no default. Distinct from `SOLANA_CHAIN_ID`. Immutable, and the PolymerProver CREATE3 salt does not mix it in, so a wrong value is permanent at that address.
- `SOLANA_CHAIN_ID` - Eco's chain ID for Solana, checked against each Solana proof's `destination` and recorded in `ProofData.destination` (`1399811149` mainnet, `1399811150` devnet). **Required when deploying PolymerProver**, no default. Immutable; a wrong value can only be corrected by redeploying `PolymerProver` at a new salt.
- `POLYMER_SOLANA_PROVER` - raw 32-byte program ID of the eco-routes-svm `polymer-prover` program, hex-encoded (`0x` + 64 hex chars, not base58). The script appends it to PolymerProver's immutable whitelist (`Deploy.polymerProverWhitelist`), which is what `validateSolana` gates `programID` on. **Required when deploying PolymerProver**, no default. Immutable and not mixed into the CREATE3 salt, so a rerun that adds or changes it at an occupied address fails the rerun guard instead of silently keeping the old whitelist; recovery is a redeploy at a new salt.
- `CCIP_ROUTER` - Chainlink CCIP router address. **Required when `CCIP_PROVER` is set**: the validator requires the member's `ROUTER()` to equal it (Ethereum `0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D`, Base `0x881e3A65B4d4a04dD529061dd0071cf975F58bCD`, Ronin `0x46527571D5D1B68eE7Eb60B18A32e6C60DcEAf99`, as in `DeployCCIPProver.s.sol`).
- `CCIP_PROVER` - address of an existing `CCIPProver` to admit as an `AggregatorProver` member without the escape hatch (`Deploy.s.sol` never deploys CCIP; the live prover is `0xEC0B53A81C996da376F125E541E40082815CDcDc` on chains 1, 8453 and 2020). Also list it in `AGGREGATOR_PROVER_MEMBERS`. When set, `CCIP_ROUTER` and a non-empty `CCIP_DOMAIN_CONFIG` (CCIP chain selector `:` chainId, e.g. `5009297550715157269:1,6916147374840168594:2020` on Base) are required and checked before broadcast; `PORTAL_CONTRACT` (or a Portal deployed in the run) must be the Portal the prover is bound to.
- `CCTP_MESSAGE_TRANSMITTER` - Circle MessageTransmitterV2 (`0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` mainnet, `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` testnet). Unset skips CCTPProver.
- `CCTP_CROSS_VM_PROVERS` - comma-separated extra whitelist entries (20-byte or 32-byte hex; malformed fails by name). Put the Solana `cctp-prover` program ID here as 32-byte hex. Self is added left-padded automatically; the list plus self may total at most 20 entries.
- `CCTP_DOMAIN_CONFIG` - strict `domain:chainId` list (e.g. `0:1,3:42161,5:1399811149`); must enumerate every accepted origin; domain 0 (Ethereum) is valid.
- `CCTP_MAX_PAIRS_CONFIG` - `domain:maxPairs` per destination domain (e.g. `5:<measured>`); the Solana lane (5) must be set from the SVM plan's G3 measurement. The domain-5 entry is required on every CCTP deploy: `Deploy.s.sol` refuses to run (before broadcast) when this has no domain-5 entry.
- Per-bridge cross-VM prover lists (comma-separated `bytes32` addresses): `HYPER_CROSS_VM_PROVERS`, `META_CROSS_VM_PROVERS`, `LAYERZERO_CROSS_VM_PROVERS`, `POLYMER_CROSS_VM_PROVERS`, `CCIP_CROSS_VM_PROVERS`. `POLYMER_CROSS_VM_PROVERS` carries EVM/Tron provers only (each element a 20-byte `0x` address or 32-byte `0x` bytes32; a malformed element fails the deploy by name) — the Solana program ID belongs in `POLYMER_SOLANA_PROVER`.
- Per-bridge origin domain config (comma-separated `domain:chainId` pairs, e.g. `100:10,200:8453`; unset/empty parses to an empty array): `HYPER_DOMAIN_CONFIG`, `META_DOMAIN_CONFIG`, `LAYERZERO_DOMAIN_CONFIG`, `CCIP_DOMAIN_CONFIG`. `HyperProver`/`MetaProver` resolvers fall back to `domain == chainId`, so `HYPER_DOMAIN_CONFIG`/`META_DOMAIN_CONFIG` are exceptions-only and may be left empty. `LayerZeroProver`/`CCIPProver`/`CCTPProver` use a strict domain->chainId map with no fallback, so `LAYERZERO_DOMAIN_CONFIG`/`CCIP_DOMAIN_CONFIG`/`CCTP_DOMAIN_CONFIG` must enumerate every origin chain accepted.
- `AGGREGATOR_PROVER_MEMBERS` - Ordered, comma-separated member prover addresses
  for `AggregatorProver` (max 8). Each element may be either a 20-byte address
  (`0x` + 40 hex chars, the form operators will normally write) or a full
  32-byte `bytes32` (`0x` + 64 hex chars); the 20-byte form is left-padded
  automatically. **Order is priority** — the first member with a non-zero
  claimant wins. Unset or empty (the empty string) skips aggregator
  deployment; any other malformed value (wrong element length, a trailing
  comma, etc.) now **fails the deploy loudly** rather than silently
  skipping deployment the way an unparseable value once did.
  **The member set is mixed into the aggregator's CREATE3 salt**
  (`getAggregatorProverSalt` = root salt + name + `keccak256(abi.encode(members))`),
  so changing the list — or just its order — re-derives a new aggregator
  address on its own, without touching `SALT` or any other prover's address.
  The consequence is deliberate: the aggregator no longer lands at the same
  address on every chain when member sets differ per chain, which is honest,
  since the member set is a constructor arg that may legitimately differ.
- `AGGREGATOR_PROVER_ALLOW_UNVERIFIED_MEMBERS` - **Unsafe escape hatch.** When `true`,
  allows `AggregatorProver` members that were not deployed in the current run
  (i.e. not `ctx.hyperProver`/`metaProver`/`layerZeroProver`/`cctpProver`/`polymerProver`,
  nor the `CCIP_PROVER` prover). Read once in
  `run()` into `ctx.allowUnverifiedMembers`, so `validateAggregatorProverMembers`
  is a pure function of the context and tests set a struct field rather than
  mutating process-wide env state. The EVM-shape, non-zero, has-code,
  `chainIdByDomain`-presence, and `provenIntents`-shape checks still apply, but
  **domain-lane verification is skipped entirely** for members admitted this
  way — there is no per-lane check to skip to, because a member outside the
  matched set never reaches the domain-config loop. A `CCIPProver` does **not**
  need this hatch: name it in `CCIP_PROVER` and it is verified like the others
  (and setting the hatch does not skip those checks). Any member
  admitted via this hatch requires **out-of-band** verification of its domain
  table against the bridge operator's published values before deployment —
  leave the hatch unset unless you have done that audit.

## Integration Notes

- **Bridge Trust Model**: Multi-bridge architecture reduces single points of failure
- **Domain ID Mapping**: Careful distinction between chain IDs and bridge domain IDs
- **Vault Security**: Deterministic address calculation with replay protection
- **Execution Safety**: Isolated Executor prevents dangerous calls to EOAs
- **Gas Optimization**: Via-IR compilation and efficient storage layouts

When adding new bridge integrations, follow the `MessageBridgeProver` pattern and ensure proper domain ID mapping and message format standardization.
