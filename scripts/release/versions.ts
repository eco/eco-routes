/**
 * The version literal that each deployed contract returns from `version()`.
 *
 * `main` carries the placeholder in every contract. A release writes a real
 * version only into the tree it tags as `deploy/v<version>`, and only into
 * the contracts whose code changed, so the others compile to the same bytes
 * and keep their addresses.
 */

/** What `version()` returns in source that no release has stamped */
export const PLACEHOLDER_VERSION = '0.0.0'

export const SEMVER_REGEX = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

// Captures everything around the literal so a rewrite changes nothing else
const VERSION_LITERAL_REGEX =
  /(function version\(\) external pure(?: virtual| override)? returns \(string memory\) \{\s*return ")([^"]*)(";\s*\})/g

/**
 * The deployed contracts, each defining its own version(). A deployed subclass
 * overrides its parent's version() so the two can be stamped independently.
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
  'contracts/prover/LocalProverTron.sol',
  'contracts/prover/MetaProver.sol',
  'contracts/prover/PolymerProver.sol',
]

/** Returns the version literal of a Solidity source that defines exactly one */
export function readVersion(source: string): string {
  const literals = Array.from(source.matchAll(VERSION_LITERAL_REGEX))
  if (literals.length !== 1) {
    throw new Error(
      `expected exactly one version() literal, found ${literals.length}`,
    )
  }
  return literals[0][2]
}

/** Returns the source with its one version literal replaced, nothing else */
export function writeVersion(source: string, version: string): string {
  if (!SEMVER_REGEX.test(version)) {
    throw new Error(`${version} is not a valid x.y.z version`)
  }
  readVersion(source)
  return source.replace(
    VERSION_LITERAL_REGEX,
    (_match, head: string, _old: string, tail: string) => head + version + tail,
  )
}
