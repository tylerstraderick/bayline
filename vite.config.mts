import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  // Must match the server's BASE_PATH at build time: asset URLs and the router basename are baked in.
  const basePath = (env.BASE_PATH ?? '').replace(/\/+$/, '');
  const apiPort = env.PORT ?? '3000';

  return {
    root: 'client',
    base: `${basePath}/`,
    plugins: [react()],
    build: {
      outDir: '../dist/client',
      emptyOutDir: true,
    },
    server: {
      port: 5173,
      proxy: {
        [`${basePath}/api`]: { target: `http://localhost:${apiPort}`, changeOrigin: false },
      },
    },
  };
});
