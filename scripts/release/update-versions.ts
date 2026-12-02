/**
 * semantic-release prepare hook (called via @semantic-release/exec):
 * writes the released version into every ISemver `version()` function under
 * contracts/ and into package.json.
 *
 * Usage: npx tsx scripts/release/update-versions.ts <x.y.z>
 *
 * The version string is compiled into bytecode; changing it changes CREATE2
 * deployment addresses. Full major.minor.patch is intentional (see
 * CLAUDE/specs/2026-07-08-semver-release-design.md).
 */
import * as fs from 'fs'
import * as path from 'path'

// Captures everything around the literal so a rewrite changes nothing else
const VERSION_LITERAL_REGEX =
  /(function version\(\) external pure returns \(string memory\) \{\s*return ")[^"]*(";\s*\})/

const SEMVER_REGEX = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

/**
 * The deployed contracts, each defining its own version(). There is no shared
 * base: a version() in one would change every inheriting contract's bytecode
 * at once.
 */
export const VERSIONED_CONTRACTS = [
  'contracts/Portal.sol',
  'contracts/PortalTron.sol',
  'contracts/chain/IntentChainer.sol',
  'contracts/prover/AggregatorProver.sol',
  'contracts/prover/CCIPProver.sol',
  'contracts/prover/CCTPProver.sol',
  'contracts/prover/HyperProver.sol',
  'contracts/prover/LayerZeroProver.sol',
  'contracts/prover/LocalProver.sol',
  'contracts/prover/MetaProver.sol',
  'contracts/prover/PolymerProver.sol',
]

export function updateSolidityVersions(
  rootDir: string,
  version: string,
): string[] {
  const updated: string[] = []

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.name.endsWith('.sol')) {
        const content = fs.readFileSync(fullPath, 'utf8')
        const next = content.replace(
          VERSION_LITERAL_REGEX,
          (_match, head: string, tail: string) => head + version + tail,
        )
        if (next !== content) {
          fs.writeFileSync(fullPath, next, 'utf8')
          updated.push(fullPath)
        }
      }
    }
  }

  walk(path.join(rootDir, 'contracts'))
  return updated
}

/**
 * Throws unless every deployed contract is among the rewritten files. The
 * test provers also match the rewrite pattern, so a bare zero-check would pass
 * while a deployed contract's version silently went stale.
 */
export function assertVersionedContractsUpdated(
  rootDir: string,
  updated: string[],
): void {
  const stale = VERSIONED_CONTRACTS.filter(
    (file) => !updated.includes(path.join(rootDir, file)),
  )
  if (stale.length > 0) {
    throw new Error(
      `${stale.join(', ')} was not rewritten — the deployed contract's version() would be stale. Aborting the release.`,
    )
  }
}

export function updatePackageJsonVersion(
  rootDir: string,
  version: string,
): void {
  const pkgPath = path.join(rootDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const next = { ...pkg, version }
  fs.writeFileSync(pkgPath, JSON.stringify(next, null, 2) + '\n', 'utf8')
}

export function main(argv: string[]): void {
  const version = argv[2]
  if (!version || !SEMVER_REGEX.test(version)) {
    throw new Error(
      `Usage: npx tsx scripts/release/update-versions.ts <x.y.z> (got: ${version ?? 'nothing'})`,
    )
  }
  const rootDir = process.cwd()
  const updated = updateSolidityVersions(rootDir, version)
  if (updated.length === 0) {
    throw new Error(
      `No version() function was rewritten under contracts/ — the source no longer matches the rewrite pattern. Aborting so the release fails loudly instead of tagging an unchanged version.`,
    )
  }
  assertVersionedContractsUpdated(rootDir, updated)
  updatePackageJsonVersion(rootDir, version)
  console.log(
    `Updated ${updated.length} Solidity file(s) and package.json to ${version}`,
  )
  for (const file of updated) {
    console.log(`  - ${path.relative(rootDir, file)}`)
  }
}

if (require.main === module) {
  main(process.argv)
}
