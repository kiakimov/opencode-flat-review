import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { generateManifest } from "material-icon-theme"
import type { FileIconCatalog } from "../src/file-icons.ts"

/** Embed the pinned theme's file icons once; the GUI never scans packages or fetches a CDN. */
export function buildFileIcons(): FileIconCatalog {
  const manifest = generateManifest()
  const directory = resolve(dirname(fileURLToPath(import.meta.resolve("material-icon-theme"))), "..")
  const lowercase = (entries: Record<string, string> | undefined) =>
    Object.fromEntries(Object.entries(entries ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
  const catalog: FileIconCatalog = {
    file: manifest.file, fileNames: lowercase(manifest.fileNames), fileExtensions: lowercase(manifest.fileExtensions),
    light: { file: manifest.light?.file, fileNames: lowercase(manifest.light?.fileNames), fileExtensions: lowercase(manifest.light?.fileExtensions) },
    icons: {},
  }
  const names = new Set([catalog.file, catalog.light?.file,
    ...Object.values(catalog.fileNames ?? {}), ...Object.values(catalog.fileExtensions ?? {}),
    ...Object.values(catalog.light?.fileNames ?? {}), ...Object.values(catalog.light?.fileExtensions ?? {}),
  ])
  for (const name of names) {
    if (!name) continue
    catalog.icons[name] = readFileSync(resolve(directory, manifest.iconDefinitions![name].iconPath), "utf8")
  }
  return catalog
}
