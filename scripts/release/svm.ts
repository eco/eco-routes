import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { PublicKey } from '@solana/web3.js'
import type { Hex } from 'viem'
import {
  SVM_PEER,
  type Args,
  type ArgValue,
  type ReleaseConfig,
} from './config'

export const SVM_PROGRAM_IDS = 'svm-program-ids.json'
export const RESOLVED_INSTANCES = 'resolved-instances.json'
const REPOSITORY = 'eco/eco-routes-svm'
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

// Hyperlane authenticates the dispatcher, and LayerZero authenticates the OApp.
const SEEDS = {
  hyper_prover: 'dispatcher',
  layerzero_prover: 'Store',
  polymer_prover: undefined,
  cctp_prover: undefined,
} as const

export type BridgeProgram = keyof typeof SEEDS

export interface SvmProvenance {
  repository: typeof REPOSITORY
  version: string
  programIdsSha256: string
  peers: Partial<Record<BridgeProgram, Hex>>
}

export type ProgramIds = Record<string, { address?: unknown }> | null

export function downloadProgramIds(version: string): Buffer {
  const url = `https://github.com/${REPOSITORY}/releases/download/v${version}/program-ids.json`
  return execFileSync('curl', [
    '--proto',
    '=https',
    '--proto-redir',
    '=https',
    '--fail',
    '--silent',
    '--show-error',
    '--location',
    '--max-time',
    '20',
    '--max-filesize',
    '1048576',
    url,
  ])
}

/** Resolve before address derivation so the peer bytes, not the version, move addresses. */
export function resolveSvm(
  config: ReleaseConfig,
  loadProgramIds: (version: string) => Buffer,
): {
  config: ReleaseConfig
  svm?: { programIds: Buffer; provenance: SvmProvenance }
} {
  const { svmVersion } = config
  if (
    svmVersion !== undefined &&
    (typeof svmVersion !== 'string' || !STABLE_VERSION.test(svmVersion))
  ) {
    throw new Error(
      'release/instances.json: svmVersion must be x.y.z without v',
    )
  }

  const programIds =
    svmVersion === undefined ? undefined : loadProgramIds(svmVersion)
  const programs = programIds
    ? (JSON.parse(programIds.toString('utf8')) as ProgramIds)
    : null
  const peers: SvmProvenance['peers'] = {}

  const resolve = (value: ArgValue): ArgValue => {
    if (typeof value === 'string' && value.startsWith(SVM_PEER)) {
      if (!programIds) {
        throw new Error(
          'release/instances.json needs svmVersion for @svm peers',
        )
      }
      const name = value.slice(SVM_PEER.length) as BridgeProgram
      if (!Object.prototype.hasOwnProperty.call(SEEDS, name)) {
        throw new Error(`Unknown Solana bridge program: ${name}`)
      }
      return (peers[name] ??= bridgePeer(name, readProgramId(programs, name)))
    }
    if (Array.isArray(value)) return value.map(resolve)
    if (value !== null && typeof value === 'object') return resolveArgs(value)
    return value
  }
  const resolveArgs = (args: Args): Args =>
    Object.fromEntries(
      Object.entries(args).map(([name, value]) => [name, resolve(value)]),
    )

  const production = Object.fromEntries(
    Object.entries(config.production).map(([name, instance]) => [
      name,
      {
        ...instance,
        args: resolveArgs(instance.args),
        ...(instance.chains && {
          chains: Object.fromEntries(
            Object.entries(instance.chains).map(([chain, { args }]) => [
              chain,
              { args: resolveArgs(args) },
            ]),
          ),
        }),
      },
    ]),
  )
  if (!programIds || !svmVersion) return { config }

  return {
    config: { ...config, production },
    svm: {
      programIds,
      provenance: {
        repository: REPOSITORY,
        version: svmVersion,
        programIdsSha256: createHash('sha256').update(programIds).digest('hex'),
        peers,
      },
    },
  }
}

/** A program's ID from program-ids.json; fails unless it is a non-default public key */
export function readProgramId(programs: ProgramIds, name: string): PublicKey {
  const address = programs?.[name]?.address
  if (typeof address !== 'string' || address === PublicKey.default.toBase58()) {
    throw new Error(`program-ids.json: invalid ${name}.address`)
  }

  try {
    return new PublicKey(address)
  } catch (error) {
    throw new Error(`program-ids.json: invalid ${name}.address: ${error}`)
  }
}

function bridgePeer(name: BridgeProgram, program: PublicKey): Hex {
  const seed = SEEDS[name]
  const key = seed
    ? PublicKey.findProgramAddressSync([Buffer.from(seed)], program)[0]
    : program

  return `0x${key.toBuffer().toString('hex')}`
}
