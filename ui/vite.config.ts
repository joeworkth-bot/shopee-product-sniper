import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({ root: 'ui', plugins: [react()], server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy: { '/api': 'http://127.0.0.1:17644' } },
  preview: { host: '127.0.0.1' }, build: { outDir: 'dist', emptyOutDir: true } });
