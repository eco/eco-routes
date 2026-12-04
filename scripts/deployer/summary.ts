/**
 * The plan as reviewers read it: one address per instance up front, then a
 * table per chain with status, actions and reasons, and each instance's
 * decoded constructor and external writes.
 */
import type { ChainPlan, Plan } from './types'

function addressesTable(plan: Plan): string[] {
  const byInstance = new Map<string, Set<string>>()

  Object.values(plan.chains).forEach(({ instances }) =>
    instances.forEach(({ instance, address }) =>
      byInstance.set(
        instance,
        (byInstance.get(instance) ?? new Set()).add(address),
      ),
    ),
  )

  return [
    '| Instance | Address |',
    '| --- | --- |',
    ...Array.from(byInstance.entries()).map(
      ([instance, addresses]) =>
        `| ${instance} | ${Array.from(addresses)
          .map((address) => `\`${address}\``)
          .join(', ')} |`,
    ),
  ]
}

function chainSection(chain: ChainPlan): string[] {
  return [
    `### ${chain.name} (${chain.chainId})`,
    '',
    `Hash \`${chain.hash}\`, block ${chain.block}, deployer balance ${chain.balance}, needs up to ${chain.required}.`,
    '',
    ...(chain.problems.length > 0
      ? [
          '**Problems**',
          '',
          ...chain.problems.map((problem) => `- ${problem}`),
          '',
        ]
      : []),
    '| Instance | Address | Status | Actions | Gas | Note |',
    '| --- | --- | --- | --- | --- | --- |',
    ...chain.instances.map(
      ({ instance, address, status, actions, gasUsed, reason }) =>
        `| ${instance} | \`${address}\` | ${status} | ${actions.join(', ') || '-'} | ${gasUsed} | ${reason ?? ''} |`,
    ),
    '',
    '<details><summary>Constructor arguments, expected code and external writes</summary>',
    '',
    '```json',
    JSON.stringify(
      Object.fromEntries(
        chain.instances.map(
          ({
            instance,
            constructor,
            initCodeHash,
            expected,
            created,
            external,
          }) => [
            instance,
            {
              constructor,
              initCodeHash,
              expected,
              created,
              ...(external && { external }),
            },
          ],
        ),
      ),
      null,
      2,
    ),
    '```',
    '',
    '</details>',
    '',
  ]
}

export function renderSummary(plan: Plan): string {
  return [
    `## Deploy plan: v${plan.version} to ${plan.environment}`,
    '',
    `Combined hash: \`${plan.combinedHash}\` (${plan.approvable ? 'approvable' : '**not approvable**'})`,
    '',
    `Release manifest SHA-256 \`${plan.manifestSha256}\`, deploy commit \`${plan.deployCommit}\`, chain file \`${plan.chainsFile.sha256}\` at \`${plan.chainsFile.ref}\`, deployer \`${plan.deployer}\`.`,
    '',
    ...addressesTable(plan),
    '',
    ...Object.values(plan.chains).flatMap(chainSection),
  ].join('\n')
}

/** One line per chain for the log */
export function renderLines(plan: Plan): string {
  return [
    ...Object.values(plan.chains).map(
      ({ chainId, name, hash, instances, problems }) =>
        `${chainId} ${name}: ${instances.map(({ instance, status }) => `${instance}=${status}`).join(' ')}${problems.length > 0 ? ` PROBLEMS: ${problems.join('; ')}` : ''} hash ${hash}`,
    ),
    `combined hash: ${plan.combinedHash}`,
  ].join('\n')
}
