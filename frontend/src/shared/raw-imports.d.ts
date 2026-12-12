/** Test-only: Vite/Vitest import a file's text with the `?raw` suffix (used to compare index.html with the loader). */
declare module '*.html?raw' {
  const content: string;
  export default content;
}
