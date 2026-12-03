/**
 * Turns constructor arguments as written in release/instances.json into ABI
 * values.
 *
 * - `@Name` is another instance's address, `@self` this instance's own.
 * - `@peer:Name` resolves a reciprocal Tron peer from the released addresses.
 * - `$name` is a deployment input; native `$deployer` is fixed at release.
 * - `{ "$withoutOwnChain": [...] }` is a list without the entry of the chain
 *   deployed to.
 * - Everything else is a literal. A number above 2^53 is written as a string:
 *   JSON would round it.
 */
import {
  encodeAbiParameters,
  pad,
  zeroAddress,
  type Abi,
  type AbiParameter,
  type Address,
  type Hex,
} from 'viem'
import {
  entriesOf,
  integer,
  PEER,
  SELF,
  WITHOUT_OWN_CHAIN,
  type Args,
  type ArgValue,
} from './config'

export interface ArgContext {
  /** Addresses of the instances that `@Name` may refer to */
  addresses: Record<string, Address>
  /** The address of the instance being encoded, for `@self` */
  self?: Address
  /** Values of the `$name` inputs. Without it they encode as zero. */
  inputs?: Record<string, Hex>
  /** Leave a `$name` that `inputs` does not give as written, instead of encoding it as zero */
  keepInputs?: boolean
  /** The chain deployed to. Without it no list entry is left out. */
  chainId?: number
}

type Component = AbiParameter & { components?: readonly AbiParameter[] }

/** An ABI array type, `T[]` or `T[n]`, capturing `T` */
const ARRAY_TYPE = /^(.*)\[\d*\]$/

/** The constructor parameters of a contract, none when it declares none */
export function constructorInputs(abi: Abi): readonly AbiParameter[] {
  const constructor = abi.find((item) => item.type === 'constructor')
  return constructor?.type === 'constructor' ? constructor.inputs : []
}

function addressAs(
  parameter: AbiParameter,
  address: Address | undefined,
  written: string,
): Hex {
  if (!address) throw new Error(`${written} has no address here`)
  if (parameter.type === 'address') return address
  if (parameter.type === 'bytes32') return pad(address)
  throw new Error(`${written} cannot fill a ${parameter.type}`)
}

function zeroOf(parameter: AbiParameter, written: string): Hex | bigint {
  const bytes = parameter.type.match(/^bytes(\d+)$/)
  if (parameter.type === 'address') return zeroAddress
  if (bytes) return pad('0x', { size: Number(bytes[1]) })
  if (/^u?int\d*$/.test(parameter.type)) return 0n
  throw new Error(`${written} cannot fill a ${parameter.type}`)
}

function coerce(
  parameter: Component,
  value: ArgValue,
  context: ArgContext,
): unknown {
  const array = parameter.type.match(ARRAY_TYPE)
  if (array) {
    const everywhere =
      Array.isArray(value) ||
      typeof value !== 'object' ||
      !(WITHOUT_OWN_CHAIN in value)
    if (everywhere && !Array.isArray(value)) {
      throw new Error(`${parameter.name} must be a list`)
    }
    return entriesOf(value)
      .filter(
        (item) =>
          everywhere ||
          context.chainId === undefined ||
          typeof item !== 'object' ||
          Array.isArray(item) ||
          Number(item.chainId) !== context.chainId,
      )
      .map((item) => coerce({ ...parameter, type: array[1] }, item, context))
  }
  if (parameter.type === 'tuple') {
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${parameter.name} must be an object`)
    }
    const components = parameter.components ?? []
    const unknown = Object.keys(value).filter(
      (key) => !components.some((component) => component.name === key),
    )
    if (unknown.length > 0) {
      throw new Error(`${parameter.name} has no field ${unknown.join(', ')}`)
    }
    return components.map((component) => {
      const field = value[component.name ?? '']
      if (field === undefined) {
        throw new Error(`${parameter.name} needs ${component.name}`)
      }
      return coerce(component, field, context)
    })
  }
  if (typeof value === 'string' && value.startsWith('@')) {
    const address =
      value === SELF
        ? context.self
        : context.addresses[
            value.slice(value.startsWith(PEER) ? PEER.length : 1)
          ]
    return addressAs(parameter, address, value)
  }
  if (typeof value === 'string' && value.startsWith('$')) {
    const input = context.inputs?.[value.slice(1)]

    if (input !== undefined) return input

    if (context.keepInputs) return value

    if (!context.inputs) return zeroOf(parameter, value)

    throw new Error(`${value} was not given`)
  }
  if (/^u?int\d*$/.test(parameter.type)) {
    const number = integer(value)
    if (number === undefined) {
      throw new Error(
        `${parameter.name} must be a whole number, written as a string when it is above 2^53`,
      )
    }
    return number
  }
  return value
}

/**
 * ABI-encodes the given constructor parameters from `args`. Throws when a
 * value does not fit its parameter.
 */
export function encodeArgs(
  inputs: readonly AbiParameter[],
  args: Args,
  context: ArgContext,
): Hex {
  const values = inputs.map((input) => {
    const value = args[input.name ?? '']
    if (value === undefined) throw new Error(`${input.name} has no value`)
    return coerce(input, value, context)
  })
  return encodeAbiParameters(inputs, values)
}

/** A coerced value in the shape of its parameter: structs by field name, whole numbers as decimal strings */
function shaped(parameter: Component, value: unknown): unknown {
  const array = parameter.type.match(ARRAY_TYPE)

  if (array) {
    return (value as unknown[]).map((item) =>
      shaped({ ...parameter, type: array[1] }, item),
    )
  }

  if (parameter.type === 'tuple') {
    return Object.fromEntries(
      (parameter.components ?? []).map((component, index) => [
        component.name,
        shaped(component, (value as unknown[])[index]),
      ]),
    )
  }

  return typeof value === 'bigint' ? value.toString() : value
}

/**
 * The constructor arguments a deployment passes, as JSON, by parameter name.
 * A parameter `args` leaves out, or a `$name` that `context.inputs` does not
 * give, is a deployment input and stays `$name`.
 */
export function resolveArgs(
  inputs: readonly AbiParameter[],
  args: Args,
  context: ArgContext,
): Record<string, unknown> {
  return Object.fromEntries(
    inputs.map((input) => {
      const name = input.name ?? ''
      const value = args[name]

      if (value === undefined) return [name, `$${name}`]

      return [
        name,
        shaped(input, coerce(input, value, { ...context, keepInputs: true })),
      ]
    }),
  )
}
