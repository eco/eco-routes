/**
 * The routes-ts chain map is hand-published from release assets (RELEASE.md,
 * "Not part of a release"), so the two-chain addition for PAR-923 is a reviewed
 * transform over a real unpacked package tree. These tests pin the transform:
 * key shape, member order, zero addresses for absent provers, CSV column order,
 * and that a package already carrying the keys is refused.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRIPT = path.join(__dirname, 'add-chains.ts')
const PORTAL = '0xEC000769A73b70e16f361a442292500b3BCf4A85'
const HYPER = '0xEC03ABb6dE97b153cC31724cd8dA9aA897d1b075'
const LZ = '0xEC0dE5886c7dEACd66Fe0f1150cD7675f12Ff893'
const ZERO = '0x0000000000000000000000000000000000000000'

/** A minimal but faithful stand-in for the published package's three files. */
function scaffold(dir: string): string {
  const pkg = path.join(dir, 'package')
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true })
  fs.writeFileSync(
    path.join(pkg, 'dist', 'index.js'),
    `exports.EcoProtocolAddresses = {\n` +
      `    "1": {\n        "Portal": "${PORTAL}",\n        "HyperProver": "${HYPER}",\n        "PolymerProver": "${ZERO}",\n        "MetaProver": "${ZERO}",\n        "CcipProver": "${ZERO}",\n        "LayerZeroProver": "${ZERO}",\n    },\n` +
      `    "1399811149": {\n        "Portal": "0xca542f97103ea70daa48b4a15f9fd1c0a21a50bfac60a57717fc305f495f5245",\n        "HyperProver": "0xca5398d9f300d010fb96a40ade32fb32a0d9ca803e77cd2d8eaa9a53052e9ef8",\n        "MetaProver": "${ZERO}",\n        "PolymerProver": "0xca53b5510539b36b8d3d9e3042a70a9950a763fada634b24cc19ba96b924c58c",\n        "CcipProver": "${ZERO}",\n        "LayerZeroProver": "${ZERO}"\n    },\n` +
      `    "56-staging": {\n        "Portal": "0xfD12115CD8F37C7667050eD8499EDa6B9d9c03bA",\n        "HyperProver": "0x7cE7467adDCffB7E547826317c38C99D7F9F49fF",\n        "MetaProver": "${ZERO}",\n        "PolymerProver": "${ZERO}",\n        "CcipProver": "${ZERO}",\n        "LayerZeroProver": "${ZERO}"\n    },\n};\n`,
  )
  fs.writeFileSync(
    path.join(pkg, 'dist', 'index.d.ts'),
    `export declare const EcoProtocolAddresses: {\n` +
      `    readonly "1": {\n        readonly Portal: "${PORTAL}";\n        readonly HyperProver: "${HYPER}";\n        readonly PolymerProver: "${ZERO}";\n        readonly MetaProver: "${ZERO}";\n        readonly CcipProver: "${ZERO}";\n        readonly LayerZeroProver: "${ZERO}";\n    };\n` +
      `    readonly "1399811149": {\n        readonly Portal: "0xca542f97103ea70daa48b4a15f9fd1c0a21a50bfac60a57717fc305f495f5245";\n        readonly HyperProver: "0xca5398d9f300d010fb96a40ade32fb32a0d9ca803e77cd2d8eaa9a53052e9ef8";\n        readonly MetaProver: "${ZERO}";\n        readonly PolymerProver: "0xca53b5510539b36b8d3d9e3042a70a9950a763fada634b24cc19ba96b924c58c";\n        readonly CcipProver: "${ZERO}";\n        readonly LayerZeroProver: "${ZERO}";\n    };\n` +
      `    readonly "56-staging": {\n        readonly Portal: "0xfD12115CD8F37C7667050eD8499EDa6B9d9c03bA";\n        readonly HyperProver: "0x7cE7467adDCffB7E547826317c38C99D7F9F49fF";\n        readonly MetaProver: "${ZERO}";\n        readonly PolymerProver: "${ZERO}";\n        readonly CcipProver: "${ZERO}";\n        readonly LayerZeroProver: "${ZERO}";\n    };\n};\n`,
  )
  fs.writeFileSync(
    path.join(pkg, 'deployAddresses.csv'),
    `ChainID,HyperProver,MetaProver,Portal,PolymerProver,LayerZeroProver\n` +
      `1,${HYPER},${ZERO},${PORTAL},${ZERO},${ZERO}\n` +
      `1399811149,0xca5398d9f300d010fb96a40ade32fb32a0d9ca803e77cd2d8eaa9a53052e9ef8,${ZERO},0xca542f97103ea70daa48b4a15f9fd1c0a21a50bfac60a57717fc305f495f5245,0xca53b5510539b36b8d3d9e3042a70a9950a763fada634b24cc19ba96b924c58c,${ZERO}\n` +
      `56-staging,0x7cE7467adDCffB7E547826317c38C99D7F9F49fF,${ZERO},0xfD12115CD8F37C7667050eD8499EDa6B9d9c03bA,${ZERO},${ZERO}\n`,
  )
  return pkg
}

const run = (pkg: string): void => {
  execFileSync('npx', ['tsx', SCRIPT, '--package', pkg], { stdio: 'pipe' })
}

describe('routes-ts add-chains', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-ts-chains-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('adds 56 and 4663 with the fleet Portal and provers and zero for absent provers', () => {
    const pkg = scaffold(dir)
    run(pkg)
    const js = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    for (const key of ['"56"', '"4663"']) {
      const block = js.slice(js.indexOf(key), js.indexOf(key) + 500)
      expect(block).toContain(`"Portal": "${PORTAL}"`)
      expect(block).toContain(`"HyperProver": "${HYPER}"`)
      expect(block).toContain(`"LayerZeroProver": "${LZ}"`)
      expect(block).toContain(`"MetaProver": "${ZERO}"`)
      expect(block).toContain(`"CcipProver": "${ZERO}"`)
    }
    // Member order matches the existing mainnet entries.
    const block = js.slice(js.indexOf('"56"'), js.indexOf('"56"') + 500)
    expect(block.indexOf('Portal')).toBeLessThan(block.indexOf('HyperProver'))
    expect(block.indexOf('HyperProver')).toBeLessThan(
      block.indexOf('LayerZeroProver'),
    )
    // Inserted before the Solana entry, never after.
    expect(js.indexOf('"56"')).toBeLessThan(js.indexOf('"1399811149"'))
    expect(js.indexOf('"4663"')).toBeLessThan(js.indexOf('"1399811149"'))
  })

  it('writes the same shape into index.d.ts with readonly members', () => {
    const pkg = scaffold(dir)
    run(pkg)
    const dts = fs.readFileSync(path.join(pkg, 'dist', 'index.d.ts'), 'utf8')
    expect(dts).toContain(`readonly "56": {`)
    expect(dts).toContain(`readonly "4663": {`)
    expect(dts).toContain(`readonly Portal: "${PORTAL}";`)
    expect(dts).toContain(`readonly LayerZeroProver: "${LZ}";`)
    expect(dts.indexOf('readonly "56"')).toBeLessThan(
      dts.indexOf('readonly "1399811149"'),
    )
  })

  it('appends CSV rows in the published column order', () => {
    const pkg = scaffold(dir)
    run(pkg)
    const csv = fs.readFileSync(path.join(pkg, 'deployAddresses.csv'), 'utf8')
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe(
      'ChainID,HyperProver,MetaProver,Portal,PolymerProver,LayerZeroProver',
    )
    expect(lines).toContain(`56,${HYPER},${ZERO},${PORTAL},${ZERO},${LZ}`)
    expect(lines).toContain(`4663,${HYPER},${ZERO},${PORTAL},${ZERO},${LZ}`)
  })

  it('leaves the existing 56-staging row untouched', () => {
    const pkg = scaffold(dir)
    const before = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    const stagingBefore = before.slice(
      before.indexOf('"56-staging"'),
      before.indexOf('"56-staging"') + 420,
    )
    run(pkg)
    const after = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    expect(after).toContain(stagingBefore)
    const csv = fs.readFileSync(path.join(pkg, 'deployAddresses.csv'), 'utf8')
    expect(csv).toContain(
      '56-staging,0x7cE7467adDCffB7E547826317c38C99D7F9F49fF,',
    )
  })

  it('refuses to run when a key already exists', () => {
    const pkg = scaffold(dir)
    run(pkg)
    expect(() => run(pkg)).toThrow(/already present/)
  })
})
