import type { KVNamespace } from "@cloudflare/workers-types";

export interface Env {
  X402_NONCES?: KVNamespace;
  X402_SIGNER_KEY?: string;
}
