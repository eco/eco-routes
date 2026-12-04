/**
 * What `Live` means on Tron, where there is no fork to replay a deployment.
 *
 * The address commits to the init code: Create2Factory_Tron puts
 * `deploy(initCode, salt)` at keccak256(0x41 ‖ factory ‖ salt ‖
 * keccak256(initCode)), and the plan checks that formula against the
 * release's address and the factory's runtime code against the manifest. So
 * code at the address was created by exactly the release's init code, with
 * its constructor arguments. What the address cannot fix is what the TVM made
 * of it: values the constructor takes from its environment (chain ID, the
 * addresses of contracts it creates, calls to other contracts). Hence an
 * instance is `Live` when
 *
 *  1. its runtime code has the released runtime's length and, with every
 *     immutable's bytes zeroed, the released runtime's hash
 *     (`maskedRuntimeHash`), and each immutable holds one value at all of its
 *     positions;
 *  2. the constructor state reads back as the arguments say (`readbacks`):
 *     each argument with a getter of its own name (`portal` → `PORTAL()`), the
 *     whitelist, the domain table and the LayerZero endpoint delegate;
 *  3. for PortalTron, what its constructor created checks out (`portalCreations`).
 */
import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  slice,
  toFunctionSelector,
  zeroAddress,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
} from 'viem'
import { constructorInputs } from '../../release/args'
import { PORTAL, PORTAL_CREATES } from '../../release/build'
import type { Artifact, Created } from '../types'
import type { TronNode } from './node'

type References = NonNullable<
  Artifact['deployedBytecode']['immutableReferences']
>

const referencesOf = (artifact: Artifact): References =>
  artifact.deployedBytecode.immutableReferences ?? {}

/** The code with the bytes of every immutable zeroed */
function maskImmutables(code: Hex, references: References): Hex {
  const hex = code.slice(2).split('')

  Object.values(references)
    .flat()
    .forEach(({ start, length }) =>
      hex.splice(start * 2, length * 2, ...'0'.repeat(length * 2)),
    )

  return `0x${hex.join('')}`
}

/** The released runtime's hash with immutables zeroed: what a Tron deployment's code hashes to once masked */
export const maskedRuntimeHash = (artifact: Artifact): Hex =>
  keccak256(
    maskImmutables(artifact.deployedBytecode.object, referencesOf(artifact)),
  )

/** The value each immutable holds in deployed code, by reference ID; problems when the code is not the release's */
export function runtimeProblems(
  code: Hex,
  artifact: Artifact,
): { problems: string[]; immutables: Hex[] } {
  const references = referencesOf(artifact)
  const released = artifact.deployedBytecode.object

  if (code.length !== released.length) {
    return {
      problems: [
        `its code is ${(code.length - 2) / 2} bytes, the release's ${(released.length - 2) / 2}`,
      ],
      immutables: [],
    }
  }

  if (
    keccak256(maskImmutables(code, references)) !== maskedRuntimeHash(artifact)
  ) {
    return {
      problems: ['its code is not the released runtime'],
      immutables: [],
    }
  }

  const values = Object.entries(references).map(([id, ranges]) => ({
    id,
    values: new Set(
      ranges.map(({ start, length }) =>
        slice(code, start, start + length, { strict: true }),
      ),
    ),
  }))
  const inconsistent = values.filter((reference) => reference.values.size > 1)

  return {
    problems: inconsistent.map(
      ({ id }) => `immutable ${id} holds different values in its code`,
    ),
    immutables: values.flatMap((reference) => [...reference.values]),
  }
}

/** `minGasLimit` → `MIN_GAS_LIMIT`, `_portal` → `PORTAL`: how the contracts name a constructor value's getter */
const getterName = (parameter: string): string =>
  parameter
    .replace(/^_+/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()

/** A function with exactly these inputs that only reads */
function readerOf(
  abi: Abi,
  name: string,
  inputs: string[],
): AbiFunction | undefined {
  return abi.find(
    (item): item is AbiFunction =>
      item.type === 'function' &&
      item.name === name &&
      (item.stateMutability === 'view' || item.stateMutability === 'pure') &&
      item.inputs.length === inputs.length &&
      item.inputs.every((input, index) => input.type === inputs[index]),
  )
}

/** One read the deployed contract must answer with exactly these bytes */
interface Readback {
  what: string
  to: Address
  data: Hex
  /** Every answer that counts as live */
  expected: Hex[]
}

const ENDPOINT_ABI = parseAbi([
  'function delegates(address oapp) view returns (address)',
])

/**
 * The constructor's state as reads: each comparison is between the raw
 * return data and the ABI encoding of what the constructor was given, so a
 * value matches only when it is the same bytes.
 */
export function readbacks(
  abi: Abi,
  self: Address,
  constructorArgs: Hex,
): (endpoint?: Address) => Readback[] {
  const inputs = constructorInputs(abi)
  const values = decodeAbiParameters(inputs, constructorArgs)
  const argument = (name: string): unknown =>
    values[inputs.findIndex((input) => input.name === name)]
  const encode = (parameter: AbiParameter, value: unknown): Hex =>
    encodeAbiParameters([parameter], [value])

  const getters = inputs.flatMap((input) => {
    const getter = readerOf(abi, getterName(input.name ?? ''), [])
    const returns = getter?.outputs

    if (!getter || returns?.length !== 1 || returns[0].type !== input.type) {
      return []
    }

    return [
      {
        what: `${getter.name}()`,
        to: self,
        data: toFunctionSelector(getter),
        expected: [encode(input, argument(input.name ?? ''))],
      },
    ]
  })

  const lists = inputs.filter((input) => input.type === 'bytes32[]')
  const whitelist =
    lists.length === 1 && readerOf(abi, 'getWhitelist', [])
      ? [
          {
            what: 'getWhitelist()',
            to: self,
            data: toFunctionSelector('function getWhitelist()'),
            expected: [encode(lists[0], argument(lists[0].name ?? ''))],
          },
        ]
      : []

  const domains =
    readerOf(abi, 'chainIdByDomain', ['uint64']) &&
    inputs.some((input) => input.name === 'domainConfig')
      ? (argument('domainConfig') as { domain: bigint; chainId: bigint }[]).map(
          ({ domain, chainId }) => ({
            what: `chainIdByDomain(${domain})`,
            to: self,
            data: encodeFunctionData({
              abi: parseAbi([
                'function chainIdByDomain(uint64) view returns (uint64)',
              ]),
              args: [domain],
            }),
            expected: [encode({ type: 'uint64' }, chainId)],
          }),
        )
      : []

  return (endpoint) => {
    const delegate = argument('delegate') as Address | undefined
    // The delegate may since have revoked itself by handing the endpoint to the prover
    const delegation =
      endpoint && delegate
        ? [
            {
              what: 'the endpoint delegate',
              to: endpoint,
              data: encodeFunctionData({
                abi: ENDPOINT_ABI,
                args: [self],
              }),
              expected: [delegate, self].map((address) =>
                encode({ type: 'address' }, address),
              ),
            },
          ]
        : []

    return [...getters, ...whitelist, ...domains, ...delegation]
  }
}

/** The reads that disagree with the constructor's arguments */
export function readbackProblems(
  node: TronNode,
  caller: Address,
  reads: Readback[],
): Promise<string[]> {
  return Promise.all(
    reads.map((read) =>
      node.call(caller, read.to, read.data).then((answer) => {
        if (!answer.ok) return [`${read.what} failed: ${answer.message}`]

        return read.expected.includes(answer.output.toLowerCase() as Hex)
          ? []
          : [
              `${read.what} is ${answer.output}, not what its constructor was given`,
            ]
      }),
    ),
  ).then((problems) => problems.flat())
}

/** The LayerZero endpoint a deployed prover names, when it has one */
export function endpointOf(
  node: TronNode,
  caller: Address,
  abi: Abi,
  self: Address,
): Promise<Address | undefined> {
  if (!readerOf(abi, 'ENDPOINT', [])) return Promise.resolve(undefined)

  return node
    .call(caller, self, toFunctionSelector('function ENDPOINT()'))
    .then((answer) =>
      answer.ok
        ? decodeAbiParameters([{ type: 'address' }], answer.output)[0]
        : undefined,
    )
}

export const PORTAL_TRON = 'contracts/PortalTron.sol:PortalTron'
/** The EVM Portal, whose creation code tells PortalTron's two children apart */
export const EVM_PORTAL = PORTAL

/**
 * What PortalTron creates, and how each is told from the other. PortalTron's
 * creation code embeds both children, so appearing in it binds code to the
 * release but not to one child. The EVM Portal's creation code embeds the
 * same Executor (one source, one compiler setting: the same bytes) and Vault
 * instead of VaultTron. Each runtime ends in metadata that commits to its own
 * source, so VaultTron's bytes never appear in the EVM Portal's, and the
 * Executor's always do.
 */
const PORTAL_TRON_CREATES = {
  vaultImplementation: {
    contract: 'contracts/vault/VaultTron.sol:VaultTron',
    inEvmPortal: false,
  },
  executor: { contract: PORTAL_CREATES.executor.contract, inEvmPortal: true },
} as const
type PortalTronChild =
  (typeof PORTAL_TRON_CREATES)[keyof typeof PORTAL_TRON_CREATES]

const PORTAL_ABI = parseAbi([
  'function executor() view returns (address)',
  'struct TokenAmount { address token; uint256 amount; }',
  'struct Reward { uint64 deadline; address creator; address prover; uint256 nativeAmount; TokenAmount[] tokens; }',
  'function getIntentHash(uint64 destination, bytes route, Reward reward) pure returns (bytes32 intentHash, bytes32 routeHash, bytes32 rewardHash)',
  'function intentVaultAddress(uint64 destination, bytes route, Reward reward) view returns (address)',
])

/** Any intent will do: its vault address shows which implementation the Portal clones */
const SAMPLE_INTENT = [
  1n,
  '0x01',
  {
    deadline: 1n,
    creator: zeroAddress,
    prover: zeroAddress,
    nativeAmount: 0n,
    tokens: [],
  },
] as const

/**
 * Whether `code`, with every 32-byte word that holds the Portal's address
 * zeroed, is a part of `creationCode`, which carries each embedded contract's
 * runtime with its immutables zeroed. VaultTron's and Executor's only
 * immutable is their creator, so at least one such word must be there: it
 * binds the code to this Portal.
 */
function isEmbeddedIn(code: Hex, portal: Address, creationCode: Hex): boolean {
  const word = pad(portal.toLowerCase() as Hex).slice(2)
  const parts = code.slice(2).toLowerCase().split(word)
  const masked = parts.join('0'.repeat(64))
  const released = creationCode.slice(2).toLowerCase()

  if (parts.length < 2) return false

  for (
    let index = released.indexOf(masked);
    index !== -1;
    index = released.indexOf(masked, index + 1)
  ) {
    if (index % 2 === 0) return true
  }

  return false
}

/** Why `code` is not the child of this Portal it is read as */
function childProblem(
  code: Hex,
  portal: Address,
  child: PortalTronChild,
  creationCodes: { portalTron: Hex; evmPortal: Hex },
): string | undefined {
  if (!isEmbeddedIn(code, portal, creationCodes.portalTron)) {
    return 'is not code this Portal created'
  }

  if (
    isEmbeddedIn(code, portal, creationCodes.evmPortal) !== child.inEvmPortal
  ) {
    return 'is the code of the other contract this Portal creates'
  }

  return undefined
}

/** Where Clones.predict puts the vault for `salt` when the Portal clones `implementation` */
function vaultAddress(
  portal: Address,
  salt: Hex,
  proxyCreationCode: Hex,
  implementation: Address,
): Address {
  return getAddress(
    slice(
      keccak256(
        concat([
          '0x41',
          portal,
          salt,
          keccak256(
            concat([
              proxyCreationCode,
              encodeAbiParameters([{ type: 'address' }], [implementation]),
            ]),
          ),
        ]),
      ),
      12,
    ),
  )
}

/**
 * PortalTron creates VaultTron and Executor with TVM addresses that depend
 * on its deployment transaction, so they are read, not predicted: the
 * executor from `executor()`, the vault implementation as the one address
 * among the Portal's immutables from which `intentVaultAddress` derives. Each
 * must have the code of that child of this Portal (`childProblem`).
 */
export function portalCreations(input: {
  node: TronNode
  caller: Address
  portal: Address
  creationCodes: { portalTron: Hex; evmPortal: Hex }
  proxyCreationCode: Hex
  immutables: Hex[]
}): Promise<{ created: Created[]; problems: string[] }> {
  const { node, caller, portal } = input
  const read = (
    functionName: 'executor' | 'getIntentHash' | 'intentVaultAddress',
  ) =>
    node
      .call(
        caller,
        portal,
        functionName === 'executor'
          ? encodeFunctionData({ abi: PORTAL_ABI, functionName })
          : encodeFunctionData({
              abi: PORTAL_ABI,
              functionName,
              args: SAMPLE_INTENT,
            }),
      )
      .then((answer) => {
        if (!answer.ok)
          throw new Error(`${functionName} failed: ${answer.message}`)

        return answer.output
      })

  const created = (child: PortalTronChild, address: Address) =>
    node.code(address).then((code) => {
      const problem = childProblem(code, portal, child, input.creationCodes)

      return {
        created: {
          contract: child.contract,
          address,
          runtimeCodeHash: keccak256(code),
        },
        problems: problem ? [`${child.contract} at ${address} ${problem}`] : [],
      }
    })

  return Promise.all([
    read('executor'),
    read('getIntentHash'),
    read('intentVaultAddress'),
  ])
    .then(([executorWord, hashes, vaultWord]) => {
      const executor = getAddress(slice(executorWord, 12, 32))
      const salt = slice(hashes, 0, 32)
      const vault = getAddress(slice(vaultWord, 12, 32))
      const implementations = input.immutables
        .filter((word) => BigInt(word) > 0n && BigInt(word) < 2n ** 160n)
        .map((word) => getAddress(slice(word, 12, 32)))
        .filter(
          (address) =>
            vaultAddress(portal, salt, input.proxyCreationCode, address) ===
            vault,
        )

      if (implementations.length !== 1) {
        return {
          created: [],
          problems: [
            'no immutable of the Portal is the vault implementation it clones',
          ],
        }
      }

      return Promise.all([
        created(PORTAL_TRON_CREATES.vaultImplementation, implementations[0]),
        created(PORTAL_TRON_CREATES.executor, executor),
      ]).then((results) => ({
        created: results.map((result) => result.created),
        problems: results.flatMap((result) => result.problems),
      }))
    })
    .catch((error: Error) => ({ created: [], problems: [error.message] }))
}
