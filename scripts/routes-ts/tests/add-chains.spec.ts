/**
 * The routes-ts chain map is hand-published from release assets (RELEASE.md,
 * "Not part of a release"), so the two-chain addition for PAR-923 is a reviewed
 * transform over a real unpacked package tree. These tests pin the transform
 * against verbatim excerpts of the published 3.2.24 files (tests/fixtures/
 * routes-ts-3.2.24/, real rows for chains 1, 8453, 728126428, 1399811149 and
 * 56-staging, plus the real opening and closing lines): key shape, member
 * order, CSV column order, that the existing rows come out byte-identical,
 * that the transformed index.js still evaluates, and the failure guards
 * (missing anchors, duplicate CSV rows).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRIPT = path.join(__dirname, '..', 'add-chains.ts')
const FIXTURES = path.join(__dirname, 'fixtures', 'routes-ts-3.2.24')
const PORTAL = '0xEC000769A73b70e16f361a442292500b3BCf4A85'
const HYPER = '0xEC03ABb6dE97b153cC31724cd8dA9aA897d1b075'
const LZ = '0xEC0dE5886c7dEACd66Fe0f1150cD7675f12Ff893'
const ZERO = '0x0000000000000000000000000000000000000000'

/**
 * Copies the checked-in 3.2.24 excerpts into a temp package tree, in place of
 * a hand-written scaffold. The excerpts are verbatim rows of the published
 * package, so the transform runs against the real file shape (the hand-built
 * fixture this suite used before could not see a mismatch between the new
 * rows and the published ones).
 */
function scaffold(dir: string): string {
  const pkg = path.join(dir, 'package')
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true })
  fs.copyFileSync(
    path.join(FIXTURES, 'index.js.txt'),
    path.join(pkg, 'dist', 'index.js'),
  )
  fs.copyFileSync(
    path.join(FIXTURES, 'index.d.ts.txt'),
    path.join(pkg, 'dist', 'index.d.ts'),
  )
  fs.copyFileSync(
    path.join(FIXTURES, 'deployAddresses.csv'),
    path.join(pkg, 'deployAddresses.csv'),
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

  it('leaves the existing 3.2.24 rows byte-identical, 56-staging included', () => {
    const pkg = scaffold(dir)
    const before = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    const csvBefore = fs.readFileSync(
      path.join(pkg, 'deployAddresses.csv'),
      'utf8',
    )
    run(pkg)
    const after = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    for (const key of [
      '"1": {',
      '"8453": {',
      '"728126428": {',
      '"1399811149": {',
      '"56-staging": {',
    ]) {
      const row = before.slice(
        before.indexOf(key),
        before.indexOf('},', before.indexOf(key)) + 2,
      )
      expect(after).toContain(row)
    }
    const inserted = [
      `56,${HYPER},${ZERO},${PORTAL},${ZERO},${LZ}`,
      `4663,${HYPER},${ZERO},${PORTAL},${ZERO},${LZ}`,
    ]
    // The script inserts before the Solana row (1399811149), not after the header.
    const lines = csvBefore.split('\n')
    const at = lines.findIndex((line) => line.startsWith('1399811149,'))
    const expectedCsv = [
      ...lines.slice(0, at),
      ...inserted,
      ...lines.slice(at),
    ].join('\n')
    expect(fs.readFileSync(path.join(pkg, 'deployAddresses.csv'), 'utf8')).toBe(
      expectedCsv,
    )
  })

  it('produces a dist/index.js that evaluates and exposes 56/4663', () => {
    const pkg = scaffold(dir)
    run(pkg)
    const src = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    const exports: Record<string, unknown> = {}
    // The file's own requires (./abi, ./utils) are outside this excerpt's
    // scope; the evaluated map does not need them.
    new Function('exports', 'require', src)(exports, () => ({}))
    const map = exports.EcoProtocolAddresses as Record<
      string,
      Record<string, string>
    >
    expect(map['56'].Portal).toBe(PORTAL)
    expect(map['4663'].Portal).toBe(PORTAL)
    expect(map['56-staging'].Portal).toBe(
      '0xfD12115CD8F37C7667050eD8499EDa6B9d9c03bA',
    )
    // Every pre-existing plain row keeps the HyperProver the package shipped with.
    expect(map['1'].HyperProver).toBe(
      '0xEC08fb4647f3f50d1162a578d481266687C60fc5',
    )
  })

  it('refuses to run when a key already exists', () => {
    const pkg = scaffold(dir)
    run(pkg)
    expect(() => run(pkg)).toThrow(/already present/)
  })

  it('refuses a CSV that already carries a row for a new chain', () => {
    const pkg = scaffold(dir)
    const csvPath = path.join(pkg, 'deployAddresses.csv')
    fs.writeFileSync(
      csvPath,
      fs.readFileSync(csvPath, 'utf8') +
        `56,${HYPER},${ZERO},${PORTAL},${ZERO},${LZ}\n`,
    )
    const jsBefore = fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')
    expect(() => run(pkg)).toThrow(/already present in deployAddresses\.csv/)
    // No half-written package: index.js untouched.
    expect(fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')).toBe(
      jsBefore,
    )
  })

  it('throws on a missing .d.ts anchor and leaves every file unchanged', () => {
    const pkg = scaffold(dir)
    const dtsPath = path.join(pkg, 'dist', 'index.d.ts')
    fs.writeFileSync(
      dtsPath,
      fs
        .readFileSync(dtsPath, 'utf8')
        .replace(
          '    readonly "1399811149": {',
          '    readonly "1399811149 ": {',
        ),
    )
    const before = {
      js: fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8'),
      dts: fs.readFileSync(dtsPath, 'utf8'),
      csv: fs.readFileSync(path.join(pkg, 'deployAddresses.csv'), 'utf8'),
    }
    expect(() => run(pkg)).toThrow(/anchor not found/)
    expect(fs.readFileSync(path.join(pkg, 'dist', 'index.js'), 'utf8')).toBe(
      before.js,
    )
    expect(fs.readFileSync(dtsPath, 'utf8')).toBe(before.dts)
    expect(fs.readFileSync(path.join(pkg, 'deployAddresses.csv'), 'utf8')).toBe(
      before.csv,
    )
  })

  it('throws a named error for a missing deployAddresses.csv (not a bare ENOENT)', () => {
    const pkg = scaffold(dir)
    fs.rmSync(path.join(pkg, 'deployAddresses.csv'))
    expect(() => run(pkg)).toThrow(/missing .*deployAddresses\.csv/)
  })
})
