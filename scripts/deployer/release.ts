/**
 * `check`: a downloaded release is trusted only after it proves where it came
 * from. Every asset must carry an attestation by eco/eco-routes' release
 * workflow for the commit the manifest names, all from one run on `main` or
 * the version's maintenance branch; the release must be published; the
 * assets must agree with each other (`verifyDist`); and the deployer must run
 * from the release's `deploy/v<version>` tag.
 */
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { verifyDist } from '../release/build'
import { contractName } from '../release/config'
import { parseProtocolPins, PROTOCOL_PINS } from '../release/protocol-pins'
import { RESOLVED_INSTANCES } from '../release/svm'
import type { Artifact, LoadedRelease, ReleaseManifest } from './types'

export const REPOSITORY = 'eco/eco-routes'
export const RELEASE_WORKFLOW = `${REPOSITORY}/.github/workflows/release.yml`

const MANIFEST = 'release-manifest.json'
const CHECKSUMS = 'SHA256SUMS'
const SERVICE_ADDRESSES = 'service-addresses.json'

/** Runs `gh` or `git` and returns stdout; throws on a non-zero exit */
export type Run = (command: 'gh' | 'git', args: string[]) => string

export interface CheckInput {
  version: string
  dir: string
  /** The previous release's manifest, checksums and service addresses, when the manifest names one */
  previousDir?: string
}

const sha256 = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex')

const readJson = <T>(dir: string, file: string): T =>
  JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))

/** The release's assets as the deployer reads them; `checkRelease` must have accepted `dir` */
export function loadRelease(dir: string): LoadedRelease {
  const manifestBytes = fs.readFileSync(path.join(dir, MANIFEST))
  const manifest: ReleaseManifest = JSON.parse(manifestBytes.toString('utf8'))
  const config = readJson<LoadedRelease['config']>(
    dir,
    fs.existsSync(path.join(dir, RESOLVED_INSTANCES))
      ? RESOLVED_INSTANCES
      : 'instances.json',
  )
  const released = Array.from(
    new Set(Object.values(config.production).map(({ contract }) => contract)),
  )
  const topology = readJson<LoadedRelease['topology']>(dir, 'topology.json')

  return {
    dir,
    version: manifest.version,
    manifest,
    manifestSha256: sha256(manifestBytes),
    addresses: readJson(dir, 'addresses.json'),
    config,
    topology,
    protocolPins: parseProtocolPins(readJson(dir, PROTOCOL_PINS), topology),
    artifacts: Object.fromEntries(
      released.map((contract) => [
        contract,
        readJson<Artifact>(dir, `${contractName(contract)}.artifact.json`),
      ]),
    ),
    standardJsonInput: (contract) =>
      readJson(dir, `${contractName(contract)}.standard-json-input.json`),
  }
}

/** The branches allowed to publish `version`: `main` and its maintenance line */
export function publishingRefs(version: string): string[] {
  const [major, minor] = version.split('.')

  return ['refs/heads/main', `refs/heads/releases/${major}.${minor}.x`]
}

interface Certificate {
  sourceRepositoryRef?: string
  sourceRepositoryDigest?: string
  runInvocationURI?: string
}

/** The signing certificate of every attestation `gh attestation verify --format json` accepted */
function certificatesOf(output: string): Certificate[] {
  const results: unknown = JSON.parse(output)
  if (!Array.isArray(results)) return []

  return results.map(
    (result) => result?.verificationResult?.signature?.certificate ?? {},
  )
}

/** A run's URI without its attempt: a re-run attempt of the reviewed run is the same run */
const runOf = (uri: string): string => uri.replace(/\/attempts\/\d+$/, '')

/** A run of this repository, the only evidence of which run attested a file */
const RUN_URI = new RegExp(
  `^https://github\\.com/${REPOSITORY}/actions/runs/\\d+(/attempts/\\d+)?$`,
)

/**
 * Every file in `dir` must have an attestation from the release workflow for
 * `commit`, on an allowed branch. Some one run must have attested every file,
 * so assets of another run (or another branch's run) cannot be mixed in. A
 * file may carry more attestations, e.g. from a re-run of the publish job.
 */
function checkAttestations(
  dir: string,
  files: string[],
  commit: string,
  version: string,
  run: Run,
): void {
  const allowed = publishingRefs(version)
  const runsPerFile = files.map((file) => {
    const certificates = certificatesOf(
      run('gh', [
        'attestation',
        'verify',
        path.join(dir, file),
        '--repo',
        REPOSITORY,
        '--signer-workflow',
        RELEASE_WORKFLOW,
        '--source-digest',
        commit,
        '--format',
        'json',
      ]),
    )
    const runs = certificates
      .filter(
        ({ sourceRepositoryRef, sourceRepositoryDigest, runInvocationURI }) =>
          allowed.includes(sourceRepositoryRef ?? '') &&
          sourceRepositoryDigest === commit &&
          RUN_URI.test(runInvocationURI ?? ''),
      )
      .map(({ runInvocationURI = '' }) => runOf(runInvocationURI))

    if (runs.length === 0) {
      throw new Error(
        `${file}: no attestation from a run of ${allowed.join(' or ')} at ${commit}`,
      )
    }

    return new Set(runs)
  })
  const [first = new Set<string>(), ...rest] = runsPerFile
  const common = Array.from(first).filter((candidate) =>
    rest.every((runs) => runs.has(candidate)),
  )

  if (common.length === 0) {
    throw new Error(`no single release run attested every asset of v${version}`)
  }
}

function checkPublished(version: string, run: Run): void {
  const view = JSON.parse(
    run('gh', [
      'release',
      'view',
      `v${version}`,
      '--repo',
      REPOSITORY,
      '--json',
      'isDraft,tagName',
    ]),
  )

  if (view.tagName !== `v${version}` || view.isDraft !== false) {
    throw new Error(`v${version} is not a published release`)
  }
}

/** The checkout must be `deploy/v<version>`, the stamped child of the released commit */
function checkDeployTag(
  dir: string,
  manifest: ReleaseManifest,
  run: Run,
): void {
  const head = run('git', ['rev-parse', 'HEAD']).trim()
  const tag = run('git', [
    'rev-parse',
    `refs/tags/deploy/v${manifest.version}^{commit}`,
  ]).trim()
  const parent = run('git', ['rev-parse', 'HEAD^']).trim()
  const stamped = run('git', ['show', 'HEAD:release/addresses.json'])

  if (head !== tag) {
    throw new Error(
      `the deployer must run from deploy/v${manifest.version}, not ${head}`,
    )
  }

  if (parent !== manifest.source.commit) {
    throw new Error(
      `deploy/v${manifest.version} is not stamped on the released commit ${manifest.source.commit}`,
    )
  }

  if (stamped !== fs.readFileSync(path.join(dir, 'addresses.json'), 'utf8')) {
    throw new Error(
      `deploy/v${manifest.version} holds other addresses than the release`,
    )
  }
}

/** The few assets of the previous release the plan reads, checked like the release's own */
function checkPrevious(previousDir: string, version: string, run: Run): void {
  const manifest = readJson<ReleaseManifest>(previousDir, MANIFEST)
  const sums = fs
    .readFileSync(path.join(previousDir, CHECKSUMS), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('  '))
  const listed = Object.fromEntries(sums.map(([hash, file]) => [file, hash]))
  const files = [MANIFEST, SERVICE_ADDRESSES]

  if (manifest.version !== version) {
    throw new Error(
      `the previous release's assets are v${manifest.version}, not v${version}`,
    )
  }

  for (const file of files) {
    if (
      listed[file] !== sha256(fs.readFileSync(path.join(previousDir, file)))
    ) {
      throw new Error(`previous ${file} does not match its SHA256SUMS`)
    }
  }

  checkAttestations(
    previousDir,
    [...files, CHECKSUMS],
    manifest.source.commit,
    version,
    run,
  )
}

/**
 * Everything `check` requires, in the order that fails cheapest first.
 * `prefix` is the vanity prefix of a test release; production uses the
 * release's constant.
 */
export function checkRelease(
  input: CheckInput,
  run: Run,
  prefix?: string,
): LoadedRelease {
  const { version, dir, previousDir } = input
  const manifest = readJson<ReleaseManifest>(dir, MANIFEST)

  if (manifest.version !== version) {
    throw new Error(`${dir} holds v${manifest.version}, not v${version}`)
  }

  checkPublished(version, run)
  checkAttestations(
    dir,
    fs.readdirSync(dir).sort(),
    manifest.source.commit,
    version,
    run,
  )
  checkDeployTag(dir, manifest, run)
  verifyDist(dir, prefix)

  if (manifest.previousVersion !== null) {
    if (!previousDir) {
      throw new Error(
        `v${version} follows v${manifest.previousVersion}: pass its assets with --previous`,
      )
    }

    checkPrevious(previousDir, manifest.previousVersion, run)
  }

  return loadRelease(dir)
}

/** The previous release's address map by chain, when there is one */
export function loadPreviousAddresses(
  previousDir: string | undefined,
): Record<string, Record<string, string>> {
  if (!previousDir) return {}

  return readJson<{ chains: Record<string, Record<string, string>> }>(
    previousDir,
    SERVICE_ADDRESSES,
  ).chains
}
