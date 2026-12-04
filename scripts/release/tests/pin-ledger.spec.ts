import { pinCommitments, verifyPinCommitments } from '../pin-ledger'
import type { ProtocolPins } from '../protocol-pins'

const A = '0x1111111111111111111111111111111111111111'
const B = '0x2222222222222222222222222222222222222222'
const OLD_MAILBOX = '0x3333333333333333333333333333333333333333'
const NEW_MAILBOX = '0x4444444444444444444444444444444444444444'
const original = {
  schema: 1,
  chains: { '1': { hyperlane: { mailbox: OLD_MAILBOX } } },
} satisfies ProtocolPins
const revised = {
  schema: 1,
  chains: { '1': { hyperlane: { mailbox: NEW_MAILBOX } } },
} satisfies ProtocolPins

it('keeps the pin across chain retirement and refuses rebinding an old address', () => {
  const targets = { '1': { HyperProver: A } } as const
  const first = pinCommitments(undefined, targets, original)
  const retired = pinCommitments(first, {}, { schema: 1, chains: {} })
  expect(retired).toEqual({ '1': { [A]: { mailbox: OLD_MAILBOX } } })
  expect(pinCommitments(retired, targets, original)).toEqual(retired)
  expect(() => pinCommitments(retired, targets, revised)).toThrow(
    'raise its salt',
  )

  const moved = { '1': { HyperProver: B } } as const
  expect(pinCommitments(retired, moved, revised)).toEqual({
    '1': { [A]: { mailbox: OLD_MAILBOX }, [B]: { mailbox: NEW_MAILBOX } },
  })
  expect(retired['1'][B]).toBeUndefined()
})

it('requires published commitments to match the active released inputs', () => {
  const targets = { '1': { HyperProver: A } } as const
  expect(() => verifyPinCommitments({}, targets, original)).toThrow(
    'do not cover',
  )
  expect(() =>
    verifyPinCommitments(
      { '1': { [A]: { mailbox: NEW_MAILBOX } } },
      targets,
      original,
    ),
  ).toThrow('release pins changed')
})

it('preserves a retired LayerZero tuple and requires a new address for a pathway change', () => {
  const targets = { '1': { LayerZeroProver: A } } as const
  const lzConfig = {
    sendLibrary: B,
    receiveLibrary: OLD_MAILBOX,
    executor: NEW_MAILBOX,
    maxMessageSizes: ['10000', '392'],
    requiredDVNs: [B, OLD_MAILBOX, NEW_MAILBOX],
    sendConfirmations: '19',
    receiveConfirmations: ['20', '21'],
  } satisfies NonNullable<
    ProtocolPins['chains'][string]['layerzero']
  >['lzConfig']
  const config = (tuple: typeof lzConfig) =>
    ({
      schema: 1,
      chains: {
        '1': { layerzero: { eid: 30101, endpoint: B, lzConfig: tuple } },
      },
    }) satisfies ProtocolPins
  const published = { '1': { [A]: { lzConfig, endpoint: B } } }
  const first = pinCommitments(undefined, targets, config(lzConfig))
  const retired = pinCommitments(first, {}, { schema: 1, chains: {} })
  expect(retired).toEqual(published)
  verifyPinCommitments(published, targets, config({ ...lzConfig }))

  const changed = config({ ...lzConfig, maxMessageSizes: ['10000', '393'] })
  expect(() => pinCommitments(retired, targets, changed)).toThrow(
    'raise its salt',
  )
  expect(
    pinCommitments(retired, { '1': { LayerZeroProver: B } }, changed),
  ).toEqual({
    '1': {
      ...published['1'],
      [B]: { endpoint: B, lzConfig: changed.chains['1'].layerzero.lzConfig },
    },
  })

  expect(() =>
    verifyPinCommitments(
      {
        '1': {
          [A]: {
            endpoint: B,
            lzConfig: { ...lzConfig, sendConfirmations: '019' },
          },
        },
      },
      targets,
      config(lzConfig),
    ),
  ).toThrow('Invalid release pin commitment')
})
