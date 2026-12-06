import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
const pkg = JSON.parse(read("package.json"))
const lock = JSON.parse(read("package-lock.json"))

test("release metadata keeps the package and lockfile versions aligned", () => {
  assert.equal(pkg.name, "opencode-flat-review")
  assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  assert.equal(pkg.private, undefined)
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[""].version, pkg.version)
  assert.equal(pkg.license, "MIT")
  assert.equal(pkg.repository.url, "git+https://github.com/kiakimov/opencode-flat-review.git")
  assert.equal(pkg.publishConfig.registry, "https://registry.npmjs.org/")
  assert.equal(pkg.publishConfig.access, "public")
})

test("the distribution allows only the ready-to-load bundle and public documentation", () => {
  assert.equal(pkg.exports["./gui-experimental"], "./dist/gui-experimental.cjs")
  assert.deepEqual(pkg.files, ["dist/gui-experimental.cjs", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"])
  assert.equal(pkg.dependencies, undefined)
  assert.match(read("LICENSE"), /MIT License/)
  assert.equal(pkg.keywords.includes("opencode-plugin"), false)
  for (const file of ["README.md", "RELEASING.md", "AGENTS.md"]) {
    assert.doesNotMatch(read(file), /\/Users\/|\/private\/var\/|file:\/\/|vscode:\/\/|docs\/work-state\.md/)
  }
})
