// ==UserScript==
// @name         SF WCH 群会话链接面板
// @namespace    BotPilotLite
// @version      1.2.0
// @description  在 SF wecom-chat-history 详情页(wch***) 右侧注入面板：读 unsafeWindow.$A 的 $Record 解析当前记录 Group_Id__c(企微群ID)+Group_Name__c(群名)，优先按 群ID(aNH25mD) 精确 筛 AI 表格(QHaxUHT) 显示该群全部会话语段的 WCL 链接卡片，支持一键打开；本地个人缓存优先，命中即用，否则远程兜底。
// @match        https://sfcommunity.mkt01.worldfirst.com.cn/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-start
// ==/UserScript==
(function () {
    'use strict';

    var BRIDGE = 'http://127.0.0.1:9080';
    var BASE = 'PwkYGxZV3ZkOOQXKu9vnDP62WAgozOKL';   // AI 表格 base
    var TABLE = 'QHaxUHT';                            // 会话表

    // 展示字段（显示名 → fid）。与 personal-cache SF_SHOW_FIDS 一致，均为稳定字段（不含 formula/filterUp 计算列）。
    var SHOW_FIDS = {
        '群名': 'pUEkVlk',
        '群ID': 'aNH25mD',
        'WCL链接': '97RgG0N',
        'WCL编号': 'QalVtMT',
        '开始时间': 'EWt57Vi',
        '结束时间': 'MITAxgM',
        'session_id': 'SAR6oS5',
        '服务类型': 'zkFFuSx',
        '人工复核状态': 'yHVJQWi'
    };
    var REQ_FIDS = [];
    (function () { for (var k in SHOW_FIDS) REQ_FIDS.push(SHOW_FIDS[k]); })();

    var panel = null, bodyEl = null, statusEl = null;
    var cardsWrap = null, pagerTop = null, pagerBottom = null;
    var groupNameCache = null;                 // 已解析到的群名（写入输入框）
    var records = [];                          // 当前展示的会话语段
    var dataSource = '';                       // '本地缓存' / 'AI表格(远程)' / ''
    var currentRecordId = '';                  // URL 里的 recordId
    var resolveTimer = null, loadBusy = false;
    var wchgPage = 1;                        // 卡片分页当前页码（1 起）
    var wchgPageSize = 10;                   // 每页条数（默认 10，底部可手动调到 20）
    var WCHG_PAGE_SIZES = [10, 20];          // 每页条数下拉选项：10（默认）或 20
    var hookedGroupName = null;            // 响应 hook 抓到的群名（最高优先通道）
    var hookedGroupId = null;              // 响应 hook 抓到的企微群ID(Group_Id__c，wrjgEuDQAA...，最高优先匹配键）
    var win = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;   // SF Aura 全局在真实页面 window

    // ---------- 响应 hook：抓页面自身 RecordGvp.getRecord / getRecordWithFields 等 Aura action 返回体里的 Group_Name__c ----------
    // 群名不是直接可读的 $Record GVP，而是页面经 aura?r=N&RecordGvp.getRecord 这类接口异步拉回后注入的，
    // 返回 JSON 里 context.globalValueProviders → $Record → records.<id>.<entity>.record.fields.Group_Name__c.value。
    function tryExtractGroupNameFromText(text) {
        if (!text || typeof text !== 'string') return null;
        // 先剥转义，方便处理可能被 URL/JSON 双重转义的响应体
        var raw = text;
        try { raw = raw.replace(/\\u0022/g, '"').replace(/\\\"/g, '"').replace(/\\u005c/g, '\\'); } catch (e) {}
        // 格式1：Group_Name__c 字段对象，直接抓其 "value"（不依赖字段顺序；排除空值）
        var re1 = /"Group_Name__c"\s*:\s*\{((?:[^{}]|"[^"]*"|'[^']')*)\}/;
        var m1 = raw.match(re1);
        if (m1) {
            var vm = m1[1].match(/"value"\s*:\s*([^,}]+)/);
            if (vm) {
                var v = vm[1].replace(/^"|"$/g, '').trim();
                if (v && v !== 'null' && v !== 'undefined') return v;
            }
        }
        // 格式2：原生 JSON 字符串里 "Group_Name__c":"群名"
        var m2 = raw.match(/"Group_Name__c"\s*:\s*"([^"]{2,})"/);
        if (m2 && m2[1]) return m2[1];
        return null;
    }
    // 从 Aura 响应文本里提取企微群ID（Group_Id__c 字段的 value，形如 wrjgEuDQAA...）。
    // 群ID比群名稳定（群名会变/重名），是 SF-WCH 面板匹配会话表的首选键；与 AI 表 QHaxUHT.aNH25mD 同值。
    function tryExtractGroupIdFromText(text) {
        if (!text || typeof text !== 'string') return null;
        var raw = text;
        try { raw = raw.replace(/\\u0022/g, '"').replace(/\\\"/g, '"').replace(/\\u005c/g, '\\'); } catch (e) {}
        // 格式1：Group_Id__c 字段对象 {"value":"wrjgEuDQAA..."}（优先；企微群ID 以 wrjgEuDQAA 开头）
        var re1 = /"Group_Id__c"\s*:\s*\{((?:[^{}]|"[^"]*"|'[^']')*)\}/;
        var m1 = raw.match(re1);
        if (m1) {
            var vm = m1[1].match(/"value"\s*:\s*"([^"]+)"/);
            if (vm && /^(wrjgEuDQAA|\s*wrjgEuDQAA)/.test(vm[1])) return vm[1].trim();
        }
        // 格式2：原生 JSON "Group_Id__c":"wrjgEuDQAA..."
        var m2 = raw.match(/"Group_Id__c"\s*:\s*"([^"]+)"/);
        if (m2 && /^(wrjgEuDQAA|\s*wrjgEuDQAA)/.test(m2[1])) return m2[1].trim();
        // 格式3：UID__c 兜底（父记录里 UID__c 与 Group_Id__c 同值）
        var m3 = raw.match(/"UID__c"\s*:\s*"([^"]+)"/);
        if (m3 && /^(wrjgEuDQAA|\s*wrjgEuDQAA)/.test(m3[1])) return m3[1].trim();
        return null;
    }
    function onAuraResponseText(text) {
        if (!hookedGroupId) {
            var gid = tryExtractGroupIdFromText(text);
            if (gid) { hookedGroupId = gid; if (panel) { var inp = panel.querySelector('[data-role=wchg-in]'); if (inp && !inp._wchgHasId) { inp.value = gid; inp._wchgHasId = true; } } }
        }
        if (hookedGroupName) return;             // 群名已有就不再覆盖
        var g = tryExtractGroupNameFromText(text);
        if (!g) return;
        hookedGroupName = g;
        if (groupNameCache != null) groupNameCache = g;
        // 若面板输入框已存在，回填（有群ID优先填群ID；否则回填群名）
        if (!hookedGroupId) { try { if (panel) { var inp = panel.querySelector('[data-role=wchg-in]'); if (inp) inp.value = g; } } catch (e) {} }
        // 若还在解析轮询中，立即触发一次检查
        if (resolveTimer) { clearInterval(resolveTimer); resolveTimer = null; loadByGroup(makeKey(hookedGroupId || g)); }
    }
    function installAuraResponseHook() {
        var wx = win.XMLHttpRequest;
        if (wx && !wx.prototype.__wchgHooked) {
            wx.prototype.__wchgHooked = true;
            var oOpen = wx.prototype.open, oSend = wx.prototype.send;
            wx.prototype.open = function (method, url, async, user, pass) {
                this.__wchgUrl = url || '';
                return oOpen.apply(this, arguments);
            };
            wx.prototype.send = function () {
                var self = this;
                if (typeof self.addEventListener === 'function') {
                    self.addEventListener('load', function () {
                        try {
                            var u = self.__wchgUrl || '';
                            if (!/aura\?/i.test(u)) return;
                            var t = self.responseText;
                            if (t && t.indexOf('Group_Name__c') >= 0) onAuraResponseText(t);
                        } catch (e) {}
                    });
                }
                return oSend.apply(this, arguments);
            };
        }
        // fetch 通道（LWS 用 fetch 时）
        try {
            var of = win.fetch;
            if (typeof of === 'function' && !win.__wchgFetchHooked) {
                win.__wchgFetchHooked = true;
                win.fetch = function (input, init) {
                    var url = typeof input === 'string' ? input : (input && input.url) || '';
                    var p = of.apply(this, arguments);
                    if (p && typeof p.then === 'function' && /aura\?/i.test(url)) {
                        p = p.then(function (res) {
                            try {
                                if (res && typeof res.clone === 'function') {
                                    res.clone().text().then(function (t) {
                                        if (t && t.indexOf('Group_Name__c') >= 0) onAuraResponseText(t);
                                    }).catch(function () {});
                                }
                            } catch (e) {}
                            return res;
                        });
                    }
                    return p;
                };
            }
        } catch (e) {}
    }

    function escapeHtml(s) { return String(s).replace(/[&<>"']/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]; }); }
    function renderVal(v) {
        if (v == null) return '';
        if (typeof v === 'object') {
            if (v.text !== undefined) return String(v.text);
            if (v.name !== undefined) return String(v.name);
            if (v.value !== undefined) return renderVal(v.value);
            try { return JSON.stringify(v); } catch (e) { return String(v); }
        }
        return String(v);
    }
    function cellValue(v) {
        if (v == null) return '';
        if (Array.isArray(v)) {
            if (v.length && v[0] && v[0].value !== undefined) return v[0].value.map(renderVal).join(', ');
            return v.map(renderVal).join(', ');
        }
        if (typeof v === 'object') {
            if (v.name !== undefined) return String(v.name);
            if (v.value !== undefined) return cellValue(v.value);
            try { return JSON.stringify(v); } catch (e) { return String(v); }
        }
        return String(v);
    }
    function cellText(rec, fid) { if (!rec || !rec.cells || fid == null) return ''; return String(cellValue(rec.cells[fid]) || ''); }
    function fieldVal(rec, nm) { return cellText(rec, SHOW_FIDS[nm]); }
    // WCL链接 字段可能存储为 {"link": "<url>", "text": "<url>"} 对象，也可能是一段 JSON 字符串。
    // 统一解析出真实 URL 与展示文本，避免把整串 JSON 当 href 打开。
    function resolveWcl(rec) {
        var out = { url: '', text: '' };
        var raw = (rec && rec.cells) ? rec.cells[SHOW_FIDS['WCL链接']] : null;
        if (raw && typeof raw === 'object') {
            var o = raw;
            if (o.value != null && typeof o.value === 'object') o = o.value;
            // 富文本外壳 {text:{link,text}}：再剥一层
            if (o.text != null && typeof o.text === 'object' && o.text.link && !o.link) o = o.text;
            if (o && o.link) { out.url = o.link; out.text = (o.text && o.text !== o.link) ? o.text : o.link; }
        }
        if (!out.url) {
            var s = cellText(rec, SHOW_FIDS['WCL链接']).trim();
            if (/^https?:\/\//i.test(s)) {
                out.url = s; out.text = s;
            } else if (s.charAt(0) === '{') {
                // JSON 字符串：{"link":"...","text":"..."}
                var norm = s.replace(/\\u0022/g, '"').replace(/\\"/g, '"');
                var ml = norm.match(/"link"\s*:\s*"([^"]+)"/);
                var mt = norm.match(/"text"\s*:\s*"([^"]+)"/);
                if (ml && ml[1]) out.url = ml[1];
                if (mt && mt[1]) out.text = mt[1]; else if (ml && ml[1]) out.text = ml[1];
            }
        }
        return out;
    }
    function status(t) { try { if (statusEl) statusEl.textContent = t; } catch (e) {} }

    // ---------- 桥 ----------
    function bridgeXhr(url, timeout) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'GET', url: url, timeout: timeout || 20000,
                onload: function (r) {
                    if (r.status !== 200) return reject(new Error('桥 HTTP ' + r.status));
                    try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('桥 JSON 解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('桥请求失败')); },
                ontimeout: function () { reject(new Error('桥请求超时')); }
            });
        });
    }
    function bridgeGet(path) { return bridgeXhr(BRIDGE + path).catch(function () { return null; }); }

    // key = { gid, gname }。gid 优先（企微群ID wrjgEuDQAA... 精确 eq aNH25mD）；无 gid 才退回 groupName contain。
    function fetchRemoteByGroup(key) {
        var filtersJson;
        if (key && key.gid) {
            filtersJson = JSON.stringify({ operator: 'and', operands: [{ operator: 'eq', operands: [SHOW_FIDS['群ID'], key.gid] }] });
        } else {
            filtersJson = JSON.stringify({ operator: 'and', operands: [{ operator: 'contain', operands: [SHOW_FIDS['群名'], (key && key.gname) || ''] }] });
        }
        var out = [], cursor = null;
        function fee() {
            var q = '/records?base=' + encodeURIComponent(BASE) + '&table=' + encodeURIComponent(TABLE)
                + '&limit=100&filters=' + encodeURIComponent(filtersJson) + '&fieldIds=' + encodeURIComponent(REQ_FIDS.join(','));
            if (cursor) q += '&cursor=' + encodeURIComponent(cursor);
            return bridgeGet(q).then(function (res) {
                var recs = (res && res.data && res.data.records) || [];
                out = out.concat(recs);
                var next = res && res.data && res.data.nextCursor != null ? res.data.nextCursor : null;
                if (next) { cursor = next; return fee(); }
                return out;
            });
        }
        return fee();
    }
    function fetchLocalByGroup(key) {
        return bridgeGet('/personal/config').then(function (cfg) {
            var name = cfg && cfg.name ? cfg.name : '';
            if (!name) return null;
            return bridgeGet('/personal/cache?name=' + encodeURIComponent(name)).then(function (r) {
                var recs = (r && r.records) || [];
                var hit;
                if (key && key.gid) {
                    // 精确匹配 aNH25mD == gid
                    hit = recs.filter(function (rec) {
                        return cellText(rec, SHOW_FIDS['群ID']) === String(key.gid);
                    });
                } else {
                    var gname = String((key && key.gname) || '').toLowerCase();
                    hit = recs.filter(function (rec) {
                        return cellText(rec, SHOW_FIDS['群名']).toLowerCase().indexOf(gname) >= 0;
                    });
                }
                if (!hit.length) return null;
                return { records: hit, src: '本地缓存(' + name + ')' };
            });
        });
    }

    // ---------- 解析当前记录 Group_Name__c ----------
    // 关键：必须用 unsafeWindow（真实页面 window）。Aura 全局 $Record 的值为
    // { values: { records: { <recordId>: { <entityName>: { record: { fields: { Group_Name__c: { value } } } } } } } }
    function currentRecordIdFromUrl() {
        var m = location.pathname.match(/\/wecom-chat-history\/([^/]+)\/[^/]+$/);
        return m ? m[1] : '';
    }
    // 深搜：从任意对象里找第一个非空的 Group_Name__c.value（兼容 records.<id>.<entity>.record.fields 任意深度）
    function deepFindGroupName(obj, depth) {
        if (!obj || typeof obj !== 'object' || depth > 8) return null;
        if (obj.Group_Name__c && typeof obj.Group_Name__c === 'object'
            && obj.Group_Name__c.value != null && obj.Group_Name__c.value !== '') {
            var v = obj.Group_Name__c.value;
            return (typeof v === 'string') ? v : String(v.value != null ? v.value : v);
        }
        if (Array.isArray(obj)) {
            for (var a = 0; a < obj.length; a++) { var rv = deepFindGroupName(obj[a], depth + 1); if (rv) return rv; }
            return null;
        }
        for (var k in obj) {
            if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
            if (k === 'Group_Name__c') continue; // 无 value 命中的 Group_Name__c 直接跳过再找
            var r = deepFindGroupName(obj[k], depth + 1);
            if (r) return r;
        }
        return null;
    }
    // 深搜：从任意对象里找第一个企微群ID（Group_Id__c 或 UID__c 的 value，形如 wrjgEuDQAA...）
    function deepFindGroupId(obj, depth) {
        if (!obj || typeof obj !== 'object' || depth > 8) return null;
        var cand = null;
        if (obj.Group_Id__c && typeof obj.Group_Id__c === 'object' && obj.Group_Id__c.value != null) cand = obj.Group_Id__c.value;
        else if (obj.UID__c && typeof obj.UID__c === 'object' && obj.UID__c.value != null) cand = obj.UID__c.value;
        if (cand != null) {
            var s = String(typeof cand === 'object' && cand.value != null ? cand.value : cand).trim();
            if (/^wrjgEuDQAA/i.test(s)) return s;
        }
        if (Array.isArray(obj)) {
            for (var a = 0; a < obj.length; a++) { var rv = deepFindGroupId(obj[a], depth + 1); if (rv) return rv; }
            return null;
        }
        for (var k in obj) {
            if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
            if (k === 'Group_Id__c' || k === 'UID__c') continue;
            var r = deepFindGroupId(obj[k], depth + 1);
            if (r) return r;
        }
        return null;
    }
    function tryGroupNameOneShot() {
        // 最高优先：响应 hook 已抓到群名
        if (hookedGroupName) return hookedGroupName;
        var recId = currentRecordId;
        var gname = null;
        var A = null;
        try { A = win.$A; } catch (e) { A = null; }
        if (A && typeof A.get === 'function') {
            try {
                var prov = A.get('$Record');
                // 兼容三种外壳：直接 { records } / { values: { records } } / 记录本身
                var recs = (prov && prov.records) || (prov && prov.values && prov.values.records) || prov || null;
                if (recs) {
                    var entry = (recs[recId] != null) ? recs[recId]
                        : (recs[currentRecordId || ''] != null ? recs[currentRecordId || ''] : null);
                    // 群ID优先：深搜 Group_Id__c/UID__c(wrjgEuDQAA...) 并缓存，作为精确匹配主键
                    if (!hookedGroupId) {
                        var g0 = entry ? deepFindGroupId(entry, 0) : null;
                        if (!g0) g0 = deepFindGroupId(recs, 0);
                        if (g0) hookedGroupId = g0;
                    }
                    gname = entry ? deepFindGroupName(entry, 0) : null;
                    if (!gname) gname = deepFindGroupName(recs, 0); // recId 键名未精确命中时整棵深搜兜底
                }
            } catch (e) { gname = null; }
        }
        if (gname) return gname;
        // 通道B：扫描页面内嵌文本中的 Group_Name__c（Aura bootstrap / LDS 序列化可能落地到 DOM）
        try {
            var html = document.documentElement ? document.documentElement.outerHTML.slice(0, 4 * 1024 * 1024) : '';
            if (html) {
                var g2 = tryExtractGroupNameFromText(html);
                if (g2) return g2;
            }
        } catch (e) {}
        return null;
    }
    function resolveGroupNameAsync(onDone, onGiveUp) {
        var tries = 0, maxTries = 40, interval = 1200;   // 最长约 48s
        if (resolveTimer) clearInterval(resolveTimer);
        resolveTimer = setInterval(function () {
            tries++;
            var g = tryGroupNameOneShot();
            if (g) {
                clearInterval(resolveTimer); resolveTimer = null;
                groupNameCache = g;
                // 回填优先群ID（精确匹配键），无群ID才回填群名
                if (panel) { var inp = panel.querySelector('[data-role=wchg-in]'); if (inp) inp.value = hookedGroupId || g; }
                onDone(hookedGroupId || g);
                return;
            }
            status('正在解析群名…（第 ' + tries + ' 次）');
            if (tries >= maxTries) { clearInterval(resolveTimer); resolveTimer = null; if (onGiveUp) onGiveUp(); }
        }, interval);
    }

    // ---------- 底部/顶部工具条与卡片（对齐 AM workbench UI）----------
    function renderCards() {
        if (!cardsWrap) return;
        var all = records;
        var maxPage = Math.max(1, Math.ceil(all.length / wchgPageSize));
        if (wchgPage < 1) wchgPage = 1; if (wchgPage > maxPage) wchgPage = maxPage;
        var start = (wchgPage - 1) * wchgPageSize;
        var list = all.slice(start, start + wchgPageSize);   // 仅当前页
        cardsWrap.innerHTML = list.map(function (rec, i) {
            var gname = fieldVal(rec, '群名'); if (!gname || gname === '—') gname = '';
            var wclUrl = '', wclText = '';
            var rw = resolveWcl(rec);
            wclUrl = rw.url; wclText = rw.text || rw.url;
            var wclNo = fieldVal(rec, 'WCL编号');
            var head =
                '<div class="wchg-head" data-wg-toggle data-idx="' + i + '" data-rid="' + escapeHtml(rec.recordId || '') + '" style="display:flex;align-items:center;gap:6px;cursor:pointer;padding:2px 0;">' +
                '<span class="wchg-arrow" style="flex:0 0 auto;color:#1677ff;font-size:0.6rem;">▶</span>' +
                '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:#1f2329;">' + escapeHtml(gname || '—') + '</span>' +
                (wclUrl ? '<a class="wchg-wcl" href="' + escapeHtml(wclUrl) + '" target="_blank" rel="noopener" style="flex:0 1 auto;max-width:46%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#1677ff;text-decoration:none;" title="' + escapeHtml(wclText) + '">' + escapeHtml(wclText) + '</a>'
                          : '<span style="flex:0 1 auto;max-width:46%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#8792a2;">' + escapeHtml(wclText || '—') + '</span>') +
                (wclNo ? '<span style="flex:0 0 auto;color:#5e718d;font-size:0.7rem;">' + escapeHtml(wclNo) + '</span>' : '') +
                '</div>';
            var rows = [
                ['WCL链接', wclUrl ? '<a href="' + escapeHtml(wclUrl) + '" target="_blank" rel="noopener" style="color:#1677ff">' + escapeHtml(wclText || wclUrl) + '</a>' : escapeHtml(wclText || '—')],
                ['WCL编号', escapeHtml(wclNo || '—')],
                ['开始时间', escapeHtml(fieldVal(rec, '开始时间') || '—')],
                ['结束时间', escapeHtml(fieldVal(rec, '结束时间') || '—')],
                ['服务类型', escapeHtml(cellText(rec, SHOW_FIDS['服务类型']) || '—')],
                ['人工复核状态', escapeHtml(cellText(rec, SHOW_FIDS['人工复核状态']) || '—')],
                ['session_id', escapeHtml(cellText(rec, SHOW_FIDS['session_id']) || '—')]
            ].map(function (r) {
                return '<div style="display:flex;gap:8px;align-items:flex-start;padding:2px 0;">' +
                    '<span style="flex:0 0 100px;color:#5e718d;font-weight:600;">' + escapeHtml(r[0]) + '</span>' +
                    '<span style="flex:1;min-width:0;word-break:break-word;white-space:pre-wrap;">' + r[1] + '</span></div>';
            }).join('');
            return '<div class="wchg-card" data-idx="' + i + '" style="border:1px solid #e5e5e5;border-radius:6px;background:#fff;padding:4px 10px;margin-bottom:6px;">' + head +
                '<div class="wchg-body" style="display:none;border-top:1px dashed #e5e5e5;margin-top:4px;padding-top:4px;">' + rows + '</div></div>';
        }).join('') || '<div style="padding:10px;color:#8792a2;">该群暂无会话语段记录</div>';
        renderPagers();
    }
    function renderPagers() {
        if (!pagerTop) return;
        pagerTop.innerHTML = '<button data-wchg-openwcl title="在当前页逐批延迟打开各卡片 WCL 链接" style="padding:3px 10px;font-size:0.72rem;cursor:pointer;background:#0b5cab;color:#fff;border:none;border-radius:3px">一键打开本页全部 WCL 链接</button>' +
            '<span data-wchg-openmsg style="font-size:0.7rem;color:#8792a2;"></span>';
        if (!pagerBottom) return;
        var total = records.length;
        var maxPage = Math.max(1, Math.ceil(total / wchgPageSize));
        if (wchgPage > maxPage) wchgPage = maxPage;
        var btnStyle = 'padding:2px 8px;font-size:0.72rem;cursor:pointer;border:1px solid #1677ff;color:#1677ff;border-radius:3px;background:#fff';
        var disStyle = 'padding:2px 8px;font-size:0.72rem;cursor:pointer;border:1px solid #ccc;border-radius:3px;background:#f5f5f5;color:#aaa';
        var pgSel = '<select data-wchg-pagesize style="padding:2px 4px;font-size:0.72rem;border:1px solid #ccc;border-radius:3px;cursor:pointer">';
        WCHG_PAGE_SIZES.forEach(function (n) { pgSel += '<option value="' + n + '"' + (n === wchgPageSize ? ' selected' : '') + '>' + n + '</option>'; });
        pgSel += '</select>';
        pagerBottom.innerHTML =
            '<button data-wchg-pager="prev"' + (wchgPage <= 1 ? ' style="' + disStyle + '"' : ' style="' + btnStyle + '"') + '>‹ 上一页</button>' +
            '<span style="color:#555">第 <b>' + wchgPage + '</b> / ' + maxPage + ' 页 · 共 ' + total + ' 条</span>' +
            '<button data-wchg-pager="next"' + (wchgPage >= maxPage ? ' style="' + disStyle + '"' : ' style="' + btnStyle + '"') + '>下一页 ›</button>' +
            '<span style="color:#777">每页</span>' + pgSel + '<span style="color:#777">条</span>' +
            '<span style="margin-left:auto;font-size:0.72rem;color:#8792a2;">' + escapeHtml(dataSource) + '</span>';
    }

    // ---------- 面板挂载（对齐 AM workbench：右侧停靠 + 可拖动/可调整大小）----------
    function attachDrag(handle, card, key) {
        var sx = 0, sy = 0, st = null;
        handle.addEventListener('mousedown', function (e) {
            e.preventDefault();
            sx = e.clientX; sy = e.clientY;
            // 对 position:fixed 元素，offsetLeft/offsetParent 不可靠，须用 getBoundingClientRect 记真实视口坐标
            var r = card.getBoundingClientRect();
            st = { x: r.left, y: r.top };
            document.body.style.userSelect = 'none';
            function mv(ev) {
                var nx = st.x + (ev.clientX - sx);
                var ny = st.y + (ev.clientY - sy);
                // 限制在视口内，避免拖出屏幕找不到
                var cw = card.offsetWidth, ch = card.offsetHeight;
                nx = Math.max(4, Math.min(nx, window.innerWidth - cw - 4));
                ny = Math.max(4, Math.min(ny, window.innerHeight - 40));
                card.style.right = 'auto';
                card.style.left = nx + 'px';
                card.style.top = ny + 'px';
            }
            function up() {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', mv);
                document.removeEventListener('mouseup', up);
                try {
                    if (key) localStorage.setItem(key, JSON.stringify({ x: card.getBoundingClientRect().left, y: card.getBoundingClientRect().top, w: card.offsetWidth, h: card.offsetHeight }));
                    localStorage.setItem('wchg_panel_dragged', '1');   // 标记：面板已被用户主动拖出右侧停靠区
                } catch (err) {}
            }
            document.addEventListener('mousemove', mv);
            document.addEventListener('mouseup', up);
        });
    }
    // 四边/四角拉伸：edge 取值 n|s|e|w|ne|nw|se|sw，拖动对应边/角实时改面板左上坐标与宽高并落位
    function attachResize(handle, card, key, edge, ratioKey) {
        var sx = 0, sy = 0, sL = 0, sT = 0, sW = 0, sH = 0;
        var MINW = 240, MINH = 160;
        function applyRatio(r) { try { if (ratioKey) localStorage.setItem(ratioKey, String(Math.max(0.1, Math.min(1, r)))); } catch (e) {} }
        handle.addEventListener('mousedown', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var r = card.getBoundingClientRect();
            sx = e.clientX; sy = e.clientY;
            sL = r.left; sT = r.top; sW = r.width; sH = r.height;
            document.body.style.userSelect = 'none';
            function mv(ev) {
                var dx = ev.clientX - sx, dy = ev.clientY - sy;
                var L = sL, T = sT, W = sW, H = sH;
                if (edge.indexOf('e') >= 0) W = sW + dx;
                if (edge.indexOf('s') >= 0) H = sH + dy;
                if (edge.indexOf('w') >= 0) { L = sL + dx; W = sW - dx; }
                if (edge.indexOf('n') >= 0) { T = sT + dy; H = sH - dy; }
                if (W < MINW) { if (edge.indexOf('w') >= 0) L = sL + sW - MINW; W = MINW; }
                if (H < MINH) { if (edge.indexOf('n') >= 0) T = sT + sH - MINH; H = MINH; }
                // 自适应：左右/上下不越出视口
                if (L < 4) { W -= (4 - L); L = 4; }
                if (T < 4) { H -= (4 - T); T = 4; }
                if (L + W > window.innerWidth - 4) W = window.innerWidth - 4 - L;
                if (T + H > window.innerHeight - 4) H = window.innerHeight - 4 - T;
                if (W < MINW) W = MINW;
                if (H < MINH) H = MINH;
                card.style.right = 'auto';
                card.style.left = L + 'px';
                card.style.top = T + 'px';
                card.style.width = W + 'px';
                card.style.height = H + 'px';
            }
            function up() {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', mv);
                document.removeEventListener('mouseup', up);
                try { if (key) localStorage.setItem(key, JSON.stringify({ w: card.offsetWidth, h: card.offsetHeight })); } catch (err) {}
                applyRatio(card.offsetWidth / (window.innerWidth || 1));   // 拉伸结果折算为比例记忆
            }
            document.addEventListener('mousemove', mv);
            document.addEventListener('mouseup', up);
        });
        // 窗口尺寸变化：按已存比例同步伸缩宽度（保留手动拉伸产生的新比例）
        if (ratioKey) {
            window.addEventListener('resize', function () {
                if (!card || !document.body.contains(card)) return;
                var rr = parseFloat(localStorage.getItem(ratioKey)) || 0.34;
                card.style.width = Math.max(MINW, Math.min(Math.round(rr * window.innerWidth), window.innerWidth - 8)) + 'px';
            });
        }
    }
    function ensurePanel() {
        if (panel) return;
        panel = document.createElement('article');
        panel.setAttribute('data-role', 'wchgpanel');
        panel.setAttribute('class', 'slds-card');
        // 对齐 AM workbench：宽度自适应「右侧空白区」宽度（right: GAP 停靠最右，占据右侧栏外侧），
        // 纵向上限定在视口内；无自定义尺寸时由 right/top 定位自适应，用户拉伸/拖拽后转 left/top 持久化。
        var GAP = 14, WMIN = 300, WMAX = 720;
        var dockW = WMIN;
        try {
            var col = document.querySelector('.comm-layout-column');
            if (col) { var rs = window.innerWidth - col.getBoundingClientRect().right; dockW = Math.max(WMIN, Math.min(WMAX, rs - GAP - 8)); }
        } catch (e) { dockW = WMIN; }
        panel.style.cssText = 'box-sizing:border-box;width:' + dockW + 'px;min-width:' + WMIN + 'px;max-width:calc(100vw - 24px);'
            + 'min-height:220px;max-height:calc(100vh - 88px);'
            + 'position:fixed;right:' + GAP + 'px;top:64px;z-index:999999;margin:0;font-family:inherit;font-size:0.8125rem;color:#181818;'
            + 'box-shadow:0 1px 3px rgba(0,0,0,.1);border:1px solid #0b5cab;background:#fff;'
            + 'display:flex;flex-direction:column;overflow:hidden;';
        // 宽度按「视口比例」伸缩+记忆（方案1）：首次无自定义比例时，把自适应 dockW 折算成比例预置，
        // 之后窗口缩放由 attachResize 的 resize 监听按该比例同步伸缩；手动拉伸后折算新比例覆盖。
        try {
            if (!localStorage.getItem('wchg_panel_width_ratio')) {
                localStorage.setItem('wchg_panel_width_ratio', String(Math.max(0.1, Math.min(1, dockW / (window.innerWidth || 1)))));
            }
        } catch (e) {}
        // 还原上次尺寸/位置。修复「面板跑左侧」：
        //  - 只有用户主动拖拽过（存在 dragged 标记）才恢复 left 定位；
        //  - 否则始终维持 right 右侧停靠（默认），杜绝 attachResize 残留的 x 坐标把它顶到左侧。
        try {
            var saved = localStorage.getItem('wchg_panel_pos');
            if (saved) {
                var sp = JSON.parse(saved);
                if (sp.w) panel.style.width = sp.w + 'px';
                if (sp.h) panel.style.height = sp.h + 'px';
                var dragged = localStorage.getItem('wchg_panel_dragged') === '1';
                if (dragged && typeof sp.x === 'number' && typeof sp.y === 'number') {
                    var r = panel.getBoundingClientRect();
                    panel.style.right = 'auto';
                    if (sp.x + (sp.w || r.width) < window.innerWidth) panel.style.left = sp.x + 'px';
                    if (sp.y + (sp.h || r.height) < window.innerHeight - 8) panel.style.top = sp.y + 'px';
                }
            }
        } catch (e) {}
        panel.innerHTML =
            '<div class="slds-card__header slds-grid slds-grid_align-spread" style="padding-top:0.6rem;padding-bottom:0.4rem;background:#0b5cab;color:#fff;">' +
                '<div data-role="wchgdrag" title="拖动移动面板" style="display:flex;align-items:center;gap:6px;cursor:grab;user-select:none;">' +
                    '<span style="color:#fff;font-size:0.8rem;">⠿</span>' +
                    '<div class="slds-media" style="margin:0;pointer-events:none;"><div class="slds-media__body" style="padding-top:1px;">' +
                        '<h2 class="slds-card__header-title"><span style="color:#fff;text-decoration:none;font-size:0.875rem;font-weight:700;">WCH 群会话</span></h2>' +
                    '</div></div>' +
                    '<span data-role="wchgstatus" style="font-size:0.7rem;color:#cde;font-weight:600;align-self:center;">检查中…</span>' +
                    '<button data-role="wchg-close" title="关闭" style="border:none;background:none;color:#fff;cursor:pointer;font-size:1rem;line-height:1;margin-left:auto;">×</button>' +
                '</div>' +
            '</div>' +
            '<div class="slds-card__body" data-role="wchgbody" style="padding:0.25rem 1rem 0.75rem;flex:1;overflow-y:auto;"></div>';
        (document.body || document.documentElement).appendChild(panel);
        statusEl = panel.querySelector('[data-role=wchgstatus]');
        bodyEl = panel.querySelector('[data-role=wchgbody]');

        // 查询栏（对齐 AM workbench）
        var q = document.createElement('div');
        q.innerHTML =
            '<div class="slds-form-element" style="margin:0 0 0.5rem;">' +
                '<div class="slds-form-element__control" style="display:flex;gap:6px;">' +
                    '<input data-role="wchg-in" class="slds-input" style="flex:1;padding:0 0.6rem;height:2rem;" placeholder="群ID（自动解析，可手改）">' +
                    '<button type="button" data-role="wchg-go" class="slds-button slds-button_brand" style="flex:0 0 auto;min-height:2rem;padding:0 0.9rem;">查询</button>' +
                '</div>' +
            '</div>';
        bodyEl.appendChild(q);

        // 卡片宿主
        pagerTop = document.createElement('div');
        pagerTop.style.cssText = 'padding:4px 0 6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
        cardsWrap = document.createElement('div');
        cardsWrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
        pagerBottom = document.createElement('div');
        pagerBottom.style.cssText = 'padding:6px 0 0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
        bodyEl.appendChild(pagerTop);
        bodyEl.appendChild(cardsWrap);
        bodyEl.appendChild(pagerBottom);

        // 卡片分页：上一页/下一页 + 每页条数
        pagerBottom.addEventListener('click', function (e) {
            var prev = e.target.closest('[data-wchg-pager=prev]');
            if (prev) { if (wchgPage > 1) { wchgPage--; renderCards(); } return; }
            var next = e.target.closest('[data-wchg-pager=next]');
            if (next) { var mx = Math.max(1, Math.ceil(records.length / wchgPageSize)); if (wchgPage < mx) { wchgPage++; renderCards(); } return; }
        });
        pagerBottom.addEventListener('change', function (e) {
            var ps = e.target.closest('[data-wchg-pagesize]');
            if (ps) { wchgPageSize = Math.max(1, parseInt(ps.value, 10) || 10); wchgPage = 1; renderCards(); }
        });

        var go = q.querySelector('[data-role=wchg-go]');
        var inp = q.querySelector('[data-role=wchg-in]');
        function run() { var v = (inp.value || '').trim(); if (!v) return; groupNameCache = v; loadByGroup(v); }
        go.addEventListener('click', run);
        inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') run(); });

        // 折叠/展开 + 一键打开 + 关闭 + 拖动
        cardsWrap.addEventListener('click', function (e) {
            var tog = e.target.closest('[data-wg-toggle]');
            if (tog) {
                var card = tog.closest('.wchg-card');
                var b = card ? card.querySelector('.wchg-body') : null;
                var ar = tog.querySelector('.wchg-arrow');
                if (b) b.style.display = (b.style.display === 'none') ? 'block' : 'none';
                if (ar) ar.textContent = (b && b.style.display === 'block') ? '▼' : '▶';
                return;
            }
        });
        pagerTop.addEventListener('click', function (e) {
            if (e.target.closest('[data-wchg-openwcl]')) openAllWcl();
        });
        panel.querySelector('[data-role=wchg-close]').addEventListener('click', function () {
            if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
            panel = null;
        });
        var dragH = panel.querySelector('[data-role=wchgdrag]');
        attachDrag(dragH, panel, 'wchg_panel_pos');

        // 四边 + 四角全方向拉伸：8 个透明命中区（边6px，角10px），
        // 每条边/每个角对应 n/s/e/w/ne/nw/se/sw 拖拽改面板几何并落位。
        var E = 8, C = 12;   // 边厚度 / 角边长（px）——对齐 AM workbench（边8px 角12px）
        var rd = [
            { edg: 'n',  css: 'top:0;left:' + C + 'px;right:' + C + 'px;height:' + E + 'px;cursor:n-resize;' },
            { edg: 's',  css: 'bottom:0;left:' + C + 'px;right:' + C + 'px;height:' + E + 'px;cursor:s-resize;' },
            { edg: 'w',  css: 'left:0;top:' + C + 'px;bottom:' + C + 'px;width:' + E + 'px;cursor:w-resize;' },
            { edg: 'e',  css: 'right:0;top:' + C + 'px;bottom:' + C + 'px;width:' + E + 'px;cursor:e-resize;' },
            { edg: 'nw', css: 'top:0;left:0;width:' + C + 'px;height:' + C + 'px;cursor:nw-resize;' },
            { edg: 'ne', css: 'top:0;right:0;width:' + C + 'px;height:' + C + 'px;cursor:ne-resize;' },
            { edg: 'sw', css: 'bottom:0;left:0;width:' + C + 'px;height:' + C + 'px;cursor:sw-resize;' },
            { edg: 'se', css: 'bottom:0;right:0;width:' + C + 'px;height:' + C + 'px;cursor:se-resize;' }
        ];
        rd.forEach(function (r) {
            var hd = document.createElement('div');
            hd.style.cssText = 'position:absolute;z-index:3;' + r.css
                + (r.edg === 'se' ? 'background:linear-gradient(135deg, transparent 50%, rgba(22,119,255,.6) 50%, rgba(22,119,255,.6) 63%, transparent 63%);' : '');
            panel.appendChild(hd);
            attachResize(hd, panel, 'wchg_panel_pos', r.edg, 'wchg_panel_width_ratio');
        });
    }
    function openAllWcl() {
        var msg = pagerTop ? pagerTop.querySelector('[data-wchg-openmsg]') : null;
        var total = records.length;
        var maxPage = Math.max(1, Math.ceil(total / wchgPageSize));
        if (wchgPage > maxPage) wchgPage = maxPage;
        var start = (wchgPage - 1) * wchgPageSize;
        var pageRecords = records.slice(start, start + wchgPageSize);   // 仅当前页
        var links = [], seen = {};
        pageRecords.forEach(function (rec) {
            var u = resolveWcl(rec).url;
            if (!u || u === '—') return;
            if (seen[u]) return; seen[u] = true;
            links.push(u);
        });
        if (!links.length) { if (msg) msg.textContent = '本页无链接'; return; }
        if (msg) msg.textContent = '0/' + links.length;
        var i = 0;
        (function nextOne() {
            if (i >= links.length) { if (msg) msg.textContent = '已尝试全部 ( ' + links.length + ' 个 )'; return; }
            var u = links[i++];
            try { window.open(u, '_blank', 'noopener'); } catch (e) {}
            if (msg) msg.textContent = i + '/' + links.length;
            setTimeout(nextOne, 350);
        })();
    }

    function sortByEnd(recs) {
        return recs.slice().sort(function (a, b) {
            var ea = cellText(a, SHOW_FIDS['结束时间']) || '', eb = cellText(b, SHOW_FIDS['结束时间']) || '';
            return eb.localeCompare(ea);
        });
    }
    // 把输入规范成匹配键：企微群ID(wrjgEuDQAA...) → {gid, gname:''}；否则当群名 → {gid:'', gname}。
    function makeKey(v) {
        v = String(v == null ? '' : v).trim();
        if (/^wrjgEuDQAA/i.test(v)) return { gid: v, gname: '' };
        return { gid: '', gname: v };
    }
    function loadByGroup(key) {
        if (typeof key === 'string') key = makeKey(key);   // 兼容旧调用传字符串
        if (loadBusy) return; loadBusy = true;
        wchgPage = 1;   // 换群/重新加载，回到第一页
        var label = key && key.gid ? key.gid : ((key && key.gname) || '');
        status('正在加载「' + label + '」会话语段…');
        fetchLocalByGroup(key).then(function (local) {
            if (local && local.records && local.records.length) {
                dataSource = local.src; records = sortByEnd(local.records); renderCards();
                status('共 ' + records.length + ' 条（' + dataSource + '）');
                loadBusy = false; return;
            }
            return fetchRemoteByGroup(key).then(function (recs) {
                dataSource = 'AI表格(远程)'; records = sortByEnd(recs); renderCards();
                status('共 ' + records.length + ' 条（AI表格）');
                loadBusy = false;
            });
        }).catch(function (e) {
            loadBusy = false;
            status('加载失败：' + ((e && e.message) || String(e)));
        });
    }

    // ---------- 入口：仅在 wecom-chat-history 详情页挂载 ----------
    // URL 形如 /wecom-chat-history/<记录Id>/<objectApi> 或 <父记录Id>/<wch记录Id>。
    // 详情页两段中必有一段是 wch 开头的记录Id(WeCom_Chat_History 记录，如 …/a1k1v00000DYE8HAAX/wch00006850)；
    // 列表视图/对象页(如 WeCom_Chat_History__c/Default)两段均为对象API名/视图名，不含 wch 记录Id → 排除，避免列表界面误显示面板。
    function isDetail() {
        // 用非捕获组 (?:) 包前缀，避免占用 m[1]/m[2] 两个记录段；记录Id 落在 m[1]/m[2]
        var m = location.pathname.match(/^\/(?:supportcommunity\/s\/)?wecom-chat-history\/([^/]+)\/([^/]+)$/i);
        if (!m) return false;
        // 详情页判定：两段中任一段是 wch 开头的记录Id(wch***)；对象API名/视图名(WeCom_Chat_History__c、Default…)不含此前缀 → 排除
        return /^wch/i.test(m[1]) || /^wch/i.test(m[2]);
    }
    function ensureUi() {
        var prev = document.querySelectorAll('[data-role="wchgpanel"]');
        if (isDetail()) {
            if (!panel) {
                currentRecordId = currentRecordIdFromUrl();
                ensurePanel();
                // 自动解析群名/群ID（unsafeWindow.$A 读 $Record；群ID优先做精确匹配键）
                resolveGroupNameAsync(function (g) { loadByGroup(makeKey(hookedGroupId || g)); }, function () {
                    status('未能自动识别群名，请在输入框手动填写');
                    var inp = panel.querySelector('[data-role=wchg-in]');
                    if (inp) inp.focus();
                });
            }
        } else {
            for (var i = 0; i < prev.length; i++) { try { if (prev[i].parentNode) prev[i].parentNode.removeChild(prev[i]); } catch (e) {} }
            panel = null;
            if (resolveTimer) { clearInterval(resolveTimer); resolveTimer = null; }
        }
    }
    function ensureBody() {
        if (!document.body) { setTimeout(ensureBody, 600); return; }
        ensureUi();
    }
    var _lastPath = location.pathname;
    installAuraResponseHook();   // 尽早安装接口响应 hook（群名主要来自 RecordGvp.getRecord 返回体）
    ensureBody();
    setInterval(function () {
        try { if (location.pathname !== _lastPath) { _lastPath = location.pathname; ensureBody(); } } catch (e) {}
    }, 800);
})();