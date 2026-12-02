import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import semanticRelease from "semantic-release"

const { GITHUB_OUTPUT, GITHUB_REF, GITHUB_REPOSITORY, RUNNER_TEMP } =
  process.env
if (!GITHUB_REF.startsWith("refs/heads/")) {
  throw new Error("Select a release branch, not a tag")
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
  const result = await semanticRelease({ dryRun: true, repositoryUrl })
  if (result?.nextRelease) {
    const { version, notes } = result.nextRelease
    appendFileSync(
      GITHUB_OUTPUT,
      `version=${version}\nprevious=${result.lastRelease.version ?? ""}\n`,
    )
    writeFileSync(join(RUNNER_TEMP, "candidate", "notes.md"), notes)
  }
} finally {
  rmSync(mirror, { recursive: true, force: true })
}
