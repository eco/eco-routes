/**
 * Sourcify API v2 (https://sourcify.dev/server/api-docs/). Verified means a
 * runtime match at level `match` or better: `exact_match` is impossible with
 * the metadata hash disabled.
 */
import {
  describeTransient,
  type Explorer,
  fieldsOf,
  type HttpResult,
  isTransientStatus,
  send,
  type Session,
  type Step,
  textOf,
} from './http'

export const SOURCIFY_API = 'https://sourcify.dev/server'

const MATCHES = ['match', 'exact_match']

/** Job errors the next submission can outgrow: the chain's node lagging, or the server */
const TRANSIENT_JOB_ERRORS = [
  'cannot_fetch_bytecode',
  'contract_not_deployed',
  'internal_error',
  'job_abandoned',
]

function check(session: Session): Promise<Step> {
  const { chainId, address } = session.request

  return send(
    session,
    `${SOURCIFY_API}/v2/contract/${chainId}/${address}`,
  ).then(readContract)
}

function readContract(http: HttpResult): Step {
  if (http.kind === 'error' || isTransientStatus(http.status)) {
    return describeTransient('sourcify', http)
  }

  const runtimeMatch = textOf(fieldsOf(http.body).runtimeMatch)

  if (http.status === 200 && MATCHES.includes(runtimeMatch)) {
    return { kind: 'verified', detail: `sourcify: runtime ${runtimeMatch}` }
  }

  if (http.status === 200 || http.status === 404) {
    return { kind: 'unverified', detail: 'sourcify: not verified' }
  }

  return { kind: 'failed', detail: describeError(http) }
}

function submit(session: Session): Promise<Step> {
  const { chainId, address, standardJsonInput, compilerVersion, contract } =
    session.request

  return send(session, `${SOURCIFY_API}/v2/verify/${chainId}/${address}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stdJsonInput: standardJsonInput,
      compilerVersion,
      contractIdentifier: contract,
    }),
  }).then(readSubmission)
}

function readSubmission(http: HttpResult): Step {
  if (http.kind === 'error' || isTransientStatus(http.status)) {
    return describeTransient('sourcify', http)
  }

  const body = fieldsOf(http.body)
  const verificationId = textOf(body.verificationId)

  if (http.status === 202 && verificationId) {
    return {
      kind: 'submitted',
      ticket: verificationId,
      detail: `sourcify: job ${verificationId}`,
    }
  }

  if (http.status !== 409) {
    return { kind: 'failed', detail: describeError(http) }
  }

  // 409 is either an earlier verification or one still running
  return textOf(body.customCode) === 'already_verified'
    ? { kind: 'verified', detail: describeError(http) }
    : { kind: 'transient', detail: describeError(http) }
}

function poll(session: Session, verificationId: string): Promise<Step> {
  return send(session, `${SOURCIFY_API}/v2/verify/${verificationId}`).then(
    readJob,
  )
}

function readJob(http: HttpResult): Step {
  if (http.kind === 'error' || isTransientStatus(http.status)) {
    return describeTransient('sourcify', http)
  }

  if (http.status === 404) {
    return { kind: 'transient', resubmit: true, detail: describeError(http) }
  }

  if (http.status !== 200) {
    return { kind: 'failed', detail: describeError(http) }
  }

  const job = fieldsOf(http.body)

  if (job.isJobCompleted !== true) {
    return { kind: 'transient', detail: 'sourcify: job pending' }
  }

  const runtimeMatch = textOf(fieldsOf(job.contract).runtimeMatch)

  if (MATCHES.includes(runtimeMatch)) {
    return { kind: 'verified', detail: `sourcify: runtime ${runtimeMatch}` }
  }

  return readJobError(fieldsOf(job.error))
}

function readJobError(error: Record<string, unknown>): Step {
  const code = textOf(error.customCode)
  const detail = `sourcify: ${code || 'no match'}: ${textOf(error.message)}`

  if (code === 'already_verified') {
    return { kind: 'verified', detail }
  }

  if (TRANSIENT_JOB_ERRORS.includes(code)) {
    return { kind: 'transient', resubmit: true, detail }
  }

  return { kind: 'failed', detail }
}

function describeError(
  http: Extract<HttpResult, { kind: 'response' }>,
): string {
  const body = fieldsOf(http.body)
  const code = textOf(body.customCode)

  return code
    ? `sourcify: ${code}: ${textOf(body.message)}`
    : `sourcify: HTTP ${http.status}`
}

export const sourcify: Explorer = { requiresKey: false, check, submit, poll }
