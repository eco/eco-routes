import { readVersion, writeVersion } from '../versions'

const VERSIONED_CONTRACT = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

contract Portal {
    /**
     * @notice Returns the semantic version of the contract
     */
    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
`

describe('versions', () => {
  it('reads the version literal', () => {
    expect(readVersion(VERSIONED_CONTRACT)).toBe('0.0.0')
  })

  it('changes only the version literal, leaving the formatting as it was', () => {
    expect(writeVersion(VERSIONED_CONTRACT, '3.2.7')).toBe(
      VERSIONED_CONTRACT.replace('"0.0.0"', '"3.2.7"'),
    )
  })

  it.each(['', ' virtual', ' override'])('restamps version()%s', (modifier) => {
    const source = VERSIONED_CONTRACT.replace(
      'pure returns',
      `pure${modifier} returns`,
    )
    expect(readVersion(writeVersion(source, '3.2.7'))).toBe('3.2.7')
  })

  it('refuses a source without a version() of the expected shape', () => {
    const drifted = VERSIONED_CONTRACT.replace('external pure', 'public pure')

    expect(() => readVersion(drifted)).toThrow(/found 0/)
    expect(() => writeVersion(drifted, '3.2.7')).toThrow(/found 0/)
  })

  it('refuses a source with two version() literals', () => {
    expect(() => readVersion(VERSIONED_CONTRACT + VERSIONED_CONTRACT)).toThrow(
      /found 2/,
    )
  })

  it('refuses a version that is not x.y.z', () => {
    expect(() => writeVersion(VERSIONED_CONTRACT, 'v3.2')).toThrow(
      /not a valid x\.y\.z version/,
    )
  })
})
