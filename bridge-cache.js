// bridge-cache.js —— 桥端本地「群注册表 IsSyncSF」映射缓存。
// 只缓存群表 lmNe094 的 群名→IsSyncSF 映射（2 个稳定字段，~1.3 万行），落盘成本地 JSON。
// 会话表仍由插件远程逐页拉取；仅 IsSyncSF 这个点（filterUp 公式列读不到）改从本映射本地匹配。
// 每日非工作时段定时拉齐一次（IsSyncSF 是人工维护状态，人不在班时不变）。
//
// 用法：
//   const { createIsyncCache } = require('./bridge-cache.js');
//   const cache = createIsyncCache({ runDws, base, groupTable, groupNameFid, groupIsyncFid, groupSyncFid, file, ttlMs });
//   await cache.warm();      // 全量拉群表建映射 + 落盘（后台/每日定时）
//   const x = cache.get();   // { map:{群名:IsSyncSF}, mapStartSync:{群名:StartSyncDate}, refreshedAt, stamp, rows }
'use strict';
const fs = require('fs');
const path = require('path');

const ONE_HOUR = 3600 * 1000;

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
function cellName(v) {
  if (v == null) return '';
  if (typeof v === 'object') return v.name !== undefined ? String(v.name != null ? v.name : '') : '';
  return String(v);
}

function createIsyncCache(opts) {
  const runDws = opts.runDws;
  const TTL = opts.ttlMs || (24 * ONE_HOUR);

  // 拉群表全量（--all 自动翻页，--page-limit 0 无上限；取 群名 + IsSyncSF + StartSyncDate 三稳定字段）
  function queryGroupAll() {
    const fidList = [opts.groupNameFid, opts.groupIsyncFid];
    if (opts.groupSyncFid) fidList.push(opts.groupSyncFid);
    const args = ['aitable', 'record', 'query', '--base-id', opts.base, '--table-id', opts.groupTable, '--format', 'json',
      '--field-ids', fidList.join(','),
      '--all', '--page-limit', '0'];
    return runDws(args).then((r) => {
      if (r.code !== 0 || !r.json) throw new Error('群表查询失败 exit=' + r.code + ' ' + (r.err || r.out || '').slice(0, 300));
      const rows = (r.json.data && r.json.data.records) || r.json.records || [];
      const map = {}, mapStartSync = {}, seen = {};
      rows.forEach((rec) => {
        const cells = rec.cells || rec.fields || {};
        const nm = cellText(cells[opts.groupNameFid]);
        if (!nm || seen[nm]) return;   // 同名取首个，忽略空名
        seen[nm] = true;
        map[nm] = cellName(cells[opts.groupIsyncFid]);   // 'Yes'/'No'/'' → '' 表示该群无 IsSyncSF
        mapStartSync[nm] = cellText(cells[opts.groupSyncFid]);   // ISO 日期串 / ''（该群无 StartSyncDate）
      });
      return { map, mapStartSync, rows: rows.length };
    });
  }

  function load() {
    if (!opts.file || !fs.existsSync(opts.file)) return null;
    try { return JSON.parse(fs.readFileSync(opts.file, 'utf8')); } catch (e) { return null; }
  }
  function save(ds) {
    if (!opts.file) return;
    const dir = path.dirname(opts.file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(opts.file, JSON.stringify(ds), 'utf8');
  }

  let inflightWarm = null;
  function warm() {
    if (inflightWarm) return inflightWarm;
    inflightWarm = doWarm().then(
      (ds) => { inflightWarm = null; return ds; },
      (e) => { inflightWarm = null; throw e; }
    );
    return inflightWarm;
  }
  function doWarm() {
    const started = Date.now();
    if (console && console.log) console.log('[bridge-cache] 开始拉齐群表 IsSyncSF 映射');
    return queryGroupAll().then((res) => {
      const stamp = todayStamp();
      const ds = { base: opts.base, table: opts.groupTable, refreshedAt: started, stamp, map: res.map, mapStartSync: res.mapStartSync || {}, rows: res.rows };
      save(ds);
      if (console && console.log) console.log('[bridge-cache] 拉齐完成 ' + res.rows + ' 个群，耗时 ' + Math.round((Date.now() - started) / 1000) + 's');
      return ds;
    });
  }

  // 读取：新鲜直接返回；过期则返回当前 + 后台异步刷新（单飞）
  function get() {
    const cur = load();
    const isFs = fs.existsSync(opts.file);
    const stale = !cur || !cur.map || !cur.refreshedAt || (Date.now() - cur.refreshedAt) > TTL || !isFs;
    if (stale) warm().catch((e) => console.error('[bridge-cache] 后台刷新失败:', e && e.message));
    return cur
      ? { map: cur.map || {}, mapStartSync: cur.mapStartSync || {}, refreshedAt: cur.refreshedAt || 0, stamp: cur.stamp || '', rows: cur.rows || 0, stale }
      : { map: {}, mapStartSync: {}, refreshedAt: 0, stamp: '', rows: 0, stale: true };
  }

  return { warm, get, TTL };
}

function todayStamp() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

module.exports = { createIsyncCache, cellText, cellName, todayStamp };