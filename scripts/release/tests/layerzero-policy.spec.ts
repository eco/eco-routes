import { resolveLayerZeroPolicy } from '../layerzero-policy'

const endpoint = '0x1111111111111111111111111111111111111111'
const sendLibrary = '0x2222222222222222222222222222222222222222'
const receiveLibrary = '0x3333333333333333333333333333333333333333'
const executor = '0x4444444444444444444444444444444444444444'
const dvns = [
  '0x5555555555555555555555555555555555555555',
  '0x6666666666666666666666666666666666666666',
  '0x7777777777777777777777777777777777777777',
]
const host = {
  eid: 30101,
  confirmations: 32,
  endpoint,
  sendLibrary,
  receiveLibrary,
  executor,
  requiredDVNs: [...dvns].reverse(),
}
const targets = {
  '1': {
    eid: 30101,
    remotes: [
      { chainId: '1399811149', eid: 30168 },
      { chainId: '10', eid: 30111 },
    ],
  },
}
const remotes = {
  '10': { eid: 30111, confirmations: 20 },
  '1399811149': { eid: 30168, confirmations: 32, maxMessageSize: 392 },
}

it('pins the three required DVNs and orders each domain’s size and confirmations with the released domain table', () => {
  expect(
    resolveLayerZeroPolicy(
      { schema: 1, maxMessageSize: 10000, chains: { '1': host, ...remotes } },
      targets,
    ),
  ).toEqual({
    '1': {
      eid: 30101,
      endpoint,
      lzConfig: {
        sendLibrary,
        receiveLibrary,
        executor,
        maxMessageSizes: ['392', '10000'],
        requiredDVNs: dvns,
        sendConfirmations: '32',
        receiveConfirmations: ['32', '20'],
      },
    },
  })
})

it('reports missing Zero policy both as a host and as a remote origin', () => {
  const withZero = {
    '1': { ...targets['1'], remotes: [{ chainId: '33002', eid: 33002 }] },
    '33002': { eid: 33002, remotes: [{ chainId: '1', eid: 30101 }] },
  }
  expect(() =>
    resolveLayerZeroPolicy(
      { schema: 1, maxMessageSize: 10000, chains: { '1': host } },
      withZero,
    ),
  ).toThrow(/1 .*33002[\s\S]*33002 .*local/)
})

it('rejects a policy EID that disagrees with the immutable domain table', () => {
  expect(() =>
    resolveLayerZeroPolicy(
      {
        schema: 1,
        maxMessageSize: 10000,
        chains: {
          '1': host,
          ...remotes,
          '10': { eid: 30109, confirmations: 20 },
        },
      },
      targets,
    ),
  ).toThrow(/30111.*30109/)
})

it('rejects duplicate operators instead of lowering the three-DVN threshold', () => {
  expect(() =>
    resolveLayerZeroPolicy(
      {
        schema: 1,
        maxMessageSize: 10000,
        chains: {
          ...remotes,
          '1': { ...host, requiredDVNs: [dvns[0], dvns[1], dvns[0]] },
        },
      },
      targets,
    ),
  ).toThrow(/three distinct DVNs/)
})
