/// <reference types="vitest/config" />
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // Workers are created as module workers, and the one that opens messages loads the suite (which
  // splits its AES fallback into its own chunk), which the default `iife` format can't do.
  worker: { format: 'es' },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    port: 5173,
    // The API lives on :4000 in development; in production the same server serves both.
    proxy: {
      '/graphql': { target: 'http://localhost:4000', ws: true },
      // The fallback for photos and videos when a direct connection isn't possible.
      '/media-relay': { target: 'http://localhost:4000', ws: true },
      // Roulette's live chats.
      '/roulette-live': { target: 'http://localhost:4000', ws: true },
    },
  },
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        // Vendor code changes rarely: separate chunks stay cached across app releases.
        manualChunks: {
          react: ['react', 'react-dom', 'react-dom/client', 'react-router'],
          apollo: ['@apollo/client', 'graphql', 'graphql-ws'],
          motion: ['motion'],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    css: false,
  },
});
