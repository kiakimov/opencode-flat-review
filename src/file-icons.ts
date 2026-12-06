/** Only file associations and embedded SVGs reach the GUI, not the theme generator or folder artwork. */
interface FileIconSet {
  file?: string
  fileNames?: Record<string, string>
  fileExtensions?: Record<string, string>
}

export interface FileIconCatalog extends FileIconSet {
  light?: FileIconSet
  icons: Record<string, string>
}

// Encode only displayed artwork, not every icon while loading the plugin bundle.
const iconURLs = new Map<string, string>()

/** Match specific filenames/compound extensions before their generic suffix, with light-theme overrides. */
export function fileIcon(file: string, catalog: FileIconCatalog, light: boolean): string | undefined {
  const variant = light ? catalog.light : undefined
  const lookup = (field: "fileNames" | "fileExtensions", key: string) => {
    for (const set of [variant, catalog]) {
      const entries = set?.[field]
      if (entries && Object.hasOwn(entries, key)) return entries[key]
    }
    return undefined
  }
  const parts = file.toLowerCase().split("/")
  let name: string | undefined
  for (let index = 0; index < parts.length && !name; index++) name = lookup("fileNames", parts.slice(index).join("/"))
  const basename = parts.at(-1)!
  for (let dot = basename.indexOf("."); dot >= 0 && !name; dot = basename.indexOf(".", dot + 1)) {
    name = lookup("fileExtensions", basename.slice(dot + 1))
  }
  const svg = catalog.icons[name ?? variant?.file ?? catalog.file ?? ""]
  if (!svg) return undefined
  let url = iconURLs.get(svg)
  if (!url) {
    url = `data:image/svg+xml,${encodeURIComponent(svg)}`
    iconURLs.set(svg, url)
  }
  return url
}
