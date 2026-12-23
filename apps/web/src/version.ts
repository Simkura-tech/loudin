/**
 * App version + build identity, baked in at build time (see vite.config.ts).
 * Shown in the sidebar footer and the workspace settings "About" row, and
 * mirrors what the API reports at GET /health.
 */

// Injected by vite.config.ts `define` onto import.meta.env, which Vite
// statically replaces in both dev and build. Fallbacks keep it sane if a
// value is ever missing.
export const APP_VERSION: string = import.meta.env.VITE_APP_VERSION || 'dev';
export const GIT_SHA: string = import.meta.env.VITE_GIT_SHA || 'local';

/** e.g. "v1.0.0 · a1b2c3d", or just "v1.0.0" when the SHA is unknown. */
export const versionLabel: string =
  `v${APP_VERSION}${GIT_SHA && GIT_SHA !== 'unknown' ? ` · ${GIT_SHA}` : ''}`;
