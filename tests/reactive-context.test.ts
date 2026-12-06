import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

test("real createLatest applies repeated context responses through store proxies and hides boundary links", () => {
  execFileSync(process.execPath, ["--conditions=browser", fileURLToPath(new URL("./reactive-context.check.ts", import.meta.url))], {
    encoding: "utf8", timeout: 10_000,
  })
})
