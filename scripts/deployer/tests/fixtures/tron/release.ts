/**
 * A Tron release for tests: records derived the way scripts/release/derive.ts
 * derives tron-create2 instances (init code with native `$deployer`, the
 * address from the factory, a salt and the init code hash), for any factory
 * and chain, so the same builder serves recorded mainnet responses and a
 * local node.
 */
import fs from 'fs'
import path from 'path'
import {
  concat,
  getAddress,
  keccak256,
  slice,
  stringToHex,
  type Address,
  type Hex,
} from 'viem'
import { constructorInputs, encodeArgs } from '../../../../release/args'
import type { InstanceConfig } from '../../../../release/config'
import type { AddressesFile } from '../../../../release/derive'
import type { Artifact, LoadedRelease } from '../../../types'

export interface TronReleaseInput {
  dir: string
  chainId: string
  factory: { address: Address; runtimeCodeHash: Hex }
  deployer: Address
  /** By instance name, in dependency order */
  instances: Record<string, InstanceConfig>
  artifacts: Record<string, Artifact>
  proxyCreationCode: Hex
}

export function tronRelease(input: TronReleaseInput): LoadedRelease {
  const addresses: Record<string, Address> = {}
  const production: AddressesFile['production'] = {}

  for (const [name, instance] of Object.entries(input.instances)) {
    const artifact = input.artifacts[instance.contract]
    const constructorArgs = encodeArgs(
      constructorInputs(artifact.abi),
      instance.args,
      {
        addresses,
        inputs: { deployer: input.deployer },
        chainId: Number(input.chainId),
      },
    )
    const initCodeHash = keccak256(
      concat([artifact.bytecode.object, constructorArgs]),
    )
    const salt = keccak256(stringToHex(name))
    const address = getAddress(
      slice(
        keccak256(concat(['0x41', input.factory.address, salt, initCodeHash])),
        12,
      ),
    )

    addresses[name] = address
    production[name] = {
      contract: instance.contract,
      kind: 'tron-create2',
      address,
      salt,
      initCodeHash,
      dependencies: {},
      chains: {},
    } as unknown as AddressesFile['production'][string]
  }

  fs.writeFileSync(
    path.join(input.dir, 'wiring.json'),
    JSON.stringify({ vaultProxyCreationCode: input.proxyCreationCode }),
  )

  return {
    dir: input.dir,
    version: '1.0.0',
    manifest: {
      version: '1.0.0',
      previousVersion: null,
      source: {
        repository: 'eco/eco-routes',
        commit: '0'.repeat(40),
        deployTag: 'deploy/v1.0.0',
      },
      toolchain: { solc: '0.8.27', foundry: '1.5.1' },
      factories: {
        createx: {
          address: '0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed',
          runtimeCodeHash:
            '0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f',
        },
        tronCreate2: { chainId: input.chainId, ...input.factory },
      },
      deployer: input.deployer,
      assets: {},
    },
    manifestSha256: '0'.repeat(64),
    protocolPins: { schema: 1, chains: {} },
    addresses: {
      schema: 1,
      version: '1.0.0',
      previousVersion: null,
      deployer: input.deployer,
      createx: '0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed',
      vanityPrefix: 'ec0',
      production,
      exceptions: [],
    },
    config: { schema: 1, production: input.instances },
    topology: {
      [input.chainId]: {
        name: 'Tron',
        instances: Object.keys(input.instances),
      },
    },
    artifacts: input.artifacts,
    standardJsonInput: () => ({}),
  }
}
