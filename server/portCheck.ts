/**
 * 启动前的端口探测。
 *
 * 为什么要有它：`serve()` 的初始化很长（渠道、定时任务、分身清扫、写实例锁…），
 * 而 `server.listen()` 排在最后。端口被占用时前面已经动过状态 —— 比如
 * 正在跑的分身被扫成 failed、instance.lock 被改写成这个活不过一秒的进程的 pid，
 * 退出码 1 还会让 supervisor 记账重试 / 触发自愈回滚。
 *
 * 所以在**任何初始化之前**先试听一次：被占就一句话说清并正常退出（exit 0），
 * 什么都别碰。
 */
import net from "node:net";

/**
 * 试听 `host:port`。
 *
 * @returns 端口可用返回 null；不可用返回错误（多为 EADDRINUSE / EACCES）。
 */
export function probePort(host: string, port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (err: NodeJS.ErrnoException | null) => {
      if (settled) return;
      settled = true;
      resolve(err);
    };
    server.once("error", (err) => done(err as NodeJS.ErrnoException));
    server.once("listening", () => {
      server.close(() => done(null));
    });
    try {
      server.listen(port, host);
    } catch (err) {
      done(err as NodeJS.ErrnoException);
    }
  });
}
