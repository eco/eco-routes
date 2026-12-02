import * as fs from 'fs'
import * as path from 'path'
import {
  PLACEHOLDER_VERSION,
  readVersion,
  VERSIONED_CONTRACTS,
  writeVersion,
} from '../versions'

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

  // The release compares contracts as they compile with the placeholder, so
  // a real version committed here would look like a code change
  it.each(VERSIONED_CONTRACTS)(
    'carries the placeholder version in %s, in a shape a release can stamp',
    (file) => {
      const before = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      const after = writeVersion(before, '9.9.9').split('\n')

      expect(readVersion(before)).toBe(PLACEHOLDER_VERSION)
      expect(after.filter((line, i) => line !== before.split('\n')[i])).toEqual(
        ['        return "9.9.9";'],
      )
    },
  )
})
