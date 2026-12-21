// personal-cache.js —— 桥端本地「个人会话数据」缓存。
//
// 背景：60 人并发直读/直写 AI 表格，后端承载不住。这里把"归属某个 AM 名"的
// 会话记录(QHaxUHT)按名字每日错峰拉齐到本地，详情页查 WCL 秒级，写先进本地队列。
//
// 只缓存 SF_SHOW 这 11 个稳定字段（不碰 formula/filterUp 计算列，避免 calc-not-ready
// 整体剔除）。识别口径：会话表 AM 字段(ShBiVK5, text) eq 个人名字。
//
// 用法：
//   const { createPersonalCache } = require('./personal-cache.js');
//   const pc = createPersonalCache({ runDws, base, table, amFid, showFids, writeFile, ttlMs });
//   await pc.load(name);   // 按名字拉取/读盘；新鲜直接返回，过期后台异步重拉
//   const hit = pc.findByWcl(name, '00687163');   // 本地秒查一条
//   pc.setName(v); pc.getName();                   // 首次配置存名字
'use strict';
const fs = require('fs');
const path = require('path');

// 会话表 QHaxUHT 里要缓存/展示的稳定字段（显示名 → 字段ID，见 fields.json）
// 15 个字段：原 13 个 + 「WCL已审阅」(oIBUmWi)+「WCL审阅次数」(w1KGjrh)。群ID=企微群标识(wrjgEuDQAA...)，SF 端 Group_Id__c
// 同值，是 SF-WCH 面板按「群」精确匹配会话语段的关键键（替代按群名 contain 匹配）。
// 会话全文是跨字段计算的关键输入：
// 本地无它就无法复算「是否需要AM关注」(=IF(OR(REGEXTEST(全文,"请提前做好资金安排"),REGEXTEST(全文,"每周汇见")),"No","Yes"))。
const SF_SHOW_FIDS = {
  session_id: 'SAR6oS5',
  群名: 'pUEkVlk',
  群ID: 'aNH25mD',
  AM: 'ShBiVK5',
  服务类型: 'zkFFuSx',
  开始时间: 'EWt57Vi',
  结束时间: 'MITAxgM',
  WCL链接: '97RgG0N',
  WCL编号: 'QalVtMT',
  '合并次数(供参考)': '09iX9uG',
  '人工复核状态': 'yHVJQWi',
  '人工复核备注': '54xH4TM',
  '会话全文': 'bAx9s8K',
  'WCL已审阅': 'oIBUmWi',
  'WCL审阅次数': 'w1KGjrh'
};
// AM 字段(归属人) fieldId
const AM_FID = 'ShBiVK5';

function todayStamp() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}
// 名字错峰哈希：决定每日拉齐的起始分钟(0-59)，60 人自然散开，避免同时打后端
function nameStaggerMinute(name) {
  const str = String(name || '');
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 100000;
  return h % 60;
}
// 名字错峰分钟 inside [0, spanMin)：在「可调预热时间窗」内按名字取一个固定偏移分钟。
// 比如窗 spanMin=420(7h=03:00~10:00)，不同人落在窗内不同分钟，60 人自然铺满。
// 同一人每天偏移一致（确定性），换名字才变。
function nameStaggerOffset(name, spanMin) {
  const s = Math.max(1, parseInt(spanMin, 10) || 1);
  const str = String(name || '');
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 100000;
  return h % s;
}
function cellText(v) {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v.name !== undefined) return String(v.name != null ? v.name : '');
    if (v.text !== undefined) return String(v.text != null ? v.text : '');
    if (v.value != null) return String(v.value);
    return '';
  }
  return String(v);
}

function createPersonalCache(opts) {
  const runDws = opts.runDws;
  const base = opts.base, table = opts.table;
  const showFids = opts.showFids || SF_SHOW_FIDS;
  const amFid = opts.amFid || AM_FID;
  const TTL = opts.ttlMs || (3 * 3600 * 1000);
  const dir = opts.writeDir || path.dirname(opts.file || '');

  // 个人配置(名字 + 运行时间)：单独一个小文件 personal-config.json
  function loadConfig() {
    const f = path.join(dir, 'personal-config.json');
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return {}; }
  }
  function saveConfig(cfg) {
    const f = path.join(dir, 'personal-config.json');
    try { fs.writeFileSync(f, JSON.stringify(cfg), 'utf8'); } catch (e) {}
  }
  function getName() { return loadConfig().name || ''; }
  function setName(name) {
    const c = loadConfig();
    c.name = String(name || '').trim();
    c.updatedAt = Date.now();
    saveConfig(c);
    return c.name;
  }
  function getRunMinute() { return nameStaggerMinute(getName()); }

  function fileFor(name) {
    return path.join(dir, 'personal-' + (String(name || '').trim() || 'anon') + '.json');
  }
  // 按名字"包含"拉本人数据：AM 字段存的是「名字-角色」复合值（如 "Kiki Zhao-服务经理"），
  // 填名字即可命中含该名字的所有记录。实现：contain 过滤 + 手动 cursor 翻页拿全(不依赖 --all，
  // --all 自动翻页在本表会失效)。只返回 showFids 的 11 个稳定字段。
  function queryPersonal(name) {
    const fidList = Object.keys(showFids).map(function (k) { return showFids[k]; });
    const kw = String(name || '').trim();
    if (!kw) return Promise.reject(new Error('名字为空，无法预热'));
    // 预热抗抖动：dws 后端偶发限流/瞬时故障/超时会让整次预热失败（旧逻辑任一一页失败即整体丢弃）。
    // 这里对每次翻页做临时重试+退避（最多 3 次，2s→4s），仍失败才报错，大幅提升临时抖动的通过率。
    const PREWARM_MAX_ATTEMPTS = 3, PREWARM_RETRY_BASE_MS = 2000;
    const qArgs = (cursor) => {
      const a = ['aitable', 'record', 'query', '--base-id', base, '--table-id', table, '--format', 'json',
        '--field-ids', fidList.join(','),
        '--filters', JSON.stringify({ operator: 'and', operands: [{ operator: 'contain', operands: [amFid, kw] }] }),
        '--limit', '100'];
      if (cursor) a.push('--cursor', cursor);
      return a;
    };
    function runPageRetry(args, attempt) {
      attempt = attempt || 1;
      return runDws(args).then(function (r) {
        if (r.code === 0 && r.json) return r;
        if (attempt < PREWARM_MAX_ATTEMPTS) {
          return new Promise(function (res) { setTimeout(res, PREWARM_RETRY_BASE_MS * attempt); })
            .then(function () { return runPageRetry(args, attempt + 1); });
        }
        throw new Error('个人缓存查询失败 exit=' + r.code + ' ' + (r.err || r.out || '').slice(0, 300));
      });
    }
    function page(cursor, acc) {
      return runPageRetry(qArgs(cursor)).then(function (r) {
        const j = r.json;
        const rows = (j.data && j.data.records) || j.records || [];
        acc.push.apply(acc, rows);
        const next = j.data && j.data.nextCursor != null ? j.data.nextCursor : (j.nextCursor != null ? j.nextCursor : null);
        if (next && rows.length > 0) return page(next, acc);
        return acc;
      });
    }
    return page(null, []).then(function (rows) {
      return { records: rows, rows: rows.length, stampedAt: Date.now() };
    });
  }
  function writeCache(name, data) {
    const f = fileFor(name);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(data), 'utf8');
    return f;
  }
  // 名字归一化：转小写 + 去掉所有非字母数字，供「包含」匹配用。
  // 例："Kiki Zhao-服务经理" → "kikizhao服务经理"；"kiki zhao" → "kikizhao"。
  function normName(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9一-龥]/g, '');
  }
  // 精确文件不存在时，遍历 bridge-cache 的 personal-*.json，按归一化名做「包含」匹配：
  // 请求名与缓存名任一包含另一即命中（忽略大小写/空格/分隔符）。多个命中文件时取最新一份。
  function readCache(name) {
    const exactF = fileFor(name);
    try { return JSON.parse(fs.readFileSync(exactF, 'utf8')); } catch (e) { /* 精确未命中，走包含兜底 */ }
    const reqNorm = normName(name);
    if (!reqNorm) return null;
    let best = null, bestMtime = -1;
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { return null; }
    for (let i = 0; i < files.length; i++) {
      const fn = files[i];
      if (fn.indexOf('personal-') !== 0 || fn.indexOf('.json') < 0) continue;
      const filePath = path.join(dir, fn);
      let stat = null;
      try { stat = fs.statSync(filePath); } catch (e) { continue; }
      if (!stat.isFile()) continue;
      // 归一化文件名匹配（含带扩展名裁剪）
      let baseName = fn.slice('personal-'.length);
      if (baseName.slice(-5) === '.json') baseName = baseName.slice(0, -5);
      const fileNorm = normName(baseName);
      if (!fileNorm) continue;
      const hit = (fileNorm.indexOf(reqNorm) >= 0) || (reqNorm.indexOf(fileNorm) >= 0);
      if (!hit) continue;
      if (bestMtime < stat.mtimeMs) { bestMtime = stat.mtimeMs; best = filePath; }
    }
    if (!best) return null;
    try { return JSON.parse(fs.readFileSync(best, 'utf8')); } catch (e) { return null; }
  }

  let inflight = {};
  // load(name)：完整拉齐该人的数据并落盘(force 可强制)。返回 data 或抛错。
  function pull(name, force) {
    const key = String(name || '').trim() || 'anon';
    if (!force && inflight[key]) return inflight[key];
    inflight[key] = queryPersonal(key).then(function (res) {
      const stamp = todayStamp();
      const data = { name: key, stampedAt: res.stampedAt, stamp, rows: res.rows, records: res.records };
      writeCache(key, data);
      if (console && console.log) console.log('[personal-cache] ' + key + ' 拉齐完成 ' + res.rows + ' 条，落盘 ' + fileFor(key));
      return data;
    }).then(function (d) { inflight[key] = null; return d; },
      function (e) { inflight[key] = null; throw e; });
    return inflight[key];
  }
  // load(name)：新鲜直接返回读盘；过期/缺失返回现有 + 后台异步重拉(单飞)。
  function load(name, force) {
    const key = String(name || '').trim() || 'anon';
    if (force) return pull(key, true);
    const cur = readCache(key);
    const stale = !cur || !cur.records || !cur.stampedAt || (Date.now() - cur.stampedAt) > TTL;
    if (stale) pull(key, false).catch(function (e) { console.error('[personal-cache] 后台刷新 ' + key + ' 失败:', e && e.message); });
    return Promise.resolve(cur
      ? { data: cur, stale: !!stale }
      : { data: null, stale: true });
  }
  // findByWcl(name, wclPlain)：本地秒查 WCL编号 归一到纯数字 == wclPlain 的记录
  function findByWcl(name, wclPlain) {
    const cur = readCache(String(name || '').trim() || 'anon');
    if (!cur || !cur.records) return null;
    const re = /^[^0-9]*([0-9]+)[^0-9]*$/;
    const norm = String(wclPlain == null ? '' : wclPlain).replace(/[^0-9]/g, '');
    const wclFid = showFids['WCL编号'];
    for (let i = 0; i < cur.records.length; i++) {
      const r = cur.records[i];
      const raw = r && r.cells && r.cells[wclFid];
      const m = cellText(raw).match(/(\d+)/);
      if (raw != null && m && m[1] === norm) return r;
    }
    return null;
  }

  // isFreshToday(name)：今天(自然日)是否已成功拉过一次该名字的缓存(用于桥启动补拉判断)
  function isFreshToday(name) {
    const cur = readCache(String(name || '').trim() || 'anon');
    return !!(cur && cur.records && Array.isArray(cur.records) && cur.stamp === todayStamp());
  }

  // applyDirty(name, recordId, cells)：详情页写回成功后，把最新 cells 合并进本地缓存对应记录并落盘，
  // 使「本地缓存优先」的详情页刷新后能读到刚写入的值（否则写回只更新内存/在线表格，缓存仍是旧值）。
  // 找到记录即在原 cells 上覆盖该字段的字段值；找不到 return false（不报错，下次定时拉齐会补齐）。
  function applyDirty(name, recordId, cells) {
    const key = String(name || '').trim() || 'anon';
    const cur = readCache(key);
    if (!cur || !Array.isArray(cur.records) || !recordId || !cells) return false;
    let hit = false;
    for (let i = 0; i < cur.records.length; i++) {
      const r = cur.records[i];
      if (r && r.recordId === recordId) {
        const c = r.cells = (r.cells && typeof r.cells === 'object') ? r.cells : {};
        Object.keys(cells).forEach(function (f) { c[f] = cells[f]; });
        hit = true;
        break;
      }
    }
    if (!hit) return false;
    writeCache(key, cur);
    return true;
  }

  return { load, pull, findByWcl, getName, setName, getRunMinute, isFreshToday, applyDirty, showFids, amFid, nameStaggerMinute, nameStaggerOffset };
}

module.exports = { createPersonalCache, SF_SHOW_FIDS, AM_FID, nameStaggerMinute, nameStaggerOffset, todayStamp };