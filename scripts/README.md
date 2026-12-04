# Eco-Routes Scripts

Operational scripts for the Eco-Routes protocol.

Use the `Deploy` workflow (`.github/workflows/deploy.yml`) to deploy Routes
release contracts. It runs `deployer/` from a release's `deploy/v<version>`
tag. For Anvil setup, see [Local development](../README.md#local-development).

## Directory Structure

- `DeployGatewayERC20Factory.s.sol` + `deployGatewayERC20Factories.sh` —
  Deploys the GatewayERC20 factory across chains (see PR #381). This factory
  is outside the Routes release topology. The shell script wraps Foundry per chain:

  ```bash
  PRIVATE_KEY=... SALT=... ./scripts/deployGatewayERC20Factories.sh
  ```

- `release/` — The release build, run by `.github/workflows/release.yml`.
  `build.ts` compiles and versions the contracts, derives their EVM and Tron
  addresses, and publishes `dist/service-addresses.json` from
  `release/topology.json`. It resolves Solana peers from the pinned SVM release.
  The local build stamps the working tree, so run it on a clean checkout:

  ```bash
  yarn release:build --version 2.13.0 --commit "$(git rev-parse HEAD)" \
    --deployer <address of the account that deploys>
  ```

  The hosted Release workflow checks live Solana peer compatibility before
  accepting a candidate. The `3.4.0` pin is for previews only.

- `deployer/` — The production deployer, run by `.github/workflows/deploy.yml`
  and `verify.yml` as `yarn -s deployer <check|plan|apply|verify|inventory>`.
  It deploys a published release at its addresses to the chains in
  `deployments/chains.json`, after a fork replay of every deployment and an
  approved plan hash. Every command prints redacted output only. See
  [`skills/routes-evm-deploy`](../skills/routes-evm-deploy/SKILL.md).

- `tron/` — Intent smoke tests, energy rental, and the standalone prover
  scripts used by [`routes-deployer-cli`](https://github.com/eco/routes-deployer-cli).
  They support deployments paired with that tool and PolymerProverTron, which
  is not in the Routes release topology. Use `Deploy` for contracts in a
  published Routes release.

## Releases

The release process (a manually started workflow that fixes versions and
addresses and publishes the assets) is documented in
[`RELEASE.md`](../RELEASE.md) at the repo root. The `scripts/release/` build
above is the piece that lives here.

## CCTP relay (reference)

`npx tsx scripts/cctp/relay.ts --env testnet --source-domain <cctp domain> --tx-hash <source tx> --dest-rpc <url>`

Polls Iris (`/v2/messages/{domain}?transactionHash=`), decodes and simulates
`receiveMessage` on the destination, then prints an `ecocast send …` line to submit with
the `eco-ops` keystore. It never signs. For a Solana destination, use
`cctp-relay` in eco-routes-svm.
