import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  assertVersionedContractsUpdated,
  updateSolidityVersions,
  updatePackageJsonVersion,
  VERSIONED_CONTRACTS,
} from '../update-versions'

const VERSIONED_CONTRACT = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

contract Portal {
    /**
     * @notice Returns the semantic version of the contract
     */
    function version() external pure returns (string memory) {
        return "2.6";
    }
}
`

const UNVERSIONED_CONTRACT = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

contract Plain {
    function foo() external pure returns (uint256) {
        return 1;
    }
}
`

describe('update-versions', () => {
  let rootDir: string

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-versions-'))
    fs.mkdirSync(path.join(rootDir, 'contracts'), { recursive: true })
    fs.writeFileSync(
      path.join(rootDir, 'contracts', 'Portal.sol'),
      VERSIONED_CONTRACT,
    )
    fs.writeFileSync(
      path.join(rootDir, 'contracts', 'Plain.sol'),
      UNVERSIONED_CONTRACT,
    )
    fs.writeFileSync(
      path.join(rootDir, 'package.json'),
      JSON.stringify({ name: 'x', version: '0.0.0' }, null, 2) + '\n',
    )
  })

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('rewrites version() with the full x.y.z string, recursively', () => {
    const updated = updateSolidityVersions(rootDir, '3.2.7')

    expect(updated).toHaveLength(1)
    const content = fs.readFileSync(
      path.join(rootDir, 'contracts', 'Portal.sol'),
      'utf8',
    )
    expect(content).toContain('return "3.2.7";')
    expect(content).not.toContain('return "2.6";')
  })

  it('changes only the version literal, leaving the formatting as it was', () => {
    updateSolidityVersions(rootDir, '3.2.7')
    const content = fs.readFileSync(
      path.join(rootDir, 'contracts', 'Portal.sol'),
      'utf8',
    )
    expect(content).toBe(VERSIONED_CONTRACT.replace('"2.6"', '"3.2.7"'))
  })

  it('leaves files without a version() function untouched', () => {
    updateSolidityVersions(rootDir, '3.2.7')
    const content = fs.readFileSync(
      path.join(rootDir, 'contracts', 'Plain.sol'),
      'utf8',
    )
    expect(content).toBe(UNVERSIONED_CONTRACT)
  })

  it('is idempotent (second run reports zero updates)', () => {
    updateSolidityVersions(rootDir, '3.2.7')
    const second = updateSolidityVersions(rootDir, '3.2.7')
    expect(second).toHaveLength(0)
  })

  it('bumps an already-rewritten version() to a new version', () => {
    updateSolidityVersions(rootDir, '3.2.7')
    const bumped = updateSolidityVersions(rootDir, '3.2.8')

    expect(bumped).toHaveLength(1)
    const content = fs.readFileSync(
      path.join(rootDir, 'contracts', 'Portal.sol'),
      'utf8',
    )
    expect(content).toContain('return "3.2.8";')
    expect(content).not.toContain('3.2.7')
  })

  it('returns an empty list when nothing matches the rewrite pattern', () => {
    fs.rmSync(path.join(rootDir, 'contracts', 'Portal.sol'))
    const updated = updateSolidityVersions(rootDir, '3.2.7')
    expect(updated).toHaveLength(0)
  })

  it('accepts an update list containing every deployed contract', () => {
    const updated = VERSIONED_CONTRACTS.map((file) => path.join(rootDir, file))
    expect(() =>
      assertVersionedContractsUpdated(rootDir, updated),
    ).not.toThrow()
  })

  it('rejects an update list missing one deployed contract', () => {
    // One deployed contract's version() drifted out of the rewrite shape and
    // would go stale while the others, and the test helpers, were rewritten
    const updated = VERSIONED_CONTRACTS.filter(
      (file) => file !== 'contracts/prover/HyperProver.sol',
    ).map((file) => path.join(rootDir, file))
    expect(() => assertVersionedContractsUpdated(rootDir, updated)).toThrow(
      /^contracts\/prover\/HyperProver\.sol was not rewritten/,
    )
  })

  it('updates package.json version without touching other fields', () => {
    updatePackageJsonVersion(rootDir, '3.2.7')
    const pkg = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'),
    )
    expect(pkg).toEqual({ name: 'x', version: '3.2.7' })
  })
})
