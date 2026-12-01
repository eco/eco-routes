import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { updateSolidityVersions, VERSIONED_CONTRACTS } from '../update-versions'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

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
  it('defines version() once in each deployed contract and nowhere else', () => {
    const definitions = solidityFiles(
      path.join(REPO_ROOT, 'contracts'),
    ).flatMap((file) =>
      Array.from(
        fs
          .readFileSync(file, 'utf8')
          .matchAll(/function\s+version\s*\([^;{]*\{/g),
        () => file,
      ),
    )

    expect(deployedSources(REPO_ROOT, definitions)).toEqual(VERSIONED_CONTRACTS)
  })

  // A base contract declared next to a deployed one could hold version() and
  // be inherited elsewhere without the test above noticing
  it.each(VERSIONED_CONTRACTS)(
    'declares only its own contract in %s',
    (file) => {
      const declared = Array.from(
        fs
          .readFileSync(path.join(REPO_ROOT, file), 'utf8')
          .matchAll(/^(?:abstract\s+)?contract\s+(\w+)/gm),
        (match) => match[1],
      )

      expect(declared).toEqual([path.basename(file, '.sol')])
    },
  )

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

    it('writes the released version into every deployed contract and changes nothing else', () => {
      const updated = updateSolidityVersions(rootDir, '9.9.9')

      expect(deployedSources(rootDir, updated)).toEqual(VERSIONED_CONTRACTS)
      for (const file of VERSIONED_CONTRACTS) {
        const before = fs
          .readFileSync(path.join(REPO_ROOT, file), 'utf8')
          .split('\n')
        const after = fs
          .readFileSync(path.join(rootDir, file), 'utf8')
          .split('\n')
        expect(after).toHaveLength(before.length)
        expect(after.filter((line, i) => line !== before[i])).toEqual([
          '        return "9.9.9";',
        ])
      }
    })
  })
})
