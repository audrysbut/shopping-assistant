/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BASE_PATH?: string;
  readonly VITE_DEFAULT_RELAYS?: string;
  readonly VITE_DEFAULT_STUN?: string;
  readonly VITE_TURN_URL?: string;
  readonly VITE_TURN_USERNAME?: string;
  readonly VITE_TURN_CREDENTIAL?: string;
  readonly VITE_FORCE_RELAY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
