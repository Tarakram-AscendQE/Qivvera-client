/** Test-only: Vite/Vitest import a file's text with the `?raw` suffix (used to compare index.html with the loader). */
declare module '*.html?raw' {
  const content: string;
  export default content;
}
/** Test-only: Vite's eager `import.meta.glob` with `?raw`, a file's text by its path (used to check that no page draws its own back link). */
interface ImportMeta {
  glob<T>(patterns: readonly string[], options: { readonly query: '?raw'; readonly import: 'default'; readonly eager: true }): Record<string, T>;
}
