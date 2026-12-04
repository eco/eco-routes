import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parse } from 'yaml'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const KEY = 'DEPLOYER_PRIVATE_KEY'
const KEY_FILE = '"$RUNNER_TEMP/deployer.key"'
const TAG_CHECK = 'Check the deploy tag'
const CHAINS_CHECK = 'Resolve chain settings commit'
const DEPLOY_TAG = 'refs/tags/deploy/v${{ inputs.version }}'
const INPUTS = ['version', 'environment', 'chains', 'contracts', 'chains_ref']
const WORKFLOWS = ['deploy.yml', 'verify.yml']

interface Step {
  name: string
  id?: string
  if?: string
  uses?: string
  run?: string
  with?: Record<string, string | number | boolean>
  env?: Record<string, string>
}

interface Job {
  if?: string
  needs?: string | string[]
  permissions?: Record<string, string>
  environment?: string
  'timeout-minutes'?: number
  outputs?: Record<string, string>
  env?: Record<string, string>
  steps: Step[]
}

interface Workflow {
  on: { workflow_dispatch: { inputs: Record<string, unknown> } }
  concurrency: { group: string; 'cancel-in-progress': boolean }
  permissions: Record<string, string>
  env: Record<string, string>
  jobs: Record<string, Job>
}

type Rule = (workflow: Workflow) => string[]

const read = (name: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', name), 'utf8')

const load = (name: string): Workflow => parse(read(name))

/** A missing step is an empty one, so that rules report it instead of throwing */
const findStep = (job: Job, name: string): Step =>
  job.steps.find((step) => step.name === name) ?? { name }

const listSteps = (workflow: Workflow): Array<[string, Step]> =>
  Object.entries(workflow.jobs).flatMap(([name, job]) =>
    job.steps.map((step): [string, Step] => [`${name}/${step.name}`, step]),
  )

/** Each command line of every run script, continuation lines joined */
const listCommands = (workflow: Workflow): string[] =>
  listSteps(workflow).flatMap(([, step]) =>
    (step.run ?? '')
      .replace(/\s*\\\n\s*/g, ' ')
      .split('\n')
      .map((line) => line.trim()),
  )

/** The arguments of every plan, apply and verify, without the command-specific ones */
const listPlanArguments = (workflow: Workflow): string[] =>
  listCommands(workflow).flatMap((line) => {
    const match = line.match(
      /yarn -s deployer (?:plan|apply|verify) (.*?) 2>&1/,
    )

    return match
      ? [match[1].replace(/ --(?:summary|approved|key-file) \S+/g, '')]
      : []
  })

const violate = (failed: boolean, message: string): string[] =>
  failed ? [message] : []

const planHasNoEnvironmentOrKey: Rule = (workflow) => {
  const plan = workflow.jobs.plan

  return [
    ...violate(plan.environment !== undefined, 'plan has an environment'),
    ...violate(JSON.stringify(plan).includes(KEY), 'plan references the key'),
  ]
}

const onlyApplyReceivesKey: Rule = (workflow) => {
  const holders = [
    ['workflow env', workflow.env],
    ...Object.entries(workflow.jobs).map(([name, job]) => [
      `${name} env`,
      job.env,
    ]),
    ...listSteps(workflow),
  ]
    .filter(([, value]) => JSON.stringify(value ?? {}).includes(KEY))
    .map(([name]) => name)

  return violate(
    holders.join() !== 'deploy/Apply',
    `the key reaches ${holders.join(', ')}`,
  )
}

const keyFileDeletedAlways: Rule = (workflow) => {
  const steps = workflow.jobs.deploy.steps
  const apply = steps.findIndex((step) => step.name === 'Apply')
  const deletions = steps.filter(
    (step) => step.name !== 'Apply' && step.run?.includes(`rm -f ${KEY_FILE}`),
  )
  const run = steps[apply]?.run ?? ''

  return [
    ...violate(!run.includes(`> ${KEY_FILE}`), 'Apply writes no key file'),
    ...violate(!run.includes(`--key-file ${KEY_FILE}`), 'apply reads no key'),
    ...violate(deletions.length !== 1, 'no single key deletion'),
    ...deletions.flatMap((step) => [
      ...violate(step.if !== 'always()', `${step.name} does not always run`),
      ...violate(steps.indexOf(step) < apply, `${step.name} precedes Apply`),
    ]),
  ]
}

/** The key is gone when Apply ends, before Verify receives the explorer keys */
const applyDeletesKeyOnExit: Rule = (workflow) => {
  const run = findStep(workflow.jobs.deploy, 'Apply').run ?? ''
  const trap = run.indexOf(`trap 'rm -f ${KEY_FILE}' EXIT`)

  return violate(
    trap < 0 || trap > run.indexOf(`> ${KEY_FILE}`),
    'Apply leaves the key file to later steps',
  )
}

const applyGatedOnPlanHash: Rule = (workflow) => {
  const { plan, deploy } = workflow.jobs
  const apply = findStep(deploy, 'Apply')

  return [
    ...violate(
      plan.outputs?.hash !== '${{ steps.plan.outputs.hash }}' ||
        !plan.steps.some((step) => step.id === 'plan'),
      'plan exports no plan hash',
    ),
    ...violate(
      apply.env?.APPROVED !== '${{ needs.plan.outputs.hash }}' ||
        !apply.run?.includes('--approved "$APPROVED"'),
      'apply is not gated on the plan hash',
    ),
  ]
}

const deployUsesResolvedChains: Rule = (workflow) => {
  const { plan, deploy } = workflow.jobs
  const resolved = '${{ needs.plan.outputs.chains_commit }}'
  const checkout = findStep(deploy, 'Checkout chain settings').with ?? {}

  return [
    ...violate(
      plan.outputs?.chains_commit !== '${{ steps.chains.outputs.commit }}',
      'plan exports no chains commit',
    ),
    ...violate(
      !plan.steps.some(
        (step) =>
          step.id === 'chains' &&
          step.run?.includes('git -C chains rev-parse HEAD'),
      ),
      'plan does not resolve chains_ref',
    ),
    ...violate(
      checkout.ref !== resolved || checkout.path !== 'chains',
      'deploy checks out another chain file',
    ),
    ...violate(
      deploy.env?.CHAINS_COMMIT !== resolved,
      'deploy plans with another commit',
    ),
  ]
}

const oneRunPerEnvironment: Rule = (workflow) =>
  violate(
    workflow.concurrency.group !== 'deploy-${{ inputs.environment }}' ||
      workflow.concurrency['cancel-in-progress'] !== false,
    'deploy runs are not serialized per environment',
  )

const deployNeedsApproval: Rule = (workflow) =>
  violate(
    workflow.jobs.deploy.environment !== 'release',
    'deploy runs without the release environment',
  )

const uploadsRecords: Rule = (workflow) => {
  const failed = findStep(workflow.jobs.plan, 'Upload failed plan record')
  const record = findStep(workflow.jobs.deploy, 'Upload deploy record')

  return [
    ...violate(
      failed.if !== 'failure()' ||
        failed.with?.name !==
          'failed-plan-v${{ inputs.version }}-${{ inputs.environment }}-${{ github.run_id }}-${{ github.run_attempt }}',
      'no failed-plan record',
    ),
    ...violate(
      record.if !== 'always()' ||
        record.with?.name !==
          'deploy-v${{ inputs.version }}-${{ inputs.environment }}-${{ github.run_id }}-${{ github.run_attempt }}',
      'no deploy record on every outcome',
    ),
  ]
}

const readsOnly: Rule = (workflow) => [
  ...violate(
    JSON.stringify(workflow.permissions) !==
      JSON.stringify({ contents: 'read', attestations: 'read' }),
    'permissions are not contents: read, attestations: read',
  ),
  ...Object.entries(workflow.jobs).flatMap(([name, job]) => {
    if (name === 'publish') return []

    return violate(
      name === 'deploy'
        ? JSON.stringify(job.permissions) !==
            JSON.stringify({ actions: 'read', ...workflow.permissions })
        : job.permissions !== undefined,
      `${name} has unexpected permissions`,
    )
  }),
]

const pinsActions: Rule = (workflow) =>
  listSteps(workflow).flatMap(([name, step]) => [
    ...violate(
      step.uses !== undefined && !/^[\w./-]+@[0-9a-f]{40}$/.test(step.uses),
      `${name} is not pinned to a commit`,
    ),
    ...violate(
      step.uses?.startsWith('actions/checkout@') === true &&
        step.with?.['persist-credentials'] !== false,
      `${name} persists credentials`,
    ),
  ])

const runsFromDeployTag: Rule = (workflow) =>
  Object.entries(workflow.jobs).flatMap(([name, job]) => {
    if (name === 'publish') return []

    const checkouts = job.steps.filter((step) =>
      step.uses?.startsWith('actions/checkout@'),
    )
    const [tag, ...others] = checkouts

    return [
      ...violate(
        tag?.with?.ref !== DEPLOY_TAG ||
          tag.with.path !== undefined ||
          tag.with['fetch-depth'] !== 0,
        `${name} does not check out the deploy tag with its history`,
      ),
      ...violate(
        others.some((step) => step.with?.path !== 'chains'),
        `${name} checks out other code over the deploy tag`,
      ),
      ...violate(
        findStep(job, 'Install dependencies').run !==
          'yarn install --frozen-lockfile',
        `${name} does not install from the lockfile`,
      ),
    ]
  })

/** No code from the tag runs before the tag's parent and content are checked */
const checksDeployTagFirst: Rule = (workflow) =>
  Object.entries(workflow.jobs).flatMap(([name, job]) => {
    if (name === 'publish') return []

    const names = job.steps.map((step) => step.name)
    const checkout = names.indexOf('Checkout deploy tag')

    return violate(
      checkout < 0 || names.indexOf(TAG_CHECK) !== checkout + 1,
      `${name} does not check the deploy tag right after checking it out`,
    )
  })

const reviewsChainSettings: Rule = (workflow) => {
  const resolving = Object.entries(workflow.jobs).filter(([, job]) =>
    job.steps.some((step) => step.id === 'chains'),
  )

  return [
    ...violate(resolving.length === 0, 'no job resolves chains_ref'),
    ...resolving.flatMap(([name, job]) => [
      ...violate(
        findStep(job, 'Checkout chain settings').with?.['fetch-depth'] !== 0,
        `${name} cannot see the history of main`,
      ),
      ...violate(
        !findStep(job, CHAINS_CHECK).run?.includes(
          'merge-base --is-ancestor "$commit"',
        ),
        `${name} accepts unreviewed chain settings`,
      ),
    ]),
  ]
}

const boundsEveryJob: Rule = (workflow) =>
  Object.entries(workflow.jobs).flatMap(([name, job]) =>
    violate(!((job['timeout-minutes'] ?? 0) > 0), `${name} has no timeout`),
  )

const takesReleaseInputsOnly: Rule = (workflow) =>
  violate(
    Object.keys(workflow.on.workflow_dispatch.inputs).join() !== INPUTS.join(),
    'inputs are not exactly the release, environment and chain selection',
  )

const redactsDeployerOutput: Rule = (workflow) =>
  listCommands(workflow).flatMap((line) => [
    ...violate(
      /yarn -s deployer (?!redact)/.test(line) &&
        !/ 2>&1 \| yarn -s deployer redact \| tee out\/[\w-]+\.log$/.test(line),
      `not redacted: ${line}`,
    ),
    ...violate(
      /scripts\/deployer|\btsx\b|\bnpx\b/.test(line),
      `bypasses yarn -s deployer: ${line}`,
    ),
  ])

const plansWithOneArgumentList: Rule = (workflow) => {
  const lists = new Set(listPlanArguments(workflow))
  const [list = ''] = lists

  return [
    ...violate(lists.size !== 1, `${lists.size} different plan argument lists`),
    ...violate(
      !list.includes('--chains-ref "$CHAINS_COMMIT"'),
      'plans without the resolved chains commit',
    ),
  ]
}

const mutateStep =
  (job: string, name: string, change: (step: Step) => void) =>
  (workflow: Workflow) =>
    change(findStep(workflow.jobs[job], name))

const verifyRules: Array<[string, Rule, (workflow: Workflow) => void]> = [
  [
    'never receives the deployer key',
    (workflow) =>
      violate(JSON.stringify(workflow).includes(KEY), 'references the key'),
    (workflow) => {
      workflow.jobs.verify.env = { [KEY]: `\${{ secrets.${KEY} }}` }
    },
  ],
  [
    'needs no approval',
    (workflow) =>
      Object.entries(workflow.jobs).flatMap(([name, job]) =>
        violate(job.environment !== undefined, `${name} has an environment`),
      ),
    (workflow) => {
      workflow.jobs.verify.environment = 'release'
    },
  ],
]

const deployRules: Array<[string, Rule, (workflow: Workflow) => void]> = [
  [
    'the plan job has no environment and no key',
    planHasNoEnvironmentOrKey,
    (workflow) => {
      workflow.jobs.plan.environment = 'release'
    },
  ],
  [
    'only the Apply step receives the deployer key',
    onlyApplyReceivesKey,
    (workflow) => {
      workflow.jobs.deploy.env = { [KEY]: `\${{ secrets.${KEY} }}` }
    },
  ],
  [
    'the key file is deleted after Apply on every outcome',
    keyFileDeletedAlways,
    mutateStep('deploy', 'Delete the key file', (step) => {
      step.if = 'success()'
    }),
  ],
  [
    'Apply deletes the key file when it ends',
    applyDeletesKeyOnExit,
    mutateStep('deploy', 'Apply', (step) => {
      step.run = step.run?.replace(/^ *trap .*\n/m, '')
    }),
  ],
  [
    'apply is gated on the hash the plan job exported',
    applyGatedOnPlanHash,
    mutateStep('deploy', 'Apply', (step) => {
      step.env = { ...step.env, APPROVED: '${{ inputs.version }}' }
    }),
  ],
  [
    "the deploy job reads the chain file at the plan's resolved commit",
    deployUsesResolvedChains,
    mutateStep('deploy', 'Checkout chain settings', (step) => {
      step.with = { ...step.with, ref: '${{ inputs.chains_ref }}' }
    }),
  ],
  [
    'one deploy run per environment, never cancelled',
    oneRunPerEnvironment,
    (workflow) => {
      workflow.concurrency['cancel-in-progress'] = true
    },
  ],
  [
    'the deploy job waits for the release environment',
    deployNeedsApproval,
    (workflow) => {
      delete workflow.jobs.deploy.environment
    },
  ],
  [
    'a failed plan and every deploy leave a record',
    uploadsRecords,
    mutateStep('deploy', 'Upload deploy record', (step) => {
      step.if = 'success()'
    }),
  ],
  [
    'apply and verify re-plan with the arguments the plan was hashed with',
    plansWithOneArgumentList,
    mutateStep('deploy', 'Verify', (step) => {
      step.run = step.run?.replace(
        '--contracts "$CONTRACTS"',
        '--contracts all',
      )
    }),
  ],
]

const sharedRules: Array<[string, Rule, (workflow: Workflow) => void]> = [
  [
    'reads only the repository and attestations',
    readsOnly,
    (workflow) => {
      workflow.permissions.contents = 'write'
    },
  ],
  [
    'pins every action to a commit and persists no credentials',
    pinsActions,
    (workflow) => {
      const [step] = Object.values(workflow.jobs)[0].steps.filter((s) =>
        s.uses?.startsWith('actions/checkout@'),
      )
      step.uses = 'actions/checkout@v7.0.1'
    },
  ],
  [
    'runs the deployer from the deploy tag, installed from its lockfile',
    runsFromDeployTag,
    (workflow) => {
      const [step] = Object.values(workflow.jobs)[0].steps.filter((s) =>
        s.uses?.startsWith('actions/checkout@'),
      )
      step.with = { ...step.with, ref: '${{ github.ref }}' }
    },
  ],
  [
    'takes the release and chain selection, never Solana peers',
    takesReleaseInputsOnly,
    (workflow) => {
      workflow.on.workflow_dispatch.inputs.solana_hyper_prover = {}
    },
  ],
  [
    'redacts every deployer command before it is logged',
    redactsDeployerOutput,
    (workflow) => {
      const step = Object.values(workflow.jobs)
        .flatMap((job) => job.steps)
        .find((s) => s.name === 'Check the release')

      if (step?.run) {
        step.run = step.run.replace('| yarn -s deployer redact ', '')
      }
    },
  ],
  [
    'checks the deploy tag before any of its code runs',
    checksDeployTagFirst,
    (workflow) => {
      const [job] = Object.values(workflow.jobs)
      const check = job.steps.findIndex((step) => step.name === TAG_CHECK)
      job.steps.push(...job.steps.splice(check, 1))
    },
  ],
  [
    'reads chain settings only from a commit of main',
    reviewsChainSettings,
    (workflow) => {
      const job = Object.values(workflow.jobs).find((j) =>
        j.steps.some((step) => step.id === 'chains'),
      )
      const step = job?.steps.find((s) => s.name === CHAINS_CHECK)

      if (step) {
        step.run =
          'echo "commit=$(git -C chains rev-parse HEAD)" >> "$GITHUB_OUTPUT"'
      }
    },
  ],
  [
    'bounds every job with a timeout',
    boundsEveryJob,
    (workflow) => {
      delete Object.values(workflow.jobs)[0]['timeout-minutes']
    },
  ],
]

describe.each(WORKFLOWS)('%s', (file) => {
  const own = file === 'deploy.yml' ? deployRules : verifyRules
  const rules = [...own, ...sharedRules]

  it.each(rules)('%s', (_, rule, mutate) => {
    const workflow = load(file)
    const mutated: Workflow = JSON.parse(JSON.stringify(workflow))
    mutate(mutated)

    expect(rule(workflow)).toEqual([])
    expect(rule(mutated)).not.toEqual([])
  })
})

describe('deployment evidence publication', () => {
  const { plan, deploy, publish } = load('deploy.yml').jobs

  it('only publishes when Apply and Verify both completed successfully', () => {
    expect(publish?.needs).toEqual(['plan', 'deploy'])
    expect(publish?.if).toBe(
      "${{ !cancelled() && needs.plan.result == 'success' && needs.deploy.result == 'success' }}",
    )
    expect(findStep(deploy, 'Upload publication evidence').if).toBe(
      "${{ success() && steps.apply.outcome == 'success' && steps.verify.outcome == 'success' }}",
    )
    expect(findStep(deploy, 'Verify').id).toBe('verify')
  })

  it('downloads only the producer artifact ID in this run, even on reruns', () => {
    const downloads: Array<[Job, Job, string, string, string]> = [
      [plan, deploy, 'plan', 'Upload approved plan', 'Download approved plan'],
      [
        deploy,
        publish,
        'deploy',
        'Upload publication evidence',
        'Download publication evidence',
      ],
    ]

    for (const [
      producer,
      consumer,
      name,
      uploadName,
      downloadName,
    ] of downloads) {
      const upload = findStep(producer, uploadName)
      const download = findStep(consumer, downloadName)

      expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/)
      expect(upload.with?.name).toContain('${{ github.run_attempt }}')
      expect(upload.with?.overwrite).toBeUndefined()
      expect(upload.with?.['if-no-files-found']).toBe('error')
      expect(producer.outputs?.artifact).toBe(
        `\${{ steps.${upload.id}.outputs.artifact-id }}`,
      )
      expect(download.uses).toMatch(/^actions\/download-artifact@[0-9a-f]{40}$/)
      expect(download.with).toEqual({
        'github-token': '${{ github.token }}',
        'run-id': '${{ github.run_id }}',
        'artifact-ids': `\${{ needs.${name}.outputs.artifact || '0' }}`,
        path: expect.any(String),
      })
    }
  })

  it('carries the original plan bytes, not the plan written by Apply or Verify', () => {
    const hash = findStep(plan, 'Hash the exact approved plan bytes')
    expect(plan.outputs?.plan_sha256).toBe(
      `\${{ steps.${hash.id}.outputs.sha256 }}`,
    )
    expect(hash.run).toContain('shasum -a 256 < out/plan.json')
    expect(findStep(plan, 'Upload approved plan').with?.path).toBe(
      'out/plan.json',
    )
    const verify = findStep(deploy, 'Preserve approved plan')
    expect(deploy.steps.indexOf(verify)).toBeLessThan(
      deploy.steps.indexOf(findStep(deploy, 'Apply')),
    )
    expect(verify.env).toEqual({
      APPROVED: '${{ needs.plan.outputs.hash }}',
      PLAN_SHA256: '${{ needs.plan.outputs.plan_sha256 }}',
    })
    expect(verify.run).toContain('cp "$plan" out/approved-plan.json')
    expect(findStep(deploy, 'Upload publication evidence').with?.path).toBe(
      'out/pins.json\nout/record.json\nout/approved-plan.json\n',
    )
  })

  it('attests the same two immutable asset names it uploads to an existing published release', () => {
    const stage = findStep(publish, 'Check and stage deployment evidence')
    const attest = findStep(publish, 'Attest deployment evidence')
    const upload = findStep(publish, 'Attach deployment evidence')
    expect(publish.steps.indexOf(stage)).toBeLessThan(
      publish.steps.indexOf(attest),
    )
    expect(publish.steps.indexOf(attest)).toBeLessThan(
      publish.steps.indexOf(upload),
    )
    expect(attest.uses).toMatch(
      /^actions\/attest-build-provenance@[0-9a-f]{40}$/,
    )
    expect(attest.with?.['subject-path']).toBe(
      '${{ steps.evidence.outputs.pins }}\n${{ steps.evidence.outputs.record }}\n',
    )
    expect(upload.env).toMatchObject({
      PINS: '${{ steps.evidence.outputs.pins }}',
      RECORD: '${{ steps.evidence.outputs.record }}',
    })
    expect(upload.run).toContain('gh release view "$source"')
    expect(upload.run).toContain('--json isDraft')
    expect(upload.run).toContain(
      'gh release upload "$tag" --repo "$GITHUB_REPOSITORY" "$PINS" "$RECORD"',
    )
    expect(upload.run).not.toContain('--clobber')
  })

  it.each([
    'no evidence prerelease exists',
    'managed',
    'unrelated',
    'draft source',
    'API failure',
    'invalid API page',
  ])('handles the evidence release when %s', (scenario) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-release-'))
    const calls = path.join(root, 'calls')
    const tag = 'deploy/v2.13.0'
    const pins = 'pins-production-1234-2.json'
    const record = 'record-production-1234-2.json'

    try {
      fs.writeFileSync(
        path.join(root, 'gh'),
        `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$1/$2" in
  release/view) printf '%s\\n' "$SOURCE_DRAFT" ;;
  api/--paginate) printf '%s\\n' "$RELEASE_PAGES"; exit "$API_STATUS" ;;
  release/create|release/upload) ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o755 },
      )
      const release = {
        tag_name: tag,
        draft: false,
        prerelease: true,
        body:
          scenario === 'managed'
            ? 'Deployment evidence managed by the Deploy workflow.'
            : 'Unrelated prerelease.',
      }
      const attach = findStep(publish, 'Attach deployment evidence')
      const result = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', attach.run ?? 'exit 99'],
        {
          encoding: 'utf8',
          env: {
            PATH: `${root}:${process.env.PATH}`,
            CALLS: calls,
            SOURCE_DRAFT: String(scenario === 'draft source'),
            API_STATUS: scenario === 'API failure' ? '1' : '0',
            RELEASE_PAGES:
              scenario === 'invalid API page'
                ? '{}'
                : scenario === 'managed' || scenario === 'unrelated'
                  ? `[]\n${JSON.stringify([release])}`
                  : '[]',
            GITHUB_REPOSITORY: 'test/repo',
            VERSION: '2.13.0',
            PINS: pins,
            RECORD: record,
          },
        },
      )
      const writes = fs
        .readFileSync(calls, 'utf8')
        .split('\n')
        .filter((line) => /^release (create|upload) /.test(line))
      const upload = `release upload ${tag} --repo test/repo ${pins} ${record}`

      if (scenario === 'no evidence prerelease exists') {
        expect(result.status).toBe(0)
        expect(writes).toEqual([
          expect.stringContaining(
            `release create ${tag} --repo test/repo --verify-tag --prerelease --latest=false`,
          ),
          upload,
        ])
      } else if (scenario === 'managed') {
        expect(result.status).toBe(0)
        expect(writes).toEqual([upload])
      } else {
        expect(result.status).toBeGreaterThan(0)
        expect(writes).toEqual([])
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    'full evidence',
    'missing pins.json',
    'empty record.json',
    'missing approved-plan.json',
    'changed plan bytes',
    'wrong approval hash',
    'wrong pins chain',
    'failed chain record',
  ])('checks and stages %s', (scenario) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-evidence-'))
    const evidence = path.join(root, 'evidence')
    const output = path.join(root, 'output')
    const approved = '0x' + '1'.repeat(64)
    const metadata = {
      version: '2.13.0',
      environment: 'production',
      manifestSha256: 'a'.repeat(64),
      deployCommit: 'b'.repeat(40),
      chainsFile: { sha256: 'c'.repeat(64), ref: 'd'.repeat(40) },
    }
    const planBytes = JSON.stringify({
      approvable: true,
      combinedHash: approved,
      ...metadata,
      chains: { '1': {} },
    })

    try {
      fs.mkdirSync(evidence)
      const files = {
        'pins.json': JSON.stringify({
          schema: 1,
          ...metadata,
          chains: { [scenario === 'wrong pins chain' ? '2' : '1']: {} },
        }),
        'record.json': JSON.stringify([
          {
            chainId: '1',
            outcome: scenario === 'failed chain record' ? 'stopped' : 'done',
          },
        ]),
        'approved-plan.json': planBytes,
      }

      for (const [file, contents] of Object.entries(files)) {
        if (scenario === `missing ${file}`) continue

        fs.writeFileSync(
          path.join(evidence, file),
          scenario === `empty ${file}` ? '' : contents,
        )
      }

      if (scenario === 'changed plan bytes') {
        fs.appendFileSync(path.join(evidence, 'approved-plan.json'), '\n')
      }

      const stage = findStep(publish, 'Check and stage deployment evidence')
      const result = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', stage.run ?? 'exit 99'],
        {
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: root,
            GITHUB_OUTPUT: output,
            GITHUB_RUN_ID: '1234',
            GITHUB_RUN_ATTEMPT: '2',
            ENVIRONMENT: 'production',
            APPROVED:
              scenario === 'wrong approval hash'
                ? '0x' + '2'.repeat(64)
                : approved,
            PLAN_SHA256: createHash('sha256').update(planBytes).digest('hex'),
          },
          encoding: 'utf8',
        },
      )

      if (scenario !== 'full evidence') {
        expect(result.status).toBe(1)
        expect(fs.existsSync(output)).toBe(false)
        return
      }

      const pins = path.join(evidence, 'pins-production-1234-2.json')
      const record = path.join(evidence, 'record-production-1234-2.json')
      expect(result.status).toBe(0)
      expect(fs.readFileSync(output, 'utf8')).toBe(
        `pins=${pins}\nrecord=${record}\n`,
      )
      expect(fs.readFileSync(pins, 'utf8')).toBe(files['pins.json'])
      expect(fs.readFileSync(record, 'utf8')).toBe(files['record.json'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('grants publication permissions only to the job that handles evidence without repository code or deploy secrets', () => {
    expect(publish.permissions).toEqual({
      actions: 'read',
      contents: 'write',
      'id-token': 'write',
      attestations: 'write',
    })
    expect(publish.environment).toBeUndefined()
    expect(
      publish.steps
        .flatMap((step) => step.uses ?? [])
        .map((uses) => uses.split('@')[0]),
    ).toEqual(['actions/download-artifact', 'actions/attest-build-provenance'])
    expect(JSON.stringify(publish)).not.toMatch(
      /secrets\.|yarn|npm|deployer|continue-on-error/,
    )
  })
})

describe('verify.yml', () => {
  const verify = load('verify.yml')

  it('verifies with the arguments deploy.yml plans with', () => {
    expect(plansWithOneArgumentList(verify)).toEqual([])
    expect(new Set(listPlanArguments(verify))).toEqual(
      new Set(listPlanArguments(load('deploy.yml'))),
    )
  })

  it('validates inputs exactly as deploy.yml does', () => {
    expect(findStep(verify.jobs.verify, 'Validate inputs').run).toBe(
      findStep(load('deploy.yml').jobs.plan, 'Validate inputs').run,
    )
  })

  it('checks the deploy tag and chain settings exactly as deploy.yml does', () => {
    const { plan, deploy } = load('deploy.yml').jobs
    const tagChecks = [plan, deploy, verify.jobs.verify].map(
      (job) => findStep(job, TAG_CHECK).run,
    )

    expect(new Set(tagChecks).size).toBe(1)
    expect(findStep(verify.jobs.verify, CHAINS_CHECK).run).toBe(
      findStep(plan, CHAINS_CHECK).run,
    )
  })
})

describe('the review checks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-review-'))
  const source = path.join(root, 'source')
  const checkout = path.join(root, 'checkout')
  const plan = load('deploy.yml').jobs.plan
  const commits: Record<string, string> = {}

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()

  /** Commits `files`, each written with the message as content, on top of `base` */
  const commitOn = (base: string, files: string[], message: string) => {
    git(source, 'checkout', '-q', '--detach', base)
    files.forEach((file) => {
      fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true })
      fs.writeFileSync(path.join(source, file), message)
    })
    git(source, 'add', '-A')
    git(source, 'commit', '-qm', message)

    return git(source, 'rev-parse', 'HEAD')
  }

  const run = (name: string, cwd: string, env: NodeJS.ProcessEnv) =>
    spawnSync(
      'bash',
      ['-eo', 'pipefail', '-c', findStep(plan, name).run ?? 'exit 99'],
      {
        cwd,
        env: { ...process.env, ...env },
        encoding: 'utf8',
      },
    )

  beforeAll(() => {
    git(root, 'init', '-q', '-b', 'main', 'source')
    git(source, 'commit', '-q', '--allow-empty', '-m', 'root')
    commits.main = commitOn(
      'HEAD',
      [
        'contracts/Portal.sol',
        'scripts/deployer/cli.ts',
        'deployments/chains.json',
      ],
      'main',
    )
    git(source, 'branch', '-f', 'main', commits.main)
    const branches: Array<[string, string]> = [
      ['maintenance', 'releases/1.2.x'],
      ['feature', 'feat/chains'],
      ['lookalike', 'releases/1.2.x-hotfix'],
    ]
    branches.forEach(([name, branch]) => {
      commits[name] = commitOn(commits.main, ['deployments/chains.json'], name)
      git(source, 'branch', branch, commits[name])
    })
    const stamped = ['contracts/Portal.sol', 'release/addresses.json']
    const tags: Array<[string, string, string[]]> = [
      ['1.0.0', commits.main, stamped],
      ['1.2.1', commits.maintenance, stamped],
      ['1.1.0', commits.main, [...stamped, 'scripts/deployer/cli.ts']],
      ['1.1.1', commits.main, ['release/topology.json']],
      ['1.1.2', commits.feature, stamped],
      ['1.1.3', commits.lookalike, stamped],
      ['1.1.5', commits.main, [...stamped, 'contracts/tools/deploy.ts']],
    ]
    tags.forEach(([version, base, files]) =>
      git(source, 'tag', `deploy/v${version}`, commitOn(base, files, version)),
    )
    git(source, 'checkout', '-q', '--detach', commits.main)
    git(source, 'mv', 'scripts/deployer/cli.ts', 'contracts/cli.ts')
    git(source, 'commit', '-qm', 'rename')
    git(source, 'tag', 'deploy/v1.1.4')
    git(source, 'checkout', '-q', 'main')
    git(root, 'clone', '-q', 'source', 'checkout')
    git(root, 'clone', '-q', 'source', 'chains')
  })

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

  const checkTag = (version: string) => {
    git(checkout, 'checkout', '-q', '--detach', `deploy/v${version}`)

    return run(TAG_CHECK, checkout, { VERSION: version })
  }

  it.each([
    ['main', '1.0.0'],
    ['a maintenance branch', '1.2.1'],
  ])('accepts a deploy tag that stamps a commit of %s', (_, version) => {
    expect(checkTag(version).status).toBe(0)
  })

  it.each([
    ['changes the deployer', '1.1.0', 'scripts/deployer/cli.ts'],
    ['changes another release file', '1.1.1', 'release/topology.json'],
    ['renames code into contracts/', '1.1.4', 'scripts/deployer/cli.ts'],
    ['adds code that is not Solidity', '1.1.5', 'contracts/tools/deploy.ts'],
    ['stamps a feature branch', '1.1.2', 'does not stamp a commit of main'],
    ['stamps a look-alike branch', '1.1.3', 'does not stamp a commit of main'],
  ])('rejects a deploy tag that %s', (_, version, message) => {
    const result = checkTag(version)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain(message)
  })

  it('fails when the tag cannot be diffed', () => {
    const shim = path.join(root, 'shim')
    fs.mkdirSync(shim, { recursive: true })
    fs.writeFileSync(
      path.join(shim, 'git'),
      `#!/bin/sh\n[ "$1" = diff ] && exit 2\nPATH='${process.env.PATH}' exec git "$@"\n`,
      { mode: 0o755 },
    )
    git(checkout, 'checkout', '-q', '--detach', 'deploy/v1.0.0')

    const result = run(TAG_CHECK, checkout, {
      VERSION: '1.0.0',
      PATH: `${shim}:${process.env.PATH}`,
    })

    expect(result.status).toBe(2)
  })

  const resolveChains = (name: string) => {
    const output = path.join(root, `output-${name}`)
    git(path.join(root, 'chains'), 'checkout', '-q', '--detach', commits[name])

    return {
      result: run(CHAINS_CHECK, root, {
        CHAINS_REF: name,
        GITHUB_OUTPUT: output,
      }),
      output,
    }
  }

  it('resolves chain settings from a commit of main', () => {
    const { result, output } = resolveChains('main')

    expect(result.status).toBe(0)
    expect(fs.readFileSync(output, 'utf8')).toBe(`commit=${commits.main}\n`)
  })

  // Anyone with write access can create a releases/* branch at any commit.
  it.each(['maintenance', 'feature', 'lookalike'])(
    'rejects chain settings from a %s branch',
    (name) => {
      const { result, output } = resolveChains(name)

      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `::error::chains_ref ${name} (${commits[name]}) is not on main.`,
      )
      expect(fs.existsSync(output)).toBe(false)
    },
  )
})

describe('deploy.yml input validation', () => {
  const script = findStep(load('deploy.yml').jobs.plan, 'Validate inputs').run

  const validate = (env: NodeJS.ProcessEnv) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', script ?? 'exit 99'], {
      env: {
        PATH: process.env.PATH,
        GITHUB_REF: 'refs/heads/main',
        VERSION: '2.13.0',
        ENVIRONMENT: 'production',
        CHAINS: 'all',
        CONTRACTS: 'all',
        ...env,
      },
      encoding: 'utf8',
    })

  it.each([
    ['main', {}],
    [
      'a protected maintenance branch',
      { GITHUB_REF: 'refs/heads/releases/1.2.x' },
    ],
    [
      'a chain and contract list',
      { CHAINS: '1,10,8453', CONTRACTS: 'Portal,HyperProverTron' },
    ],
  ])('accepts a dispatch from %s', (_, env) => {
    expect(validate(env).status).toBe(0)
  })

  it.each([
    [
      'a feature branch',
      { GITHUB_REF: 'refs/heads/feat/deploy' },
      'Dispatch from main',
    ],
    [
      'a look-alike branch',
      { GITHUB_REF: 'refs/heads/releases/1.2.x-hotfix' },
      'Dispatch from main',
    ],
    ['a tag', { GITHUB_REF: 'refs/tags/v2.13.0' }, 'Dispatch from main'],
    ['a version with its v', { VERSION: 'v2.13.0' }, 'version must'],
    ['all inside a list', { CHAINS: 'all,10' }, 'chains must'],
    ['a chain listed twice', { CHAINS: '10,1,10' }, '10 is listed twice'],
    [
      'an instance listed twice',
      { CONTRACTS: 'Portal,Portal' },
      'Portal is listed twice',
    ],
  ])('rejects %s', (_, env, message) => {
    const result = validate(env)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain(message)
  })
})

describe('the deploy workflows', () => {
  it('replay with the Foundry that release.yml builds with', () => {
    const pin = (name: string) =>
      read(name).match(/^ {2}FOUNDRY_VERSION: "([^"]+)"$/m)?.[1]

    expect(pin('release.yml')).toMatch(/^v\d+\.\d+\.\d+$/)
    WORKFLOWS.forEach((name) => expect(pin(name)).toBe(pin('release.yml')))
  })
})
