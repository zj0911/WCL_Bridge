// schedule-config.js —— 预热 / 回写「梯队选择 + 本地错峰 + 固定批次」配置。
//
// 背景：60 人各自跑桥、都用 dws 打同一张 AI 表格，若大家都同一时刻预热/回写会挤爆后端。
// 为了让人「不用填精确小时/分钟」，改成交业务**选梯队**，精确落点由系统算。
//
// 结构（一个梯队 = 一套「预热窗口 + 回写相位」，强绑定，杜绝界面两套梯队打架）：
//   TIERS                       —— 唯一梯队定义表，每档同时含 startMin/endMin(预热窗,0点起算分钟) + phaseHour(回写相位)
//   prewarm.tier / writeback.tier —— 由同一个 tier 解析；读时强制同步为同一档
//   prewarm  startMin/endMin/spread —— 由 tier 解析的预热窗口(恒整窗秒级散开)
//   writeback phaseHour/intervalHours  —— 由 tier 解析的回写相位 + 固定间隔
//   writeback batchSize       —— **写死 MAX_WRITE_BATCH_PER_ROUND=20,外部不可改**
//
// 用法（同旧）：
//   const sc = require('./schedule-config.js').createScheduleConfig({ file });
//   sc.get(); sc.set(partial); sc.getNextWriteRun(); sc.getPrewarmRun(); sc.getWriteBatch();
'use strict';
const fs = require('fs');
const path = require('path');

// —— 唯一梯队表（业务可见层，桥是唯一事实来源，工作台经 /schedule/config 拉取渲染）——
// 每个梯队 = 预热窗口(startMin..endMin，从0点起算的分钟数) + 回写相位(phaseHour)，单选即同时定两条。
// 预热窗整体 8:00-9:30，切成三个 30 分钟档：8:00-8:30 / 8:30-9:00 / 9:00-9:30。
// 同档内哈希散布精确到秒（window 秒数 = 30 分钟 = 1800 秒，名字哈希 % 1800 → 秒级落点）。
const TIERS = [
  { id: 'T1', label: '梯队1 · 预热8:00-8:30 + 回写相位0', startMin: 480, endMin: 510, startHour: 8, endHour: 8.5, phaseHour: 0 },
  { id: 'T2', label: '梯队2 · 预热8:30-9:00 + 回写相位1', startMin: 510, endMin: 540, startHour: 8.5, endHour: 9, phaseHour: 1 },
  { id: 'T3', label: '梯队3 · 预热9:00-9:30 + 回写相位2', startMin: 540, endMin: 570, startHour: 9, endHour: 9.5, phaseHour: 2 },
];
const DEFAULT_TIER = 'T1';                           // 默认第一梯队：等上游写完 AI 表再做预热
const WRITEBACK_INTERVAL_HOURS = 3;                  // 回写间隔固定 3 小时
const MAX_WRITE_BATCH_PER_ROUND = 20;                // 写死：每轮最多写 20 条，不开放修改

function clamp(n, lo, hi, dft) {
  const x = parseInt(n, 10);
  if (isNaN(x)) return dft;
  return Math.min(hi, Math.max(lo, x));
}
function tierById(id) {
  return TIERS.find((t) => t.id === id) || TIERS.find((t) => t.id === DEFAULT_TIER);
}

function createScheduleConfig(opts) {
  const file = opts.file;
  const dir = file ? path.dirname(file) : '';

  function load() {
    if (!file || !fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
  }
  // 归一：单个 tier 同时驱动预热窗口 + 回写相位；prewarm.tier 与 writeback.tier 强制同步同一档。
  // 兼容旧结构两份各自 tier：取非空且有效的那个；若两份都存在且不同，以更新的写入值(prewarm)为准。
  function normalize(raw) {
    raw = raw || {};
    const pw = raw.prewarm || {}, wb = raw.writeback || {};
    const chosen = tierById(pw.tier || wb.tier);   // 取任一有效 tier，命中同一表
    return {
      prewarm: {
        tier: chosen.id,
        startMin: chosen.startMin,
        endMin: chosen.endMin,
        startHour: chosen.startHour,
        endHour: chosen.endHour,
        spread: true,
      },
      writeback: {
        intervalHours: clamp(wb.intervalHours, 1, 24, WRITEBACK_INTERVAL_HOURS),
        tier: chosen.id,                          // 与预热同档强绑定
        phaseHour: chosen.phaseHour,
        batchSize: MAX_WRITE_BATCH_PER_ROUND,     // 写死忽略外部
      },
    };
  }
  function get() { return normalize(load()); }
  function set(partial) {
    const cur = load() || {};
    const next = normalize(Object.assign({}, cur, partial || {}));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  // 预热：下一次应跑的时刻(ms)—— 在所选梯队窗口内按名字确定散开(本地散列,不依赖中心名单)。
  // 窗口即所选梯队(30 分钟 = 1800 秒)，spread=true 下 nameStaggerOffset(name, 1800)=名字哈希%1800 → 0-1799 秒，
  // 落点精确到秒。例：某档窗 8:00 起，名字哈希偏移 123 秒 → 08:02:03。
  function getPrewarmRun(name, nameStaggerMinute, nameStaggerOffset) {
    const cfg = get().prewarm;
    const n = new Date();
    const startMin = cfg.startMin;
    let endMin = cfg.endMin;
    if (endMin < startMin) endMin += 24 * 60;     // 跨零点兜底
    const spanSec = (endMin - startMin) * 60;     // 窗宽(秒)
    const offSec = (spanSec > 0) ? nameStaggerOffset(name, spanSec) : 0;
    const base = new Date(n);
    base.setHours(0, 0, 0, 0);                    // 今日 00:00
    const dayStartMs = base.getTime();
    let target = new Date(dayStartMs + startMin * 60 * 1000 + offSec * 1000);
    if (target.getTime() <= n.getTime()) target = new Date(target.getTime() + 24 * 3600 * 1000);
    return target;
  }

  // 回写：根据「相位(tier 解析) + 间隔」算下一次应跑的整点时刻(ms)。
  // 例：T1(相位0)→0/3/6/9…；T2(相位1)→1/4/7/10…；T3(相位2)→2/5/8/11…（梯队不同=整体错开）。
  function getNextWriteRun() {
    const cfg = get().writeback;
    const iv = Math.max(1, cfg.intervalHours);
    const phase = ((cfg.phaseHour % iv) + iv) % iv;   // 归一到 [0, iv)
    const n = new Date();
    for (let day = 0; day < 2; day++) {
      const dayBase = new Date(n);
      dayBase.setDate(n.getDate() + day);
      for (let h = 0; h < 24; h++) {
        if (((h - phase) % iv + iv) % iv !== 0) continue;
        const cand = new Date(dayBase);
        cand.setHours(h, 0, 0, 0);
        if (cand.getTime() > n.getTime()) return cand;
      }
    }
    const f = new Date(n);
    f.setHours(phase, 0, 0, 0);
    if (f.getTime() <= n.getTime()) f.setDate(f.getDate() + 1);
    return f;
  }

  return {
    get, set, getPrewarmRun, getNextWriteRun,
    TIERS, PREWARM_TIERS: TIERS, WRITEBACK_TIERS: TIERS, MAX_WRITE_BATCH_PER_ROUND,
    DEFAULTS: {
      prewarm: { tier: DEFAULT_TIER, startMin: 480, endMin: 510, startHour: 8, endHour: 8.5, spread: true },
      writeback: { intervalHours: WRITEBACK_INTERVAL_HOURS, tier: DEFAULT_TIER, phaseHour: 0, batchSize: MAX_WRITE_BATCH_PER_ROUND },
    },
  };
}

module.exports = { createScheduleConfig, TIERS, PREWARM_TIERS: TIERS, WRITEBACK_TIERS: TIERS, MAX_WRITE_BATCH_PER_ROUND, DEFAULTS: {
  prewarm: { tier: 'T1', startMin: 480, endMin: 510, startHour: 8, endHour: 8.5, spread: true },
  writeback: { intervalHours: 3, tier: 'T1', phaseHour: 0, batchSize: 20 },
} };