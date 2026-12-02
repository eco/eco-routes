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

      const candidate = path.join(root, 'candidate', 'dist')
      fs.mkdirSync(candidate, { recursive: true })
      fs.writeFileSync(
        path.join(candidate, 'release-manifest.json'),
        JSON.stringify({ version: '2.13.0', source: { commit } }),
      )
      const recheck = () =>
        run('Recheck the publish ref', root, {
          ...env,
          VERSION: '2.13.0',
          RUNNER_TEMP: root,
        })
      expect(recheck().stdout).toContain('Remote branch moved')
      git('push', '-q', 'origin', 'HEAD:refs/tags/v2.13.0')
      expect(recheck().status).toBe(1)
      git('push', '-q', 'origin', 'main:refs/tags/deploy/v2.13.0')
      expect(recheck().status).toBe(0)
      git('push', '-q', '--force', 'origin', 'main:refs/tags/v2.13.0')
      expect(recheck().stdout).toContain('conflicts with the reviewed release')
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

  it.each(['main', 'releases/2.12.x'])(
    'plans a patch from %s even when Git defaults to master',
    (branch) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-plan-'))
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: root, stdio: 'ignore' })
      try {
        git('init', '-q', '-b', 'main')
        fs.copyFileSync(
          path.join(REPO_ROOT, '.releaserc.json'),
          path.join(root, '.releaserc.json'),
        )
        git('add', '.releaserc.json')
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-qm',
          'chore: baseline',
        )
        git('tag', 'v2.12.0')
        const commit = (message: string) =>
          git(
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-qm',
            message,
            '--allow-empty',
          )
        if (branch !== 'main') {
          git('branch', branch)
          commit('feat: next release line')
          git('tag', 'v2.13.0')
          git('update-ref', 'refs/remotes/origin/main', 'HEAD')
          git('switch', '-q', branch)
        }
        commit('fix: release')
        git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD')
        const config = path.join(root, 'gitconfig')
        const output = path.join(root, 'output')
        fs.writeFileSync(config, '[init]\n\tdefaultBranch = master\n')
        fs.mkdirSync(path.join(root, 'candidate'))
        const plan = spawnSync(
          process.execPath,
          [path.join(REPO_ROOT, 'scripts/release/plan.mjs')],
          {
            cwd: root,
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: config,
              GITHUB_REPOSITORY: 'eco/eco-routes',
              GITHUB_REF: `refs/heads/${branch}`,
              GITHUB_OUTPUT: output,
              RUNNER_TEMP: root,
            },
            encoding: 'utf8',
          },
        )
        if (plan.status !== 0) throw new Error(`${plan.stdout}\n${plan.stderr}`)
        expect(fs.readFileSync(output, 'utf8')).toBe(
          'version=2.12.1\nprevious=2.12.0\n',
        )
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each(['absent', 'partial', 'published', 'conflict', 'untagged'])(
    'resumes publication with a %s release without replacing assets',
    (state) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-resume-'))
      try {
        fs.mkdirSync(path.join(root, 'candidate', 'dist'), { recursive: true })
        fs.mkdirSync(path.join(root, 'server'))
        fs.writeFileSync(
          path.join(root, 'candidate', 'dist', 'one.json'),
          'one',
        )
        fs.writeFileSync(
          path.join(root, 'candidate', 'dist', 'two.json'),
          'two',
        )
        if (state !== 'absent')
          fs.writeFileSync(
            path.join(root, 'server', 'one.json'),
            state === 'conflict' ? 'wrong' : 'one',
          )
        if (state === 'published')
          fs.writeFileSync(path.join(root, 'server', 'two.json'), 'two')
        fs.writeFileSync(
          path.join(root, 'gh'),
          `#!/bin/bash
set -eu
server="$RUNNER_TEMP/server"
case "$1 $2" in
  "api --paginate")
    case "$TEST_STATE" in
      published) echo false ;;
      absent) ;;
      *) echo true ;;
    esac ;;
  "release create") touch "$RUNNER_TEMP/draft" ;;
  "release view") find "$server" -type f | wc -l ;;
  "release download")
    mkdir -p "$5"
    cp "$server"/* "$5/" ;;
  "release upload")
    for file in "\${@:4}"; do
      test ! -e "$server/\${file##*/}"
      cp "$file" "$server/"
    done ;;
  "release edit") touch "$RUNNER_TEMP/published" ;;
  *) exit 42 ;;
esac
`,
          { mode: 0o755 },
        )
        fs.writeFileSync(
          path.join(root, 'git'),
          `#!/bin/bash
case "$1" in
  push) ;;
  ls-remote)
    if [ "$TEST_STATE" = untagged ]; then
      printf 'reviewed\\trefs/heads/unrelated\\n'
    else
      printf 'reviewed\\t%s\\n' "\${@: -1}"
    fi ;;
  rev-parse) echo reviewed ;;
  *) exit 42 ;;
esac
`,
          { mode: 0o755 },
        )
        const publish = run('Resume and publish the release', root, {
          RUNNER_TEMP: root,
          PATH: `${root}:${process.env.PATH}`,
          VERSION: '2.13.0',
          TEST_STATE: state,
        })
        const rejected = state === 'conflict' || state === 'untagged'
        expect(publish.status).toBe(rejected ? 1 : 0)
        expect(fs.existsSync(path.join(root, 'draft'))).toBe(state === 'absent')
        expect(fs.existsSync(path.join(root, 'published'))).toBe(
          state === 'absent' || state === 'partial',
        )
        expect(fs.existsSync(path.join(root, 'server', 'two.json'))).toBe(
          !rejected,
        )
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each(['missing', 'current', 'older'])(
    'only creates a maintenance branch when it is missing (%s)',
    (state) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'release-maintenance-'),
      )
      try {
        fs.writeFileSync(
          path.join(root, 'git'),
          `#!/bin/bash
case "$1" in
  ls-remote)
    case "$TEST_STATE" in
      current) printf 'reviewed\\trefs/heads/releases/2.13.x\\n' ;;
      older) printf 'older\\trefs/heads/releases/2.13.x\\n' ;;
    esac ;;
  rev-parse) echo reviewed ;;
  *) exit 42 ;;
esac
`,
          { mode: 0o755 },
        )
        fs.writeFileSync(
          path.join(root, 'gh'),
          `#!/bin/bash
printf '%s\\n' "$@" > "$RUNNER_TEMP/created"
`,
          { mode: 0o755 },
        )
        const result = run('Create the maintenance branch', root, {
          RUNNER_TEMP: root,
          PATH: `${root}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'eco/eco-routes',
          VERSION: '2.13.1',
          TEST_STATE: state,
        })
        expect(result.status).toBe(0)
        const created = path.join(root, 'created')
        if (state === 'missing') {
          expect(fs.readFileSync(created, 'utf8')).toContain(
            'ref=refs/heads/releases/2.13.x\n-f\nsha=reviewed\n',
          )
        } else {
          expect(fs.existsSync(created)).toBe(false)
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('checks the reviewed candidate and stamped source before publication', () => {
    expect(order.indexOf('Verify the reviewed candidate')).toBeLessThan(
      order.indexOf('Tag the stamped source'),
    )
    expect(order.indexOf('Tag the stamped source')).toBeLessThan(
      order.indexOf('Resume and publish the release'),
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
