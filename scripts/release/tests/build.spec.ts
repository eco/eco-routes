import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { buildRelease, verifyDist } from '../build'
import type { AddressesFile } from '../derive'
import { readVersion } from '../versions'

// Each release compiles the fixture project twice with forge
jest.setTimeout(180_000)

const FIXTURE = path.join(__dirname, 'fixtures', 'project')
const COMMIT = '1111111111111111111111111111111111111111'
const DEPLOYER = '0x1111111111111111111111111111111111111111'
const CONTRACTS = ['Portal', 'HyperProver', 'AggregatorProver']

const roots: string[] = []

/** A fresh copy of the fixture project, as a checkout of unstamped source */
function checkout(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-build-'))
  fs.cpSync(FIXTURE, root, { recursive: true })
  roots.push(root)
  return root
}

const source = (root: string, contract: string): string =>
  path.join(root, 'contracts', `${contract}.sol`)

function edit(root: string, contract: string, from: string, to: string): void {
  const file = source(root, contract)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(from, to))
}

function build(
  root: string,
  version: string,
  previous?: AddressesFile,
): { summary: string; addresses: AddressesFile } {
  // One hex character keeps the search for an address short
  const summary = buildRelease({
    rootDir: root,
    version,
    commit: COMMIT,
    deployer: DEPLOYER,
    previous,
    prefix: 'e',
  })
  return {
    summary,
    addresses: JSON.parse(
      fs.readFileSync(path.join(root, 'release', 'addresses.json'), 'utf8'),
    ),
  }
}

const versions = (root: string): Record<string, string> =>
  Object.fromEntries(
    CONTRACTS.map((contract) => [
      contract,
      readVersion(fs.readFileSync(source(root, contract), 'utf8')),
    ]),
  )

const addressesOf = (file: AddressesFile): Record<string, string> =>
  Object.fromEntries(
    Object.entries(file.production).map(([name, { address }]) => [
      name,
      address,
    ]),
  )

const dist = (root: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(path.join(root, 'dist'))
      .sort()
      .map((file) => [
        file,
        fs.readFileSync(path.join(root, 'dist', file), 'utf8'),
      ]),
  )

afterAll(() => {
  roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true }))
})

describe('buildRelease', () => {
  const firstRoot = checkout()
  const first = build(firstRoot, '1.0.0')

  it('stamps every contract of a first release and writes every asset', () => {
    expect(versions(firstRoot)).toEqual({
      Portal: '1.0.0',
      HyperProver: '1.0.0',
      AggregatorProver: '1.0.0',
    })
    expect(Object.keys(dist(firstRoot))).toEqual([
      'AggregatorProver.abi.json',
      'AggregatorProver.artifact.json',
      'AggregatorProver.standard-json-input.json',
      'HyperProver.abi.json',
      'HyperProver.artifact.json',
      'HyperProver.standard-json-input.json',
      'IPortal.abi.json',
      'Portal.abi.json',
      'Portal.artifact.json',
      'Portal.standard-json-input.json',
      'SHA256SUMS',
      'addresses.json',
      'instances.json',
      'release-manifest.json',
      'salts.json',
    ])
    expect(first.summary).toContain('| Portal | 1.0.0 |')
    expect(first.summary).toContain('| new |')
  })

  it('records the source commit, the deploy tag and the factory in the manifest', () => {
    const manifest = JSON.parse(dist(firstRoot)['release-manifest.json'])

    expect(manifest).toMatchObject({
      version: '1.0.0',
      previousVersion: null,
      source: { commit: COMMIT, deployTag: 'deploy/v1.0.0' },
      deployer: DEPLOYER,
      factories: {
        createx: { address: '0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed' },
      },
      contracts: { Portal: { codeVersion: '1.0.0' } },
    })
    expect(dist(firstRoot)['addresses.json']).toBe(
      fs.readFileSync(
        path.join(firstRoot, 'release', 'addresses.json'),
        'utf8',
      ),
    )
  })

  it('releases the bytes that carry the stamped version', () => {
    const artifact = JSON.parse(dist(firstRoot)['Portal.artifact.json'])
    const stamped = Buffer.from('1.0.0').toString('hex')

    expect(artifact.codeVersion).toBe('1.0.0')
    expect(artifact.bytecode.object).toContain(stamped)
    expect(dist(firstRoot)['Portal.standard-json-input.json']).toContain(
      'return \\"1.0.0\\";',
    )
  })

  it('builds the same bytes again from the same source', () => {
    const again = checkout()
    build(again, '1.0.0')

    expect(dist(again)).toEqual(dist(firstRoot))
  })

  it('notices a release asset that was changed, added or removed', () => {
    const tampered = checkout()
    fs.cpSync(path.join(firstRoot, 'dist'), path.join(tampered, 'dist'), {
      recursive: true,
    })
    const file = (name: string): string => path.join(tampered, 'dist', name)

    expect(() => verifyDist(path.join(tampered, 'dist'), 'e')).not.toThrow()

    fs.appendFileSync(file('Portal.abi.json'), ' ')
    expect(() => verifyDist(path.join(tampered, 'dist'), 'e')).toThrow(
      'Portal.abi.json does not have the hash the release lists',
    )

    fs.copyFileSync(
      path.join(firstRoot, 'dist', 'Portal.abi.json'),
      file('Portal.abi.json'),
    )
    fs.writeFileSync(file('Extra.abi.json'), '[]')
    expect(() => verifyDist(path.join(tampered, 'dist'), 'e')).toThrow(
      /The release has .*Extra\.abi\.json.* but lists/,
    )
  })

  it('notices a release that lists itself correctly but lacks an asset or contradicts itself', () => {
    /** A copy of the first release, changed, with both hash lists redone */
    const tampered = (change: (dir: string) => void): (() => void) => {
      const dir = path.join(checkout(), 'dist')
      fs.cpSync(path.join(firstRoot, 'dist'), dir, { recursive: true })
      change(dir)
      const sha = (file: string): string =>
        createHash('sha256')
          .update(fs.readFileSync(path.join(dir, file)))
          .digest('hex')
      const files = fs
        .readdirSync(dir)
        .filter((file) => file !== 'SHA256SUMS')
        .sort()
      rewrite(dir, 'release-manifest.json', (manifest) => {
        manifest.assets = Object.fromEntries(
          files
            .filter((file) => file !== 'release-manifest.json')
            .map((file) => [file, sha(file)]),
        )
      })
      fs.writeFileSync(
        path.join(dir, 'SHA256SUMS'),
        files.map((file) => `${sha(file)}  ${file}\n`).join(''),
      )
      return () => verifyDist(dir, 'e')
    }
    const rewrite = <T = Record<string, unknown>>(
      dir: string,
      file: string,
      change: (content: T) => void,
    ): void => {
      const content: T = JSON.parse(
        fs.readFileSync(path.join(dir, file), 'utf8'),
      )
      change(content)
      fs.writeFileSync(path.join(dir, file), JSON.stringify(content))
    }

    expect(tampered(() => undefined)).not.toThrow()
    expect(
      tampered((dir) =>
        fs.rmSync(path.join(dir, 'Portal.standard-json-input.json')),
      ),
    ).toThrow('The release lacks Portal.standard-json-input.json')
    expect(
      tampered((dir) => fs.rmSync(path.join(dir, 'IPortal.abi.json'))),
    ).toThrow('The release lacks IPortal.abi.json')
    expect(
      tampered((dir) =>
        rewrite(dir, 'release-manifest.json', (manifest) => {
          manifest.deployer = '0x2222222222222222222222222222222222222222'
        }),
      ),
    ).toThrow('release-manifest.json and addresses.json disagree on deployer')
    expect(
      tampered((dir) =>
        rewrite(dir, 'addresses.json', (addresses) => {
          addresses.createx = '0x2222222222222222222222222222222222222222'
        }),
      ),
    ).toThrow('addresses.json does not follow from the other release assets')
    expect(
      tampered((dir) =>
        rewrite(dir, 'HyperProver.artifact.json', (artifact) => {
          artifact.codeVersion = '9.9.9'
        }),
      ),
    ).toThrow(
      'HyperProver.artifact.json is not the contract release-manifest.json lists',
    )
    expect(
      tampered((dir) =>
        rewrite<unknown[]>(dir, 'HyperProver.abi.json', (abi) => abi.pop()),
      ),
    ).toThrow('HyperProver.abi.json is not the ABI of its artifact')
  })

  it('notices an address that does not follow from the other assets', () => {
    // The default prefix is longer than the one this release was built with,
    // so no recorded address is the one the assets lead to
    expect(() => verifyDist(path.join(firstRoot, 'dist'))).toThrow(
      'addresses.json does not follow from the other release assets',
    )
  })

  it('moves and versions only the contract that changed, and what refers to it', () => {
    const root = checkout()
    edit(
      root,
      'HyperProver',
      'MAILBOX = mailbox;',
      'MAILBOX = mailbox;\n        whitelist.push(bytes32(0));',
    )
    const second = build(root, '1.1.0', first.addresses)

    expect(versions(root)).toEqual({
      Portal: '1.0.0',
      HyperProver: '1.1.0',
      AggregatorProver: '1.0.0',
    })
    expect(addressesOf(second.addresses)).toEqual({
      Portal: first.addresses.production.Portal.address,
      HyperProver: expect.not.stringMatching(
        first.addresses.production.HyperProver.address,
      ),
      AggregatorProver: expect.not.stringMatching(
        first.addresses.production.AggregatorProver.address,
      ),
    })
    expect(second.addresses.exceptions).toEqual([
      { instance: 'AggregatorProver', rule: 'E1', cause: 'HyperProver moved' },
    ])
    expect(second.summary).toContain('| moved (its code changed) |')
    expect(second.summary).toContain('| moved (E1: HyperProver moved) |')
    expect(second.summary).toContain('| unchanged |')
    expect(fs.readFileSync(source(root, 'Portal'), 'utf8')).toBe(
      fs.readFileSync(source(firstRoot, 'Portal'), 'utf8'),
    )
  })

  it('moves nothing for an edit that changes no bytes', () => {
    const root = checkout()
    edit(
      root,
      'Portal',
      'contract Portal',
      '/// @notice The entry point\ncontract Portal',
    )
    const second = build(root, '1.1.0', first.addresses)

    expect(addressesOf(second.addresses)).toEqual(addressesOf(first.addresses))
    expect(versions(root)).toEqual(versions(firstRoot))
    expect(second.addresses.exceptions).toEqual([])
  })

  it('refuses source that already carries a version', () => {
    expect(() => build(firstRoot, '1.1.0', first.addresses)).toThrow(
      'contracts/Portal.sol: version() is 1.0.0, not the placeholder 0.0.0',
    )
  })

  it('refuses a missing deployer before it changes the source', () => {
    const root = checkout()

    expect(() =>
      buildRelease({
        rootDir: root,
        version: '1.0.0',
        commit: COMMIT,
        deployer: '0x0000000000000000000000000000000000000000',
      }),
    ).toThrow('The deployer must be the address that deploys every instance')
    expect(versions(root)).toEqual({
      Portal: '0.0.0',
      HyperProver: '0.0.0',
      AggregatorProver: '0.0.0',
    })
  })

  it('refuses other compiler settings', () => {
    const root = checkout()
    const toml = path.join(root, 'foundry.toml')
    fs.writeFileSync(
      toml,
      fs
        .readFileSync(toml, 'utf8')
        .replace('optimizer_runs = 1000000', 'optimizer_runs = 200'),
    )

    expect(() => build(root, '1.0.0')).toThrow(
      /Portal was compiled with .*"runs":200.*changing the compiler settings moves every address/,
    )
  })

  it('refuses a contract that needs a linked library', () => {
    const root = checkout()
    fs.writeFileSync(
      path.join(root, 'contracts', 'Lookup.sol'),
      [
        '// SPDX-License-Identifier: MIT',
        'pragma solidity ^0.8.26;',
        '',
        'library Lookup {',
        '    function find(uint256[] storage list) external view returns (uint256) {',
        '        return list.length;',
        '    }',
        '}',
        '',
      ].join('\n'),
    )
    edit(
      root,
      'Portal',
      'import {IPortal} from "./IPortal.sol";',
      'import {IPortal} from "./IPortal.sol";\nimport {Lookup} from "./Lookup.sol";',
    )
    edit(
      root,
      'Portal',
      'address public immutable NATIVE_ERC20;',
      'address public immutable NATIVE_ERC20;\n    uint256[] internal list;\n\n    function count() external view returns (uint256) {\n        return Lookup.find(list);\n    }',
    )

    expect(() => build(root, '1.0.0')).toThrow(
      'contracts/Portal.sol:Portal needs a linked library',
    )
  })
})
