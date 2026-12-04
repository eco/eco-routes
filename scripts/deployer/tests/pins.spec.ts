import {
  encodeAbiParameters,
  keccak256,
  pad,
  toFunctionSelector,
  type Address,
  type Hex,
} from 'viem'
import { observeChainPins, type PinReader } from '../pins'

const mailbox = '0x0000000000000000000000000000000000000011'
const recipient = '0x0000000000000000000000000000000000000012'
const ism = '0x0000000000000000000000000000000000000013'
const transmitter = '0x0000000000000000000000000000000000000014'
const messenger = '0x0000000000000000000000000000000000000015'
const minter = '0x0000000000000000000000000000000000000016'
const usdc = '0x0000000000000000000000000000000000000017'
const implementation = '0x0000000000000000000000000000000000000018'
const beacon = '0x0000000000000000000000000000000000000019'
const raw = '0x6001600052'
const proxy = '0x600036f4'
const implSlot =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const beaconSlot =
  '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50'
const legacySlot =
  '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3'
const cctp = {
  messageTransmitter: transmitter,
  tokenMessenger: messenger,
  tokenMinter: minter,
  usdc,
} as const
const instances: Parameters<typeof observeChainPins>[1]['instances'] = [
  { address: recipient, name: 'HyperProver', runtimeCodeHash: keccak256(raw) },
]

function reader() {
  const code: Record<Address, Hex> = Object.fromEntries(
    [
      mailbox,
      ism,
      transmitter,
      messenger,
      minter,
      usdc,
      implementation,
      recipient,
      beacon,
    ].map((at) => [at, raw]),
  )
  Object.assign(code, { [mailbox]: proxy, [messenger]: proxy, [usdc]: proxy })
  const slots: Record<string, Hex> = {
    [`${mailbox}:${implSlot}`]: pad(implementation),
    [`${messenger}:${beaconSlot}`]: pad(beacon),
    [`${usdc}:${legacySlot}`]: pad(implementation),
  }
  const calls: Record<string, Hex> = {
    [`${recipient}:${toFunctionSelector('MAILBOX()')}`]: pad(mailbox),
    [`${mailbox}:${toFunctionSelector('recipientIsm(address)')}${pad(recipient).slice(2)}`]:
      pad(ism),
    [`${ism}:${toFunctionSelector('moduleType()')}`]: pad('0x05'),
    [`${beacon}:${toFunctionSelector('moduleType()')}`]: pad('0x05'),
    [`${beacon}:${toFunctionSelector('implementation()')}`]:
      pad(implementation),
    [`${messenger}:${toFunctionSelector('localMessageTransmitter()')}`]:
      pad(transmitter),
    [`${messenger}:${toFunctionSelector('localMinter()')}`]: pad(minter),
  }
  const rpc: PinReader = {
    code: (at) => Promise.resolve(code[at]),
    storage: (at, slot) =>
      Promise.resolve(slots[`${at}:${slot}`] ?? pad('0x00')),
    call: (at, data) => Promise.resolve(calls[`${at}:${data}`]),
  }

  return { rpc, code, calls, slots }
}

it('pins the mailbox recipient-selected ISM and all Circle contracts at their runtime code', () => {
  const { rpc } = reader()
  const direct = (address: Address) => ({
    address,
    runtimeCodeHash: keccak256(raw),
    proxy: { kind: 'none' },
  })
  const resolved = { address: implementation, runtimeCodeHash: keccak256(raw) }
  const runtimeCodeHash = keccak256(proxy)

  return expect(
    observeChainPins(rpc, {
      instances,
      hyperlane: { mailbox, recipient },
      cctp,
    }),
  ).resolves.toEqual({
    instances: {
      HyperProver: { address: recipient, runtimeCodeHash: keccak256(raw) },
    },
    hyperlane: {
      recipient,
      mailbox: {
        address: mailbox,
        runtimeCodeHash,
        proxy: { kind: 'eip1967', implementation: resolved },
      },
      ism: direct(ism),
    },
    cctp: {
      messageTransmitter: direct(transmitter),
      tokenMessenger: {
        address: messenger,
        runtimeCodeHash,
        proxy: {
          kind: 'eip1967-beacon',
          beacon: { address: beacon, runtimeCodeHash: keccak256(raw) },
          implementation: resolved,
        },
      },
      tokenMinter: direct(minter),
      usdc: {
        address: usdc,
        runtimeCodeHash,
        proxy: { kind: 'zeppelinos', implementation: resolved },
      },
    },
  })
})

it('records the fallback result from Mailbox.recipientIsm without assuming the ISM address', () => {
  const { rpc, calls } = reader()
  calls[
    `${mailbox}:${toFunctionSelector('recipientIsm(address)')}${pad(recipient).slice(2)}`
  ] = pad(beacon)

  return expect(
    observeChainPins(rpc, { instances, hyperlane: { mailbox, recipient } }),
  ).resolves.toMatchObject({ hyperlane: { ism: { address: beacon } } })
})

it('refuses to publish a pin when a required proxy implementation has no code', () => {
  const { rpc, code } = reader()
  code[implementation] = '0x'

  return expect(observeChainPins(rpc, { instances, cctp })).rejects.toThrow(
    'implementation has no valid runtime code',
  )
})

it('refuses a Live instance when the raw deployed code no longer matches the observation', () => {
  const { rpc, code } = reader()
  code[recipient] = '0x6000'

  return expect(observeChainPins(rpc, { instances })).rejects.toThrow(
    'HyperProver runtime code changed',
  )
})

it('refuses absent storage evidence rather than treating it as a non-proxy', () => {
  const { rpc } = reader()

  return expect(
    observeChainPins(
      { ...rpc, storage: () => Promise.resolve(undefined) },
      { instances, cctp },
    ),
  ).rejects.toThrow('missing or malformed')
})

it('refuses a failed ISM read instead of guessing the default', () => {
  const { rpc, calls } = reader()
  delete calls[
    `${mailbox}:${toFunctionSelector('recipientIsm(address)')}${pad(recipient).slice(2)}`
  ]

  return expect(
    observeChainPins(rpc, { instances, hyperlane: { mailbox, recipient } }),
  ).rejects.toThrow('recipientIsm')
})

it('pins the embedded implementation of an ERC-3448 aggregation ISM', () => {
  const { rpc, code, calls } = reader()
  const metadata = pad('0x04').slice(2)
  const length = pad('0x20').slice(2)
  const proxyCode =
    `0x363d3d373d3d3d3d60368038038091363936013d73${implementation.slice(2)}5af43d3d93803e603457fd5bf3${metadata}${length}` as const
  code[ism] = proxyCode
  calls[`${ism}:${toFunctionSelector('moduleType()')}`] = pad('0x02')
  const data = encodeAbiParameters([{ type: 'bytes' }], ['0x'])
  calls[
    `${ism}:${toFunctionSelector('modulesAndThreshold(bytes)')}${data.slice(2)}`
  ] = encodeAbiParameters(
    [{ type: 'address[]' }, { type: 'uint8' }],
    [[beacon], 1],
  )

  return expect(
    observeChainPins(rpc, { instances, hyperlane: { mailbox, recipient } }),
  ).resolves.toMatchObject({
    hyperlane: {
      ism: {
        runtimeCodeHash: keccak256(proxyCode),
        proxy: {
          kind: 'eip3448',
          implementation: {
            address: implementation,
            runtimeCodeHash: keccak256(raw),
          },
        },
        aggregation: { threshold: 1, members: [{ address: beacon }] },
      },
    },
  })
})

it('records the actual router for a selected CCIP prover and rejects a different release pin', async () => {
  const { rpc, calls } = reader()
  calls[`${recipient}:${toFunctionSelector('ROUTER()')}`] = pad(beacon)

  await expect(
    observeChainPins(rpc, { instances, ccip: { recipient, router: beacon } }),
  ).resolves.toMatchObject({
    ccip: { router: { address: beacon, runtimeCodeHash: keccak256(raw) } },
  })
  await expect(
    observeChainPins(rpc, { instances, ccip: { recipient, router: mailbox } }),
  ).rejects.toThrow('CCIP prover router')
})
