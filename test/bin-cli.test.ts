/**
 * bin/amicrew.mjs（npx 启动器）的子命令转发。
 *
 * 回归：以前 `npx amicrew auth import` 会被当成无参数启动服务 ——
 * 子命令要装好之后直接转给 dist/index.js，不拉起 supervisor。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.resolve(import.meta.dirname, "..", "bin", "amicrew.mjs");
const VERSION = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8")).version;

/** 造一个「已装好指定版本（缺省当前版本）」的伪 app 目录，返回临时首页。 */
function makeHome(version = VERSION): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-bin-"));
  const pkg = path.join(home, "app", "node_modules", "amicrew");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "amicrew", version }));
  fs.writeFileSync(path.join(pkg, "dist", "index.js"), `console.log("CLI", process.argv.slice(2).join(" "));`);
  fs.writeFileSync(path.join(pkg, "scripts", "supervisor.mjs"), `console.log("SUPERVISOR", process.argv.slice(2).join(" "));`);
  return home;
}

function run(home: string, args: string[]): string {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, AMICREW_HOME: home },
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  return r.stdout.trim();
}

test("子命令（auth / plugin / --help）转发给 dist/index.js，不拉起 supervisor", () => {
  const home = makeHome();
  try {
    assert.equal(run(home, ["auth", "import", "--from", "/tmp/pi"]), "CLI auth import --from /tmp/pi");
    assert.equal(run(home, ["plugin", "list"]), "CLI plugin list");
    assert.equal(run(home, ["--help"]), "CLI --help");
    assert.equal(run(home, ["help"]), "CLI help");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/**
 * 回归：已装版本比启动器新时不降级。
 * 场景：全局还停在 0.2.0，app 已被 0.2.1 装过 —— 跑一次旧启动器就把 app 退回 0.2.0。
 */
test("已装版本比启动器新：不降级，直接用已装的", () => {
  const home = makeHome("99.0.0");
  try {
    const out = run(home, ["--help"]);
    assert.match(out, /CLI --help/);
    assert.match(out, /不降级/);
    assert.match(out, /npm i -g amicrew@latest/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("无参数 / serve / --port 走 supervisor 启动", () => {
  const home = makeHome();
  try {
    assert.match(run(home, ["--port", "5199", "--no-open"]), /^SUPERVISOR --port 5199$/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
