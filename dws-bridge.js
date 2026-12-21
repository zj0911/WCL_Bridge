#!/usr/bin/env node
// 本地 DWS 读取桥：把 dws aitable * 命令包装成带 CORS 的 localhost HTTP JSON，供浏览器扩展读取。
// 用法：node dws-bridge.js  [--port 9080]  [--dws <path>]
// 仅绑定 127.0.0.1。默认 port 9080。
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

// 可移植定位 dws：跨平台。优先顺序：
//   1) --dws / DWS_BIN 显式指定
//   2) 脚本同目录（Windows: ./dws/dws.exe；Mac/Unix: ./dws/dws）
//   3) 系统 PATH 里的 dws（Mac 上 npm 全局装 dingtalk-workspace-cli 后 which dws 即有）
// 平台无关：Unix 下优先 which，Windows 下走 dws.exe。
function resolveDws() {
  if (process.env.DWS_BIN) return process.env.DWS_BIN;
  const unix = process.platform !== 'win32';
  const cands = [];
  if (unix) {
    cands.push(path.join(__dirname, 'dws', 'dws'));
    cands.push(path.join(__dirname, 'dws'));
  } else {
    cands.push(path.join(__dirname, 'dws', 'dws.exe'));
    cands.push(path.join(__dirname, 'dws.exe'));
  }
  for (const c of cands) { if (c && fs.existsSync(c)) return c; }
  // PATH 里找 dws（Mac 上 npm -g 装 dingtalk-workspace-cli 后 which dws 可命中）
  if (unix) {
    try {
      const { spawnSync } = require('child_process');
      const r = spawnSync('which', ['dws'], { encoding: 'utf8' });
      if (r.status === 0 && r.stdout) {
        const p = r.stdout.trim().split('\n')[0];
        if (p && fs.existsSync(p)) return p;
      }
    } catch (e) { /* 忽略 */ }
    return 'dws'; // 让 spawn 在 PATH 里找，找不到自然报错
  }
  return cands[cands.length - 1] || 'dws.exe';
}
const DEFAULTS = {
  port: 9080,
  dws: resolveDws(),
};

function parseArgs(argv) {
  const out = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--port') out.port = parseInt(val(), 10);
    else if (a === '--dws') out.dws = val();
  }
  return out;
}

// ---- 并发控制 + 超时（P1-1 / P1-2）----
// 所有 dws 调用走同一信号量：同时最多 CONCURRENT_MAX 个 dws 子进程，超出排队等待，
// 防止网卡后端；超时按命令类型分级，超时 kill 子进程并返回失败，避免请求永久悬挂。
const CONCURRENT_MAX = 4;                 // 同时最多 4 个 dws 子进程
const TIMEOUT_DEFAULT_MS = 20000;          // 常规命令（读页/字段/schema）20s
const TIMEOUT_LONG_MS = 120000;            // --all 大表全量拉取 120s
let _active = 0;                           // 当前在跑的 dws 子进程数
const _queue = [];                         // 等舱队列（先进先出）
// 根据命令参数判断该用什么超时：含 --all / --page-limit 0(全量拉取) 用长超时，其余短超时
function _dwsTimeout(args) {
  const s = (args || []).join('|');
  return (s.indexOf('--all') >= 0 || s.indexOf('--page-limit') >= 0) ? TIMEOUT_LONG_MS : TIMEOUT_DEFAULT_MS;
}
// 抢一个并发名额；没有就排队，等前面释放
function _acquireSlot() {
  return new Promise((resolve) => {
    if (_active < CONCURRENT_MAX) { _active++; resolve(); }
    else { _queue.push(resolve); }
  });
}
function _releaseSlot() {
  _active--;
  const next = _queue.shift();
  if (next) { _active++; next(); }
}

// 跑一条 dws 命令，返回解析后的 JSON（含命令成功与否）
// 加入并发排队的 spin：拿不到名额先等；拿到后 spawn，并设超时保护。
function runDws(dws, args) {
  return _acquireSlot().then(() => new Promise((resolve, reject) => {
    const timeoutMs = _dwsTimeout(args);
    const child = spawn(dws, args, { windowsHide: true });
    let out = '', err = '', settled = false;   // settled 一次性守卫：close/error/timeout 三者只触发一次
    const finish = (cb) => { if (settled) return; settled = true; clearTimeout(timer); _releaseSlot(); cb(); };
    const timer = setTimeout(() => {
      finish(() => {
        try { child.kill(); } catch (e) {}
        // 超时也按既有结构返回：code=-2 标记超时，json=null 使各调用方走“失败”分支
        resolve({ code: -2, out, err, json: null, timedOut: true });
      });
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => finish(() => reject(new Error('spawn dws 失败: ' + e.message))));
    child.on('close', (code) => {
      finish(() => {
        let json = null, parseErr = null;
        try { json = JSON.parse(out); } catch (e) { parseErr = e; }
        if (parseErr) {
          // dws 部分错误走 stderr，尝试解析 stderr
          try { json = JSON.parse(err); } catch (e2) { /* 保持 null */ }
        }
        resolve({ code, out, err, json });
      });
    });
  }));
}

function send(res, code, body, extra) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': '*',
    ...(extra || {}),
  });
  res.end(JSON.stringify(body));
}

// 零技术配置中心：GET / 返回 config.html（填名字 → 保存 → 预热，纯页面交互，不碰代码文件）
const CONFIG_HTML = path.join(__dirname, 'config.html');
function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}
function serveConfig(res) {
  fs.readFile(CONFIG_HTML, 'utf8', (err, html) => {
    if (err) return send(res, 500, { code: 5, message: '缺少 config.html：' + (err && err.message) });
    sendHtml(res, html);
  });
}

const OK = { code: 0, message: 'success' };

// 路由：{baseId, tableId, limit, cursor}
// dws 成功时也常带 `error:{}`（空对象）。仅当 error 里有实质内容才视为失败。
function isDwsErr(j) {
  if (!j) return false;
  const e = j.error;
  if (typeof e === 'string') return e.trim().length > 0;
  if (e && (e.message || e.code || e.msg)) return true;
  return false;
}
function handleAitable(res, cmdArgs) {
  runDws(OPTS.dws, [...cmdArgs, '--format', 'json']).then((r) => {
    if (r.json && isDwsErr(r.json)) return send(res, 200, { code: 1, message: (r.json.error && (r.json.error.message || r.json.error.msg)) || r.json.message || 'dws error', detail: r.json.error || r.json });
    if (r.code === 0 && r.json) return send(res, 200, r.json);
    return send(res, 500, { code: 2, message: 'dws 非零退出', exit: r.code, stderr: (r.err || '').slice(0, 600) });
  }).catch((e) => send(res, 500, { code: 3, message: e.message }));
}

function handleRecords(res, q) {
  const args = ['aitable', 'record', 'query', '--base-id', q.base, '--table-id', q.table, '--format', 'json'];
  if (q.limit && !q.all) { args.push('--limit', String(Math.min(parseInt(q.limit, 10) || 100, 100))); }
  if (q.all) args.push('--all');
  if (q.cursor) args.push('--cursor', q.cursor);
  // 视图筛选：透传 DWS --filters（JSON），只读命中行
  if (q.filters) args.push('--filters', q.filters);
  // 列裁剪：透传 --field-ids，服务端只返回指定字段（预留，默认不裁剪以全字段显示）
  if (q.fieldIds) args.push('--field-ids', q.fieldIds);
  if (q.pageLimit) args.push('--page-limit', String(parseInt(q.pageLimit, 10) || 50));
  handleAitable(res, args);
}

// 写路由：POST body = {base, table, records:[...]}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => {
      try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve(null); }
    });
  });
}
function handleRecordWrite(res, body, sub) {
  if (!body || !body.base || !body.table || !Array.isArray(body.records)) {
    return send(res, 400, { code: 4, message: '写路由需要 {base, table, records[]}' });
  }
  const args = ['aitable', 'record', sub, '--base-id', body.base, '--table-id', body.table, '--records', JSON.stringify(body.records)];
  handleAitable(res, args);
}

const OPTS = parseArgs(process.argv.slice(2));

// ---------- 本地缓存（群注册表 lmNe094 的 群名→IsSyncSF 映射，落盘，每日定时拉齐） ----------
// 会话表数据仍由插件远程逐页拉取；仅 IsSyncSF(filterUp 读不到) 改从本缓存匹配。
const { createIsyncCache, todayStamp } = require(path.join(__dirname, 'bridge-cache.js'));
const CACHE_FILE = path.join(__dirname, 'bridge-cache', 'isync-map.json');
const GROUP_BASE = 'PwkYGxZV3ZkOOQXKu9vnDP62WAgozOKL';
const ISYNC = createIsyncCache({
  runDws: (args) => runDws(OPTS.dws, args),
  base: GROUP_BASE,
  groupTable: 'lmNe094',
  groupNameFid: 'U7vPQr9',       // 群表 群名
  groupIsyncFid: 'T5xehUE',      // 群表 IsSyncSF(singleSelect)
  groupSyncFid: 'lxmFfk4',       // 群表 StartSyncDate(date)，供「结束日是否不早于StartSyncDate」本地比较
  file: CACHE_FILE,
  ttlMs: 24 * 3600 * 1000,       // 24h：白天读凌晨缓存，每天 03:00 定时拉齐已保证最新
});
// 个人会话缓存 + 写队列（个人会话 QHaxUHT 归属某人，详情页秒查；写队列表层减压 60 人并发直写）
const personalCache = require(path.join(__dirname, 'personal-cache.js')).createPersonalCache({
  runDws: (args) => runDws(OPTS.dws, args),
  base: GROUP_BASE,
  table: 'QHaxUHT',
  writeDir: path.join(__dirname, 'bridge-cache'),
});
const writeQueue = require(path.join(__dirname, 'write-queue.js')).createWriteQueue({
  runDws: (args) => runDws(OPTS.dws, args),
  file: path.join(__dirname, 'bridge-cache', 'write-queue.json'),
  dir: path.join(__dirname, 'bridge-cache'),
});
// ---------- 写队列「运行日志」：记录每次自动/手动的写回尝试，供 0 技术用户界面查看 ----------
const RUNLOG_FILE = path.join(__dirname, 'bridge-cache', 'write-queue-runs.log');
const RUNLOG_MAX = 200;   // 保留最近 200 条
function runLogAppend(entry) {
  try {
    const arr = (fs.existsSync(RUNLOG_FILE) ? JSON.parse(fs.readFileSync(RUNLOG_FILE, 'utf8')) : []);
    if (!Array.isArray(arr)) arr.length = 0;
    arr.push(entry);
    while (arr.length > RUNLOG_MAX) arr.shift();
    fs.writeFileSync(RUNLOG_FILE, JSON.stringify(arr), 'utf8');
  } catch (e) { /* 日志丢失不影响主流程 */ }
}
function runLogList(n) {
  try {
    if (!fs.existsSync(RUNLOG_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(RUNLOG_FILE, 'utf8'));
    return (Array.isArray(arr) ? arr : []).slice(-(n || 100));
  } catch (e) { return []; }
}
// ---------- 个人预热「运行日志」：记录每次自动/补拉/手动预热，供界面查看预热有没有真的跑、什么时候跑、拉了多少条 ----------
const PREWARM_FILE = path.join(__dirname, 'bridge-cache', 'prewarm-runs.log');
const PREWARM_MAX = 200;   // 保留最近 200 条
function prewarmAppend(entry) {
  try {
    const arr = (fs.existsSync(PREWARM_FILE) ? JSON.parse(fs.readFileSync(PREWARM_FILE, 'utf8')) : []);
    if (!Array.isArray(arr)) arr.length = 0;
    arr.push(entry);
    while (arr.length > PREWARM_MAX) arr.shift();
    fs.writeFileSync(PREWARM_FILE, JSON.stringify(arr), 'utf8');
  } catch (e) { /* 预热日志丢失不影响主流程 */ }
}
function prewarmList(n) {
  try {
    if (!fs.existsSync(PREWARM_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(PREWARM_FILE, 'utf8'));
    return (Array.isArray(arr) ? arr : []).slice(-(n || 100));
  } catch (e) { return []; }
}
// source: auto=定时 | catchup=启动补拉 | manual=手动
function recordPrewarm(source, ok, rows, err) {
  prewarmAppend({ at: Date.now(), source: source || 'auto', ok: !!ok, rows: rows || 0, err: err ? String(err).slice(0, 200) : '' });
}
function recordWriteRun(source, r, c) {
  const e = {
    at: Date.now(),
    source: source || 'auto',        // auto=定时 | manual=手动
    written: r ? r.written : 0,
    ok: r ? r.ok : 0,
    failed: r ? r.failedMax : 0,
    removed: c ? c.removed : 0,
    remaining: r && r.pendingLeft != null ? r.pendingLeft : (c ? c.remaining : 0)
  };
  runLogAppend(e);
  return e;
}
// ---------- 自动任务执行状态（供监控界面展示"下次几点跑 / 当前是否在跑 / 上次结果"） ----------
// 时间错位 / 分批：预热与回写节奏都读取 schedule-config.json，可在综合工作台「时间配置」页改、改完即生效。
const scheduleCfg = require(path.join(__dirname, 'schedule-config.js')).createScheduleConfig({
  file: path.join(__dirname, 'bridge-cache', 'schedule-config.json'),
});
const JOBS = {
  wq: { running: false, nextRunAt: 0, lastStartedAt: 0, lastDoneAt: 0,
        lastOk: 0, lastFailed: 0, lastRemoved: 0, lastRemaining: 0, lastError: null }
};
function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function cm_cacheFreshToday() {
  try {
    if (!require('fs').existsSync(CACHE_FILE)) return false;
    const ds = JSON.parse(require('fs').readFileSync(CACHE_FILE, 'utf8'));
    if (!ds || ds.stamp !== todayStamp() || !ds.map) return false;
    return true;
  } catch (e) { return false; }
}
// 启动：今天已拉齐则跳过；否则后台拉一次（首次/跨天兜底）
if (cm_cacheFreshToday()) console.log('[bridge-cache] 今日群映射缓存已就绪，跳过拉齐');
else ISYNC.warm().catch((e) => console.error('[bridge-cache] 启动拉齐失败:', e && e.message));
// 每天 03:00 定时拉齐（本地时间）。桥常驻时有效；IsSyncSF 人工维护，人不在班时不变。
function cm_scheduleDaily() {
  const ms = (() => {
    const n = new Date(), t = new Date(n);
    t.setHours(3, 0, 0, 0);
    if (t <= n) t.setDate(t.getDate() + 1);   // 已过今晨 → 明天再拉
    return t - n;
  })();
  setTimeout(() => { ISYNC.warm().finally(cm_scheduleDaily); }, ms);
  console.log('[bridge-cache] 已排定每日 03:00 后台拉齐群映射（IsSyncSF 每天更新到最新）');
}
cm_scheduleDaily();

// ---------- 个人缓存 + 写队列 定时 ----------
// 启动补拉（查询“过期才补”）：若已配名字且今天还没来得及拉（如到点电脑没开机），桥起来时自动补一次。
// 关键：只在「已过今日哈希调度点」后才补；未到点不提前拉，避免 03:00/开机就抢跑撞后端（旧逻辑会提前拉）。
function pc_startupCatchUp() {
  const name = personalCache.getName();
  if (!name) return;
  if (personalCache.isFreshToday(name)) {
    console.log('[personal-cache] ' + name + ' 今天已预热，跳过启动补拉');
    return;
  }
  // 过期判据：getPrewarmRun 返回“下次运行”——今天的槽还没到→今天；已过→明天。故“下次已排到明天”＝今日槽已过＝需要回补。
  const nextRun = scheduleCfg.getPrewarmRun(name, personalCache.nameStaggerMinute, personalCache.nameStaggerOffset);
  const overdue = !nextRun || nextRun.getDate() !== new Date().getDate();
  if (!overdue) {
    console.log('[personal-cache] ' + name + ' 尚未到今日预热点，跳过启动补拉');
    return;
  }
  personalCache.pull(name, true).then(function (d) {
    recordPrewarm('catchup', true, d && d.rows ? d.rows : 0);
    console.log('[personal-cache] 启动补拉 ' + name + ' 完成（回补今天错过的自动预热）');
  }).catch((e) => { recordPrewarm('catchup', false, 0, e && e.message); console.error('[personal-cache] 启动补拉 ' + name + ' 失败:', e && e.message); });
}
pc_startupCatchUp();
// 每日个人缓存拉齐(预热)：时间窗/散开与否读 schedule-config；
// 默认 spread=false → 所有人都落在 startHour(默认3) 这个小时、按名字错到分钟 0-59；
// spread=true（业务讨论后可开）→ 在 startHour..endHour(默认3~10)整个窗内按名字散开铺满 60 人。
// 无名字则跳过（等待首次配置）。
// 预热定时器句柄保存到 _pcTimer，供改配置后 pc_reschedule() 取消旧班并按新梯队即时重排，确保「实际执行时刻 == 配置显示时刻」无歧义。
let _pcTimer = null;
function pc_scheduleDaily() {
  if (_pcTimer) { clearTimeout(_pcTimer); _pcTimer = null; }
  const name = personalCache.getName();
  if (name) {
    const runAt = scheduleCfg.getPrewarmRun(name, personalCache.nameStaggerMinute, personalCache.nameStaggerOffset);
    const ms = runAt.getTime() - Date.now();
    _pcTimer = setTimeout(() => {
      _pcTimer = null;
      personalCache.pull(name, true)
        .then(function (d) { recordPrewarm('auto', true, d && d.rows ? d.rows : 0); })
        .catch(function (e) { recordPrewarm('auto', false, 0, e && e.message); })
        .finally(pc_scheduleDaily);
    }, ms);
    console.log('[personal-cache] 已排定预热 ' + fmtTime(runAt.getTime()) + ' 拉齐 ' + name + ' 的个人缓存');
  } else {
    _pcTimer = setTimeout(pc_scheduleDaily, 5 * 60 * 1000);   // 无名字 → 5 分钟后再查一次配置
  }
}
function pc_reschedule() { pc_scheduleDaily(); }
pc_scheduleDaily();
// 每 3 小时扫一次写队列：写回 pending/failed，成功后 7 天清理；串行批量
// 记录到 JOBS.wq，供 /write/jobs 与监控界面展示"下次几点跑 + 当前是否在跑 + 上次结果"
function wq_schedule() {
  const startAt = Date.now();
  JOBS.wq.running = true;
  JOBS.wq.lastStartedAt = startAt;
  JOBS.wq.nextRunAt = 0;   // 正在执行中，下次时间待本轮结束后重排
  writeQueue.processPending(scheduleCfg.get().writeback.batchSize).then(function (r) {
    const c = writeQueue.cleanup(7);
    recordWriteRun('auto', r, c);
    JOBS.wq.running = false;
    JOBS.wq.lastDoneAt = Date.now();
    JOBS.wq.lastOk = r.ok;
    JOBS.wq.lastFailed = r.failedMax;
    JOBS.wq.lastRemoved = c.removed;
    JOBS.wq.lastRemaining = r.pendingLeft != null ? r.pendingLeft : c.remaining;
    JOBS.wq.lastError = null;
    arrmOnInterval();
    if (console) console.log('[write-queue] 本轮写回 ok=' + r.ok + ' failed=' + r.failedMax + ' · 7天清理 removed=' + c.removed + ' 剩余待处理=' + (r.pendingLeft != null ? r.pendingLeft : c.remaining));
  }).catch((e) => {
    JOBS.wq.running = false;
    JOBS.wq.lastDoneAt = Date.now();
    JOBS.wq.lastError = (e && e.message) || String(e);
    runLogAppend({ at: Date.now(), source: 'auto', error: JOBS.wq.lastError });
    arrmOnInterval();
    console.error('[write-queue] 写队列处理失败:', e && e.message);
  });
}
// 重排下一轮：按「相位(phaseHour) + 间隔(intervalHours)」找下一个整点相位时刻再跑。
// 例：phaseHour=0 → 0/3/6/9…; phaseHour=1 → 1/4/7/10…（不同人配不同相位即批量错峰）。
// 把"下次时间"写进 JOBS.wq.nextRunAt 供界面显示。
// 回写定时器句柄保存到 _wqTimer，供改配置后 wq_reschedule() 取消旧班并按新相位即时重排，确保「实际写回时刻 == 配置显示时刻」无歧义。
let _wqTimer = null;
function arrmOnInterval() {
  const next = scheduleCfg.getNextWriteRun();
  const wait = Math.max(1000, next.getTime() - Date.now());
  JOBS.wq.nextRunAt = next.getTime();
  if (_wqTimer) { clearTimeout(_wqTimer); _wqTimer = null; }
  _wqTimer = setTimeout(wq_schedule, wait);
}
function wq_reschedule() { arrmOnInterval(); }
wq_schedule();   // 启动立即跑一轮，之后每次按相位网格续排
console.log('[write-queue] 自动写回已启用按相位错峰（默认 每3小时 / 相位0 → 0,3,6,9…）+ 7 天清理');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const q = URLToObj(url);
  if (req.method === 'OPTIONS') return send(res, 204, '');
  const path = url.pathname;
  // 写路由：POST + JSON body
  if (req.method === 'POST') {
    if (path === '/record/create' || path === '/record/update') {
      return readBody(req).then((body) => handleRecordWrite(res, body, path === '/record/create' ? 'create' : 'update'));
    }
    if (path === '/personal/config') {
      return readBody(req).then((body) => {
        const name = personalCache.setName((body && body.name) || personalCache.getName());
        send(res, 200, { code: 0, name, runMinute: personalCache.getRunMinute() });
      });
    }
    if (path === '/write/enqueue') {
      return readBody(req).then((body) => {
        if (!body || !body.base || !body.table || !body.recordId) {
          return send(res, 400, { code: 4, message: '写队列入队需要 {base,table,recordId,cells}' });
        }
        const id = writeQueue.enqueue({
          base: body.base, table: body.table, recordId: body.recordId,
          cells: body.cells || {}, amName: body.amName || personalCache.getName(),
          status: body.status || 'pending'   // 同步状态：synced(直写成功留痕) / failed(直写失败待重试) / pending
        });
        send(res, 200, { code: 0, id, message: '已入队待写回' });
      });
    }
    if (path === '/personal/cache/apply') {
      // 详情页直写 AI 表格成功后，把最新 cells 合并进本地个人缓存对应记录并落盘，
      // 保证「本地缓存优先」的详情页刷新后能看到刚写入值（审阅次数/已审阅等）。找不到记录不算错。
      return readBody(req).then((body) => {
        const name = (body && body.name) || personalCache.getName();
        const recordId = body && body.recordId;
        const cells = body && body.cells;
        if (!name || !recordId || !cells) return send(res, 200, { code: 0, note: '缺参，跳过缓存同步', applied: false });
        const applied = personalCache.applyDirty(name, recordId, cells);
        send(res, 200, { code: 0, applied, message: applied ? '已同步本地缓存' : '缓存中未匹配到该记录' });
      });
    }
    if (path === '/schedule/config') {
      // 保存时间错位/分批配置：body 可为 {prewarm:{...}, writeback:{...}}（缺省保持原值）；保存即生效（下次自动任务读取）
      return readBody(req).then((body) => {
        const merged = scheduleCfg.set(body || {});
        // 保存即按新配置即时重排预热/回写定时器，取消旧班，保证「实际执行时刻 == 配置显示时刻」无歧义
        pc_reschedule();
        wq_reschedule();
        // 附带梯队定义与固定批次上限，供工作台渲染「选梯队」界面
        send(res, 200, { code: 0, ok: true, config: merged,
          prewarmTiers: scheduleCfg.PREWARM_TIERS, writebackTiers: scheduleCfg.WRITEBACK_TIERS,
          maxWriteBatch: scheduleCfg.MAX_WRITE_BATCH_PER_ROUND });
      });
    }
    if (path === '/write/process') {
      // 兜底：手动触发一次写队列处理（写回 pending/failed，串行批量 20 条）
      // force=true：手动"立即尝试"无视失败冷却，立刻重试所有 pending/failed
      return writeQueue.processPending(20, true).then(function (r) {
        const c = writeQueue.cleanup(7);
        const e = recordWriteRun('manual', r, c);
        return send(res, 200, { code: 0, ok: true, written: r.written, okCount: r.ok, failedMax: r.failedMax,
          remaining: r.pendingLeft, removed: c.removed, source: 'manual', at: e.at });
      }).catch((e) => {
        runLogAppend({ at: Date.now(), source: 'manual', error: (e && e.message) || String(e) });
        return send(res, 500, { code: 1, message: e && e.message });
      });
    }
    return send(res, 404, { code: 404, message: 'not found', path, method: 'POST' });
  }

  if (path === '/' || path === '/config') {
    return serveConfig(res);
  } else if (path === '/health') {
    runDws(OPTS.dws, ['--version']).then((r) => send(res, 200, { ok: true, dws: (r.out || '').trim(), code: r.code }))
      .catch((e) => send(res, 200, { ok: false, error: e.message }));
  } else if (path === '/base') {
    if (!q.base) return send(res, 400, { code: 4, message: '缺 base' });
    handleAitable(res, ['aitable', 'base', 'get', '--base-id', q.base]);
  } else if (path === '/fields') {
    if (!q.base || !q.table) return send(res, 400, { code: 4, message: '缺 base/table' });
    handleAitable(res, ['aitable', 'field', 'list', '--base-id', q.base, '--table-id', q.table]);
  } else if (path === '/records') {
    if (!q.base || !q.table) return send(res, 400, { code: 4, message: '缺 base/table' });
    handleRecords(res, q);
  } else if (path === '/cache/isync') {
    // 群注册表映射：{map:{群名:IsSyncSF}, mapStartSync:{群名:StartSyncDate}}，插件查会话时本地匹配
    const d = ISYNC.get();
    send(res, 200, { code: 0, refreshedAt: d.refreshedAt, stamp: d.stamp, stale: d.stale, groups: d.rows, map: d.map, mapStartSync: d.mapStartSync });
  } else if (path === '/cache/refresh') {
    // 手动触发全量刷新（供插件/日常维护强制重拉群映射）
    ISYNC.warm().then((ds) => send(res, 200, { code: 0, groups: ds ? ds.rows : 0, refreshedAt: ds ? ds.refreshedAt : 0 }))
      .catch((e) => send(res, 500, { code: 1, message: e && e.message }));
  } else if (path === '/view') {
    // 视图筛选：dws aitable view get filter 直接返回 DWS 操作符格式（eq/exist/exclusive/not_before…）
    if (!q.base || !q.table || !q.viewId) return send(res, 400, { code: 4, message: '缺 base/table/viewId' });
    handleAitable(res, ['aitable', 'view', 'get', 'filter', '--base-id', q.base, '--table-id', q.table, '--view-ids', q.viewId]);
  } else if (path === '/personal/config') {
    // 个人配置：GET 读 {name, runMinute}
    send(res, 200, { code: 0, name: personalCache.getName(), runMinute: personalCache.getRunMinute() });
  } else if (path === '/schedule/config') {
    // 读 时间错位/分批 配置 + 推算的下次预热/回写时刻
    const cfg = scheduleCfg.get();
    const name = personalCache.getName();
    const pw = scheduleCfg.getPrewarmRun(name || 'anon', personalCache.nameStaggerMinute, personalCache.nameStaggerOffset);
    const wb = scheduleCfg.getNextWriteRun();
    send(res, 200, {
      code: 0, config: cfg,
      nextPrewarmAt: pw.getTime(), nextPrewarmText: fmtTime(pw.getTime()),
      nextWriteRunAt: wb.getTime(), nextWriteRunText: fmtTime(wb.getTime()),
      prewarmTiers: scheduleCfg.PREWARM_TIERS, writebackTiers: scheduleCfg.WRITEBACK_TIERS,
      maxWriteBatch: scheduleCfg.MAX_WRITE_BATCH_PER_ROUND, batchSize: cfg.writeback.batchSize,
    });
  } else if (path === '/personal/cache') {
    // 读个人缓存：{name}，未读到返回空records；返回 {data}（含 records, stamp, stampedAt, rows）
    const name = q.name || personalCache.getName();
    if (!name) return send(res, 200, { code: 0, name: '', records: [], empty: true, reason: '未配置名字' });
    personalCache.load(name, false).then(function (r) {
      if (r.data) {
        const recs = r.data.records || [];
        // 不整包泄漏大字段，控制返回体积：只回 11 个稳定字段
        send(res, 200, { code: 0, name, records: recs, stamp: r.data.stamp, stampedAt: r.data.stampedAt, rows: recs.length, stale: r.stale });
      } else {
        send(res, 200, { code: 0, name, records: [], stamp: '', stampedAt: 0, rows: 0, stale: true, reason: '缓存未就绪' });
      }
    }).catch((e) => send(res, 500, { code: 1, message: e && e.message }));
  } else if (path === '/personal/refresh') {
    // 手动强制刷新个人缓存
    const name = q.name || personalCache.getName();
    if (!name) return send(res, 200, { code: 0, name: '', ok: false, reason: '未配置名字' });
    personalCache.pull(name, true).then(function (d) {
      recordPrewarm('manual', true, d && d.rows ? d.rows : 0);
      send(res, 200, { code: 0, name, ok: true, rows: (d && d.records ? d.records.length : 0) });
    }).catch((e) => { recordPrewarm('manual', false, 0, e && e.message); send(res, 500, { code: 1, message: e && e.message }); });
  } else if (path === '/write/status') {
    // 查询写队列状态（含时间窗 + 分页）：
    //   days     = 状态卡计数覆盖的最近 N 天（默认 30）
    //   listDays = 明细 rows 展示的最近 N 天（默认 7）
    //   page / pageSize = 明细分页（默认第1页 / 每页20条）
    const DAYMS = 86400000;
    const days = parseInt(q.days, 10) || 30;
    const listDays = parseInt(q.listDays, 10) || 7;
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const pageSize = Math.max(1, parseInt(q.pageSize, 10) || 20);
    const all = writeQueue.list();
    const st = q.status ? String(q.status) : '';
    const items = st ? all.filter(function (x) { return x.status === st; }) : all;
    const now = Date.now();
    const tsOf = function (x) { return x.updatedTs || x.createdTs || 0; };
    // 状态卡计数：近 days 天内的记录
    const counts = { pending: 0, syncing: 0, failed: 0, synced: 0, total: 0 };
    const within = items.filter(function (x) { return now - tsOf(x) <= days * DAYMS; });
    within.forEach(function (x) { if (counts[x.status] != null) counts[x.status]++; });
    counts.total = within.length;
    // 明细 rows：近 listDays 天内 + 分页
    const listItems = items.filter(function (x) { return now - tsOf(x) <= listDays * DAYMS; });
    const total = listItems.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const curPage = Math.min(page, totalPages);
    const sliceItems = listItems.slice((curPage - 1) * pageSize, curPage * pageSize);
    const rows = sliceItems.map(function (x) {
      const cells = x.cells || {};
      const wclNo = cells['QalVtMT'] || cells['WCL编号'] || (String(x.recordId || '').split('/').pop());
      return {
        id: x.id, recordId: x.recordId, wcl: wclNo,
        status: x.status, attempts: x.attempts || 0, lastErr: x.lastErr || '',
        updatedTs: tsOf(x)
      };
    });
    send(res, 200, {
      code: 0,
      counts: counts,               // 状态卡（近 days 天）
      days: days, listDays: listDays,
      total: total, totalPages: totalPages, page: curPage, pageSize: pageSize,
      rows: rows
    });
  } else if (path === '/write/log') {
    // 写队列「自动运行日志」：近 days 天(默认7) + 分页(默认每页20条)
    const DAYMS = 86400000;
    const days = parseInt(q.days, 10) || 7;
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const pageSize = Math.max(1, parseInt(q.pageSize, 10) || 20);
    const now = Date.now();
    // 全局按时间`at`降序（最新在前），保证翻页是从全局最新 → 往更旧连续，而非每页内部倒序。
    const allRuns = (runLogList(1000) || [])
      .filter(function (r) { return now - (r.at || 0) <= days * DAYMS; })
      .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    const total = allRuns.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const curPage = Math.min(page, totalPages);
    const runs = allRuns.slice((curPage - 1) * pageSize, curPage * pageSize);
    send(res, 200, { code: 0, days: days, total: total, totalPages: totalPages, page: curPage, pageSize: pageSize, runs: runs });
  } else if (path === '/prewarm/log') {
    // 个人预热「运行日志」：近 days 天(默认7) + 分页(默认每页20条)，全局按时间降序(最新在前)
    const DAYMS2 = 86400000;
    const days2 = parseInt(q.days, 10) || 7;
    const page2 = Math.max(1, parseInt(q.page, 10) || 1);
    const pageSize2 = Math.max(1, parseInt(q.pageSize, 10) || 20);
    const now2 = Date.now();
    const allPre = (prewarmList(1000) || [])
      .filter(function (r) { return now2 - (r.at || 0) <= days2 * DAYMS2; })
      .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    const total2 = allPre.length;
    const totalPages2 = Math.max(1, Math.ceil(total2 / pageSize2));
    const curPage2 = Math.min(page2, totalPages2);
    const runs2 = allPre.slice((curPage2 - 1) * pageSize2, curPage2 * pageSize2);
    send(res, 200, { code: 0, days: days2, total: total2, totalPages: totalPages2, page: curPage2, pageSize: pageSize2, runs: runs2 });
  } else if (path === '/write/jobs') {
    // 自动任务执行状态：下次执行时间 / 当前是否在跑 / 上次执行结果
    const j = JOBS.wq;
    send(res, 200, {
      code: 0, now: Date.now(), intervalMs: (scheduleCfg.get().writeback.intervalHours || 3) * 3600 * 1000, fmtNow: fmtTime(Date.now()),
      wq: {
        running: j.running,
        nextRunAt: j.nextRunAt, nextRun: fmtTime(j.nextRunAt),
        lastStartedAt: j.lastStartedAt, lastStarted: fmtTime(j.lastStartedAt),
        lastDoneAt: j.lastDoneAt, lastDone: fmtTime(j.lastDoneAt),
        lastOk: j.lastOk, lastFailed: j.lastFailed, lastRemoved: j.lastRemoved,
        lastRemaining: j.lastRemaining, lastError: j.lastError
      }
    });
  } else if (path === '/wq' || path === '/write/monitor') {
    // 0 技术用户「写队列监控」可读界面（网页版）
    return fs.readFile(__dirname + '\\write-queue-monitor.html', 'utf8', (err, html) => {
      if (err) return send(res, 500, { code: 5, message: '缺少 write-queue-monitor.html：' + (err && err.message) });
      sendHtml(res, html);
    });
  } else {
    send(res, 404, { code: 404, message: 'not found', path });
  }
});

function URLToObj(url) {
  const o = {};
  url.searchParams.forEach((v, k) => (o[k] = v));
  return o;
}

server.listen(OPTS.port, '127.0.0.1', () => {
  console.log('dws-bridge 监听 http://127.0.0.1:%d  dws=%s', OPTS.port, OPTS.dws);
});
server.on('error', (e) => {
  console.error('dws-bridge 启动失败:', e.message);
  process.exit(1);
});