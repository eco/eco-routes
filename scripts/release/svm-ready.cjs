const { createHash } = require("node:crypto")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const { setTimeout: delay } = require("node:timers/promises")

// The approved publish job must run checked-in code, without installing packages.
const ACCOUNT_LAYOUTS = {
  hyper_prover: {
    discriminator: "9b0caae01efacc82",
    width: 32,
    limit: 20,
    tail: 0,
  },
  layerzero_prover: {
    discriminator: "8230f7f4b6bf1e1a",
    width: 44,
    limit: 32,
    tail: 32,
  },
  cctp_prover: {
    discriminator: "9b0caae01efacc82",
    width: 44,
    limit: 32,
    tail: 0,
  },
}
const SYSTEM_PROGRAM = "11111111111111111111111111111111"
const PUBLIC_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

function alchemyReadAccounts(apiKey, request = globalThis.fetch) {
  if (!apiKey?.trim())
    throw new Error("ALCHEMY_API_KEY is required for Solana readiness")
  const url = `https://solana-mainnet.g.alchemy.com/v2/${encodeURIComponent(apiKey)}`

  return async (keys) => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [keys, { commitment: "finalized", encoding: "base64" }],
    })
    for (let attempt = 0; ; attempt++) {
      const response = await request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {
        // A transport error can include the credential-bearing URL.
        throw new Error("Alchemy Solana RPC request failed")
      })
      if (
        (response.status === 429 ||
          (response.status >= 500 && response.status < 600)) &&
        attempt < 2
      ) {
        await response.body?.cancel().catch(() => {})
        await delay(250 * 2 ** attempt)
        continue
      }
      if (!response.ok)
        throw new Error(`Alchemy Solana RPC HTTP ${response.status}`)
      const payload = await response.json().catch(() => {
        throw new Error("Alchemy Solana RPC returned invalid JSON")
      })
      if (payload?.error || !Array.isArray(payload?.result?.value)) {
        throw new Error("Alchemy Solana RPC did not return peer accounts")
      }
      return payload.result.value
    }
  }
}

async function checkSvmReadiness(svm, archive, readAccounts) {
  if (
    !svm ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(svm.version) ||
    !Array.isArray(svm.readiness)
  ) {
    throw new Error(
      "The reviewed candidate lacks a pinned Solana readiness plan",
    )
  }
  const digest = createHash("sha256").update(archive).digest("hex")
  if (digest !== svm.programIdsSha256) {
    throw new Error(
      "Archived Solana program IDs do not match the reviewed manifest",
    )
  }
  const programs = JSON.parse(archive.toString("utf8"))
  const checks = svm.readiness.map(({ name, key, expected }) => {
    const layout = Object.hasOwn(ACCOUNT_LAYOUTS, name) && ACCOUNT_LAYOUTS[name]
    const program = programs?.[name]?.address
    if (
      !layout ||
      !PUBLIC_KEY.test(key) ||
      !PUBLIC_KEY.test(program) ||
      !Array.isArray(expected) ||
      expected.length === 0 ||
      expected.length > layout.limit
    ) {
      throw new Error("Invalid Solana readiness plan in the reviewed manifest")
    }
    return { name, key, expected, layout, program }
  })
  if (checks.length === 0) return []

  const accounts = await readAccounts(checks.map(({ key }) => key))
  if (accounts.length !== checks.length) {
    throw new Error("Solana RPC returned an incomplete peer account response")
  }
  return checks.map(({ name, expected, layout, program }, index) => {
    const account = accounts[index]
    if (account === null) return `${name}: not initialized`
    const data = accountData(name, account)
    if (account.owner === SYSTEM_PROGRAM && data.length === 0) {
      return `${name}: not initialized`
    }
    const actual = accountRows(name, layout, program, account.owner, data)
    if (
      actual.length !== expected.length ||
      actual.some((peer, i) => peer !== expected[i])
    ) {
      throw new Error(
        `SVM v${svm.version}: ${name} is initialized with different peers. Publish fresh SVM program IDs and update svmVersion before releasing.`,
      )
    }
    return `${name}: initialized with matching peers`
  })
}

function accountData(name, account) {
  if (
    account?.executable !== false ||
    !Array.isArray(account.data) ||
    account.data[1] !== "base64" ||
    typeof account.data[0] !== "string"
  ) {
    throw new Error(`Solana RPC returned an invalid ${name} config`)
  }
  const data = Buffer.from(account.data[0], "base64")
  if (data.toString("base64") !== account.data[0]) {
    throw new Error(`Solana RPC returned an invalid ${name} config`)
  }
  return data
}

function accountRows(name, layout, program, owner, data) {
  const invalid = () =>
    new Error(`Solana RPC returned an invalid ${name} config`)
  if (
    owner !== program ||
    data.length < 12 ||
    data.subarray(0, 8).toString("hex") !== layout.discriminator
  ) {
    throw invalid()
  }
  const count = data.readUInt32LE(8)
  if (
    count > layout.limit ||
    data.length < 12 + count * layout.width + layout.tail
  ) {
    throw invalid()
  }
  return Array.from({ length: count }, (_, i) => {
    const offset = 12 + i * layout.width
    return data.subarray(offset, offset + layout.width).toString("hex")
  }).sort()
}

async function main(directory) {
  if (!directory)
    throw new Error(
      "Usage: node scripts/release/svm-ready.cjs <workflow candidate directory>",
    )
  const readAccounts = alchemyReadAccounts(process.env.ALCHEMY_API_KEY)
  const { svm } = JSON.parse(
    readFileSync(join(directory, "dist", "release-manifest.json"), "utf8"),
  )
  const archive = readFileSync(join(directory, "svm-program-ids.json"))
  const statuses = await checkSvmReadiness(svm, archive, readAccounts)
  statuses.forEach((status) => console.log(status))
}

module.exports = { alchemyReadAccounts, checkSvmReadiness }

if (require.main === module) {
  main(process.argv[2]).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
