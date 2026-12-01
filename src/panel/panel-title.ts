// The name of the DevTools tab. A package from the Chrome Web Store has `update_url` in its manifest; one loaded from `dist/`
// has none, so its tab says LOCAL. With both installed, the developer knows which one is open.
export function panelTitle(manifest: { update_url?: string | undefined }): string {
  return manifest.update_url ? 'Sluice' : 'Sluice LOCAL';
}
