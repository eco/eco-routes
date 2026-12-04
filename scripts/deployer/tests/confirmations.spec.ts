import type { Hex } from 'viem'
import { confirmed, type ConfirmationWait } from '../apply'

const hash: Hex = `0x${'11'.repeat(32)}`
const original: Hex = `0x${'22'.repeat(32)}`
const replacement: Hex = `0x${'33'.repeat(32)}`

const receipt = (
  blockNumber: bigint,
  blockHash = original,
  status: 'success' | 'reverted' = 'success',
) => ({ transactionHash: hash, blockNumber, blockHash, status })

function wait(overrides: Partial<ConfirmationWait> = {}): ConfirmationWait {
  return {
    latestBlock: async () => 131n,
    receipt: async () => receipt(100n),
    canonicalBlockHash: async () => original,
    confirmations: 32,
    stallMs: 30,
    pollMs: 10,
    ...overrides,
  }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

it('uses the re-included receipt, not its original height or the previous tip', async () => {
  let tip = 100n
  let current = receipt(100n)
  const settled = jest.fn()
  const done = confirmed(
    wait({
      latestBlock: async () => tip,
      receipt: async () => current,
      canonicalBlockHash: async (height) =>
        height === 102n ? replacement : original,
    }),
    hash,
  ).then(settled)

  await jest.advanceTimersByTimeAsync(0)
  current = receipt(102n, replacement)
  tip = 131n
  await jest.advanceTimersByTimeAsync(10)
  expect(settled).not.toHaveBeenCalled()
  tip = 133n
  await jest.advanceTimersByTimeAsync(10)
  await done
  expect(settled).toHaveBeenCalledWith('success')
})

it.each(['missing', 'orphaned', 'wrong transaction'])(
  'times out with an advancing tip when the receipt becomes %s',
  async (kind) => {
    let first = true
    let tip = 130n
    const latestBlock = async () => ++tip
    const readReceipt = async () => {
      if (first) {
        first = false
        return receipt(101n)
      }
      if (kind === 'missing') throw new Error('transaction receipt not found')
      return kind === 'orphaned'
        ? receipt(100n, replacement, 'reverted')
        : { ...receipt(100n), transactionHash: replacement }
    }
    const result = expect(
      confirmed(wait({ latestBlock, receipt: readReceipt }), hash),
    ).rejects.toMatchObject({ outcome: 'unknown' })
    await jest.advanceTimersByTimeAsync(30)
    await result
  },
)

it('does not count replies from lagging replicas as confirmation progress', async () => {
  const heights = [101n, 100n, 101n, 100n, 131n]
  const result = expect(
    confirmed(wait({ latestBlock: async () => heights.shift()! }), hash),
  ).rejects.toMatchObject({ outcome: 'unknown' })
  await jest.advanceTimersByTimeAsync(30)
  await result
})

it('reports a reverted receipt only after canonical confirmation', async () => {
  const result = confirmed(
    wait({ receipt: async () => receipt(100n, original, 'reverted') }),
    hash,
  )
  await expect(result).resolves.toBe('reverted')
})

it('times out even if a receipt RPC never answers', async () => {
  const result = expect(
    confirmed(wait({ receipt: () => new Promise<never>(() => {}) }), hash),
  ).rejects.toMatchObject({ outcome: 'unknown' })
  await jest.advanceTimersByTimeAsync(30)
  await result
})
