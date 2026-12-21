#!/usr/bin/env node
// bridge-watch.js —— 本地桥「自检 + 守护拉起」（node 版，替代旧 check_bridge.py）
// 用包内内置 node 运行，收件人无需安装 Python。
//
// 用法:
//   node bridge-watch.js          单次检测：健康则退出码 0，未启动则尝试拉起并复查
//   node bridge-watch.js --watch  守护模式：每 5 秒探测 health，桥掉就用内置 node 拉起（供开机自启调用）
//   node bridge-watch.js --quiet  静默（适合被 vbs/脚本调用，用退出码判断：0=健康 1=未启动 2=启动失败）
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HOST = '127.0.0.1';
const PORT = 9080;
const CHECK_INTERVAL = 5000;      // 守护模式每 5 秒
const STARTUP_WAIT_MS = 6000;     // 拉起后复查前等待
const STARTUP_RETRIES = 2;

const SCRIPT_DIR = __dirname;
const NODE_EXE = path.join(SCRIPT_DIR, 'node', 'node.exe');
const BRIDGE_JS = path.join(SCRIPT_DIR, 'dws-bridge.js');
const LOG_FILE = path.join(SCRIPT_DIR, 'dws-bridge-autostart.log');

function log(line) {
  try {
    const ts = new Date();
    const p = (x) => (x < 10 ? '0' : '') + x;
    const stamp = `${ts.getFullYear()}-${p(ts.getMonth() + 1)}-${p(ts.getDate())} ${p(ts.getHours())}:${p(ts.getMinutes())}:${p(ts.getSeconds())}`;
    fs.appendFileSync(LOG_FILE, `[${stamp}] ${line}\n`, 'utf8');
  } catch (e) { /* 日志丢失不影响主流程 */ }
}

function isHealthy(timeout = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: '/health', timeout }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { resolve(res.statusCode === 200 && /"ok":true/.test(body)); });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function startBridge() {
  if (!fs.existsSync(BRIDGE_JS)) return { ok: false, msg: '缺少 dws-bridge.js: ' + BRIDGE_JS };
  const node = fs.existsSync(NODE_EXE) ? NODE_EXE : process.execPath;
  try {
    const out = fs.openSync(LOG_FILE, 'a');
    const child = spawn(node, [BRIDGE_JS], { cwd: SCRIPT_DIR, stdio: ['ignore', out, out], detached: true, windowsHide: true });
    child.unref();
    fs.closeSync(out);
    log(`自动拉起: ${node} ${BRIDGE_JS}`);
    return { ok: true, msg: '已尝试启动进程' };
  } catch (e) {
    return { ok: false, msg: '启动进程失败: ' + (e.message || e) };
  }
}

function waitHealthy(waitMs = STARTUP_WAIT_MS, retries = STARTUP_RETRIES) {
  return new Promise(async (resolve) => {
    for (let i = 0; i < retries; i++) {
      for (let w = 0; w < waitMs / 1000; w++) {
        if (await isHealthy()) return resolve(true);
        await sleep(1000);
      }
      startBridge(); // 一轮没通再补一次
    }
    resolve(await isHealthy());
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureOnce(quiet) {
  if (await isHealthy()) { if (!quiet) console.log('[OK] 本地桥已在运行  http://' + HOST + ':' + PORT); return 0; }
  if (!quiet) console.log('[..] 本地桥未启动，尝试自动拉起 ...');
  startBridge();
  if (await waitHealthy()) { if (!quiet) console.log('[OK] 本地桥启动成功'); return 0; }
  return 2;
}

async function watchForever() {
  while (true) {
    if (!(await isHealthy())) {
      const r = startBridge();
      if (!r.ok) { console.log('[!!] ' + r.msg); log('自动拉起失败: ' + r.msg); }
      if (!(await waitHealthy())) { console.log('[!!] 自动拉起未成功'); }
    }
    await sleep(CHECK_INTERVAL);
  }
}

const args = process.argv.slice(2);
const watch = args.includes('--watch') || args.includes('--wait');
const quiet = args.includes('--quiet');
(async () => {
  if (watch) return watchForever();
  process.exitCode = await ensureOnce(quiet);
})();