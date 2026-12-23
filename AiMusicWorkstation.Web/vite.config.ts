import { defineConfig, loadEnv } from 'vite'
import { validateClientEnv } from './config/validateEnv.ts'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  validateClientEnv(loadEnv(mode, process.cwd(), 'VITE_'), process.env.AIMW_OFFLINE_TEST_BUILD === '1' || mode === 'test')
  return {
    plugins: [react()],
    build: {
      chunkSizeWarningLimit: 750,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes("node_modules")) return;
            if (id.includes("react")) return "react";
            return "vendor";
          },
        },
      },
    },
  }
})
