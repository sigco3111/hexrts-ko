import { defineConfig } from 'vite';

const relayProxy = {
  '/ws': { target: 'ws://127.0.0.1:8787', ws: true },
};

export default defineConfig({
  base: '/hexrts-ko/',
  server: { port: 5173, strictPort: true, proxy: relayProxy },
  preview: { port: 4173, strictPort: true, proxy: relayProxy },
  build: {
    // Keep this aligned with tsconfig `target`. Runtime APIs such as
    // `Promise.withResolvers` are not transformed, so ES2024 is the real
    // browser floor (see README).
    target: 'es2024',
    // Source maps are diagnostic-only. Keep the served/deployed bundle small
    // unless a caller explicitly asks for maps with SOURCE_MAPS=1.
    sourcemap: process.env['SOURCE_MAPS'] === '1' ? 'hidden' : false,
  },
});
