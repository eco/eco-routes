import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  concat,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  pad,
  slice,
  type Hex,
} from 'viem'
import { buildRelease, main, verifyDist } from '../build'
import { entriesOf, type ReleaseConfig, type SaltsConfig } from '../config'
import type { AddressesFile } from '../derive'
import type { ProtocolPins } from '../protocol-pins'
import { readVersion } from '../versions'

// Each release compiles the fixture project twice with forge
jest.setTimeout(180_000)

const FIXTURE = path.join(__dirname, 'fixtures', 'project')
const COMMIT = '1111111111111111111111111111111111111111'
const DEPLOYER = '0x1111111111111111111111111111111111111111'
const CONTRACTS = ['Portal', 'HyperProver', 'AggregatorProver']

const roots: string[] = []

/** A fresh copy of the fixture project, as a checkout of unstamped source */
function checkout(template = FIXTURE): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-build-'))
  fs.cpSync(template, root, { recursive: true })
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
  svmProgramIds?: Buffer,
  svmEvidence?: { svmEvidenceDir?: string; svmSha256?: string },
): { summary: string; addresses: AddressesFile } {
  // One hex character keeps the search for an address short
  const summary = buildRelease({
    rootDir: root,
    version,
    commit: COMMIT,
    deployer: DEPLOYER,
    previous,
    svmProgramIds,
    ...svmEvidence,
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

/** solc keys these fixtures' immutable references by declaration (AST ID). */
function runtimeWithImmutables(
  bytecode: {
    object: Hex
    immutableReferences: Record<string, { start: number }[]>
  },
  values: Hex[],
): Hex {
  const code = Buffer.from(bytecode.object.slice(2), 'hex')

  for (const [index, refs] of Object.values(
    bytecode.immutableReferences,
  ).entries()) {
    for (const { start } of refs) {
      Buffer.from(pad(values[index]).slice(2), 'hex').copy(code, start)
    }
  }

  return keccak256(code)
}

function updateFixture<T>(
  root: string,
  name: string,
  change: (data: T) => void,
): void {
  const file = path.join(root, 'release', `${name}.json`)
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  change(data)
  fs.writeFileSync(file, JSON.stringify(data))
}

/** Recalculate both lists so verification reaches semantic checks. */
function rewriteChecksums(dir: string): void {
  const file = (name: string): string => path.join(dir, name)
  const sha = (name: string): string =>
    createHash('sha256')
      .update(fs.readFileSync(file(name)))
      .digest('hex')
  const files = fs
    .readdirSync(dir)
    .filter((name) => name !== 'SHA256SUMS')
    .sort()
  const manifest = JSON.parse(
    fs.readFileSync(file('release-manifest.json'), 'utf8'),
  )
  manifest.assets = Object.fromEntries(
    files
      .filter((name) => name !== 'release-manifest.json')
      .map((name) => [name, sha(name)]),
  )
  fs.writeFileSync(file('release-manifest.json'), JSON.stringify(manifest))
  fs.writeFileSync(
    file('SHA256SUMS'),
    files.map((name) => `${sha(name)}  ${name}\n`).join(''),
  )
}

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
      'protocol-pins.json',
      'release-manifest.json',
      'salts.json',
      'service-addresses.json',
      'topology.json',
      'wiring.json',
    ])
    expect(first.summary).toContain('| Portal | 1.0.0 |')
    expect(first.summary).toContain('| new |')
    expect(first.summary).toContain(
      '| 1 | Ethereum | Portal, HyperProver, AggregatorProver |',
    )
  })

  it('rejects incomplete source pins before stamping contracts', () => {
    const root = checkout()
    fs.writeFileSync(
      path.join(root, 'release', 'protocol-pins.json'),
      '{"schema":1,"chains":{}}',
    )

    expect(() => build(root, '1.0.0')).toThrow(/protocol-pins\.json.*missing/)
    expect(versions(root).Portal).toBe('0.0.0')
  })

  it('publishes the released address of each instance only on its configured chains', () => {
    const { Portal, HyperProver, AggregatorProver } = first.addresses.production

    expect(JSON.parse(dist(firstRoot)['service-addresses.json'])).toEqual({
      schema: 1,
      version: '1.0.0',
      chains: {
        '1': {
          Portal: Portal.address,
          HyperProver: HyperProver.address,
          AggregatorProver: AggregatorProver.address,
        },
        '10': {
          Portal: Portal.address,
          HyperProver: HyperProver.address,
          AggregatorProver: AggregatorProver.chains['10'].address,
        },
        '11': { Portal: Portal.address },
      },
    })
  })

  it('publishes pinned constructor inputs and expected runtime code on each chain', () => {
    const { Portal, HyperProver, AggregatorProver } = first.addresses.production
    const assets = dist(firstRoot)
    const wiring = JSON.parse(assets['wiring.json'])
    const contract = (name: string) => `contracts/${name}.sol:${name}`
    const runtime = (name: string) =>
      keccak256(
        JSON.parse(assets[`${name}.artifact.json`]).deployedBytecode.object,
      )
    const vaultImplementation = getContractAddress({
      from: Portal.address,
      nonce: 1n,
    })
    const executor = getContractAddress({ from: Portal.address, nonce: 2n })
    const portalRuntime = runtimeWithImmutables(
      JSON.parse(assets['Portal.artifact.json']).deployedBytecode,
      ['0x00', vaultImplementation, executor],
    )
    /** The runtime code `name` leaves when `creator` creates it: its immutables hold the creator */
    const createdBy = (name: string, creator: Hex): Hex => {
      const { deployedBytecode } = JSON.parse(
        fs.readFileSync(
          path.join(firstRoot, 'out', `${name}.sol`, `${name}.json`),
          'utf8',
        ),
      )
      return runtimeWithImmutables(deployedBytecode, [creator])
    }

    expect(wiring.version).toBe('1.0.0')
    expect(wiring.chains['1'].contracts.HyperProver.runtimeCodeHash).toMatch(
      /^0x[0-9a-f]{64}$/,
    )
    expect(wiring.chains['1'].contracts.HyperProver.runtimeCodeHash).not.toBe(
      wiring.chains['10'].contracts.HyperProver.runtimeCodeHash,
    )
    expect(wiring.chains['10']).toEqual({
      name: 'Optimism',
      contracts: {
        Portal: {
          contract: contract('Portal'),
          codeVersion: '1.0.0',
          address: Portal.address,
          runtimeCodeHash: portalRuntime,
          constructor: {
            nativeErc20: '0x0000000000000000000000000000000000000000',
          },
          creates: {
            vaultImplementation: {
              address: vaultImplementation,
              runtimeCodeHash: createdBy('Vault', Portal.address),
            },
            executor: {
              address: executor,
              runtimeCodeHash: createdBy('Executor', Portal.address),
            },
          },
          vaults: {
            deployer: Portal.address,
            initCodeHash: keccak256(
              concat([
                wiring.vaultProxyCreationCode,
                encodeAbiParameters(
                  [{ type: 'address' }],
                  [vaultImplementation],
                ),
              ]),
            ),
          },
        },
        HyperProver: {
          contract: contract('HyperProver'),
          codeVersion: '1.0.0',
          address: HyperProver.address,
          runtimeCodeHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          constructor: {
            mailbox: '0x2222222222222222222222222222222222222222',
            portal: Portal.address,
            provers: [pad(HyperProver.address), pad('0x01')],
            domainConfig: [
              { domain: '1', chainId: '1' },
              { domain: '10', chainId: '10' },
            ],
          },
        },
        AggregatorProver: {
          contract: contract('AggregatorProver'),
          codeVersion: '1.0.0',
          address: AggregatorProver.chains['10'].address,
          runtimeCodeHash: runtime('AggregatorProver'),
          constructor: { members: [pad(HyperProver.address)] },
        },
      },
    })
    expect(wiring.vaultProxyCreationCode).toMatch(/^0x[0-9a-f]+$/)
    expect(Object.keys(wiring.chains['11'].contracts)).toEqual(['Portal'])
    expect(wiring.solana).toBeUndefined()
  })

  it('derives CREATE3 Portal runtime at its real address with the native token pin', () => {
    const root = checkout()
    const nativeErc20 = '0x9999999999999999999999999999999999999999'
    updateFixture<ReleaseConfig>(root, 'instances', ({ production }) => {
      production.Portal.args = {}
      production.Portal.deployArgs = ['nativeErc20']
    })
    updateFixture<ProtocolPins>(root, 'protocol-pins', ({ chains }) => {
      chains['10'].portal = { nativeErc20 }
    })

    const { addresses } = build(root, '1.0.0')
    const portal = addresses.production.Portal
    const assets = dist(root)
    const chain = JSON.parse(assets['wiring.json']).chains['10']
    const vault = getContractAddress({ from: portal.address, nonce: 1n })
    const executor = getContractAddress({ from: portal.address, nonce: 2n })

    expect(portal.kind).toBe('create3')
    expect(chain.contracts.Portal.constructor).toEqual({ nativeErc20 })
    expect(chain.contracts.Portal.runtimeCodeHash).toBe(
      runtimeWithImmutables(
        JSON.parse(assets['Portal.artifact.json']).deployedBytecode,
        [nativeErc20, vault, executor],
      ),
    )
  })

  it('derives pinned bridge runtime hashes offline and binds the born-locked LayerZero tuple', () => {
    const root = checkout()
    const transmitter = '0x4444444444444444444444444444444444444444'
    const endpoint = '0x5555555555555555555555555555555555555555'
    const router = '0x6666666666666666666666666666666666666666'
    const domains = [
      { domain: 1, chainId: 1 },
      { domain: 2, chainId: 10 },
    ]
    const bridges = {
      CCTPProver: {
        deployArgs: ['transmitter'],
        args: {
          domainConfig: {
            $withoutOwnChain: [{ domain: 0, chainId: 1 }, domains[1]],
          },
          maxPairsConfig: [{ domain: 5, maxPairs: 6 }],
        },
        source: `address public immutable TRANSMITTER;
            uint32 public immutable LOCAL_DOMAIN;
            struct Cap { uint32 domain; uint16 maxPairs; }
            constructor(address transmitter, bytes32[] memory provers,
              Domain[] memory domainConfig, Cap[] memory maxPairsConfig) {
              TRANSMITTER = transmitter;
              LOCAL_DOMAIN = ITransmitter(transmitter).localDomain();
              require(domainConfig[0].domain != LOCAL_DOMAIN);
            }`,
      },
      CCIPProver: {
        deployArgs: ['router'],
        args: { domainConfig: domains },
        source: `address public immutable ROUTER;
            constructor(address router, bytes32[] memory provers,
              Domain[] memory domainConfig) { ROUTER = router; }`,
      },
      LayerZeroProver: {
        deployArgs: ['endpoint', 'lzConfig'],
        args: { domainConfig: { $withoutOwnChain: domains } },
        source: `address public immutable ENDPOINT;
            struct LayerZeroConfig {
              address sendLibrary; address receiveLibrary; address executor;
              uint32[] maxMessageSizes; address[] requiredDVNs;
              uint64 sendConfirmations; uint64[] receiveConfirmations;
            }
            constructor(address endpoint, bytes32[] memory provers,
              Domain[] memory domainConfig, LayerZeroConfig memory lzConfig) {
              ENDPOINT = endpoint;
              IEndpoint(endpoint).setSendLibrary(address(this), uint32(domainConfig[0].domain), lzConfig.sendLibrary);
              IEndpoint(endpoint).setDelegate(address(this));
            }`,
      },
    }
    updateFixture<ReleaseConfig>(root, 'instances', ({ production }) => {
      production.Portal.args = {}
      production.Portal.deployArgs = ['nativeErc20']
      for (const [name, { args, deployArgs, source: body }] of Object.entries(
        bridges,
      )) {
        production[name] = {
          contract: `contracts/${name}.sol:${name}`,
          args: { provers: ['@self'], ...args },
          deployArgs,
        }
        fs.writeFileSync(
          source(root, name),
          `// SPDX-License-Identifier: MIT
            pragma solidity ^0.8.26;
            interface ITransmitter { function localDomain() external view returns (uint32); }
            interface IEndpoint {
              function setSendLibrary(address app, uint32 eid, address lib) external;
              function setDelegate(address delegate) external;
            }
            contract ${name} {
              struct Domain { uint64 domain; uint64 chainId; }
              ${body}
              function version() external pure returns (string memory) { return "0.0.0"; }
            }`,
        )
      }
      production.AggregatorProver.args.members = [
        '@HyperProver',
        ...Object.keys(bridges).map((name) => `@${name}`),
      ]
    })
    updateFixture<SaltsConfig>(root, 'salts', ({ production }) => {
      for (const name of Object.keys(bridges)) production[name] = { salt: 0 }
    })
    updateFixture<Record<string, { instances: string[] }>>(
      root,
      'topology',
      (topology) => {
        for (const chain of ['1', '10']) {
          topology[chain].instances.splice(2, 0, ...Object.keys(bridges))
        }
      },
    )
    updateFixture<ProtocolPins>(root, 'protocol-pins', ({ chains }) => {
      for (const chain of ['1', '10']) {
        chains[chain].cctp = {
          messageTransmitter: transmitter,
          tokenMessenger: endpoint,
          tokenMinter: router,
          usdc: transmitter,
        }
        chains[chain].ccip = { router }
      }
    })
    const policy = {
      schema: 1,
      maxMessageSize: 10_000,
      chains: Object.fromEntries(
        domains.map(({ domain, chainId }) => [
          chainId,
          {
            eid: domain,
            confirmations: chainId,
            endpoint,
            sendLibrary: router,
            receiveLibrary: router,
            executor: router,
            requiredDVNs: [transmitter, endpoint, router],
          },
        ]),
      ),
    }
    fs.writeFileSync(
      path.join(root, 'release', 'layerzero-policy.json'),
      JSON.stringify(policy),
    )

    const prepared = checkout(root)
    const before = build(prepared, '1.0.0').addresses
    const assets = dist(prepared)
    const wiring = JSON.parse(assets['wiring.json'])
    const { chains } = wiring
    const runtime = (name: string, values: Hex[]): Hex =>
      runtimeWithImmutables(
        JSON.parse(assets[`${name}.artifact.json`]).deployedBytecode,
        values,
      )

    expect(chains['1'].contracts.CCTPProver).toMatchObject({
      constructor: {
        transmitter,
        domainConfig: [{ domain: '2', chainId: '10' }],
      },
      runtimeCodeHash: runtime('CCTPProver', [transmitter, '0x00']),
    })
    expect(chains['10'].contracts.CCTPProver).toMatchObject({
      constructor: {
        transmitter,
        domainConfig: [{ domain: '0', chainId: '1' }],
      },
      runtimeCodeHash: runtime('CCTPProver', [transmitter, '0x02']),
    })
    expect(chains['1'].contracts.CCIPProver).toMatchObject({
      constructor: { router },
      runtimeCodeHash: runtime('CCIPProver', [router]),
    })
    const layerzero = chains['1'].contracts.LayerZeroProver
    expect(layerzero.constructor).toMatchObject({
      endpoint,
      lzConfig: {
        maxMessageSizes: ['10000'],
        sendConfirmations: '1',
        receiveConfirmations: ['10'],
      },
    })
    expect(layerzero.runtimeCodeHash).toBe(
      runtime('LayerZeroProver', [endpoint]),
    )

    const changes: [string, string[], (candidate: string) => void][] = [
      [
        'Portal',
        ['Portal', 'HyperProver', 'AggregatorProver'],
        (candidate) =>
          updateFixture<ProtocolPins>(
            candidate,
            'protocol-pins',
            ({ chains }) => {
              chains['1'].portal!.nativeErc20 = router
            },
          ),
      ],
      [
        'HyperProver',
        ['HyperProver', 'AggregatorProver'],
        (candidate) =>
          updateFixture<ProtocolPins>(
            candidate,
            'protocol-pins',
            ({ chains }) => {
              chains['1'].hyperlane!.mailbox = router
            },
          ),
      ],
      [
        'CCTPProver',
        ['CCTPProver', 'AggregatorProver'],
        (candidate) =>
          updateFixture<ProtocolPins>(
            candidate,
            'protocol-pins',
            ({ chains }) => {
              chains['1'].cctp!.messageTransmitter = router
            },
          ),
      ],
      [
        'CCIPProver',
        ['CCIPProver', 'AggregatorProver'],
        (candidate) =>
          updateFixture<ProtocolPins>(
            candidate,
            'protocol-pins',
            ({ chains }) => {
              chains['1'].ccip!.router = endpoint
            },
          ),
      ],
      [
        'LayerZeroProver',
        ['LayerZeroProver', 'AggregatorProver'],
        (candidate) =>
          updateFixture<{ chains: Record<string, { executor: Hex }> }>(
            candidate,
            'layerzero-policy',
            ({ chains }) => {
              chains['1'].executor = transmitter
            },
          ),
      ],
    ]

    for (const [name, expected, change] of changes) {
      const candidate = checkout(root)
      change(candidate)
      const after = build(candidate, '1.0.1', before).addresses
      const moved = Object.entries(after.production).flatMap(
        ([instance, record]) =>
          record.address === before.production[instance].address
            ? []
            : [instance],
      )

      expect(moved.sort()).toEqual(expected.sort())
      expect(after.production[name]).toMatchObject({
        kind: 'create3',
        chains: {},
        saltNumber: before.production[name].saltNumber,
        creationCodeHash: before.production[name].creationCodeHash,
        codeVersion: before.production[name].codeVersion,
      })
      expect(after.production[name].salt).not.toBe(before.production[name].salt)
    }

    const reordered = checkout(root)
    updateFixture<typeof policy>(
      reordered,
      'layerzero-policy',
      ({ chains }) => {
        const reversed = Object.entries(chains['1']).reverse()
        Object.assign(chains, { '1': Object.fromEntries(reversed) })
      },
    )
    updateFixture<ProtocolPins>(reordered, 'protocol-pins', ({ chains }) => {
      // The CCTP USDC address is published metadata, not a constructor input.
      chains['1'].cctp!.usdc = router
    })
    expect(addressesOf(build(reordered, '1.0.1', before).addresses)).toEqual(
      addressesOf(before),
    )

    const tron = '728126428'
    const native = checkout(root)
    const tronDomain = { domain: 30420, chainId: Number(tron) }
    updateFixture<ReleaseConfig>(native, 'instances', ({ production }) => {
      const layerzero = production.LayerZeroProver
      layerzero.args.provers = ['@self', '@peer:LayerZeroProverTron']
      layerzero.args.domainConfig = {
        $withoutOwnChain: [...domains, tronDomain],
      }
      production.LayerZeroProverTron = {
        contract: layerzero.contract,
        tvm: true,
        args: { provers: ['@LayerZeroProver'], domainConfig: domains },
      }
      production.AggregatorProverTron = {
        contract: production.AggregatorProver.contract,
        tvm: true,
        args: { members: ['@LayerZeroProverTron'] },
      }
    })
    updateFixture<SaltsConfig>(native, 'salts', ({ production }) => {
      production.LayerZeroProverTron = { salt: 0 }
      production.AggregatorProverTron = { salt: 0 }
    })
    updateFixture<Record<string, { name: string; instances: string[] }>>(
      native,
      'topology',
      (topology) => {
        topology[tron] = {
          name: 'Tron',
          instances: ['LayerZeroProverTron', 'AggregatorProverTron'],
        }
      },
    )
    updateFixture<{ chains: Record<string, (typeof policy.chains)[number]> }>(
      native,
      'layerzero-policy',
      ({ chains }) => {
        chains[tron] = { ...policy.chains[1], eid: tronDomain.domain }
      },
    )
    const conflict = checkout(native)
    updateFixture<ReleaseConfig>(conflict, 'instances', ({ production }) => {
      production.LayerZeroProverTron.args.endpoint = router
    })
    expect(() => build(conflict, '1.0.0')).toThrow(
      'LayerZeroProverTron: endpoint is owned by the LayerZero policy',
    )
    expect(fs.existsSync(path.join(conflict, 'dist'))).toBe(false)

    const changedPolicy = checkout(native)
    updateFixture<{ chains: Record<string, { executor: Hex }> }>(
      changedPolicy,
      'layerzero-policy',
      ({ chains }) => {
        chains[tron].executor = transmitter
      },
    )
    const paired = build(native, '1.0.0').addresses
    const movedPair = build(changedPolicy, '1.0.1', paired).addresses
    expect(
      Object.keys(movedPair.production)
        .filter(
          (name) =>
            movedPair.production[name].address !==
            paired.production[name].address,
        )
        .sort(),
    ).toEqual([
      'AggregatorProver',
      'AggregatorProverTron',
      'LayerZeroProver',
      'LayerZeroProverTron',
    ])

    const dir = path.join(prepared, 'dist')
    const pins: ProtocolPins = JSON.parse(assets['protocol-pins.json'])
    pins.chains['1'].layerzero!.lzConfig.receiveConfirmations[0] = '32'
    layerzero.constructor.lzConfig.receiveConfirmations[0] = '32'
    fs.writeFileSync(
      path.join(dir, 'protocol-pins.json'),
      JSON.stringify(pins, null, 2) + '\n',
    )
    fs.writeFileSync(
      path.join(dir, 'wiring.json'),
      JSON.stringify(wiring, null, 2) + '\n',
    )
    rewriteChecksums(dir)
    expect(() => verifyDist(dir, 'e')).toThrow('addresses.json does not follow')
  })

  it.each(['unresolvedPeer', 'mailbox'])(
    'refuses unresolved nested input $%s',
    (input) => {
      const root = checkout()
      updateFixture<ReleaseConfig>(root, 'instances', ({ production }) => {
        const { args } = production.HyperProver
        args.provers = [...entriesOf(args.provers), `$${input}`]
      })

      expect(() => build(root, '1.0.0')).toThrow(
        `HyperProver on chain 1: no release value for ${input}`,
      )
      expect(fs.existsSync(path.join(root, 'dist'))).toBe(false)
    },
  )

  it('refuses a release pin the compiled constructor cannot consume', () => {
    const root = checkout()
    updateFixture<ReleaseConfig>(root, 'instances', ({ production }) => {
      production.Portal.args = {}
    })
    edit(root, 'Portal', 'constructor(address nativeErc20)', 'constructor()')
    edit(
      root,
      'Portal',
      'NATIVE_ERC20 = nativeErc20;',
      'NATIVE_ERC20 = address(0);',
    )

    expect(() => build(root, '1.0.0')).toThrow(
      'Not a constructor parameter: nativeErc20',
    )
    expect(fs.existsSync(path.join(root, 'dist'))).toBe(false)
  })

  it('only lets the address preview defer the missing Zero policy', () => {
    const root = checkout()
    const write = (name: string, value: unknown) =>
      fs.writeFileSync(
        path.join(root, 'release', `${name}.json`),
        JSON.stringify(value),
      )
    write('instances', {
      schema: 1,
      production: {
        LayerZeroProver: {
          contract: 'contracts/LayerZeroProver.sol:LayerZeroProver',
          args: {
            provers: ['@self'],
            domainConfig: [{ domain: 33002, chainId: 33002 }],
          },
          deployArgs: ['endpoint', 'lzConfig'],
        },
      },
    })
    write('salts', { schema: 1, production: { LayerZeroProver: { salt: 0 } } })
    write('topology', {
      '33002': { name: 'Zero', instances: ['LayerZeroProver'] },
    })
    write('layerzero-policy', { schema: 1, maxMessageSize: 10_000, chains: {} })
    const argv = [
      'node',
      'build.ts',
      '--version',
      '0.0.0',
      '--commit',
      COMMIT,
      '--deployer',
      DEPLOYER,
    ]
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(root)
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})

    try {
      expect(() => main(argv)).toThrow(/33002 LayerZero local policy/)
      expect(() => main([...argv, '--address-impact'])).not.toThrow()
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/address impact unavailable.*33002/i),
      )
      expect(fs.existsSync(path.join(root, 'dist'))).toBe(false)
      expect(fs.existsSync(path.join(root, 'release', 'addresses.json'))).toBe(
        false,
      )
    } finally {
      cwd.mockRestore()
      log.mockRestore()
    }
  })

  it('moves only a salted HyperProver and its dependent aggregators', () => {
    const root = checkout()
    const salts = path.join(root, 'release', 'salts.json')
    const config = JSON.parse(fs.readFileSync(salts, 'utf8'))
    config.production.HyperProver.salt++
    fs.writeFileSync(salts, JSON.stringify(config))

    build(root, '1.0.1', first.addresses)
    const before = JSON.parse(dist(firstRoot)['service-addresses.json']).chains
    const after = JSON.parse(dist(root)['service-addresses.json']).chains
    const changed = Object.entries(after).flatMap(([chain, members]) =>
      Object.entries(members as Record<string, string>)
        .filter(([name, address]) => before[chain][name] !== address)
        .map(([name]) => `${chain}/${name}`)
        .sort(),
    )

    expect(changed).toEqual([
      '1/AggregatorProver',
      '1/HyperProver',
      '10/AggregatorProver',
      '10/HyperProver',
    ])
    expect(after['11']).toEqual(before['11'])
    expect(versions(root)).toEqual(versions(firstRoot))
  })

  it('pins reciprocal Tron peers and moves only HyperProver targets and their aggregators', () => {
    const tron = '728126428'
    const prepareTron = (salt: number, tronSalt: number): string => {
      const root = checkout()
      const update = <T>(name: string, change: (data: T) => void): void => {
        const file = path.join(root, 'release', `${name}.json`)
        const data = JSON.parse(fs.readFileSync(file, 'utf8'))
        change(data)
        fs.writeFileSync(file, JSON.stringify(data))
      }

      update<ReleaseConfig>('instances', ({ production }) => {
        const { contract, args } = production.HyperProver
        production.HyperProverTron = {
          contract,
          tvm: true,
          args: {
            ...args,
            portal: '@PortalTron',
            provers: ['@HyperProver'],
            mailbox: '$deployer',
          },
        }
        production.PortalTron = { ...production.Portal, tvm: true }
        production.AggregatorProverTron = {
          contract: production.AggregatorProver.contract,
          tvm: true,
          args: { members: ['@HyperProverTron'] },
        }
        args.provers = [...entriesOf(args.provers), '@peer:HyperProverTron']
        // The Tron lane, which HyperProverTron's table mirrors without Tron
        args.domainConfig = [
          ...entriesOf(args.domainConfig),
          { domain: Number(tron), chainId: Number(tron) },
        ]
      })
      update<SaltsConfig>('salts', ({ production }) => {
        production.HyperProver.salt = salt
        production.HyperProverTron = { salt: tronSalt }
        production.PortalTron = { salt: 0 }
        production.AggregatorProverTron = { salt: 0 }
      })
      update<Record<string, { name: string; instances: string[] }>>(
        'topology',
        (topology) => {
          topology[tron] = {
            name: 'Tron',
            instances: [
              'PortalTron',
              'HyperProverTron',
              'AggregatorProverTron',
            ],
          }
        },
      )

      return root
    }
    const root = prepareTron(0, 0)
    const before = build(root, '1.0.0').addresses
    const native = before.production.HyperProverTron
    expect(JSON.parse(dist(root)['protocol-pins.json']).chains[tron]).toEqual({
      hyperlane: { mailbox: DEPLOYER },
    })
    expect(
      JSON.parse(dist(root)['wiring.json']).chains[tron].contracts
        .HyperProverTron.runtimeCodeHash,
    ).toBeUndefined()
    const manifest = JSON.parse(dist(root)['release-manifest.json'])
    const factory = '0xadbad184d33775a855eb40008752a23d5da34db0'
    expect(manifest.factories.tronCreate2).toEqual({
      chainId: tron,
      address: factory,
      runtimeCodeHash:
        '0x723c1bf028a0759ebbb4ac80e0b8a20d337f959e0a93e6814b1a547945a37941',
    })

    expect(native.kind).toBe('tron-create2')
    expect(native.dependencies.HyperProver).toBe(
      before.production.HyperProver.address,
    )
    expect(before.production.HyperProver.peers?.HyperProverTron).toBe(
      native.address,
    )
    const artifact = JSON.parse(dist(root)['HyperProver.artifact.json'])
    const args = encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'address' },
        { type: 'bytes32[]' },
        {
          type: 'tuple[]',
          components: [
            { type: 'uint64', name: 'domain' },
            { type: 'uint64', name: 'chainId' },
          ],
        },
      ],
      [
        DEPLOYER,
        before.production.PortalTron.address,
        [pad(before.production.HyperProver.address)],
        [
          { domain: 1n, chainId: 1n },
          { domain: 10n, chainId: 10n },
        ],
      ],
    )
    const initCodeHash = keccak256(concat([artifact.bytecode.object, args]))
    expect(native.initCodeHash).toBe(initCodeHash)
    expect(native.address.toLowerCase()).toBe(
      slice(
        keccak256(concat(['0x41', factory, native.salt, initCodeHash])),
        12,
      ),
    )

    for (const [salt, tronSalt] of [
      [1, 0],
      [0, 1],
    ]) {
      const changedRoot = prepareTron(salt, tronSalt)
      const after = build(changedRoot, '1.0.1', before).addresses
      const roster = (root: string): Record<string, Record<string, string>> =>
        JSON.parse(dist(root)['service-addresses.json']).chains
      const previous = roster(root)
      const changed = Object.entries(roster(changedRoot)).flatMap(
        ([chain, members]) =>
          Object.entries(members)
            .filter(([name, address]) => previous[chain][name] !== address)
            .map(([name]) => `${chain}/${name}`)
            .sort(),
      )

      expect(changed).toEqual([
        '1/AggregatorProver',
        '1/HyperProver',
        '10/AggregatorProver',
        '10/HyperProver',
        `${tron}/AggregatorProverTron`,
        `${tron}/HyperProverTron`,
      ])
      expect(after.production.HyperProver.peers?.HyperProverTron).toBe(
        after.production.HyperProverTron.address,
      )
    }

    const invalid = prepareTron(0, 0)
    const file = path.join(invalid, 'release', 'topology.json')
    const topology = JSON.parse(fs.readFileSync(file, 'utf8'))
    topology[tron].instances.push('HyperProver')
    fs.writeFileSync(file, JSON.stringify(topology))
    expect(() => build(invalid, '1.0.0')).toThrow(
      'HyperProver targets the wrong VM',
    )

    const wrongMember = prepareTron(0, 0)
    const instances = path.join(wrongMember, 'release', 'instances.json')
    const config: ReleaseConfig = JSON.parse(fs.readFileSync(instances, 'utf8'))
    config.production.AggregatorProverTron.args.members = ['@HyperProver']
    fs.writeFileSync(instances, JSON.stringify(config))
    expect(() => build(wrongMember, '1.0.0')).toThrow(
      'AggregatorProverTron: @HyperProver is not a reciprocal bridge peer',
    )
  })

  it.each([
    [
      undefined,
      ['Portal'],
      'expected a chain ID, name and nonempty instance list',
    ],
    ['Ethereum', ['Portal', 'Unknown'], 'unknown instance Unknown'],
    [
      'Ethereum',
      ['Portal', 'AggregatorProver'],
      'AggregatorProver requires HyperProver',
    ],
    ['Ethereum', ['Portal', 'Portal'], 'duplicate instance Portal'],
  ])('refuses an invalid chain roster (%s, %j)', (name, instances, message) => {
    const root = checkout()
    fs.writeFileSync(
      path.join(root, 'release', 'topology.json'),
      JSON.stringify({ '1': { name, instances } }),
    )

    expect(() => build(root, '1.0.0')).toThrow(message)
    expect(readVersion(fs.readFileSync(source(root, 'Portal'), 'utf8'))).toBe(
      '0.0.0',
    )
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

  it('pins a Solana sender in both bridge instances and rotates only its dependents', () => {
    const tron = '728126428'
    const prepare = (svmVersion?: string): string => {
      const root = checkout()
      const update = (name: string, change: (data: any) => void): void => {
        const file = path.join(root, 'release', `${name}.json`)
        const data = JSON.parse(fs.readFileSync(file, 'utf8'))
        change(data)
        fs.writeFileSync(file, JSON.stringify(data))
      }

      update('instances', (config) => {
        config.svmVersion = svmVersion
        const { Portal, HyperProver } = config.production
        HyperProver.args.provers = [
          '@self',
          '@svm:hyper_prover',
          '@peer:HyperProverTron',
        ]
        const lanes = [
          { domain: 1, chainId: 1 },
          { domain: 10, chainId: 10 },
          { domain: 1399811149, chainId: 1399811149 },
        ]
        HyperProver.args.domainConfig = [
          ...lanes,
          { domain: Number(tron), chainId: Number(tron) },
        ]
        config.production.PortalTron = { ...Portal, tvm: true }
        config.production.HyperProverTron = {
          contract: HyperProver.contract,
          tvm: true,
          args: {
            ...HyperProver.args,
            portal: '@PortalTron',
            mailbox: '$deployer',
            provers: ['@HyperProver', '@svm:hyper_prover'],
            domainConfig: lanes,
          },
        }
      })
      update('salts', ({ production }) => {
        production.PortalTron = { salt: 0 }
        production.HyperProverTron = { salt: 0 }
      })
      update('topology', (topology) => {
        topology[tron] = {
          name: 'Tron',
          instances: ['PortalTron', 'HyperProverTron'],
        }
      })

      return root
    }

    /** Unused Solana program IDs must not leak into EVM/Tron wiring. */
    const originalPeer = 'Eco8nUaVtNw3pXDVn8dtyjE5fhe47D4RQ6pykQ3Q5n6o'
    const core = {
      portal: { address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
      intent_chainer: {
        address: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      },
      local_prover: { address: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' },
      aggregator_prover: {
        address: 'ComputeBudget111111111111111111111111111111',
      },
    }
    const programIds = (address: string, programs: object = core): Buffer =>
      Buffer.from(JSON.stringify({ ...programs, hyper_prover: { address } }))
    const original = programIds(originalPeer)
    const sender =
      '0x4f65633ed6e413e5c931d342e0f43bb55d060b3d415f0127712c574ded9d07b4'

    expect(() => build(prepare(), '1.0.0', undefined, original)).toThrow(
      'release/instances.json needs svmVersion',
    )
    expect(() =>
      build(prepare('3.4.0'), '1.0.0', undefined, programIds('bad-key')),
    ).toThrow('hyper_prover.address')

    const root = prepare('3.4.0')
    const before = build(root, '1.0.0', undefined, original, {
      svmEvidenceDir: root,
    }).addresses
    const fromDist = dist(root)
    expect(fromDist['svm-program-ids.json']).toBeUndefined()
    expect(fromDist.SHA256SUMS).not.toContain('svm-program-ids.json')
    expect(
      JSON.parse(fromDist['release-manifest.json']).assets,
    ).not.toHaveProperty(['svm-program-ids.json'])
    const archive = fs.readFileSync(path.join(root, 'svm-program-ids.json'))
    expect(archive).toEqual(original)
    const releaseDir = path.join(root, 'dist')
    expect(() => verifyDist(releaseDir, 'e', archive)).not.toThrow()
    const changedArchive = Buffer.concat([archive, Buffer.from('\n')])
    expect(() => verifyDist(releaseDir, 'e', changedArchive)).toThrow(
      'Solana program IDs do not match the pinned SHA-256',
    )
    const { production } = JSON.parse(fromDist['resolved-instances.json'])
    expect(production.HyperProver.args.provers[1]).toBe(sender)
    expect(production.HyperProverTron.args.provers[1]).toBe(sender)
    const wiring = JSON.parse(fromDist['wiring.json'])
    expect(wiring.solana).toBeUndefined()
    expect(
      wiring.chains['1'].contracts.HyperProver.constructor.provers[1],
    ).toBe(sender)
    expect(
      wiring.chains[tron].contracts.HyperProverTron.constructor.provers[1],
    ).toBe(sender)
    expect(JSON.parse(fromDist['release-manifest.json']).svm).toMatchObject({
      version: '3.4.0',
      programIdsSha256: createHash('sha256').update(original).digest('hex'),
    })
    const rebuilt = prepare('3.4.0')
    const svmSha256 = createHash('sha256').update(original).digest('hex')
    expect(() =>
      build(rebuilt, '1.0.0', undefined, changedArchive, { svmSha256 }),
    ).toThrow('Solana program IDs do not match the pinned SHA-256')
    build(rebuilt, '1.0.0', undefined, archive, { svmSha256 })
    expect(dist(rebuilt)).toEqual(fromDist)

    const samePeers = build(
      prepare('3.5.0'),
      '1.0.1',
      before,
      programIds(originalPeer, {}),
    ).addresses
    expect(addressesOf(samePeers)).toEqual(addressesOf(before))

    const fresh = programIds('EcoqBdx7pogm3XSw7MesckyvEHEhDBYtMDXSmyfH5drh')
    const after = build(prepare('3.5.0'), '1.0.1', before, fresh).addresses
    expect(
      Object.keys(after.production).filter(
        (name) =>
          after.production[name].address !== before.production[name].address,
      ),
    ).toEqual(['HyperProver', 'AggregatorProver', 'HyperProverTron'])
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
      rewriteChecksums(dir)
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
      fs.writeFileSync(
        path.join(dir, file),
        file === 'wiring.json'
          ? JSON.stringify(content, null, 2) + '\n'
          : JSON.stringify(content),
      )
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
      tampered((dir) => fs.rmSync(path.join(dir, 'protocol-pins.json'))),
    ).toThrow('The release lacks protocol-pins.json')
    expect(
      tampered((dir) =>
        rewrite<{ chains: Record<string, unknown> }>(
          dir,
          'protocol-pins.json',
          (pins) => {
            delete pins.chains['10']
          },
        ),
      ),
    ).toThrow(/protocol-pins\.json.*missing.*10/)
    expect(
      tampered((dir) => rewrite(dir, 'protocol-pins.json', () => undefined)),
    ).toThrow('protocol-pins.json is not canonical')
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
        rewrite<any>(dir, 'wiring.json', (wiring) => {
          delete wiring.chains['10'].contracts.HyperProver.runtimeCodeHash
        }),
      ),
    ).toThrow(
      /wiring\.json has runtime code hashes for .* but the release fixes/,
    )
    expect(
      tampered((dir) =>
        rewrite<any>(dir, 'wiring.json', (wiring) => {
          wiring.chains[
            '10'
          ].contracts.Portal.creates.executor.runtimeCodeHash = 'not-a-hash'
        }),
      ),
    ).toThrow('runtimeCodeHash is not a bytes32 for 10 Portal creates executor')
    expect(
      tampered((dir) =>
        rewrite<any>(dir, 'wiring.json', (wiring) => {
          wiring.chains['10'].contracts.HyperProver.runtimeCodeHash =
            wiring.chains['1'].contracts.HyperProver.runtimeCodeHash
        }),
      ),
    ).toThrow(
      'runtimeCodeHash does not follow from the release for 10 HyperProver',
    )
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
    expect(
      tampered((dir) =>
        rewrite<{ chains: Record<string, Record<string, string>> }>(
          dir,
          'service-addresses.json',
          (map) => {
            map.chains['11'].HyperProver =
              first.addresses.production.HyperProver.address
          },
        ),
      ),
    ).toThrow(
      'service-addresses.json does not follow from the release topology',
    )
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
      {
        instance: 'AggregatorProver',
        chain: '10',
        rule: 'E1',
        cause: 'HyperProver moved',
      },
    ])
    expect(second.summary).toContain('| moved (its code changed) |')
    expect(second.summary).toContain('| moved (E1: HyperProver moved) |')
    expect(second.summary).toContain('| unchanged |')
    expect(fs.readFileSync(source(root, 'Portal'), 'utf8')).toBe(
      fs.readFileSync(source(firstRoot, 'Portal'), 'utf8'),
    )
  })

  it('moves a shared instance and its dependents when a new host adds a constructor pin', () => {
    const root = checkout()
    const file = path.join(root, 'release', 'topology.json')
    const topology = JSON.parse(fs.readFileSync(file, 'utf8'))
    // A chain with no bridge prover: adding one would change every peer's lanes
    topology['12'] = { name: 'Another fixture chain', instances: ['Portal'] }
    fs.writeFileSync(file, JSON.stringify(topology))
    const pinsFile = path.join(root, 'release', 'protocol-pins.json')
    const pins = JSON.parse(fs.readFileSync(pinsFile, 'utf8'))
    pins.chains['12'] = { portal: pins.chains['1'].portal }
    fs.writeFileSync(pinsFile, JSON.stringify(pins))

    const second = build(root, '1.1.0', first.addresses)
    const manifest = (root: string) =>
      JSON.parse(dist(root)['release-manifest.json'])
    expect(
      Object.entries(addressesOf(second.addresses))
        .filter(
          ([name, address]) => addressesOf(first.addresses)[name] !== address,
        )
        .map(([name]) => name),
    ).toEqual(['Portal', 'HyperProver', 'AggregatorProver'])
    expect(versions(root)).toEqual(versions(firstRoot))
    expect(second.addresses.exceptions).toContainEqual({
      instance: 'Portal',
      rule: 'E2',
      cause: 'a release argument changed',
    })
    expect(
      JSON.parse(dist(root)['service-addresses.json']).chains['12'].Portal,
    ).toBe(second.addresses.production.Portal.address)
    expect(manifest(root).assets['topology.json']).not.toBe(
      manifest(firstRoot).assets['topology.json'],
    )
  })

  it('refuses a domain table that leaves out a chain hosting the prover', () => {
    const root = checkout()
    const file = path.join(root, 'release', 'topology.json')
    const topology = JSON.parse(fs.readFileSync(file, 'utf8'))
    topology['11'].instances.push('HyperProver')
    fs.writeFileSync(file, JSON.stringify(topology))

    expect(() => build(root, '1.1.0', first.addresses)).toThrow(
      'HyperProver: domain table [1, 10] does not list exactly its lanes [1, 10, 11]',
    )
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
