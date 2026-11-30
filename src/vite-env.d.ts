/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_MODE?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_DESKTOP_ROLE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  typeTilesDesktop?: {
    isDesktop: boolean;
    openHostAdmin: () => Promise<void>;
  };
}
