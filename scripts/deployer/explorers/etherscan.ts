/**
 * Etherscan API V2 (https://docs.etherscan.io/contract-verification/verify-with-api):
 * one key for every chain, selected by `chainid`. Verified means
 * `getsourcecode` returns the contract's name and the pinned compiler.
 * Errors come back as HTTP 200 with `status: "0"` and the reason in `result`.
 */
import {
  bareHex,
  contractNameOf,
  describeTransient,
  type Explorer,
  fieldsOf,
  type HttpResult,
  isTransientStatus,
  send,
  type Session,
  type Step,
  textOf,
  withV,
} from './http'

export const ETHERSCAN_API = 'https://api.etherscan.io/v2/api'

/** `getsourcecode`'s ABI field for an address without verified source */
const NOT_VERIFIED = 'Contract source code not verified'

/**
 * How a `result` message is handled, first match wins. Key rejections come
 * first: "Too many invalid api key attempts, please try again later" is a
 * rejected key, not a rate limit.
 * https://docs.etherscan.io/common-error-messages
 * https://docs.etherscan.io/contract-verification/common-verification-errors
 */
const MESSAGES: Array<{
  pattern: RegExp
  handling: 'failed' | 'verified' | 'unverified' | 'transient' | 'resubmit'
}> = [
  {
    pattern: /invalid api key|missing api key|api key missing/i,
    handling: 'failed',
  },
  { pattern: /pass - verified|already verified/i, handling: 'verified' },
  { pattern: /source code not verified/i, handling: 'unverified' },
  { pattern: /pending in queue|in progress/i, handling: 'transient' },
  // Deployment not indexed yet, or a lost submission
  {
    pattern: /unable to locate contractcode|unknown uid/i,
    handling: 'resubmit',
  },
  {
    pattern: /rate limit|temporary error|timeout|try again/i,
    handling: 'transient',
  },
]

function apiUrl(session: Session, query: Record<string, string>): string {
  const params = new URLSearchParams({
    chainid: session.request.chainId,
    module: 'contract',
    ...query,
  })

  return `${ETHERSCAN_API}?${params}`
}

function check(session: Session): Promise<Step> {
  const url = apiUrl(session, {
    action: 'getsourcecode',
    address: session.request.address,
    apikey: session.apiKey ?? '',
  })

  return send(session, url).then((http) => readSource(session, http))
}

function readSource(session: Session, http: HttpResult): Step {
  const reply = readReply(http)

  if (reply.kind !== 'ok') {
    return reply.step
  }

  const [source] = Array.isArray(reply.result) ? reply.result : []
  const fields = fieldsOf(source)
  const name = textOf(fields.ContractName)
  const compiler = textOf(fields.CompilerVersion)
  const expectedName = contractNameOf(session.request.contract)
  const expectedCompiler = withV(session.request.compilerVersion)

  if (!name || textOf(fields.ABI) === NOT_VERIFIED) {
    return { kind: 'unverified', detail: 'etherscan: not verified' }
  }

  if (name === expectedName && compiler === expectedCompiler) {
    return {
      kind: 'verified',
      detail: `etherscan: verified as ${name} (${compiler})`,
    }
  }

  // Etherscan takes no second verification of a verified address
  return {
    kind: 'failed',
    detail: `etherscan: verified as ${name} (${compiler}), expected ${expectedName} (${expectedCompiler})`,
  }
}

function submit(session: Session): Promise<Step> {
  const { address, contract, compilerVersion, constructorArgs } =
    session.request
  const url = apiUrl(session, { action: 'verifysourcecode' })
  // The key travels in the body, never in a URL a log could show
  const body = new URLSearchParams({
    apikey: session.apiKey ?? '',
    contractaddress: address,
    sourceCode: JSON.stringify(session.request.standardJsonInput),
    codeformat: 'solidity-standard-json-input',
    contractname: contract,
    compilerversion: withV(compilerVersion),
    constructorArguments: bareHex(constructorArgs),
  })

  return send(session, url, { method: 'POST', body }).then(readSubmission)
}

function readSubmission(http: HttpResult): Step {
  const reply = readReply(http)

  if (reply.kind !== 'ok') {
    return reply.step
  }

  const guid = textOf(reply.result)

  return guid
    ? { kind: 'submitted', ticket: guid, detail: `etherscan: guid ${guid}` }
    : { kind: 'failed', detail: 'etherscan: submission returned no guid' }
}

function poll(session: Session, guid: string): Promise<Step> {
  const url = apiUrl(session, {
    action: 'checkverifystatus',
    guid,
    apikey: session.apiKey ?? '',
  })

  return send(session, url).then(readStatus)
}

/** `checkverifystatus` answers with a message whether `status` is 1 or 0 */
function readStatus(http: HttpResult): Step {
  const reply = readReply(http)

  return reply.kind === 'ok' ? classify(textOf(reply.result)) : reply.step
}

type Reply = { kind: 'ok'; result: unknown } | { kind: 'step'; step: Step }

/** A `status: "1"` result, or the step its transport error or message calls for */
function readReply(http: HttpResult): Reply {
  if (http.kind === 'error' || isTransientStatus(http.status)) {
    return { kind: 'step', step: describeTransient('etherscan', http) }
  }

  const body = fieldsOf(http.body)

  if (http.status !== 200 || typeof http.body !== 'object') {
    return { kind: 'step', step: describeTransient('etherscan', http) }
  }

  return body.status === '1'
    ? { kind: 'ok', result: body.result }
    : { kind: 'step', step: classify(textOf(body.result)) }
}

function classify(message: string): Step {
  const detail = `etherscan: ${message}`
  const known = MESSAGES.find(({ pattern }) => pattern.test(message))

  switch (known?.handling) {
    case 'verified':
      return { kind: 'verified', detail }
    case 'unverified':
      return { kind: 'unverified', detail }
    case 'transient':
      return { kind: 'transient', detail }
    case 'resubmit':
      return { kind: 'transient', resubmit: true, detail }
    default:
      // Bytecode mismatch, unsupported compiler, rejected key and anything unrecognised
      return { kind: 'failed', detail }
  }
}

export const etherscan: Explorer = { requiresKey: true, check, submit, poll }
