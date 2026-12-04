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
