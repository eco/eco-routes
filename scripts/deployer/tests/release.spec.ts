import * as fs from 'fs'
import * as path from 'path'
import { checkRelease, publishingRefs, type Run } from '../release'
import { checkout, release, removeScratch, tempDir } from './harness'

// The release compiles the fixture project twice
jest.setTimeout(180_000)

afterAll(removeScratch)

const COMMIT = '1111111111111111111111111111111111111111'
const DEPLOY_TAG = '2222222222222222222222222222222222222222'
const RUN = 'https://github.com/eco/eco-routes/actions/runs/1/attempts/1'

interface World {
  draft: boolean
  ref: string
  /** The runs whose attestations a file carries */
  runsOf: (file: string) => string[]
  head: string
}

const OTHER_RUN = 'https://github.com/eco/eco-routes/actions/runs/2/attempts/1'

const published: World = {
  draft: false,
  ref: 'refs/heads/main',
  runsOf: () => [RUN],
  head: DEPLOY_TAG,
}

/** gh and git as a published release run from its deploy tag would answer */
function runner(dir: string, world: World = published): Run {
  return (command, args) => {
    if (command === 'gh' && args[0] === 'release') {
      return JSON.stringify({ tagName: 'v1.0.0', isDraft: world.draft })
    }

    if (command === 'gh') {
      const file = path.basename(args[2])

      return JSON.stringify(
        world.runsOf(file).map((runInvocationURI) => ({
          verificationResult: {
            signature: {
              certificate: {
                sourceRepositoryRef: world.ref,
                sourceRepositoryDigest: COMMIT,
                runInvocationURI,
              },
            },
          },
        })),
      )
    }

    const answers: Record<string, string> = {
      'rev-parse HEAD': `${world.head}\n`,
      'rev-parse refs/tags/deploy/v1.0.0^{commit}': `${DEPLOY_TAG}\n`,
      'rev-parse HEAD^': `${COMMIT}\n`,
      'show HEAD:release/addresses.json': fs.readFileSync(
        path.join(dir, 'addresses.json'),
        'utf8',
      ),
    }

    return answers[args.join(' ')]
  }
}

/** A copy of the release's assets to tamper with */
function copyOf(dir: string): string {
  const copy = tempDir('deployer-assets-')
  fs.cpSync(dir, copy, { recursive: true })

  return copy
}

describe('checkRelease', () => {
  const built = release(checkout(), '1.0.0')
  const check = (dir: string, world?: World) =>
    checkRelease({ version: '1.0.0', dir }, runner(dir, world), 'e')

  it('accepts a published, attested release run from its deploy tag', () => {
    expect(check(built.dir).addresses).toEqual(built.addresses)
  })

  it('accepts a release published from its maintenance branch', () => {
    expect(publishingRefs('1.0.0')).toEqual([
      'refs/heads/main',
      'refs/heads/releases/1.0.x',
    ])
    expect(() =>
      check(built.dir, { ...published, ref: 'refs/heads/releases/1.0.x' }),
    ).not.toThrow()
  })

  it('refuses a draft', () => {
    expect(() => check(built.dir, { ...published, draft: true })).toThrow(
      'v1.0.0 is not a published release',
    )
  })

  it('refuses an attestation from another branch, or assets no single run attested', () => {
    expect(() =>
      check(built.dir, { ...published, ref: 'refs/heads/releases/1.1.x' }),
    ).toThrow(
      'no attestation from a run of refs/heads/main or refs/heads/releases/1.0.x',
    )
    expect(() =>
      check(built.dir, {
        ...published,
        runsOf: (file) => (file === 'wiring.json' ? [OTHER_RUN] : [RUN]),
      }),
    ).toThrow('no single release run attested every asset of v1.0.0')
  })

  it('refuses attestations that name no run of this repository', () => {
    const foreign = RUN.replace('eco/eco-routes', 'eco/other')

    expect(() =>
      check(built.dir, { ...published, runsOf: () => [''] }),
    ).toThrow('no attestation from a run of')
    expect(() =>
      check(built.dir, { ...published, runsOf: () => [foreign] }),
    ).toThrow('no attestation from a run of')
  })

  it('accepts assets attested again by a re-run of the publish job', () => {
    expect(() =>
      check(built.dir, {
        ...published,
        runsOf: (file) =>
          file === 'wiring.json'
            ? [OTHER_RUN, RUN]
            : [RUN.replace('/attempts/1', '/attempts/2')],
      }),
    ).not.toThrow()
  })

  it('refuses a tampered asset before asking GitHub anything', () => {
    const tampered = copyOf(built.dir)
    fs.appendFileSync(path.join(tampered, 'wiring.json'), ' ')

    expect(() => check(tampered)).toThrow(
      'wiring.json does not have the hash the release lists',
    )
  })

  it('refuses to run from anything but the deploy tag', () => {
    expect(() => check(built.dir, { ...published, head: COMMIT })).toThrow(
      `the deployer must run from deploy/v1.0.0, not ${COMMIT}`,
    )
  })
})
