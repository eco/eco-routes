import { integer, references, svmReferences } from '../config'

describe('references', () => {
  it('keeps only local instance dependencies in nested argument keys and values', () => {
    const args = {
      peers: {
        '@Zulu': ['@self', '@svm:hyperProver', '@peer:TronProver', '@Alpha'],
        '@svm:cctpProver': '@Zulu',
      },
    }

    expect(references(args)).toEqual(['Alpha', 'Zulu'])
    expect(svmReferences(args)).toEqual(['cctpProver', 'hyperProver'])
  })
})

describe('integer', () => {
  it('rejects signed hexadecimal strings without throwing', () => {
    expect(integer('-0x10')).toBeUndefined()
  })

  it.each([
    [16, 16n],
    ['16', 16n],
    ['-16', -16n],
    ['0xAf', 175n],
  ])('parses %p as %p', (value, parsed) => {
    expect(integer(value)).toBe(parsed)
  })
})
