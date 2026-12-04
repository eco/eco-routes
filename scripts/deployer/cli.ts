/**
 * The deployer's commands, as .github/workflows/deploy.yml and verify.yml run
 * them (see skills/routes-evm-deploy). Every line it prints is redacted.
 *
 *   check     --version <x.y.z> --release <dir> [--previous <dir>]
 *   plan      PLAN_ARGS [--summary <file>]
 *   apply     PLAN_ARGS --approved <hash> --key-file <path>
 *   verify    PLAN_ARGS
 *   inventory PLAN_ARGS
 *   redact    (filters stdin)
 *
 * PLAN_ARGS: --release <dir> --chains-file <path> --chains-ref <commit>
 *   --environment production --chains <all|ids> --contracts <all|names>
 *   --out <dir> [--previous <dir>]
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { parseArgs } from 'util'
import type { Hex } from 'viem'
import { TRON_CHAIN_ID } from '../release/config'
import { applyPlan, assertApproved, isClean, signerOf } from './apply'
import { readChainsFile } from './chains'
import { observePins } from './pins'
import { makePlan, selectionOf, type PlanInput } from './plan'
import { describeError, redact } from './redact'
import {
  checkRelease,
  loadPreviousAddresses,
  loadRelease,
  type Run,
} from './release'
import { renderLines, renderSummary } from './summary'
import { targetOf } from './targets'
import { ENVIRONMENTS, type Environment, type Plan } from './types'
import { isVerified, verifyPlan } from './verify'

const OPTIONS = {
  version: { type: 'string' },
  release: { type: 'string' },
  previous: { type: 'string' },
  'chains-file': { type: 'string' },
  'chains-ref': { type: 'string' },
  environment: { type: 'string' },
  chains: { type: 'string' },
  contracts: { type: 'string' },
  out: { type: 'string' },
  summary: { type: 'string' },
  approved: { type: 'string' },
  'key-file': { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
>['values']

const print = (text: string): void => {
  process.stdout.write(`${redact(text)}\n`)
}

const run: Run = (command, args) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28 })

function required(values: Values, name: keyof Values): string {
  const value = values[name]

  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`--${name} is required`)
  }

  return value
}

function environmentOf(values: Values): Environment {
  const environment = required(values, 'environment')
  const known = ENVIRONMENTS.find((name) => name === environment)

  if (!known)
    throw new Error(`--environment must be one of ${ENVIRONMENTS.join(', ')}`)

  return known
}

function planInput(values: Values): PlanInput {
  const chainsFile = readChainsFile(required(values, 'chains-file'))

  return {
    release: loadRelease(required(values, 'release')),
    chainsFile: { ...chainsFile, ref: required(values, 'chains-ref') },
    environment: environmentOf(values),
    chains: required(values, 'chains'),
    contracts: required(values, 'contracts'),
    deployCommit: run('git', ['rev-parse', 'HEAD']).trim(),
    previous: loadPreviousAddresses(values.previous),
  }
}

/** Plans, writes plan.json and prints the per-chain lines */
function planAndWrite(
  values: Values,
): Promise<{ plan: Plan; input: PlanInput }> {
  const input = planInput(values)
  const out = required(values, 'out')

  return makePlan(input).then((plan) => {
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(
      path.join(out, 'plan.json'),
      `${redact(JSON.stringify(plan, null, 2))}\n`,
    )
    print(renderLines(plan))

    return { plan, input }
  })
}

function check(values: Values): Promise<void> {
  const release = checkRelease(
    {
      version: required(values, 'version'),
      dir: required(values, 'release'),
      previousDir: values.previous,
    },
    run,
  )

  print(
    `v${release.version}: published, attested, consistent, running from deploy/v${release.version}`,
  )

  return Promise.resolve()
}

function plan(values: Values): Promise<void> {
  return planAndWrite(values).then(({ plan: planned }) => {
    if (values.summary)
      fs.appendFileSync(values.summary, `${redact(renderSummary(planned))}\n`)

    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `hash=${planned.combinedHash}\n`,
      )
    }

    if (!planned.approvable)
      throw new Error('the plan has problems and cannot be approved')
  })
}

function apply(values: Values): Promise<void> {
  const approved = required(values, 'approved')
  const privateKey = fs
    .readFileSync(required(values, 'key-file'), 'utf8')
    .trim() as Hex
  const out = required(values, 'out')

  return planAndWrite(values).then(({ plan: planned, input }) => {
    assertApproved(planned, approved)
    signerOf(privateKey, input.release)

    const settings = input.chainsFile.chains[input.environment]
    const selection = selectionOf(input.release, input.chains, input.contracts)
    const callData = Object.fromEntries(
      Object.entries(selection)
        .filter(([chainId]) => chainId !== TRON_CHAIN_ID)
        .map(([chainId, names]) => [
          chainId,
          Object.fromEntries(
            names.map((name) => [
              name,
              targetOf(input.release, settings[chainId], name, chainId).call
                .data,
            ]),
          ),
        ]),
    )

    return applyPlan(planned, callData, {
      release: input.release,
      settings,
      privateKey,
      recordFile: path.join(out, 'record.json'),
    }).then((records) => {
      records.forEach(({ chainId, outcome, reason }) =>
        print(`${chainId}: ${outcome}${reason ? ` (${reason})` : ''}`),
      )

      if (!isClean(records)) throw new Error('a chain stopped; see record.json')
    })
  })
}

function verify(values: Values): Promise<void> {
  const out = required(values, 'out')
  const pinsFile = path.join(out, 'pins.json')

  fs.rmSync(pinsFile, { force: true })

  return planAndWrite(values).then(({ plan: planned, input }) => {
    const settings = input.chainsFile.chains[input.environment]

    return verifyPlan(planned, input.release, settings).then((records) => {
      fs.writeFileSync(
        path.join(out, 'verify.json'),
        `${redact(JSON.stringify(records, null, 2))}\n`,
      )
      records.forEach(({ chainId, outcomes, notLive, problems }) => {
        problems.forEach((problem) => print(`${chainId}: ${problem}`))

        print(
          `${chainId}: ${Object.entries(outcomes)
            .map(([key, { status }]) => `${key}=${status}`)
            .join(
              ' ',
            )}${notLive.length > 0 ? ` not live: ${notLive.join(', ')}` : ''}`,
        )
      })

      if (!isVerified(records, settings)) {
        throw new Error('a chain could not be verified; see verify.json')
      }

      return observePins(planned, input.release, settings).then((pins) => {
        fs.writeFileSync(pinsFile, `${redact(JSON.stringify(pins, null, 2))}\n`)
      })
    })
  })
}

/** Which instance is live where; never fails on what it finds */
function inventory(values: Values): Promise<void> {
  return planAndWrite(values).then(() => undefined)
}

function redactStdin(): Promise<void> {
  return new Promise((resolve) => {
    let pending = ''

    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop() ?? ''
      lines.forEach((line) => process.stdout.write(`${redact(line)}\n`))
    })
    process.stdin.on('end', () => {
      if (pending.length > 0) process.stdout.write(redact(pending))
      resolve()
    })
  })
}

const COMMANDS: Record<string, (values: Values) => Promise<void>> = {
  check,
  plan,
  apply,
  verify,
  inventory,
  redact: () => redactStdin(),
}

export function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
  })
  const command = COMMANDS[positionals[0] ?? '']

  if (!command) {
    return Promise.reject(
      new Error(`usage: deployer <${Object.keys(COMMANDS).join('|')}> …`),
    )
  }

  return command(values)
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${describeError(error)}\n`)
    process.exitCode = 1
  })
}
