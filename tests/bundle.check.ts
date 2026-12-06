import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { Script } from "node:vm"
import { test } from "node:test"
import * as gui from "@opencode/plugin/gui"
import * as effect from "effect"

test("the built GUI evaluates and registers its main IPC without any browser globals", async () => {
  const require = createRequire(import.meta.url)
  // Match the host's inert window-only modules; third-party code receives no synthetic document.
  const inert: object = new Proxy(function () {}, {
    get: (_, key) => key === "then" ? undefined : inert,
    apply: () => inert,
    construct: () => inert,
  })
  const shared: Record<string, unknown> = {
    "@opencode/plugin/gui": gui, effect,
    "solid-js": inert, "solid-js/web": inert, "solid-js/store": inert,
  }
  const module = { exports: {} }
  const script = new Script(readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8"), {
    filename: "gui-experimental.cjs",
  })
  script.runInNewContext({
    module, exports: module.exports,
    require: (name: string) => {
      if (Object.hasOwn(shared, name)) return shared[name]
      if (name.startsWith("node:")) return require(name)
      throw new Error(`Unexpected external module: ${name}`)
    },
    AbortController, setTimeout, clearTimeout, console,
  }, { timeout: 10_000, displayErrors: false })
  const definition = (module.exports as { default: { main: (ctx: unknown) => unknown } }).default
  assert.equal(typeof definition.main, "function")
  const provided: unknown[] = []
  await definition.main({
    storage: { store: (_key: string, options: { initial: unknown }) => ({ value: options.initial }) },
    provide: (token: unknown) => { provided.push(token) },
    serverEndpoints: { get: () => undefined },
    log: { write: () => {} },
  })
  assert.equal(provided.length, 1)
  assert.equal((provided[0] as { id: string }).id, "opencode-flat-review.local-actions")
})
