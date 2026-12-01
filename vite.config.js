import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
  base: './',
  // The maintained sample catalog (samples/*.bin + samples/truth/*.json +
  // manifest.json) is served at the site root in dev and copied into dist/
  // by the build so the panel can fetch the same published files the Node
  // verification tooling checks.
  publicDir: 'samples',
  server: { port: 5173, strictPort: true },
  build: { outDir: 'dist', target: 'es2022' },
});
