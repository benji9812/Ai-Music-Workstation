/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string
  readonly VITE_WORKSPACE_PREVIEW_API?: string
  readonly VITE_WORKSPACE_CATALOG?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

interface ImportMetaEnv {
  readonly VITE_LIBRARY_RECOVERY?: string
}
