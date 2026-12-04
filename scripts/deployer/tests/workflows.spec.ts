import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { parse } from 'yaml'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const KEY = 'DEPLOYER_PRIVATE_KEY'
const KEY_FILE = '"$RUNNER_TEMP/deployer.key"'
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
  environment?: string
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
  const deletions = steps.filter((step) =>
    step.run?.includes(`rm -f ${KEY_FILE}`),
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
          'failed-plan-v${{ inputs.version }}-${{ inputs.environment }}',
      'no failed-plan record',
    ),
    ...violate(
      record.if !== 'always()' ||
        record.with?.name !==
          'deploy-v${{ inputs.version }}-${{ inputs.environment }}',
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
  ...Object.entries(workflow.jobs).flatMap(([name, job]) =>
    violate('permissions' in job, `${name} widens permissions`),
  ),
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
    const checkouts = job.steps.filter((step) =>
      step.uses?.startsWith('actions/checkout@'),
    )
    const [tag, ...others] = checkouts

    return [
      ...violate(
        tag?.with?.ref !== DEPLOY_TAG ||
          tag.with.path !== undefined ||
          tag.with['fetch-depth'] !== 2,
        `${name} does not check out the deploy tag with its parent`,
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
