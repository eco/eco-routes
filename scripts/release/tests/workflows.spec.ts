import * as fs from 'fs'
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
  const release = steps('release.yml')
  const order = Object.keys(release)

  it('starts only by hand and is a dry run unless told otherwise', () => {
    expect(workflow('release.yml')).toMatch(
      /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}dry_run:\n(?: {8}.*\n)* {8}default: true\n\nconcurrency:\n {2}group: release\n {2}cancel-in-progress: false\n/m,
    )
  })

  it('publishes nothing in a dry run', () => {
    // Every step that writes outside the runner
    const publishing = order.filter((step) =>
      /git push|gh release|attest-build-provenance|semantic-release-action/.test(
        release[step],
      ),
    )

    expect(publishing).toEqual([
      'Compute next version (dry run)',
      'Tag the stamped source',
      'Attest the release assets',
      'Create the draft release',
      'Check the draft and publish it',
      'Create maintenance branch',
    ])
    expect(release['Compute next version (dry run)']).toMatch(
      /^ {10}dry_run: true$/m,
    )
    // The tag step also runs in a dry run, to check an existing tag
    expect(release['Tag the stamped source']).toMatch(
      /elif \[ "\$DRY_RUN" != true \]; then\n\s+git tag "\$tag" "\$commit"\n\s+git push origin "refs\/tags\/\$\{tag\}"\n\s+fi/,
    )
    expect(release['Tag the stamped source'].match(/git push/g)).toHaveLength(1)
    for (const step of [
      'Attest the release assets',
      'Create the draft release',
    ]) {
      expect(release[step]).toMatch(
        /^ {8}if: steps\.dry\.outputs\.new_release_published == 'true' && !inputs\.dry_run$/m,
      )
    }
    for (const step of [
      'Check the draft and publish it',
      'Create maintenance branch',
    ]) {
      expect(release[step]).toMatch(
        /^ {8}if: steps\.semantic\.outputs\.new_release_published == 'true'$/m,
      )
    }
  })

  it('shows the deployer key to one step, which hands on only the address', () => {
    const withKey = order.filter((step) =>
      release[step].includes('DEPLOYER_PRIVATE_KEY'),
    )

    expect(withKey).toEqual(['Derive the deployer address'])
    expect(release['Derive the deployer address']).not.toMatch(
      /yarn|npx|node |uses:/,
    )
    expect(release['Build the release']).toContain(
      'DEPLOYER: ${{ steps.deployer.outputs.address }}',
    )
    expect(workflow('release.yml').match(/secrets\.\w+/g)).toEqual([
      'secrets.GITHUB_TOKEN',
      'secrets.DEPLOYER_PRIVATE_KEY',
      'secrets.GITHUB_TOKEN',
      'secrets.GITHUB_TOKEN',
    ])
  })

  it('tags the stamped source before the release exists', () => {
    expect(order.indexOf('Tag the stamped source')).toBeLessThan(
      order.indexOf('Create the draft release'),
    )
  })

  it('creates a draft and publishes it only after comparing it with the build', () => {
    const [, github] = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, '.releaserc.json'), 'utf8'),
    ).plugins.find(
      (plugin: unknown) =>
        Array.isArray(plugin) && plugin[0] === '@semantic-release/github',
    )
    const publish = release['Check the draft and publish it']

    expect(github).toMatchObject({
      draftRelease: true,
      assets: [{ path: 'dist/*' }],
    })
    expect(publish.match(/gh release edit/g)).toHaveLength(1)
    expect(
      publish.indexOf('diff -r dist "$RUNNER_TEMP/released"'),
    ).toBeGreaterThan(0)
    expect(
      publish.indexOf('diff -r dist "$RUNNER_TEMP/released"'),
    ).toBeLessThan(
      publish.indexOf('gh release edit "v${VERSION}" --draft=false'),
    )
    expect(workflow('release.yml')).not.toMatch(/\|\| true|continue-on-error/)
  })

  it('refuses to treat every instance as new once a deploy tag exists', () => {
    expect(release["Load the previous release's addresses"]).toMatch(
      /elif \[ -n "\$\(git tag --list 'deploy\/v\*'\)" \]; then\n\s+echo "::error::.*\n\s+exit 1/,
    )
  })

  it('uses one semantic-release, pinned, for the version and for the release', () => {
    const uses = workflow('release.yml').match(
      /cycjimmy\/semantic-release-action@[0-9a-f]{40} # v\S+\n {8}with:\n {10}semantic_version: \$\{\{ env\.SEMANTIC_RELEASE_VERSION \}\}/g,
    )

    expect(uses).toHaveLength(2)
    expect(new Set(uses).size).toBe(1)
    expect(pin('release.yml', 'SEMANTIC_RELEASE_VERSION')).toMatch(
      /^\d+\.\d+\.\d+$/,
    )
  })
})

describe('workflows that rebuild a release', () => {
  it.each(['reproduce.yml', 'address-impact.yml'])(
    '%s builds with the Foundry that release.yml builds with',
    (name) => {
      expect(pin('release.yml', 'FOUNDRY_VERSION')).toMatch(/^v\d+\.\d+\.\d+$/)
      expect(pin(name, 'FOUNDRY_VERSION')).toBe(
        pin('release.yml', 'FOUNDRY_VERSION'),
      )
    },
  )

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
