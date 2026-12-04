import {
  parseProtocolPins,
  pinnedInputs,
  resolveProtocolPins,
} from '../protocol-pins'

const address = '0x1111111111111111111111111111111111111111'
const hyperlane = { mailbox: address } as const
const cctp = {
  messageTransmitter: address,
  tokenMessenger: address,
  tokenMinter: address,
  usdc: address,
}
const portal = { nativeErc20: '0x0000000000000000000000000000000000000000' }
const ccip = { router: address }
const delegate = '0x2222222222222222222222222222222222222222'
const layerzero = { endpoint: address, delegate }
const topology = {
  '1': {
    instances: ['HyperProver', 'CCTPProver', 'CCIPProver', 'LayerZeroProver'],
  },
  '10': { instances: ['CCTPProver'] },
  '11': { instances: ['Portal'] },
  '728126428': { instances: ['HyperProverTron'] },
}
const chains = {
  '1': { hyperlane, cctp, ccip, layerzero },
  '10': { cctp },
  '11': { portal },
  '728126428': { hyperlane },
}

it('pins only protocols hosted by the release topology', () => {
  expect(parseProtocolPins({ schema: 1, chains }, topology)).toEqual({
    schema: 1,
    chains,
  })
})

it('derives the Tron mailbox and LayerZero delegate without duplicate inputs', () => {
  const { '728126428': tron, ...source } = chains
  const mailbox = tron.hyperlane.mailbox
  const raw = {
    ...source,
    '1': { ...source['1'], layerzero: { endpoint: address } },
  }
  const resolved = resolveProtocolPins(
    { schema: 1, chains: raw },
    topology,
    mailbox,
    delegate,
  )
  expect(resolved).toEqual({ schema: 1, chains })
  expect(pinnedInputs(resolved, '1', 'LayerZeroProver')).toEqual(layerzero)
  expect(() =>
    resolveProtocolPins(
      { schema: 1, chains: { ...raw, '728126428': tron } },
      topology,
      mailbox,
      delegate,
    ),
  ).toThrow(/unexpected.*728126428/)
  expect(() =>
    resolveProtocolPins(
      { schema: 1, chains: source },
      topology,
      mailbox,
      delegate,
    ),
  ).toThrow(/layerzero.*unexpected.*delegate/)
})

it('canonicalizes checksummed addresses to lowercase', () => {
  const mailbox = '0x52908400098527886E0F7030069857D2E4169EE7'
  const pins = parseProtocolPins(
    { schema: 1, chains: { '1': { hyperlane: { mailbox } } } },
    { '1': { instances: ['HyperProver'] } },
  )
  expect(pins.chains['1'].hyperlane?.mailbox).toBe(mailbox.toLowerCase())
})

it.each([
  [{ ...chains, '11': {} }, /11.*missing.*portal/],
  [{ ...chains, '1399811149': { hyperlane } }, /unexpected.*1399811149/],
  [{ ...chains, '1': { hyperlane, ccip, layerzero } }, /1.*missing.*cctp/],
  [{ ...chains, '10': { cctp, hyperlane } }, /10.*unexpected.*hyperlane/],
  [
    { ...chains, '10': { cctp: { ...cctp, usdc: '0x1234' } } },
    /10.*usdc.*address/,
  ],
  [
    {
      ...chains,
      '1': { ...chains['1'], hyperlane: { ...hyperlane, extra: address } },
    },
    /1.*hyperlane.*unexpected.*extra/,
  ],
  [
    {
      ...chains,
      '728126428': { hyperlane: { mailbox: `0x${'0'.repeat(40)}` } },
    },
    /728126428.*mailbox.*address/,
  ],
])('rejects invalid pin coverage or addresses (%#)', (invalid, error) => {
  expect(() =>
    parseProtocolPins({ schema: 1, chains: invalid }, topology),
  ).toThrow(error)
})
