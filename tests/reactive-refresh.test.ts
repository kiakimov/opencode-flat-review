import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

test("real reactive metadata targets wait for current ownership and do not duplicate a manual refresh", () => {
  execFileSync(process.execPath, ["--conditions=browser", fileURLToPath(new URL("./reactive-refresh.check.ts", import.meta.url))], {
    encoding: "utf8", timeout: 10_000,
  })
})
