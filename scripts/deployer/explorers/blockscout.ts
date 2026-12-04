/**
 * A chain's own Blockscout instance, REST API v2
 * (https://docs.blockscout.com/api-reference, routes in
 * blockscout/blockscout apps/block_scout_web smart_contracts_api_v2_router.ex).
 * Verified means `/api/v2/smart-contracts/{address}` reports `is_verified`.
 * The standard-input endpoint only queues the job and reports its outcome
 * over a websocket, so polling reads `is_verified` until the budget runs out.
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

const STARTED = 'Smart-contract verification started'
const ALREADY_VERIFIED = 'Already verified'

/** The instance's endpoint, with the optional key as Blockscout takes it */
function apiUrl(session: Session, path: string): string | undefined {
  const base = session.request.explorer.url?.replace(/\/+$/, '')

  if (!base) {
    return undefined
  }

  const url = `${base}/api/v2/smart-contracts/${session.request.address}${path}`

  return session.apiKey
    ? `${url}?${new URLSearchParams({ apikey: session.apiKey })}`
    : url
}

const NO_URL: Step = {
  kind: 'failed',
  detail: 'blockscout: the chain file gives no instance url',
}

function check(session: Session): Promise<Step> {
  const url = apiUrl(session, '')

  return url ? send(session, url).then(readContract) : Promise.resolve(NO_URL)
}

function readContract(http: HttpResult): Step {
  if (http.kind === 'error' || isTransientStatus(http.status)) {
    return describeTransient('blockscout', http)
  }

  const body = fieldsOf(http.body)

  if (http.status === 200 && body.is_verified === true) {
    return {
      kind: 'verified',
      detail: `blockscout: verified as ${textOf(body.name)} (${textOf(body.compiler_version)})`,
    }
  }

  if (http.status === 200) {
    return { kind: 'unverified', detail: 'blockscout: not verified' }
  }

  // Not indexed yet: "Not found"
  if (http.status === 404) {
    return { kind: 'transient', detail: describeError(http) }
  }

  return readRejection(http)
}

function submit(session: Session): Promise<Step> {
  const url = apiUrl(session, '/verification/via/standard-input')

  if (!url) {
    return Promise.resolve(NO_URL)
  }

  const { contract, compilerVersion, constructorArgs, standardJsonInput } =
    session.request
  const form = new FormData()

  form.append('compiler_version', withV(compilerVersion))
  form.append('contract_name', contractNameOf(contract))
  form.append('autodetect_constructor_args', 'false')
  form.append('constructor_args', bareHex(constructorArgs))
  // Blockscout picks the upload whose content type is application/json
  form.append(
    'files[0]',
    new Blob([JSON.stringify(standardJsonInput)], {
      type: 'application/json',
    }),
    'standard-json-input.json',
  )

  return send(session, url, { method: 'POST', body: form }).then((http) =>
    readSubmission(session, http),
  )
}

function readSubmission(session: Session, http: HttpResult): Step {
  if (http.kind === 'error' || isTransientStatus(http.status)) {
    return describeTransient('blockscout', http)
  }

  const message = textOf(fieldsOf(http.body).message)

  if (http.status === 200 && message === STARTED) {
    return {
      kind: 'submitted',
      ticket: session.request.address,
      detail: `blockscout: ${message}`,
    }
  }

  if (http.status === 200 && message === ALREADY_VERIFIED) {
    return { kind: 'verified', detail: `blockscout: ${message}` }
  }

  // Not indexed yet: "Address is not a smart-contract"
  if (http.status === 404) {
    return { kind: 'transient', detail: describeError(http) }
  }

  return readRejection(http)
}

/** The queued job lands as `is_verified`; until then the contract reads unverified */
function poll(session: Session): Promise<Step> {
  return check(session).then((step) =>
    step.kind === 'unverified'
      ? { kind: 'transient', detail: 'blockscout: verification not finished' }
      : step,
  )
}

/** A refusal: JSON from the instance is final, anything else (a proxy's challenge page) is not */
function readRejection(http: Extract<HttpResult, { kind: 'response' }>): Step {
  return typeof http.body === 'object'
    ? { kind: 'failed', detail: describeError(http) }
    : { kind: 'transient', detail: describeError(http) }
}

function describeError(
  http: Extract<HttpResult, { kind: 'response' }>,
): string {
  const message = textOf(fieldsOf(http.body).message)

  return message
    ? `blockscout: HTTP ${http.status}: ${message}`
    : `blockscout: HTTP ${http.status}`
}

export const blockscout: Explorer = { requiresKey: false, check, submit, poll }
