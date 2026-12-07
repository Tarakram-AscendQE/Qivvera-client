/** Build-time settings Vite puts into the app (import.meta.env). Only VITE_-prefixed values ever reach the browser. */
interface ImportMetaEnv {
  /** The separate backend's origin (P-33); unset when one server serves both. */
  readonly VITE_QIVVERA_API_ORIGIN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
