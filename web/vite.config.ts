import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [vue(), tailwindcss()],
  build: {
    // 把体积大且改动少的依赖拆成独立 chunk：主包更小、更容易命中缓存。
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vue-vendor', test: /node_modules[\\/](vue|@vue|pinia)[\\/]/, priority: 30 },
            { name: 'flow-vendor', test: /node_modules[\\/]@vue-flow[\\/]/, priority: 20 },
            { name: 'pdf-viewer', test: /node_modules[\\/]pdfjs-dist[\\/]/, priority: 25 },
            { name: 'vendor', test: /node_modules[\\/]/, priority: 10, minSize: 20000 },
          ],
        },
      },
    },
  },
  server: {
    // 开发期：/rpc 代理到 runtime（单进程托管时前端为同源，无需此配置）
    proxy: {
      '/artifact': { target: process.env.RUNTIME_URL ?? 'http://127.0.0.1:8123', changeOrigin: true },
      '/rpc': {
        target: process.env.RUNTIME_URL ?? 'http://127.0.0.1:8123',
        changeOrigin: true,
      },
    },
  },
})
