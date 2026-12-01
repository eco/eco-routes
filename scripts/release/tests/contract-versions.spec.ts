import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { updateSolidityVersions } from '../update-versions'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

// Each deployable contract carries its own version() so a release can bump
// only the contracts whose code changed. A version() in a shared base would
// change every inheriting contract's bytecode at once.
const VERSIONED_CONTRACTS = [
  'contracts/Portal.sol',
  'contracts/PortalTron.sol',
  'contracts/prover/AggregatorProver.sol',
  'contracts/prover/CCIPProver.sol',
  'contracts/prover/CCTPProver.sol',
  'contracts/prover/HyperProver.sol',
  'contracts/prover/LayerZeroProver.sol',
  'contracts/prover/LocalProver.sol',
  'contracts/prover/MetaProver.sol',
  'contracts/prover/PolymerProver.sol',
]

function solidityFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? solidityFiles(path.join(dir, entry.name))
        : entry.name.endsWith('.sol')
          ? [path.join(dir, entry.name)]
          : [],
    )
}

/** Repo-relative POSIX paths, without the contracts/test helpers, sorted */
function deployedSources(rootDir: string, files: string[]): string[] {
  return files
    .map((file) => path.relative(rootDir, file).split(path.sep).join('/'))
    .filter((file) => !file.startsWith('contracts/test/'))
    .sort()
}

describe('contract versions', () => {
  it('defines version() once in each deployable contract and nowhere else', () => {
    const definitions = solidityFiles(
      path.join(REPO_ROOT, 'contracts'),
    ).flatMap((file) =>
      Array.from(
        fs.readFileSync(file, 'utf8').matchAll(/function version\(\)[^;{]*\{/g),
        () => file,
      ),
    )

    expect(deployedSources(REPO_ROOT, definitions)).toEqual(VERSIONED_CONTRACTS)
  })

  describe('release rewrite', () => {
    let rootDir: string

    beforeEach(() => {
      rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-versions-'))
      fs.cpSync(
        path.join(REPO_ROOT, 'contracts'),
        path.join(rootDir, 'contracts'),
        { recursive: true },
      )
    })

    afterEach(() => {
      fs.rmSync(rootDir, { recursive: true, force: true })
    })

    it('writes the released version into every deployable contract', () => {
      const updated = updateSolidityVersions(rootDir, '9.9.9')

      expect(deployedSources(rootDir, updated)).toEqual(VERSIONED_CONTRACTS)
    })
  })
})
