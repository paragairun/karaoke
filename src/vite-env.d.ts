/// <reference types="vite/client" />

/**
 * Identifier of the bundle currently running, baked in at build time by the
 * buildVersion plugin in vite.config.ts. The same value is written to
 * /version.json, and comparing the two is how an open page notices that a new
 * build has been deployed — see lib/appVersion.ts.
 */
declare const __BUILD_ID__: string;
