import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import semanticRelease from "semantic-release"

const { GITHUB_OUTPUT, GITHUB_REF, GITHUB_REPOSITORY, RUNNER_TEMP } =
  process.env
const branch = GITHUB_REF.slice("refs/heads/".length)
const maintenance =
  /^refs\/heads\/releases\/((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.x$/.exec(
    GITHUB_REF,
  )
if (GITHUB_REF !== "refs/heads/main" && !maintenance) {
  throw new Error("Select main or a releases/<major>.<minor>.x branch")
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const mirror = mkdtempSync(join(RUNNER_TEMP, "release-git-"))
const repositoryUrl = `https://github.com/${GITHUB_REPOSITORY}.git`

try {
  git("-C", mirror, "init", "--bare", "--quiet")
  git(
    "-C",
    mirror,
    "fetch",
    "--quiet",
    process.cwd(),
    "+refs/remotes/origin/*:refs/heads/*",
    "+refs/tags/*:refs/tags/*",
    "+refs/notes/*:refs/notes/*",
  )
  git("-C", mirror, "update-ref", GITHUB_REF, git("rev-parse", "HEAD"))
  git("-C", mirror, "symbolic-ref", "HEAD", GITHUB_REF)

  // Branch discovery ignores semantic-release's env option. Set process-wide
  // Git config so every subprocess uses the mirror, never a network remote.
  Object.assign(process.env, {
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(mirror).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: repositoryUrl,
  })
  // A normal release branch lets semantic-release plan a hotfix before main leaves its line.
  const result = await semanticRelease({
    dryRun: true,
    repositoryUrl,
    ...(maintenance && { branches: [branch] }),
  })
  if (result?.nextRelease) {
    const { version, notes } = result.nextRelease
    const previous = result.lastRelease.version ?? ""
    if (maintenance) {
      const line = maintenance[1]
      const releaseLine = (tag) => tag.slice(0, tag.lastIndexOf("."))
      if (!/^\d+\.\d+\.\d+$/.test(previous) || releaseLine(previous) !== line) {
        throw new Error(
          `A maintenance release needs a reachable v${line}.Z tag on its line`,
        )
      }
      if (
        result.nextRelease.type !== "patch" ||
        releaseLine(version) !== line
      ) {
        throw new Error(`${branch} can only publish patches on ${line}.x`)
      }
    }
    appendFileSync(GITHUB_OUTPUT, `version=${version}\nprevious=${previous}\n`)
    writeFileSync(join(RUNNER_TEMP, "candidate", "notes.md"), notes)
  }
} finally {
  rmSync(mirror, { recursive: true, force: true })
}
