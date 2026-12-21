// write-queue.js —— 桥端本地「写队列」(outbox)。
//
// 背景：60 人并发直写 AI 表格，后端承载不住。面板"保存回写"不再直接怼 AI 表格，
// 而是先进本地写队列，由桥在低峰期错峰写回、失败重试、成功 7 天后清理。
//
// 队列项结构（整体存"该记录改后的最新值"，重试即整行覆盖，幂等不重复累加）：
//   { id, base, table, recordId, cells, amName, status, attempts, lastErr, createdTs, updatedTs }
// status: 'pending' → 'syncing' → 'synced'(成功) | 'failed'(失败保留待重试)
//
// 用法：
//   const { createWriteQueue } = require('./write-queue.js');
//   const wq = createWriteQueue({ runDws, file, dir });
//   wq.enqueue(cfg);          // 面板把改动塞进队列
//   await wq.processPending();  // 桥定时调用：写回 pending/failed，成功置 synced
//   wq.cleanup(7);              // 清理 synced 且超过 N 天的项
'use strict';
const fs = require('fs');
const path = require('path');

const DAY = 24 * 3600 * 1000;
const RETRY_DELAY = 3 * 3600 * 1000;   // 默认重试间隔 3 小时
const MAX_ATTEMPTS = 12;               // 单条最多尝试次数，超出标记人工关注(failed 常驻)

function todayStamp() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function createWriteQueue(opts) {
  const runDws = opts.runDws;          // runDws(args:[]) -> Promise<{code,out,err,json}>
  const file = opts.file;
  const dir = opts.dir || (file ? path.dirname(file) : '');
  const retryDelay = opts.retryDelayMs != null ? opts.retryDelayMs : RETRY_DELAY;

  function load() {
    if (!file) return [];
    try { const arr = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(arr) ? arr : []; } catch (e) { return []; }
  }
  function save(arr) {
    if (!file) return;
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(arr), 'utf8');
  }
  function write(rec) {
    const args = ['aitable', 'record', 'update', '--base-id', rec.base, '--table-id', rec.table,
      '--records', JSON.stringify([{ recordId: rec.recordId, cells: rec.cells }])];
    return runDws(args).then(function (r) {
      if (r.code !== 0 || !r.json) throw new Error('写队列更新失败 exit=' + r.code + ' ' + (r.err || r.out || '').slice(0, 300));
      const e = r.json.error;
      if (e && ((typeof e === 'string' && e.trim()) || (e && (e.message || e.code || e.msg)))) {
        throw new Error((e.message || e.msg || e) + '');
      }
      return r.json;
    });
  }

  // 入队：若同一 recordId 已有未完成项，则合并更新其 cells(整行最新值)，避免重复堆积
  // cfg.status 可选：'synced'(直写成功·记录状态) / 'failed'(直写失败·待定时重试) / 缺省 pending。
  //   - pending: 待写（本轮即可被 processPending 处理）
  //   - failed: 直写已失败，等 retryDelay 后由桥定时重试
  //   - synced: 已成功写入 AI 表格，仅作为同步状态留痕，processPending 会跳过
  function enqueue(cfg) {
    const arr = load();
    const recId = cfg.recordId;
    const ext = cfg.status === 'synced' ? 'synced' : (cfg.status === 'failed' ? 'failed' : 'pending');
    const idx = arr.findIndex(function (x) {
      return x.base === cfg.base && x.table === cfg.table && x.recordId === recId &&
        (x.status === 'pending' || x.status === 'failed' || x.status === 'syncing');
    });
    const now = Date.now();
    if (idx >= 0) {
      arr[idx].cells = Object.assign({}, arr[idx].cells, cfg.cells);  // 最新值覆盖
      arr[idx].amName = cfg.amName || arr[idx].amName;
      arr[idx].status = ext;          // 按本次意图记录状态（成功→synced/失败→failed/待写→pending）
      arr[idx].attempts = 0;
      if (ext === 'synced') { arr[idx].lastErr = null; }
      arr[idx].updatedTs = now;
      save(arr);
      return arr[idx].id;
    }
    const item = {
      id: (cfg.id) || ('q' + now + '_' + Math.random().toString(36).slice(2, 8)),
      base: cfg.base, table: cfg.table, recordId: recId,
      cells: cfg.cells || {}, amName: cfg.amName || '',
      status: ext, attempts: 0, lastErr: null,
      createdTs: now, updatedTs: now
    };
    arr.push(item);
    save(arr);
    return item.id;
  }

  // 扫队列，写回 eligible(pending/failed 且到重试时间)的项；一次最多 perBatch 条，避免突发
  // force=true 时忽略失败冷却（供"手动立即尝试"使用，立刻重试所有 pending/failed）
  // 返回 { written, ok, failedMax, pendingLeft }
  function processPending(perBatch, force) {
    const arr = load();
    const now = Date.now();
    const batch = arr.filter(function (x) {
      if (x.status !== 'pending' && x.status !== 'failed') return false;
      if (!force && x.status === 'failed' && now - (x.updatedTs || x.createdTs || 0) < retryDelay) return false;
      if (x.attempts >= MAX_ATTEMPTS) return false;
      return true;
    }).slice(0, perBatch || 20);
    const res = { written: 0, ok: 0, failedMax: 0, errors: [], pendingLeft: 0 };
    const done = [];

    // 串行写(避免并发打后端)
    function chain(i) {
      if (i >= batch.length) return Promise.resolve();
      const rec = batch[i];
      const idxInArr = arr.indexOf(rec);
      arr[idxInArr].status = 'syncing';
      arr[idxInArr].updatedTs = now;
      return write(rec).then(function () {
        arr[idxInArr].status = 'synced';
        arr[idxInArr].attempts = arr[idxInArr].attempts + 1;
        arr[idxInArr].updatedTs = now;
        arr[idxInArr].lastErr = null;
        res.written++; res.ok++;
        return chain(i + 1);
      }, function (e) {
        arr[idxInArr].status = 'failed';
        arr[idxInArr].attempts = arr[idxInArr].attempts + 1;
        arr[idxInArr].updatedTs = now;
        arr[idxInArr].lastErr = (e && e.message) || String(e);
        res.written++; res.failedMax++;
        res.errors.push(arr[idxInArr].id + ': ' + arr[idxInArr].lastErr);
        return chain(i + 1);
      });
    }
    return chain(0).then(function () {
      save(arr);
      // 剩余"待处理"= 仍 pending/failed 的记录数（已 synced 的只是留痕，不算待处理）
      res.pendingLeft = arr.filter(function (x) {
        return x.status === 'pending' || x.status === 'failed';
      }).length;
      return res;
    });
  }

  // 清理：synced 且 updatedTs 距今超过 days 天 的项删掉
  function cleanup(days) {
    const arr = load();
    const cutoff = Date.now() - (days || 7) * DAY;
    const before = arr.length;
    const kept = arr.filter(function (x) {
      return !(x.status === 'synced' && (x.updatedTs || x.createdTs || 0) < cutoff);
    });
    if (kept.length !== before) save(kept);
    return { removed: before - kept.length, remaining: kept.length };
  }

  function list() {
    return load();
  }

  return { enqueue, processPending, cleanup, list };
}

module.exports = { createWriteQueue, MAX_ATTEMPTS, DAY };