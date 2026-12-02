import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

const workflow = (name: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', name), 'utf8')

/** The steps of a one-job workflow, comments removed, by step name */
function steps(name: string): Record<string, string> {
  const blocks = workflow(name)
    .replace(/^\s*#.*\n/gm, '')
    .split(/\n {6}- name: /)
    .slice(1)
  return Object.fromEntries(
    blocks.map((block) => [block.slice(0, block.indexOf('\n')), block]),
  )
}

const pin = (name: string, variable: string): string | undefined =>
  workflow(name).match(new RegExp(`^  ${variable}: "([^"]+)"$`, 'm'))?.[1]

describe('release workflow', () => {
  const text = workflow('release.yml')
  const release = steps('release.yml')
  const order = Object.keys(release)

  it('starts only by hand and is a dry run unless told otherwise', () => {
    expect(text).toMatch(
      /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}dry_run:\n(?: {8}.*\n)* {8}default: true\n/m,
    )
  })

  it('gives publication rights only to an approved, publishing run', () => {
    const [build, publish] = text.split('\n  publish:\n')

    expect(build).toMatch(/\n    permissions:\n      contents: read\n/)
    expect(build).toContain('persist-credentials: false')
    expect(build).not.toMatch(
      /contents: write|id-token: write|attestations: write|git push|gh release (create|edit)/,
    )
    expect(publish).toMatch(/\n    if: .*?!inputs\.dry_run/)
    expect(publish).toContain('\n    environment: release\n')
    expect(publish).not.toMatch(
      /yarn|npm|node |uses: foundry-rs|run: .*scripts\//,
    )
  })

  it('uses only the public deployer address during release', () => {
    expect(text).toContain('DEPLOYER: ${{ vars.DEPLOYER_ADDRESS }}')
    expect(text).not.toMatch(
      /DEPLOYER_PRIVATE_KEY|secrets\.PRIVATE_KEY|cast wallet/,
    )
  })

  const run = (name: string, cwd: string, env: NodeJS.ProcessEnv) =>
    spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        release[name]?.split(/\n {8}run: \|\n/)[1] ?? 'exit 99',
      ],
      { cwd, env: { ...process.env, ...env }, encoding: 'utf8' },
    )

  it('rejects the reviewed commit if the remote branch has advanced', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-branch-'))
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim()
    try {
      git('init', '-q', '-b', 'main')
      git('commit', '-qm', 'feat: reviewed', '--allow-empty')
      const commit = git('rev-parse', 'HEAD')
      git('clone', '-q', '--bare', '.', 'remote.git')
      git('remote', 'add', 'origin', path.join(root, 'remote.git'))
      const env = { COMMIT: commit, GITHUB_REF: 'refs/heads/main' }
      expect(run('Check the reviewed commit', root, env).status).toBe(0)

      git('commit', '-qm', 'fix: new', '--allow-empty')
      git('push', '-q', 'origin', 'main')
      git('checkout', '-q', '--detach', commit)

      const stale = run('Check the reviewed commit', root, env)
      expect(stale.status).toBe(1)
      expect(stale.stdout).toContain('Remote branch moved')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a changed release candidate or an unlisted asset', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-digest-'))
    const candidate = path.join(root, 'candidate')
    const dist = path.join(candidate, 'dist')
    const sha256 = (text: string) =>
      createHash('sha256').update(text).digest('hex')
    const write = (file: string, text: string) =>
      fs.writeFileSync(path.join(candidate, file), text)
    const checksums = `${sha256('asset bytes')}  asset.json\n`
    const digest = sha256(
      `${sha256(checksums)}  dist/SHA256SUMS\n${sha256('patch')}  stamped.patch\n`,
    )
    const verify = () =>
      run('Verify the reviewed candidate', root, {
        RUNNER_TEMP: root,
        REVIEW_DIGEST: digest,
      })
    try {
      fs.mkdirSync(dist, { recursive: true })
      write('dist/asset.json', 'asset bytes')
      write('dist/SHA256SUMS', checksums)
      write('stamped.patch', 'patch')
      expect(verify().status).toBe(0)

      write('stamped.patch', 'different patch')
      const mismatch = verify()
      expect(mismatch.status).toBe(1)
      expect(mismatch.stdout).toContain('Release candidate changed')

      write('stamped.patch', 'patch')
      write('dist/unreviewed.json', '{}')
      expect(verify().status).toBe(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('moves a maintenance branch forward only', () => {
    const branch = release['Update the maintenance branch']
    expect(branch).toMatch(
      /if \[ -z "\$tip" \] \|\| git merge-base --is-ancestor "\$tip" HEAD; then\n\s+git push origin "HEAD:refs\/heads\/\$\{branch\}"\n\s+else\n\s+echo "::warning::/,
    )
    expect(branch).not.toMatch(/--force|\+HEAD/)
  })

  it('publishes only after checking the reviewed candidate and uploaded draft', () => {
    expect(order.indexOf('Verify the reviewed candidate')).toBeLessThan(
      order.indexOf('Tag the stamped source'),
    )
    expect(order.indexOf('Tag the stamped source')).toBeLessThan(
      order.indexOf('Create the draft release'),
    )
    expect(release['Create the draft release']).toMatch(
      /gh release create .*--draft --verify-tag/,
    )
    const publish = release['Check the draft and publish it']
    expect(publish.indexOf('diff -r')).toBeGreaterThan(0)
    expect(publish.indexOf('diff -r')).toBeLessThan(
      publish.indexOf('gh release edit "v${VERSION}" --draft=false'),
    )
  })

  it('refuses to treat every instance as new once another deploy tag exists', () => {
    expect(release["Load the previous release's addresses"]).toMatch(
      /elif \[ -n "\$\(git for-each-ref --exclude="refs\/tags\/deploy\/v\$\{VERSION\}" 'refs\/tags\/deploy\/v\*'\)" \]; then\n\s+echo "::error::.*\n\s+exit 1/,
    )
  })
})

describe('workflows that rebuild a release', () => {
  it('address-impact.yml builds with the Foundry that release.yml builds with', () => {
    expect(pin('release.yml', 'FOUNDRY_VERSION')).toMatch(/^v\d+\.\d+\.\d+$/)
    expect(pin('address-impact.yml', 'FOUNDRY_VERSION')).toBe(
      pin('release.yml', 'FOUNDRY_VERSION'),
    )
  })

  it('reproduce.yml rebuilds the tag, with the Foundry that release pinned', () => {
    const reproduce = steps('reproduce.yml')

    expect(reproduce['Checkout the release commit']).toContain(
      'ref: refs/tags/${{ inputs.tag }}',
    )
    // The same pattern as pin() above, read from the checked-out release
    expect(reproduce["Read the release's Foundry version"]).toContain(
      `sed -n 's/^  FOUNDRY_VERSION: "\\(.*\\)"$/\\1/p' .github/workflows/release.yml`,
    )
    expect(reproduce['Setup Foundry']).toContain(
      'version: ${{ steps.pin.outputs.foundry }}',
    )
    expect(workflow('reproduce.yml')).not.toContain('env.FOUNDRY_VERSION')
  })

  it.each(['reproduce.yml', 'address-impact.yml'])(
    '%s can read the repository and nothing more',
    (name) => {
      const text = workflow(name)

      expect(
        text.match(/^ {4}permissions:\n {6}contents: read\n {4}steps:$/gm),
      ).toHaveLength(1)
      expect(text).not.toMatch(
        /git push|gh release (upload|edit|create|delete)|secrets\.(?!GITHUB_TOKEN)/,
      )
    },
  )

  it('reproduce compares every asset and the tagged source with a fresh build', () => {
    const rebuild = steps('reproduce.yml')['Rebuild and compare']

    expect(rebuild).toContain('diff -r dist "$RUNNER_TEMP/released"')
    expect(rebuild).toContain(
      'test "$(git write-tree)" = "$(git rev-parse "deploy/${TAG}^{tree}")"',
    )
    expect(rebuild).toContain(
      'test "$(jq -r .source.commit "$manifest")" = "$(git rev-parse HEAD)"',
    )
  })
})
