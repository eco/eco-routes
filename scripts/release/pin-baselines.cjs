const { execFileSync } = require("node:child_process")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const { setTimeout: delay } = require("node:timers/promises")
const { isDeepStrictEqual } = require("node:util")

// Alchemy network slugs from deployments/chains.json at fbad4e3.
const NETWORKS = {
  1: "eth-mainnet",
  10: "opt-mainnet",
  56: "bnb-mainnet",
  130: "unichain-mainnet",
  137: "polygon-mainnet",
  143: "monad-mainnet",
  146: "sonic-mainnet",
  480: "worldchain-mainnet",
  999: "hyperliquid-mainnet",
  2020: "ronin-mainnet",
  4663: "robinhood-mainnet",
  5042: "arc-mainnet",
  8453: "base-mainnet",
  9745: "plasma-mainnet",
  33002: "zerointerop-mainnet",
  42161: "arb-mainnet",
  42220: "celo-mainnet",
  57073: "ink-mainnet",
}
const TRON = "728126428"
const ADDRESS = /^0x[0-9a-f]{40}$/i
const HASH = /^0x[0-9a-f]{64}$/i
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i
const BYTECODE = /^0x(?:[0-9a-fA-F]{2})+$/
const isHex = (value, pattern) =>
  typeof value === "string" && pattern.test(value)

function alchemyRpc(apiKey, request = globalThis.fetch) {
  return async (chain, method, params) => {
    if (!Object.hasOwn(NETWORKS, chain))
      throw new Error(`No Alchemy EVM network configured for chain ${chain}`)
    if (!apiKey?.trim())
      throw new Error("ALCHEMY_API_KEY is required for pin baseline checks")
    const url = `https://${NETWORKS[chain]}.g.alchemy.com/v2/${encodeURIComponent(apiKey)}`
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    const label = `Alchemy RPC ${chain} ${method}`

    for (let attempt = 0; ; attempt++) {
      const response = await request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {
        // Transport errors can contain the credential-bearing URL.
        throw new Error(`${label} request failed`)
      })
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        await response.body?.cancel().catch(() => {})
        await delay(250 * 2 ** attempt)
        continue
      }
      if (!response.ok) throw new Error(`${label} HTTP ${response.status}`)
      const payload = await response.json().catch(() => {
        throw new Error(`${label} returned invalid JSON`)
      })
      if (
        payload?.jsonrpc !== "2.0" ||
        payload.id !== 1 ||
        Object.hasOwn(payload, "error") ||
        !Object.hasOwn(payload, "result")
      ) {
        throw new Error(`${label} did not return a result`)
      }
      return payload.result
    }
  }
}

function record(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`)
  return value
}

const UINT32_MAX = (1n << 32n) - 1n
const UINT64_MAX = (1n << 64n) - 1n
const isUint = (value, max) =>
  typeof value === "string" &&
  value.length <= 20 &&
  /^(?:0|[1-9]\d*)$/.test(value) &&
  BigInt(value) <= max

// Commitments use canonical ABI JSON. Wiring may use mixed-case addresses.
function pinValue(arg, value, wiring = false) {
  const isAddress = (address) =>
    isHex(address, ADDRESS) && (wiring || address === address.toLowerCase())
  if (arg !== "lzConfig")
    return isAddress(value) ? value.toLowerCase() : undefined
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined

  const {
    sendLibrary,
    receiveLibrary,
    executor,
    maxMessageSizes,
    requiredDVNs,
    sendConfirmations,
    receiveConfirmations,
  } = value
  if (
    Object.keys(value).length !== 7 ||
    !isAddress(sendLibrary) ||
    !isAddress(receiveLibrary) ||
    !isAddress(executor) ||
    !Array.isArray(maxMessageSizes) ||
    !maxMessageSizes.every((size) => isUint(size, UINT32_MAX)) ||
    !Array.isArray(requiredDVNs) ||
    !requiredDVNs.every(isAddress) ||
    !isUint(sendConfirmations, UINT64_MAX) ||
    !Array.isArray(receiveConfirmations) ||
    !receiveConfirmations.every((confirmations) =>
      isUint(confirmations, UINT64_MAX),
    )
  )
    return undefined
  if (!wiring) return value

  return {
    sendLibrary: sendLibrary.toLowerCase(),
    receiveLibrary: receiveLibrary.toLowerCase(),
    executor: executor.toLowerCase(),
    maxMessageSizes,
    requiredDVNs: requiredDVNs.map((address) => address.toLowerCase()),
    sendConfirmations,
    receiveConfirmations,
  }
}

function ledger(file, label, legacy = false) {
  const commitments = record(file, label).pinCommitments
  if (legacy && commitments === undefined) return {}
  const byChain = record(commitments, `${label} pinCommitments`)

  for (const [chain, addresses] of Object.entries(byChain)) {
    if (!/^[1-9]\d*$/.test(chain))
      throw new Error(`${label} has an invalid chain ID`)
    for (const [address, pins] of Object.entries(
      record(addresses, `${label} chain ${chain}`),
    )) {
      if (!isHex(address, ADDRESS) || address !== address.toLowerCase())
        throw new Error(`${label} has an invalid address key on chain ${chain}`)
      const entries = Object.entries(
        record(pins, `${label} ${chain} ${address}`),
      )
      if (
        !entries.length ||
        entries.some(([arg, pin]) => pinValue(arg, pin) === undefined)
      )
        throw new Error(
          `${label} has invalid constructor pins for ${chain} ${address}`,
        )
    }
  }
  return byChain
}

async function checkPinBaselines(wiring, candidate, previous, rpc) {
  const current = ledger(candidate, "Candidate addresses.json")
  const prior = ledger(previous, "Previous addresses.json", true)
  for (const [chain, rows] of Object.entries(prior)) {
    for (const [address, inputs] of Object.entries(rows)) {
      const next = current[chain]?.[address]
      if (!isDeepStrictEqual(inputs, next)) {
        throw new Error(
          `${chain} ${address}: does not preserve previous commitment`,
        )
      }
    }
  }

  const chains = record(record(wiring, "Wiring").chains, "Wiring chains")

  for (const [chain, details] of Object.entries(chains)) {
    if (chain === TRON) continue
    if (!/^[1-9]\d*$/.test(chain))
      throw new Error("Wiring has an invalid chain ID")
    const contracts = record(
      record(details, `Wiring chain ${chain}`).contracts,
      `Contracts on ${chain}`,
    )
    let block

    for (const [name, contract] of Object.entries(contracts)) {
      const label = `${chain} ${name}`
      const {
        address,
        runtimeCodeHash,
        constructor: args,
      } = record(contract, label)
      if (!isHex(address, ADDRESS)) throw new Error(`${label}: invalid address`)
      const target = address.toLowerCase()
      const pins = current[chain]?.[target]
      const baseline = prior[chain]?.[target]
      if (!pins) continue
      const constructor = record(args, `${label} constructor`)
      for (const [arg, pin] of Object.entries(pins)) {
        if (!isDeepStrictEqual(pinValue(arg, constructor[arg], true), pin))
          throw new Error(
            `${label}: constructor pin ${arg} does not match wiring`,
          )
      }
      if (baseline) continue
      if (runtimeCodeHash !== undefined && !isHex(runtimeCodeHash, HASH))
        throw new Error(`${label}: invalid runtimeCodeHash`)

      if (block === undefined) {
        block = await rpc(chain, "eth_blockNumber", [])
        if (!isHex(block, QUANTITY))
          throw new Error(`${chain}: invalid RPC block number`)
      }
      const code = await rpc(chain, "eth_getCode", [target, block])
      if (code === "0x") continue
      if (!isHex(code, BYTECODE))
        throw new Error(`${label}: invalid bytecode result at block ${block}`)
      if (runtimeCodeHash === undefined)
        throw new Error(`${label}: missing runtimeCodeHash`)
      let codeHash
      try {
        codeHash = execFileSync("cast", ["keccak"], {
          input: code,
          encoding: "utf8",
          timeout: 5_000,
          maxBuffer: 1024,
        }).trim()
      } catch {
        throw new Error(`${label}: Foundry cast keccak failed`)
      }
      if (!isHex(codeHash, HASH))
        throw new Error(`${label}: invalid hash from Foundry cast keccak`)
      if (codeHash.toLowerCase() !== runtimeCodeHash.toLowerCase())
        throw new Error(
          `${label}: live runtime hash does not match wiring at block ${block}`,
        )
    }
  }
}

function loadJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    throw new Error(`Cannot read ${label} as JSON`)
  }
}

async function main(directory, previousPath) {
  if (!directory)
    throw new Error(
      "Usage: node scripts/release/pin-baselines.cjs <candidate-dir> [<previous-addresses.json>]",
    )
  const wiring = loadJson(
    join(directory, "dist", "wiring.json"),
    "candidate wiring.json",
  )
  const candidate = loadJson(
    join(directory, "dist", "addresses.json"),
    "candidate addresses.json",
  )
  const previous = previousPath
    ? loadJson(previousPath, "previous addresses.json")
    : {}
  await checkPinBaselines(
    wiring,
    candidate,
    previous,
    alchemyRpc(process.env.ALCHEMY_API_KEY),
  )
}

module.exports = { alchemyRpc, checkPinBaselines, pinValue }

if (require.main === module) {
  main(process.argv[2], process.argv[3]).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
