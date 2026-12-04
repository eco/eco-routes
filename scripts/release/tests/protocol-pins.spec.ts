import { parseProtocolPins, resolveProtocolPins } from '../protocol-pins'

const address = '0x1111111111111111111111111111111111111111'
const hyperlane = { mailbox: address } as const
const cctp = {
  messageTransmitter: address,
  tokenMessenger: address,
  tokenMinter: address,
  usdc: address,
}
const topology = {
  '1': { instances: ['HyperProver', 'CCTPProver'] },
  '10': { instances: ['CCTPProver'] },
  '11': { instances: ['Portal'] },
  '728126428': { instances: ['HyperProverTron'] },
}
const chains = {
  '1': { hyperlane, cctp },
  '10': { cctp },
  '728126428': { hyperlane },
}

it('pins only protocols hosted by the release topology', () => {
  expect(parseProtocolPins({ schema: 1, chains }, topology)).toEqual({
    schema: 1,
    chains,
  })
})

it('derives the Tron mailbox instead of accepting a duplicate source pin', () => {
  const { '728126428': tron, ...source } = chains
  const mailbox = tron.hyperlane.mailbox
  expect(
    resolveProtocolPins({ schema: 1, chains: source }, topology, mailbox),
  ).toEqual({ schema: 1, chains })
  expect(() =>
    resolveProtocolPins({ schema: 1, chains }, topology, mailbox),
  ).toThrow(/unexpected.*728126428/)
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
  [{ ...chains, '11': {} }, /unexpected.*11/],
  [{ ...chains, '1399811149': { hyperlane } }, /unexpected.*1399811149/],
  [{ ...chains, '1': { hyperlane } }, /1.*missing.*cctp/],
  [{ ...chains, '10': { cctp, hyperlane } }, /10.*unexpected.*hyperlane/],
  [
    { ...chains, '10': { cctp: { ...cctp, usdc: '0x1234' } } },
    /10.*usdc.*address/,
  ],
  [
    { ...chains, '1': { cctp, hyperlane: { ...hyperlane, extra: address } } },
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
