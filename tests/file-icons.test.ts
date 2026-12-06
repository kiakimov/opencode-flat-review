import assert from "node:assert/strict"
import { test } from "node:test"
import { buildFileIcons } from "../build/file-icons.ts"
import { fileIcon } from "../src/file-icons.ts"

const catalog = buildFileIcons()
const svgSource = (url: string) => decodeURIComponent(url.slice("data:image/svg+xml,".length))

test("the bundled theme supplies distinct Java, YAML and JSON SVGs without network requests", () => {
  const icons = ["Example.java", "app.yaml", "data.json"].map((file) => fileIcon(file, catalog, false))
  for (const icon of icons) assert.match(icon!, /^data:image\/svg\+xml,/)
  assert.equal(new Set(icons).size, 3)
  assert.equal(fileIcon("Example.JAVA", catalog, false), icons[0])
  assert.equal(fileIcon("app.yml", catalog, false), icons[1])
  for (const [name, svg] of Object.entries(catalog.icons)) {
    assert.match(svg, /^<svg\b/)
    const url = fileIcon("unknown.file-extension", { file: name, icons: catalog.icons }, false)!
    assert.match(url, /^data:image\/svg\+xml,/)
    assert.equal(svgSource(url), svg, name)
  }
})

test("specific filenames and compound suffixes beat generic suffixes; unknown names have a generic icon", () => {
  assert.notEqual(fileIcon("package.json", catalog, false), fileIcon("data.json", catalog, false))
  assert.notEqual(fileIcon("types.d.ts", catalog, false), fileIcon("types.ts", catalog, false))
  assert.equal(svgSource(fileIcon("unknown.file-extension", catalog, false)!), catalog.icons[catalog.file!])
  assert.equal(svgSource(fileIcon("__proto__", catalog, false)!), catalog.icons[catalog.file!])
})

test("light icons honor exact-name precedence and fall back to default associations", () => {
  assert.notEqual(fileIcon("config.toml", catalog, true), fileIcon("config.toml", catalog, false))
  assert.equal(fileIcon("Example.java", catalog, true), fileIcon("Example.java", catalog, false))
  assert.equal(svgSource(fileIcon("package.json", catalog, true)!), catalog.icons[catalog.fileNames!["package.json"]])
})

test("mixed-case manifest names and extensions remain reachable after case normalization", () => {
  assert.equal(svgSource(fileIcon("GoogleService-Info.plist", catalog, false)!), catalog.icons[catalog.fileNames!["googleservice-info.plist"]])
  assert.ok(catalog.fileExtensions!["yaml-tmlanguage"])
  assert.ok(fileIcon("grammar.YAML-tmLanguage", catalog, false))
  assert.notEqual(fileIcon("GoogleService-Info.plist", catalog, false), fileIcon("plain.plist", catalog, false))
})

test("lazy icon URLs preserve literal SVG content and do not cross-contaminate catalogs", () => {
  const one = { file: "generic", icons: { generic: '<svg xmlns="http://www.w3.org/2000/svg"><text>100% # &amp; Привет</text></svg>' } }
  const two = { file: "generic", icons: { generic: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1"/></svg>' } }
  assert.equal(svgSource(fileIcon("unknown", one, false)!), one.icons.generic)
  assert.equal(svgSource(fileIcon("unknown", two, false)!), two.icons.generic)
  assert.equal(svgSource(fileIcon("unknown", one, false)!), one.icons.generic)
  assert.equal(fileIcon("unknown", { icons: {} }, false), undefined)
})
