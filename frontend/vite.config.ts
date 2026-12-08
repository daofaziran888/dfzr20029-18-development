import { fileURLToPath, URL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

// 静态复核台位于 public/desk/。Vite 的 public 静态中间件不会把目录形式
// （/desk、/desk/）映射到 desk/index.html，这里补一个仅针对复核台入口的
// 中间件，保证测试/操作者无论用 /desk/、/desk 还是 /desk/index.html 都能
// 打开同一个键盘复核台。
function deskEntryPlugin(): Plugin {
  const deskIndex = fileURLToPath(new URL('./public/desk/index.html', import.meta.url))
  return {
    name: 'desk-entry',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        try {
          if (!req.url || req.method !== 'GET') return next()
          const parsed = new URL(req.url, 'http://127.0.0.1')
          // /desk（无尾斜杠）下相对资源 ./main.js 会解析到 /main.js，
          // 先 302 到带尾斜杠的目录入口并保留查询参数。
          if (parsed.pathname === '/desk') {
            res.statusCode = 302
            res.setHeader('Location', `/desk/${parsed.search}`)
            res.end()
            return
          }
          if (parsed.pathname !== '/desk/') return next()
          if (!existsSync(deskIndex)) return next()
          const html = await readFile(deskIndex, 'utf8')
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Cache-Control', 'no-cache')
          res.end(html)
        } catch (error) {
          next(error)
        }
      })
    },
  }
}

// 后端地址默认取本文件里写的端口，起服务时可以用 VITE_PROXY_TARGET 覆盖，
// 这样换端口调试或做启动探针时前端不用改代码。
const proxyTarget = process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:8000'

export default defineConfig({
  plugins: [vue(), deskEntryPlugin()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // 关掉自动打开页面：起服务时只打印地址，不拉起浏览器
    open: false,
    strictPort: false,
    proxy: {
      '/api': {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
})
