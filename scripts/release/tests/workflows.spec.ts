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

it.each(['release.yml', 'address-impact.yml', 'reproduce.yml'])(
  'pins every external action to a full commit SHA in %s',
  (name) => {
    for (const [, ref] of workflow(name).matchAll(
      /^\s+uses: [^@\s]+@(\S+)/gm,
    )) {
      expect(ref).toMatch(/^[a-f0-9]{40}$/)
    }
  },
)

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
    expect(release['Checkout the reviewed commit']).toContain(
      'persist-credentials: false',
    )
    expect(release['Setup Foundry for pin recheck']).not.toContain('GH_TOKEN')
    for (const step of [
      'Recheck the publish ref',
      'Create the maintenance branch',
      'Tag the stamped source',
      'Resume and publish the release',
    ]) {
      expect(release[step]).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
    }
    expect(publish).not.toMatch(/\b(?:yarn|npm|npx)\b/)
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
          LAST: '2.12.9',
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

  it('rejects a changed release candidate, unlisted asset or mismatched SVM evidence', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-digest-'))
    const candidate = path.join(root, 'candidate')
    const dist = path.join(candidate, 'dist')
    const sha256 = (text: string) =>
      createHash('sha256').update(text).digest('hex')
    const write = (file: string, text: string) =>
      fs.writeFileSync(path.join(candidate, file), text)
    const evidence = '{"hyper_prover":{"address":"test key"}}'
    const manifest = JSON.stringify({
      svm: { programIdsSha256: sha256(evidence) },
    })
    const checksums =
      `${sha256('asset bytes')}  asset.json\n` +
      `${sha256(manifest)}  release-manifest.json\n`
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
      write('dist/release-manifest.json', manifest)
      write('svm-program-ids.json', evidence)
      write('dist/SHA256SUMS', checksums)
      write('stamped.patch', 'patch')
      expect(verify().status).toBe(0)

      write('svm-program-ids.json', `${evidence}\n`)
      const svmMismatch = verify()
      expect(svmMismatch.status).toBe(1)
      expect(svmMismatch.stdout).toContain('../svm-program-ids.json: FAILED')
      write('svm-program-ids.json', evidence)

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

  it.each([
    {
      branch: 'main',
      baseline: 'v2.13.0',
      change: 'feat: release',
      next: '2.14.0',
    },
    {
      branch: 'releases/2.13.x',
      baseline: 'v2.13.0',
      change: 'fix: release',
      next: '2.13.1',
    },
    {
      branch: 'releases/2.13.x',
      baseline: 'v2.13.0',
      change: 'feat: release',
      error: 'only publish patches',
    },
    {
      branch: 'releases/2.13.x',
      baseline: 'v2.13.0',
      change: 'feat: release\n\nBREAKING CHANGE: remove old API',
      error: 'only publish patches',
    },
    {
      branch: 'releases/2.13.x',
      baseline: 'v2.12.0',
      change: 'fix: release',
      error: 'reachable',
    },
    {
      branch: 'releases/2.13.x',
      baseline: null,
      change: 'fix: release',
      error: 'reachable',
    },
  ])(
    'plans $change on $branch from $baseline even when Git defaults to master',
    ({ branch, baseline, change, next, error }) => {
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
        if (baseline) git('tag', baseline)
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
        git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        if (branch !== 'main') git('switch', '-qc', branch)
        commit(change)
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
        if (error) {
          expect(plan.status).not.toBe(0)
          expect(plan.stderr).toContain(error)
          expect(fs.existsSync(output)).toBe(false)
        } else {
          if (plan.status !== 0)
            throw new Error(`${plan.stdout}\n${plan.stderr}`)
          expect(fs.readFileSync(output, 'utf8')).toBe(
            `version=${next}\nprevious=${baseline?.slice(1)}\n`,
          )
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['absent', 'main', '2.13.1', 0, 0],
    ['tail', 'main', '2.13.1', 0, 0],
    ['owned', 'main', '2.13.1', 1, 1],
    ['owned', 'main', '2.14.0', 0, 0],
    ['owned', 'releases/2.13.x', '2.13.1', 0, 0],
    ['collision', 'releases/2.13.x', '2.13.1', 1, 1],
    ['retry', 'main', '2.13.1', 1, 0],
    ['network', 'main', '2.13.1', 42, 42],
  ])(
    'checks patch ownership and version collisions (%s, %s, %s)',
    (state, branch, version, preflightStatus, publishStatus) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-ownership-'))
      try {
        fs.writeFileSync(
          path.join(root, 'forge'),
          '#!/bin/bash\necho "Version: 1.5.1"\n',
          { mode: 0o755 },
        )
        fs.writeFileSync(
          path.join(root, 'git'),
          `#!/bin/bash
case "$1" in
  rev-parse) echo reviewed ;;
  ls-remote)
    [ "$TEST_STATE" != network ] || exit 42
    for ref in "\${@:3}"; do
      case "$ref:$TEST_STATE" in
        "$GITHUB_REF:"*) printf 'reviewed\\t%s\\n' "$ref" ;;
        "refs/heads/releases/2.13.x:owned"|"refs/heads/releases/2.13.x:retry")
          printf 'hotfix\\t%s\\n' "$ref" ;;
        "refs/heads/releases/2.13.x:tail")
          printf 'wrong\\trefs/heads/not-the/refs/heads/releases/2.13.x\\n' ;;
        "refs/tags/v$VERSION:collision") printf 'other\\t%s\\n' "$ref" ;;
        "refs/tags/v$VERSION:retry") printf 'reviewed\\t%s\\n' "$ref" ;;
        "refs/tags/deploy/v$VERSION:retry") printf 'stamped\\t%s\\n' "$ref" ;;
      esac
    done ;;
  *) exit 43 ;;
esac
`,
          { mode: 0o755 },
        )
        const dist = path.join(root, 'candidate', 'dist')
        fs.mkdirSync(dist, { recursive: true })
        fs.writeFileSync(
          path.join(dist, 'release-manifest.json'),
          JSON.stringify({
            version,
            previousVersion: '2.13.0',
            source: { commit: 'reviewed' },
          }),
        )
        const env = {
          PATH: `${root}:${process.env.PATH}`,
          RUNNER_TEMP: root,
          GITHUB_REF: `refs/heads/${branch}`,
          FOUNDRY_VERSION: 'v1.5.1',
          VERSION: version,
          LAST: '2.13.0',
          TEST_STATE: state,
        }
        expect(run('Preflight', root, env).status).toBe(preflightStatus)
        expect(run('Recheck the publish ref', root, env).status).toBe(
          publishStatus,
        )
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    'absent',
    'partial',
    'stale-draft',
    'published',
    'published-state-changed',
    'conflict',
    'untagged',
    'new-owner',
    'tagged-retry',
    'network',
    'current-line',
    'superseded-line',
    'published-maintenance',
  ])(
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
        if (state === 'published' || state === 'published-maintenance')
          fs.writeFileSync(path.join(root, 'server', 'two.json'), 'two')
        const version = [
          'new-owner',
          'tagged-retry',
          'network',
          'current-line',
          'superseded-line',
          'published-maintenance',
        ].includes(state)
          ? '2.13.1'
          : state === 'stale-draft'
            ? '2.13.2'
            : '2.13.0'
        const releaseEntry = (
          tag_name: string,
          draft = false,
          prerelease = false,
        ) => ({
          tag_name,
          draft,
          prerelease,
        })
        fs.writeFileSync(
          path.join(root, 'releases.json'),
          JSON.stringify([
            releaseEntry('v2.12.0'),
            releaseEntry('v9.0.0', true),
            releaseEntry('v10.0.0', false, true),
            ...(['absent', 'new-owner', 'tagged-retry', 'network'].includes(
              state,
            )
              ? []
              : [
                  releaseEntry(
                    `v${version}`,
                    !['published', 'published-maintenance'].includes(state),
                  ),
                ]),
            ...(state === 'stale-draft' ? [releaseEntry('v2.13.10')] : []),
          ]),
        )
        fs.writeFileSync(
          path.join(root, 'gh'),
          `#!/bin/bash
set -eu
server="$RUNNER_TEMP/server"
case "$1 $2" in
  "api --paginate") jq -r "$5" "$RUNNER_TEMP/releases.json" ;;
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
  "release edit") printf '%s\\n' "$@" > "$RUNNER_TEMP/published" ;;
  *) exit 42 ;;
esac
`,
          { mode: 0o755 },
        )
        fs.writeFileSync(
          path.join(root, 'git'),
          `#!/bin/bash
case "$1" in
  push) touch "$RUNNER_TEMP/source-push" ;;
  ls-remote)
    if [ "$TEST_STATE" = network ]; then
      exit 42
    elif [ "$TEST_STATE" = new-owner ] || [ "$TEST_STATE" = tagged-retry ]; then
      printf 'owner\\trefs/heads/releases/2.13.x\\n'
      if [ "$TEST_STATE" = tagged-retry ]; then
        printf 'reviewed\\trefs/tags/v2.13.1\\n'
      fi
    elif [ "$TEST_STATE" = untagged ]; then
      printf 'reviewed\\trefs/heads/unrelated\\n'
    else
      printf 'reviewed\\t%s\\n' "\${@: -1}"
    fi ;;
  rev-parse) echo reviewed ;;
  tag) PATH="\${PATH#*:}" exec git "$@" ;;
  *) exit 42 ;;
esac
`,
          { mode: 0o755 },
        )
        const mainPatch = ['new-owner', 'tagged-retry', 'network'].includes(
          state,
        )
        const maintenance = [
          'current-line',
          'superseded-line',
          'published-maintenance',
        ].includes(state)
        if (state === 'current-line' || state === 'superseded-line') {
          const git = (...args: string[]) =>
            execFileSync(
              'git',
              [
                '-c',
                'user.name=Test',
                '-c',
                'user.email=test@example.com',
                ...args,
              ],
              { cwd: root, stdio: 'ignore' },
            )
          git('init', '-q')
          git('commit', '-qm', 'main release', '--allow-empty')
          git('update-ref', 'refs/remotes/origin/main', 'HEAD')
          git('tag', 'v2.9.90')
          git('tag', 'v2.13.0')
          git('tag', 'v3.0.0-rc.1')
          if (state === 'superseded-line') git('tag', 'v2.14.0')
          git('commit', '-qm', 'not on origin/main', '--allow-empty')
          git('tag', 'v4.0.0')
        }
        const publish = run('Resume and publish the release', root, {
          RUNNER_TEMP: root,
          PATH: `${root}:${process.env.PATH}`,
          GITHUB_REF: maintenance
            ? 'refs/heads/releases/2.13.x'
            : 'refs/heads/main',
          VERSION: version,
          LAST:
            state === 'stale-draft'
              ? '2.13.1'
              : mainPatch || maintenance
                ? '2.13.0'
                : '2.12.9',
          TEST_STATE: state,
          READ_ONLY: [
            'published',
            'published-maintenance',
            'published-state-changed',
          ].includes(state)
            ? 'true'
            : 'false',
        })
        const rejected = [
          'conflict',
          'untagged',
          'new-owner',
          'network',
          'published-state-changed',
        ].includes(state)
        const createdDraft = ['absent', 'tagged-retry'].includes(state)
        expect(publish.status).toBe(state === 'network' ? 42 : rejected ? 1 : 0)
        expect(fs.existsSync(path.join(root, 'source-push'))).toBe(
          state === 'absent',
        )
        expect(fs.existsSync(path.join(root, 'draft'))).toBe(createdDraft)
        const published = path.join(root, 'published')
        const edited =
          createdDraft ||
          [
            'partial',
            'stale-draft',
            'current-line',
            'superseded-line',
          ].includes(state)
        expect(fs.existsSync(published)).toBe(edited)
        if (edited) {
          expect(fs.readFileSync(published, 'utf8').split('\n')).toContain(
            ['superseded-line', 'stale-draft'].includes(state)
              ? '--latest=false'
              : '--latest=true',
          )
        }
        expect(fs.existsSync(path.join(root, 'server', 'two.json'))).toBe(
          !rejected,
        )
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['missing', 'main', '2.14.0', '2.13.2', 0],
    ['missing', 'main', '3.0.0', '2.13.2', 0],
    ['decoy', 'main', '2.14.0', '2.13.2', 0],
    ['older', 'main', '2.14.0', '2.13.2', 0],
    ['missing', 'main', '2.13.3', '2.13.2', 0],
    ['legacy', 'main', '2.13.0', null, 0],
    ['unpublished', 'main', '2.14.0', null, 1],
    ['missing', 'releases/2.13.x', '2.13.3', '2.13.2', 0],
    ['draft', 'main', '2.14.0', '2.13.2', 1],
    ['unpublished', 'main', '2.14.0', '2.13.2', 1],
    ['bad-deploy', 'main', '2.14.0', '2.13.2', 1],
    ['malformed-deploy', 'main', '2.14.0', '2.13.2', 5],
    ['missing-deploy', 'main', '2.14.0', '2.13.2', 128],
    ['network', 'main', '2.14.0', '2.13.2', 128],
  ])(
    'freezes only a missing superseded pipeline line (%s, %s, %s, %s)',
    (state, branch, version, previousVersion, status) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'release-maintenance-'),
      )
      try {
        const git = (...args: string[]) =>
          execFileSync(
            'git',
            [
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.com',
              ...args,
            ],
            { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim()
        git('init', '-q', '-b', 'main')
        git('commit', '-qm', 'chore: prior release', '--allow-empty')
        git('tag', 'v2.13.2')
        git('switch', '-qc', 'hotfix')
        git('commit', '-qm', 'fix: newer release', '--allow-empty')
        const hotfix = git('rev-parse', 'HEAD')
        git('tag', 'v2.13.10')
        if (state !== 'missing-deploy') {
          fs.mkdirSync(path.join(root, 'release'))
          fs.writeFileSync(
            path.join(root, 'release', 'addresses.json'),
            JSON.stringify({
              version: state === 'bad-deploy' ? '2.13.2' : '2.13.10',
            }) + (state === 'malformed-deploy' ? '\n{' : ''),
          )
          git('add', 'release/addresses.json')
          git('commit', '-qm', 'chore: stamp the release')
          git('tag', 'deploy/v2.13.10')
        }
        git('switch', '-q', 'main')
        git('commit', '-qm', 'feat: new line', '--allow-empty')
        if (state === 'older') git('branch', 'releases/2.13.x', 'v2.13.2')
        if (state === 'decoy') {
          git('branch', 'nested/refs/heads/releases/2.13.x', 'v2.13.2')
        }
        if (state !== 'network') git('clone', '-q', '--bare', '.', 'remote.git')
        git('remote', 'add', 'origin', path.join(root, 'remote.git'))
        // The reviewed checkout does not have the newer tag or a branch that reaches it.
        git('tag', '-d', 'v2.13.10')
        if (state !== 'missing-deploy') git('tag', '-d', 'deploy/v2.13.10')
        git('branch', '-D', 'hotfix')
        fs.writeFileSync(
          path.join(root, 'gh'),
          `#!/bin/bash
if [ "$2" = --paginate ]; then
  jq -r "$5" "$RUNNER_TEMP/releases.json"
  exit
fi
printf '%s\\n' "$@" > "$RUNNER_TEMP/created"
`,
          { mode: 0o755 },
        )
        const release = (
          tag_name: string,
          draft = false,
          prerelease = false,
        ) => ({
          tag_name,
          draft,
          prerelease,
        })
        fs.writeFileSync(
          path.join(root, 'releases.json'),
          JSON.stringify([
            release('v2.13.100', false, true),
            release('v2.13.99', true),
            release('v2.14.0'),
            ...(state === 'draft' || state === 'unpublished'
              ? []
              : [release('v2.13.10'), release('v2.13.2')]),
            ...(state === 'draft' ? [release('v2.13.10', true)] : []),
          ]),
        )
        const dist = path.join(root, 'candidate', 'dist')
        fs.mkdirSync(dist, { recursive: true })
        fs.writeFileSync(
          path.join(dist, 'release-manifest.json'),
          JSON.stringify({ previousVersion }),
        )
        const result = run('Create the maintenance branch', root, {
          RUNNER_TEMP: root,
          PATH: `${root}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'eco/eco-routes',
          GITHUB_REF: `refs/heads/${branch}`,
          VERSION: version,
          LAST: state === 'legacy' ? '2.12.0' : '2.13.2',
        })
        expect(result.status).toBe(status)
        const created = path.join(root, 'created')
        if (
          ['missing', 'decoy'].includes(state) &&
          ['2.14.0', '3.0.0'].includes(version)
        ) {
          expect(fs.readFileSync(created, 'utf8')).toContain(
            `ref=refs/heads/releases/2.13.x\n-f\nsha=${hotfix}\n`,
          )
        } else {
          expect(fs.existsSync(created)).toBe(false)
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['', '1', 1, ''],
    ['true', '1', 1, ''],
    ['true', '0', 0, 'read_only=false\n'],
    ['false', '1', 0, 'read_only=true\n'],
  ])(
    'rechecks approved candidates before writes (draft: %s, RPC: %s)',
    (draft, rpcStatus, status, output) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'release-svm-recheck-'),
      )
      try {
        const step = 'Recheck Solana peers after approval'
        for (const before of [
          'Verify the reviewed candidate',
          'Recheck the publish ref',
        ]) {
          expect(order.indexOf(before)).toBeLessThan(order.indexOf(step))
        }
        for (const after of [
          'Create the maintenance branch',
          'Tag the stamped source',
          'Attest the release assets',
          'Resume and publish the release',
        ]) {
          expect(order.indexOf(step)).toBeLessThan(order.indexOf(after))
        }
        fs.writeFileSync(
          path.join(root, 'gh'),
          '#!/bin/bash\nif [ -n "$TEST_DRAFT" ]; then printf "v2.13.0\\t%s\\n" "$TEST_DRAFT"; fi\n',
          { mode: 0o755 },
        )
        fs.writeFileSync(
          path.join(root, 'node'),
          '#!/bin/bash\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/rpc"\nexit "$TEST_RPC_STATUS"\n',
          { mode: 0o755 },
        )
        const result = run(step, root, {
          PATH: `${root}:${process.env.PATH}`,
          VERSION: '2.13.0',
          RUNNER_TEMP: root,
          GITHUB_OUTPUT: path.join(root, 'output'),
          GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
          TEST_DRAFT: draft,
          TEST_RPC_STATUS: rpcStatus,
        })
        expect(result.status).toBe(status)
        const receipt = path.join(root, 'output')
        expect(
          fs.existsSync(receipt) ? fs.readFileSync(receipt, 'utf8') : '',
        ).toBe(output)
        const rpc = path.join(root, 'rpc')
        if (draft === 'false') expect(fs.existsSync(rpc)).toBe(false)
        else
          expect(fs.readFileSync(rpc, 'utf8')).toContain(`${root}/candidate\n`)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('checks the reviewed candidate and stamped source before publication', () => {
    expect(order.indexOf('Verify the reviewed candidate')).toBeLessThan(
      order.indexOf('Tag the stamped source'),
    )
    expect(order.indexOf('Recheck the publish ref')).toBeLessThan(
      order.indexOf('Create the maintenance branch'),
    )
    const setup = 'Setup Foundry for pin recheck'
    const recheck = 'Recheck occupied pin baselines after approval'
    expect(order.indexOf(setup)).toBeGreaterThan(
      order.indexOf('Recheck Solana peers after approval'),
    )
    expect(order.indexOf(setup)).toBeLessThan(order.indexOf(recheck))
    for (const step of [setup, recheck]) {
      expect(release[step]).toContain(
        "if: steps.svm_recheck.outputs.read_only == 'false'",
      )
    }
    expect(release[setup]).toContain('version: ${{ env.FOUNDRY_VERSION }}')
    expect(order.indexOf(recheck)).toBeLessThan(
      order.indexOf('Create the maintenance branch'),
    )
    expect(order.indexOf('Create the maintenance branch')).toBeLessThan(
      order.indexOf('Tag the stamped source'),
    )
    expect(order.indexOf('Tag the stamped source')).toBeLessThan(
      order.indexOf('Resume and publish the release'),
    )
  })

  it.each([
    ['main', '2.12.0', false, 0],
    ['main', '2.13.0', false, 1],
    ['main', '2.13.0', true, 1],
    ['releases/2.13.x', '2.13.0', false, 1],
  ])(
    'enforces the deploy baseline (%s, last: %s, other tags: %s)',
    (branch, last, hasOther, status) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-baseline-'))
      try {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: root, stdio: 'ignore' })
        git('init', '-q')
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-qm',
          'baseline',
          '--allow-empty',
        )
        git('tag', 'deploy/v2.13.1') // Candidate deploy tag alone does not count on retry.
        if (hasOther) git('tag', 'deploy/v2.12.0')
        const result = run("Load the previous release's addresses", root, {
          GITHUB_REF: `refs/heads/${branch}`,
          RUNNER_TEMP: root,
          VERSION: '2.13.1',
          LAST: last,
        })
        expect(result.status).toBe(status)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )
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
