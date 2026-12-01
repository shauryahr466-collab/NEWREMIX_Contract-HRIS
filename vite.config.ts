import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-router-dom',
        'lucide-react',
        'sonner',
        'clsx',
        'tailwind-merge',
        'date-fns',
        'nepali-date-converter',
      ],
    },
    build: {
      chunkSizeWarningLimit: 1000,
    },
    server: {
      // HMR is disabled in AI Studio / local production-like hosting via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering and CPU lag.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU/disk I/O.
      watch:
        process.env.DISABLE_HMR === 'true'
          ? null
          : {
              ignored: [
                '**/Database.db*',
                '**/Backups/**',
                '**/Logs/**',
                '**/Documents/**',
                '**/local_hris_data/**',
              ],
            },
    },
  };
});
