import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * 开发时把 /rpc 与 /events 代理到本地 amicrew 服务。
 *
 * 注意 `headers.origin`：后端有同源保护，浏览器发来的
 * Origin 是 vite 的端口（5176），与后端 Host（127.0.0.1:5175）不一致会被 403。
 * 代理层把 Origin 改成目标 origin，等价于「同源直连」。
 */
const target = "http://127.0.0.1:5175";
const proxy = {
  target,
  changeOrigin: true,
  headers: { origin: target },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5176,
    // 显式绑 IPv4：vite 默认只 listen [::1]，而浏览器 / 探活 / 代理都用 127.0.0.1，
    // 不开这一行 http://127.0.0.1:5176 会连不上（只有 [::1] 能通）。
    host: "127.0.0.1",
    proxy: {
      "/rpc": proxy,
      "/events": proxy,
      "/health": proxy,
      "/upload": proxy,
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
