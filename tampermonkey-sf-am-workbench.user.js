// ==UserScript==
// @name         SF-AM工作台面板
// @version      3.1.0
// @description  在 SF 的 wecom 工作台/历史/会话记录等列表页左侧注入「AM工作台」面板：
//               按当前登录账号名自动从 AI 表格(QHaxUHT) 筛出该账号的记录，以卡片列表列出。
//               仅按当前登录信息取数（无手动搜索框），支持按列筛选、关键字过滤，
//               默认按「结束时间」从晚到早排序；保留尽力而为预设筛选。
//               快捷筛选：「仅看近两天」（前天+昨天，默认开）与「AM日常打标」/「每周汇见+金融假日历」
//               （互斥单选，默认选中 AM日常打标=仅留关注Yes；每周汇见=仅留关注No；两关=不限）。
// @namespace    https://sfcommunity.mkt01.worldfirst.com.cn
// @match        https://sfcommunity.mkt01.worldfirst.com.cn/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';
    try { console.log('[SF-AM] v2.0.0 on ' + location.host + location.pathname); } catch (e) {}

    var BRIDGE = 'http://127.0.0.1:9080';
    // 固定两个 AI 表格，UI 无需用户输入链接。
    var TAB_AM = {
        label: 'AM工作台',
        base: 'PwkYGxZV3ZkOOQXKu9vnDP62WAgozOKL',
        table: 'QHaxUHT',
        defaultSortFid: null,       // 用「结束时间」按名解析
        defaultSortName: '结束时间',
        defaultDir: 'desc',
        show: ['session_id', '群名', 'AM', '服务类型', '开始时间', '结束时间',
            'WCL链接', 'WCL编号'],
        // 额外拉取的字段：仅供筛选（含「为空」用），不参与卡片展示
        fetchExtra: ['人工复核状态', '是否需要AM关注', 'WCL已审阅']   // 关注列(公式)桥端可经 fieldIds 定向读到真实值；放进白名单让 daily/weekly 视图闸真实生效。「WCL已审阅」供「未审阅」快捷开关判空。
    };
    // AM工作台预设业务筛选（尽力而为：字段未就绪/空则跳过）
    var PRESET = [
        { name: 'IsSyncSF', op: 'eq', val: 'Yes' },
        { name: '结束日是否不早于StartSyncDate', op: 'eq', val: 'Yes' },
        { name: '是否需要AM关注', op: 'eq', val: 'Yes' },
        { name: 'session_id', op: 'notContain', val: 'sfonly-' }
    ];
    // 加载期基准预设：去掉「是否需要AM关注」——归属本账号的 Yes/No 记录都要能进入数据集，
    // 由「AM日常打标」/「每周汇见+金融假日历」快捷开关在视图中决定各留哪个（默认选中 AM日常打标=Only Yes）。
    var PRESET_BASE = (function () {
        return PRESET.filter(function (p) { return p.name !== '是否需要AM关注'; });
    })();

    // ---------- 工具 ----------
    function escapeHtml(s) { return String(s).replace(/[&<>"']/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]; }); }
    function renderVal(x) {
        if (x == null) return '';
        if (typeof x === 'object') return x.name !== undefined ? String(x.name) : JSON.stringify(x);
        return String(x);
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
    function listValues(v) {
        var out = [];
        if (v == null) return out;
        var arr = Array.isArray(v) ? v : [v];
        arr.forEach(function (x) {
            if (x == null) return;
            if (Array.isArray(x)) { x.forEach(function (y) { var n = renderVal(y); if (n) out.push(n); }); return; }
            var n = renderVal(x); if (n) out.push(n);
        });
        return out;
    }
    // 列名→fid（桥端字段表）
    function nameToIdMap(map) { var m = {}; Object.keys(map).forEach(function (fid) { m[map[fid]] = fid; }); return m; }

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
    function bridgePost(path, payload) {
        // 写路径走 POST + JSON body（与 ai-table 同契约：{base, table, records:[{recordId, cells}]}）
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'POST', url: BRIDGE + path, timeout: 30000,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload),
                onload: function (r) {
                    if (r.status !== 200) return reject(new Error('桥写 HTTP ' + r.status));
                    try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('桥写 JSON 解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('桥写请求失败')); },
                ontimeout: function () { reject(new Error('桥写请求超时')); }
            });
        });
    }
    function bridgeWriteOk(res) {
        if (!res) return false;
        if (res.code === 0) return true;
        if (res.err && res.err.code === 0) return true;
        return !!(res.data && res.data.recordIds && res.data.recordIds.length);
    }
    function bridgeHealthy() { return bridgeGet('/health').then(function (h) { return !!(h && h.ok); }); }
    function bridgeFields(base, table, id2type) {
        return bridgeGet('/fields?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table)).then(function (res) {
            if (!res || !res.data || !res.data.fields) return null;
            var m = {};
            res.data.fields.forEach(function (f) { m[f.fieldId] = f.fieldName; if (id2type) id2type[f.fieldId] = f.type || 'text'; });
            return Object.keys(m).length ? m : null;
        });
    }
    function bridgePage(base, table, cursor, limit, filtersJson, fieldIds) {
        var q = '/records?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table) + '&limit=' + (limit || 100);
        if (filtersJson) q += '&filters=' + encodeURIComponent(filtersJson);
        if (fieldIds) q += '&fieldIds=' + encodeURIComponent(fieldIds);
        if (cursor) q += '&cursor=' + encodeURIComponent(cursor);
        return bridgeGet(q).then(function (res) {
            if (!res || !res.data || !res.data.records) return { records: [], next: null, err: res };
            return { records: res.data.records, next: res.data.nextCursor || null };
        });
    }
    // 通用读取：按 reqIds 白名单逐页翻读（≤100 字段，避免「at most 100 fieldIds」）；
    // 计算列未就绪时退避重试，屡次失败则去掉计算列再读。
    function readAll(base, table, filtersJson, reqIds, id2type, maxPages) {
        reqIds = reqIds || []; maxPages = maxPages || 2000;
        var startAt = Date.now();
        var HARD_MS = 25000;   // 硬超时：从本次 readAll 开始累计最多约 25s，避免 calc-not-ready 退避把等待拖到 1 分钟
        function page(cur, ids, attempt) {
            var fieldIds = ids.length ? ids.join(',') : '';
            return bridgePage(base, table, cur, 100, filtersJson, fieldIds).then(function (pg) {
                if (pg.err && pg.err.code !== 0) {
                    var retryable = !!(pg.err.detail && pg.err.detail.retryable) || /Calc fields|not ready|DataNotReady/i.test(pg.err.message || '');
                    // 累计超过硬超时端口 或 重试过多 → 立即放弃并把原错返回，不再空等
                    if (retryable && attempt < 8 && (Date.now() - startAt) < HARD_MS) {
                        var delay = Math.min(800 * Math.pow(2, attempt - 1), 3000);
                        return new Promise(function (r) { setTimeout(r, delay); }).then(function () { return page(cur, ids, attempt + 1); });
                    }
                    if (retryable && (Date.now() - startAt) >= HARD_MS) {
                        return Promise.reject(new Error('计算字段未就绪（已等待 ' + Math.ceil((Date.now() - startAt) / 1000) + 's，自动放弃）: ' + (pg.err.message || 'DataNotReady')));
                    }
                    return Promise.reject(new Error(pg.err.message || '桥返回空数据'));
                }
                return pg;
            });
        }
        // 首探带上 fieldIds：全字段(不带裁剪)会命中「计算列未就绪」导致 filterUp 字段被整体丢弃，
        // 定向读取(如六个 roster 字段)是可用的。首探用本次请求的字段子集，能读则保留全部(含 filterUp)。
        var probeIds = reqIds.length ? '&fieldIds=' + encodeURIComponent(reqIds.join(',')) : '';
        return bridgeGet('/records?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table) + '&limit=1' + probeIds).then(function (res) {
            var fullOk = !!(res && res.code === 0 && res.data && res.data.records && res.data.records.length);
            var ids = reqIds.slice();
            if (!fullOk) {
                ids = [];
                reqIds.forEach(function (fid) {
                    var t = id2type[fid] || 'text';
                    if (/formula|filterUp/.test(t)) return;
                    ids.push(fid);
                });
            }
            var all = [], seen = {}, pages = 0;
            function fetchNext(next) {
                return page(next, ids, 1).then(function (pg) {
                    pg.records.forEach(function (r) { all.push(r); });
                    if (!pg.next) return all;
                    if (seen[pg.next]) throw new Error('游标重复，停止于第' + pages + '页');
                    seen[pg.next] = true;
                    if (++pages >= maxPages) throw new Error('超过最大页数');
                    return fetchNext(pg.next);
                });
            }
            return page(null, ids, 1).then(function (pg) {
                pg.records.forEach(function (r) { all.push(r); });
                if (!pg.next) return all;
                seen[pg.next] = true;
                return fetchNext(pg.next);
            });
        });
    }

    // 定向读取单个公式/关联列：主请求已剥离公式列以保稳定，此处分列定向补读并按 recordId 回填。
    function readFieldAll(base, table, filtersJson, fid, maxPages) {
        maxPages = maxPages || 2000;
        var startAt = Date.now(), HARD_MS = 25000;
        function page(cur, attempt) {
            return bridgePage(base, table, cur, 100, filtersJson, fid).then(function (pg) {
                if (pg.err && pg.err.code !== 0) {
                    var retryable = !!(pg.err.detail && pg.err.detail.retryable) || /Calc fields|not ready|DataNotReady/i.test(pg.err.message || '');
                    if (retryable && attempt < 6 && (Date.now() - startAt) < HARD_MS) {
                        var delay = Math.min(800 * Math.pow(2, attempt - 1), 3000);
                        return new Promise(function (r) { setTimeout(r, delay); }).then(function () { return page(cur, attempt + 1); });
                    }
                    return Promise.reject(new Error(pg.err.message || '桥返回空数据'));
                }
                return pg;
            });
        }
        var all = [], seen = {}, pages = 0;
        function fetchNext(next) {
            return page(next, 1).then(function (pg) {
                pg.records.forEach(function (r) { all.push(r); });
                if (!pg.next) return all;
                if (seen[pg.next]) throw new Error('游标重复');
                seen[pg.next] = true;
                if (++pages >= maxPages) throw new Error('超过最大页数');
                return fetchNext(pg.next);
            });
        }
        return page(null, 1).then(function (pg) {
            pg.records.forEach(function (r) { all.push(r); });
            if (!pg.next) return all;
            seen[pg.next] = true;
            return fetchNext(pg.next);
        });
    }
    // 主请求成功后：对每个公式列定向读取，按 recordId 把值合并回 rows；任一列失败不阻断整体。
    function backfillFormulas(base, table, filtersJson, rows, formulaIds) {
        if (!formulaIds || !formulaIds.length || !rows || !rows.length) return Promise.resolve();
        var byId = {};
        rows.forEach(function (r) { if (r.recordId) byId[r.recordId] = r; });
        var seq = Promise.resolve();
        formulaIds.forEach(function (fid) {
            seq = seq.then(function () {
                return readFieldAll(base, table, filtersJson, fid).then(function (fieldRows) {
                    fieldRows.forEach(function (fr) {
                        var tgt = byId[fr.recordId];
                        if (tgt && fr.cells && fr.cells[fid] !== undefined) {
                            tgt.cells = tgt.cells || {}; tgt.cells[fid] = fr.cells[fid];
                        }
                    });
                }).catch(function () {});
            });
        });
        return seq;
    }

    // 四边四角自定义拉伸（无内部滚动容器，规避高度塌陷回归）
    // attachResize(card, key, minW, minH, ratioKey?) —— 宽度按「视口比例」伸缩+记忆（方案1）：
    //   - ratioKey 传入时，宽度记忆折算为比例而非绝对像素：初始按比例设宽；手动拖拽后存比例；
    //     窗口缩放时按已存比例同步伸缩。未传 ratioKey 则沿用旧的绝对像素行为。
    function attachResize(card, key, minW, minH, ratioKey) {
    minW = minW || 240; minH = minH || 160;
        var AM_RDEF = 0.34;   // 默认面板宽占视口比例
        function applyRatioBar(r) {
            try { localStorage.setItem(ratioKey, String(Math.max(0.1, Math.min(1, r)))); } catch (e) {}
        }
        function readRatio() {
            if (!ratioKey) return null;
            try {
                var rr = parseFloat(localStorage.getItem(ratioKey));
                if (rr > 0 && rr <= 1) return rr;
                var saved = JSON.parse(localStorage.getItem(key) || 'null');   // 旧像素迁移
                if (saved && saved.w) return Math.max(0.1, Math.min(1, saved.w / (window.innerWidth || 1)));
            } catch (e) {}
            return AM_RDEF;
        }
        var ratio = readRatio();
        if (ratioKey) {
            var wR = Math.max(minW, Math.min(Math.round(ratio * window.innerWidth), window.innerWidth - 8));
            card.style.width = wR + 'px';
        } else {
            try {
                var saved = JSON.parse(localStorage.getItem(key) || 'null');
                if (saved && saved.w) card.style.width = saved.w + 'px';
                if (saved && saved.h) { card.style.height = saved.h + 'px'; card.style.maxHeight = 'none'; }
            } catch (e) {}
        }
        function mk(css, cursor, dirs) {
            var h = document.createElement('div');
            h.style.cssText = 'position:absolute;' + css + ';z-index:12;cursor:' + cursor + ';';
            h.addEventListener('mousedown', function (e) { drag(h, dirs, e); });
            card.appendChild(h);
        }
        var T = '8px', S = '8px';
        mk('left:0;top:0;width:100%;height:' + T, 'ns-resize', 'n');
        mk('left:0;bottom:0;width:100%;height:' + S, 'ns-resize', 's');
        mk('left:0;top:0;width:' + S + ';height:100%', 'ew-resize', 'w');
        mk('right:0;top:0;width:' + T + ';height:100%', 'ew-resize', 'e');
        mk('left:0;top:0;width:12px;height:12px', 'nwse-resize', 'nw');
        mk('right:0;top:0;width:12px;height:12px', 'nesw-resize', 'ne');
        mk('left:0;bottom:0;width:12px;height:12px', 'nesw-resize', 'sw');
        mk('right:0;bottom:0;width:12px;height:12px', 'nwse-resize', 'se');
        function drag(h, dirs, e) {
            e.preventDefault(); e.stopPropagation();
            var sx = e.clientX, sy = e.clientY;
            var st = { l: card.offsetLeft, t: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight };
            document.body.style.userSelect = 'none';
            function mv(ev) {
                var dx = ev.clientX - sx, dy = ev.clientY - sy;
                var L = st.l, Tp = st.t, W = st.w, H = st.h;
                if (/e/.test(dirs)) W = st.w + dx;
                if (/s/.test(dirs)) H = st.h + dy;
                if (/w/.test(dirs)) { W = st.w - dx; L = st.l + dx; }
                if (/n/.test(dirs)) { H = st.h - dy; Tp = st.t + dy; }
                if (W < minW) { if (/w/.test(dirs)) L = st.l + (st.w - minW); W = minW; }
                if (H < minH) { if (/n/.test(dirs)) Tp = st.t + (st.h - minH); H = minH; }
                card.style.left = L + 'px'; card.style.top = Tp + 'px';
                card.style.width = W + 'px'; card.style.height = H + 'px'; card.style.maxHeight = 'none';
            }
            function up() {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', mv);
                document.removeEventListener('mouseup', up);
                if (ratioKey) applyRatioBar(card.offsetWidth / (window.innerWidth || 1));   // 拖拽结果折算为比例记忆
                else { try { localStorage.setItem(key, JSON.stringify({ w: card.offsetWidth, h: card.offsetHeight })); } catch (err) {} }
            }
            document.addEventListener('mousemove', mv);
            document.addEventListener('mouseup', up);
        }
        // 窗口尺寸变化：按已存比例同步伸缩宽度（保留手动拖拽产生的新比例）
        if (ratioKey) {
            window.addEventListener('resize', function () {
                if (!card || !document.body.contains(card)) return;
                var rr = parseFloat(localStorage.getItem(ratioKey)) || AM_RDEF;
                card.style.width = Math.max(minW, Math.min(Math.round(rr * window.innerWidth), window.innerWidth - 8)) + 'px';
            });
        }
    }
    function mountLeft(card) {
        try { card.style.display = 'none'; } catch (e) {}
        var inserted = false;
        function dock() {
            if (inserted) return;
            var col = document.querySelector('.comm-layout-column');
            var nav = document.querySelector('nav, [class*="siteforceNavigationBar"]');
            if (col) {
                var br = col.getBoundingClientRect();
                var rightSpace = window.innerWidth - br.right;   // 面板停靠最右侧，占据右侧栏外侧区域
                var GAP = 14;
                var w = Math.max(300, rightSpace - GAP - 8);
                var top = nav ? (nav.getBoundingClientRect().bottom + 24) : 150;
                card.style.cssText = 'position:fixed;right:' + GAP + 'px;top:' + top + 'px;z-index:999999;'
                    + 'width:' + w + 'px;max-height:calc(100vh - ' + top + 'px - 24px);overflow:auto;'
                    + 'box-sizing:border-box;margin:0;font-family:inherit;font-size:0.8125rem;color:#181818;'
                    + 'box-shadow:0 1px 3px rgba(0,0,0,.1);border:1px solid #0b5cab;';
                (document.body || document.documentElement).appendChild(card);
                card.style.display = '';
                inserted = true;
            } else { setTimeout(dock, 500); }
        }
        dock();
        setTimeout(function () {
            if (!inserted) { (document.body || document.documentElement).appendChild(card); card.style.display = ''; inserted = true; }
        }, 12000);
    }
    // 拖拽标题栏移动整卡（鼠标拖动改 left/top，摆脱 right 定位跟随）；坐标持久化，刷新恢复。
    // 面板是 position:fixed，getBoundingClientRect 即视口坐标，可直接当 left/top 用。
    function attachDrag(handle, card, key) {
        if (!handle || !card) return;
        try {
            var saved = JSON.parse(localStorage.getItem(key) || 'null');
            if (saved && saved.left != null && saved.top != null) {
                card.style.right = 'auto';
                card.style.left = Math.round(saved.left) + 'px';
                card.style.top = Math.round(saved.top) + 'px';
            }
        } catch (e) {}
        handle.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return;
            e.preventDefault(); e.stopPropagation();
            var sx = e.clientX, sy = e.clientY;
            var rect = card.getBoundingClientRect();
            var ox = rect.left, oy = rect.top;
            document.body.style.userSelect = 'none';
            function mv(ev) {
                card.style.right = 'auto';
                card.style.left = Math.round(ox + (ev.clientX - sx)) + 'px';
                card.style.top = Math.round(oy + (ev.clientY - sy)) + 'px';
            }
            function up() {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', mv);
                document.removeEventListener('mouseup', up);
                try { localStorage.setItem(key, JSON.stringify({ left: parseInt(card.style.left, 10), top: parseInt(card.style.top, 10) })); } catch (err) {}
            }
            document.addEventListener('mousemove', mv);
            document.addEventListener('mouseup', up);
        });
    }
    // 目标页判定
    function isTarget() {
        if (!/sfcommunity\.mkt01\.worldfirst\.com\.cn/i.test(location.host)) return false;
        var p = location.pathname;
        if (/\/wecom-chat-workbench\/?$/i.test(p)) return true;
        // wecom-chat-history 详情页：若末段是 wch 记录 ID（如 /wecom-chat-history/<会话>/wch00006371）则不注入面板，只看列表/非 wch 详情
        if (/\/wecom-chat-history\/[^/]+\/[^/]+$/i.test(p) && !/\/wecom-chat-history\/[^/]+\/wch[0-9]+$/i.test(p)) return true;
        // wecom-chat-log 页面一律不注入 AM工作台面板（例如 /wecom-chat-log/<记录Id>/detail）—— 用户明确要求 wecom-chat-log 界面不显示。
        return false;
    }


    // =====================================================================
    // 面板主体：双 Tab
    // =====================================================================
    function initPanel() {
        try { console.log('[SF-AM] initPanel called on ' + location.pathname); } catch (e) {}
        var panel = document.createElement('article');
        panel.setAttribute('data-role', 'sfampanel');
        panel.setAttribute('class', 'slds-card sf-am-card');
        panel.style.cssText = 'box-sizing:border-box;width:auto;max-width:none;margin:0;font-family:inherit;font-size:0.8125rem;color:#181818;';
        panel.innerHTML =
            '<div class="slds-card__header slds-grid slds-grid_align-spread" style="padding-top:0.6rem;padding-bottom:0.4rem;">' +
                '<div data-role="amdrag" title="拖动移动面板" style="display:flex;align-items:center;gap:6px;cursor:grab;user-select:none;">' +
                    '<span style="color:#8792a2;font-size:0.8rem;">⠿</span>' +
                    '<div class="slds-media" style="margin:0;pointer-events:none;"><div class="slds-media__body" style="padding-top:1px;">' +
                        '<h2 class="slds-card__header-title"><span style="color:#032d60;text-decoration:none;font-size:0.875rem;font-weight:700;">SF-AM 工作台</span></h2>' +
                    '</div></div>' +
                    '<span data-role="amstatus" style="font-size:0.7rem;color:#5e718d;font-weight:600;align-self:center;">检查中…</span>' +
                '</div>' +
            '</div>' +
            '<div class="slds-card__body" data-role="ambody" style="padding:0.25rem 1rem 0.75rem;"></div>';
        mountLeft(panel);
        attachResize(panel, 'sf_am_panel_size', 320, 160, 'sf_am_panel_width_ratio');
        var dragH = panel.querySelector('[data-role=amdrag]');
        attachDrag(dragH, panel, 'sf_am_panel_pos');

        var statusEl = panel.querySelector('[data-role=amstatus]');
        var bodyEl = panel.querySelector('[data-role=ambody]');
        function status(t) { try { if (statusEl) statusEl.textContent = t; } catch (e) {} }

        // ---------- AM工作台（卡片默认展开 + AI表格同款字段筛选）----------
        var amState = { records: [], fidByName: {}, id2type: {}, fid2name: {}, fid2nameRev: {}, curFiltersJson: null,
            cursor: null, done: false, busy: false, reqIds: [], pageSize: 100, curAm: '',
            isyncMap: null, isyncMapSync: null, isyncMapLoaded: false, isyncMapStale: false };
        var amHostNode = null;         // 卡片列表容器（容纳筛 bar + 卡片）
        var amCardsWrap = null;        // 卡片区（只重填这里，筛 bar 不受影响）
        var amMoreBar = null;          // 「加载更多」按钮条（懒加载分页）
        var amFilterBar = null;        // AI表格同款的顶部筛选条
        var curFilters = {};           // { fid: {type, mode, text|values|min|max|start|end} }
        var amOnlyToday = true;      // 「仅看近两天」快捷筛选开关：默认开启，过滤结束时间=前天/昨天的记录
        var amUnreviewed = true;     // 「未审阅」快捷筛选开关：默认开启，只展示「WCL已审阅」为空的记录
        var amAutoRefresh = true;    // 自动刷新：强制开启，每 30 秒自动重载当前数据（不规则关闭；仍走本地缓存优先，不强制远程）
        var amLastRefresh = '';      // 最后刷新时刻（供标志显示）
        // 「AM日常打标」/「每周汇见+金融假日历」视图层专注筛选（互斥单选）：
        //   'daily'=AM日常打标，仅展示「是否需要AM关注=Yes」；'week'=每周汇见，仅展示「是否需要AM关注=No」；''=两关（不限制关注）。默认 daily。
        var amFocusMode = 'daily';
        var amCols = [];               // {name, fid} 展示列（TAB_AM.show 子集）
        var amAllCols = [];            // {name, fid, type} 全字段候选取（含公式/关联列，供筛选条）
        var amPage = 1, amPageSize = 10;   // 卡片分页：页码（1 起）+ 每页条数（默认 10，底部可手动调到 20）
        var amPagerTop = null;         // 顶部工具条：仅「一键打开本页全部 WCL 链接」
        var amPagerBottom = null;      // 底部工具条：上一页 | 页码/总数 | 下一页 | 每页条数
        var AM_PAGE_SIZES = [10, 20];  // 每页条数选项：10（默认）或 20
        // 群表匹配回填 IsSyncSF：会话表的 IsSyncSF 是 filterUp 公式列（桥端计算没就绪读不到），
        // 但它的来源是群注册表 lmNe094 的 IsSyncSF(singleSelect，稳定)。按会话表 群名 精确过滤
        // 群表(eq)取回该群的 IsSyncSF 稳定值，写回会话记录，使 presetPass 能 applied、筛选有数据。
        // 只做 IsSyncSF；群表固定每页100行，但用 eq 精确取单群，不触碰 1.3 万全量。
        var GROUP_BASE = 'PwkYGxZV3ZkOOQXKu9vnDP62WAgozOKL';   // 与 TAB_AM 同库
        var GROUP_TABLE = 'lmNe094';                            // 群注册表
        var GROUP_FNAME = 'U7vPQr9';                            // 群表 群名(text)，匹配键（与会话表 群名 一致）
        var GROUP_FISYNC = 'T5xehUE';                           // 群表 IsSyncSF(singleSelect)
        function backfillIsSyncFromGroup(rows) {
            if (!rows || !rows.length) return Promise.resolve();
            var sessNameFid = amState.fidByName['群名'];        // 会话表 群名 text（展示列，主请求已读回）
            var issyncFid = amState.fidByName['IsSyncSF'];      // 会话表 IsSyncSF (filterUp, 回填展示/筛选)
            if (!sessNameFid || !issyncFid) return Promise.resolve();
            // 1) 收集当前命中会话里出现过的唯一 群名
            var gnames = [], seenName = {};
            rows.forEach(function (r) {
                var v = (r.cells || {})[sessNameFid];
                if (v == null) return;
                var s = typeof v === 'object' ? (v.name !== undefined ? String(v.name) : (v.text || String(v.value != null ? v.value : ''))) : String(v);
                s = String(s || '').trim();
                if (s && !seenName[s]) { seenName[s] = true; gnames.push(s); }
            });
            if (!gnames.length) return Promise.resolve();
            // 2) 并发 eq 到群表取 IsSyncSF：桥端每个请求固定 ~4s（后端延迟，过滤不加速），
            //    且会话表几乎每条群名都不同，串行会累计到几分钟（如 50 行≈49 群名≈3 分钟）。
            //    改成有界并发（CONC 路）摊平延迟，并对「群名→IsSyncSF」做缓存，跨批/跨次查询复用，避免重复调桥。
            var CONC = 6;                     // 并发路数：桥端固定每请求 ~4s，6 路并发 ≈ 摊到 ~0.7s/群名
            var cache = amState.isyncCache || (amState.isyncCache = {});   // { gname: 'Yes'/'No'/'' }
            var queue = gnames.slice(), startAll = Date.now();
            function lookup(gname) {
                if (Object.prototype.hasOwnProperty.call(cache, gname)) return Promise.resolve(cache[gname]);
                var flt = JSON.stringify({ operator: 'and', operands: [{ operator: 'eq', operands: [GROUP_FNAME, gname] }] });
                return bridgeGet('/records?base=' + encodeURIComponent(GROUP_BASE) + '&table=' + encodeURIComponent(GROUP_TABLE) +
                    '&limit=3&fieldIds=' + encodeURIComponent(GROUP_FNAME + ',' + GROUP_FISYNC) +
                    '&filters=' + encodeURIComponent(flt)).then(function (res) {
                    var sync = '';
                    if (res && res.code === 0 && res.data && res.data.records && res.data.records.length) {
                        var grpSync = (res.data.records[0].cells || {})[GROUP_FISYNC];     // singleSelect → {name:'Yes'/'No'} 或 'Yes'
                        if (grpSync != null) {
                            var nm = grpSync && typeof grpSync === 'object' && grpSync.name !== undefined ? grpSync.name : String(grpSync);
                            sync = String(nm || '');
                        }
                    }
                    cache[gname] = sync;   // 缓存（'' 也缓存，避免反复查查不到的群名）
                    return sync;
                }).catch(function () { cache[gname] = ''; return ''; });
            }
            // 有界并发 worker：从队尾取群名查找，写回所有同名会话
            function worker() {
                var gname = queue.shift();
                if (gname === undefined) return Promise.resolve();
                return lookup(gname).then(function (sync) {
                    if (sync) {
                        var norm = { name: sync };   // cellTextify → 'yes'/'no'，presetPass eq 'Yes' 可命中
                        rows.forEach(function (r) {
                            var v = (r.cells || {})[sessNameFid];
                            var s2 = v != null ? String(typeof v === 'object' ? (v.name !== undefined ? v.name : (v.text || '')) : v) : '';
                            if (s2 === gname) { r.cells = r.cells || {}; r.cells[issyncFid] = norm; }
                        });
                    }
                    return worker();   // 处理下一个
                });
            }
            var w = [], i;
            for (i = 0; i < Math.min(CONC, queue.length) && queue.length; i++) w.push(worker());
            return Promise.all(w).then(function () {
                // 调试：可用 console.log 看每批匹配耗时（1 行）
                // console.log('[SF-AM] isync backfill ' + gnames.length + ' 群名 took ' + ((Date.now() - startAll) / 1000).toFixed(1) + 's');
            });
        }
        var amQueryWrap = document.createElement('div');
        var amCurLogin = '';   // 当前登录账号名（仅按此取数，无手动搜索框）
        function renderAmTab() {
            bodyEl.innerHTML = '';
            bodyEl.appendChild(amQueryWrap);
            if (amHostNode) bodyEl.appendChild(amHostNode);
            else bodyEl.innerHTML += '<div data-role="amhint" style="padding:8px;color:#8792a2">仅按当前登录账号取数…</div>';
        }
        // 当前账号指示条（只读，无输入框/查询按钮）
        amQueryWrap.innerHTML =
            '<div class="slds-form-element" style="margin:0 0 0.5rem;">' +
                '<div class="slds-form-element__control" style="display:flex;gap:6px;align-items:center;">' +
                    '<span data-role="amlogin" style="flex:1;padding:0 8px;height:2rem;line-height:2rem;border:1px solid #e5e5e5;border-radius:4px;background:#fafafa;color:#1f2329;font-size:0.8rem;">当前账号：…</span>' +
                '</div>' +
            '</div>';
        function amSetLoginLabel(n) {
            var el = amQueryWrap.querySelector('[data-role=amlogin]');
            if (el) el.textContent = n ? ('当前账号：' + n) : '当前账号：未识别';
        }

        // ---------- AI表格同款的字段筛选（类型判定/候选/匹配）----------
        function amIsSelType(t) { return t === 'singleSelect' || t === 'multipleSelect'; }
        function amIsNumType(t) { return t === 'number'; }
        function amIsDateType(t) { return t === 'date' || t === 'createdTime' || t === 'lastModifiedTime'; }
        function amfname(fid) { return amState.fid2name[fid] || fid; }
        function amHasActiveFilter() { for (var k in curFilters) { if (curFilters[k]) return true; } return false; }
        function amColCandidates(fid) {
            var seen = {};
            (amState.records || []).forEach(function (r) {
                if (!r || !r.cells) return;
                var v = r.cells[fid];
                var s = '';
                if (v == null) { s = '(空)'; }
                else {
                    var arr = Array.isArray(v) ? v : [v];
                    var parts = arr.map(function (x) { return renderVal(x); }).filter(function (p) { return p !== ''; });
                    s = parts.length ? parts.join(' / ') : '(空)';
                }
                if (!seen[s]) seen[s] = 0;
                seen[s]++;
            });
            return seen;
        }
        // 单条记录某列原始值数组（用于选项/关键字/范围匹配）
        function amColRawVals(fid, rrec) {
            if (!rrec || !rrec.cells) return [];
            var v = rrec.cells[fid];
            if (v == null) return [];
            if (Array.isArray(v)) { var out = []; v.forEach(function (x) { var s = renderVal(x); if (s !== '') out.push(s); }); return out; }
            var s = renderVal(v);
            return s === '' ? [] : [s];
        }
        function amRowMatch(fid, f, rrec) {
            var vals = amColRawVals(fid, rrec).map(function (s) { return s.toLowerCase(); });
            var t = amState.id2type[fid];
            if (t === 'text' || t === 'richText' || t === 'url' || t === 'formula' || t === 'filterUp') {
                if (f.mode === 'empty') return vals.length === 0 || vals.every(function (s) { return s === ''; });
                if (f.mode === 'notEmpty') return vals.some(function (s) { return s !== ''; });
                if (f.text == null || f.text === '') return true;
                var kw = String(f.text).toLowerCase();
                if (f.mode === 'notContain') return !vals.some(function (s) { return s.indexOf(kw) !== -1; });
                return vals.some(function (s) { return s.indexOf(kw) !== -1; });
            }
            if (t === 'number') {
                var num = parseFloat(vals[0]);
                if (isNaN(num)) return false;
                if (f.min != null && num < f.min) return false;
                if (f.max != null && num > f.max) return false;
                return true;
            }
            if (amIsDateType(t)) {
                if (f.start || f.end) {
                    var d = parseFloat((vals[0] || '').replace(/[^\d]/g, '').slice(0, 8));
                    if (isNaN(d)) return false;
                    if (f.start) { var s = String(f.start).replace(/-/g, ''); if (d < parseFloat(s)) return false; }
                    if (f.end) { var e = String(f.end).replace(/-/g, ''); if (d > parseFloat(e)) return false; }
                }
                return true;
            }
            if (f.values && f.values.length) {
                var want2 = f.values.map(function (s) { return String(s).toLowerCase(); });
                var hasEmpty = want2.indexOf('(空)') !== -1;
                var isEmptyRow = vals.length === 0;
                if (hasEmpty) {
                    // “(空)”=筛该字段为空的记录；单独勾选则只留空记录，与其他值并存时做“或”合并
                    var others = want2.filter(function (w) { return w !== '(空)'; });
                    if (!others.length) return isEmptyRow;
                    if (isEmptyRow) return true;
                    return others.some(function (w) { return vals.some(function (v) { return v.indexOf(w) !== -1; }); });
                }
                return want2.some(function (w) { return vals.some(function (v) { return v.indexOf(w) !== -1; }); });
            }
            return true;
        }
        function amCurFilterDesc(fid) {
            var f = curFilters[fid];
            if (!f) return '';
            if (f.mode === 'empty') return '为空';
            if (f.mode === 'notEmpty') return '不为空';
            if (f.mode === 'notContain') return '不含"' + f.text + '"';
            if (f.text != null && f.text !== '') return '含"' + f.text + '"';
            if (f.min != null || f.max != null) return (f.min == null ? '≤' + f.max : (f.max == null ? '≥' + f.min : f.min + '~' + f.max));
            if (f.start || f.end) return (f.start || '') + '~' + (f.end || '');
            if (f.values && f.values.length) return '∈ ' + f.values.map(function (v) { return v === '(空)' ? '为空' : v; }).join('|');
            return '';
        }

        function fieldVal(rec, nm) {
            var fid = amState.fidByName[nm];
            var raw = (fid != null && rec.cells) ? rec.cells[fid] : null;
            if (nm === 'WCL链接' && raw && typeof raw === 'object' && raw.link) return raw.text || raw.link;
            var v = cellValue(raw);
            if (!v) return '';
            var ns = listValues(raw);
            return ns.length ? ns.join(' / ') : v;
        }
        // 尽力而为 PRESET
        function rawCellVal(rec, nm) { var f = amState.fidByName[nm]; return (f != null && rec.cells) ? rec.cells[f] : null; }
        function cellTextify(v) {
            if (v == null) return '';
            var arr = [];
            var s = cellValue(v); if (s) arr.push(s);
            listValues(v).forEach(function (x) { arr.push(String(x)); });
            return arr.join(' ').toLowerCase();
        }
        function presetKnown(raw) {
            return !(raw == null || raw === '' || (Array.isArray(raw) && !raw.length)
                || (typeof raw === 'object' && raw.value === undefined && raw.name === undefined && !raw.link));
        }
        function presetPass(rec, preset) {
            var list = preset || PRESET;
            var applied = 0;
            var ok = list.every(function (p) {
                var raw = rawCellVal(rec, p.name);
                if (!presetKnown(raw)) return true;
                applied++;
                var low = cellTextify(raw);
                if (p.op === 'exist') return (low !== '');
                if (p.op === 'eq') return (low.indexOf(String(p.val).toLowerCase()) >= 0);
                if (p.op === 'notContain') return (low.indexOf(String(p.val).toLowerCase()) < 0);
                return true;
            });
            return { pass: ok, applied: applied };
        }
        // 视图层「需要AM关注」判定（互斥单选）：
        //   amFocusMode='daily' 只展示关注=Yes（AM日常打标）；='week' 只展示关注=No（每周汇见）；='' 两关不限。
        // 未知/空（无会话全文，无法本地判定）→ 放行（与预设尽力而为一致）。
        function amIsFocusOk(r) {
            var raw = rawCellVal(r, '是否需要AM关注');
            if (!presetKnown(raw)) return true;
            var low = cellTextify(raw);
            if (amFocusMode === 'week') return low.indexOf('no') >= 0;   // 每周汇见：仅留 No
            if (amFocusMode === 'daily') return low.indexOf('yes') >= 0; // AM日常打标：仅留 Yes
            return true;   // 两关：不限
        }
        // 「未审阅」判定：WCL已审阅 为空（无值/空串）即视为未审阅。
        function amIsUnreviewed(r) {
            var fid = amState.fidByName['WCL已审阅'];
            if (fid == null || !r || !r.cells || r.cells[fid] == null) return true;   // 字段缺失/无值 → 视为未审阅
            return cellTextify(r.cells[fid]) === '';
        }

        // 读取当前登录账号显示名（SF 社区 Aura 全局值提供器 $User）。
        // 返回 returnValue.userDisplayName / Name / displayName 中可用的一个，读不到返回 ''。
        function resolveCurrentUserName() {
            try {
                if (window.$A && window.$A.get) {
                    // $A.get("$User") 拿当前登录用户对象（社区标准接口，字段常为 Name / displayName / UserName）
                    var u = window.$A.get('$User');
                    if (u) {
                        var n = u.displayName || u.Name || u.name || u.UserName || u.userDisplayName || '';
                        if (n && String(n).trim()) return String(n).trim();
                    }
                    // 兜底：直接取 $User.Name / $User.UserName
                    ['Name', 'displayName', 'UserName'].forEach(function (f) {
                        try { var v = window.$A.get('$User.' + f); if (v && String(v).trim() && !String(v).trim().match(/^Guest/i)) { if (!n) n = v; } } catch (e2) {}
                    });
                    return String(n || '').trim();
                }
            } catch (e) {}
            // 最后兜底：从页面顶部可能存在的当前用户身份节点读取（社区通常把名字渲到头像旁）
            try {
                var el = document.querySelector('[data-role="sfampanel"]') || document;
                var cand = el.querySelector('[data-role="curuser"]') || document.querySelector('.profile-name, .slds-text-title, [class*="currentUser"], [data-aura-class*="User"]');
                if (cand) { var t = String(cand.textContent || '').trim(); if (t && t.length < 40) return t; }
            } catch (e3) {}
            return '';
        }
        function doAmQuery() {
            var am = (amCurLogin || '').trim();
            if (!am) { status('未识别当前登录账号'); return; }
            amState.curAm = am;   // 仅按当前登录账号取数（无手动搜索）
            status('按当前账号 "' + am + '" 查询…');
            var fid = amState.fidByName['AM'];
            var filtersJson = null;
            if (fid) filtersJson = JSON.stringify({ operator: 'and', operands: [{ operator: 'contain', operands: [fid, am] }] });
            // 主请求读「展示列 + PRESET 预设筛选列」的稳定字段（非公式），保证快速；
            // 这些名称里的公式/关联列委托给「定向补读」（稳定路径，见 backfillFormulas），
            // 避免公式列混入主请求触发 calc-not-ready 整体剔除 → 空 → 筛不出。
            // 主请求的稳定字段集合：展示列 + PRESET 稳定列。群名(匹配键)已在展示列表、IsSyncSF 由群表 eq 回填，均无需额外并入。
            // 注意：PRESET 里的公式/关联列（结束日是否不早于StartSyncDate / 是否需要AM关注 / AM_Roster / IsSyncSF）
            // 桥端实测返回 Calc fields are not ready，定向补读也读不到，反而逐列全表翻读拖慢加载。
            // 因此这些公式列一律不进 formulaIds（不做启动补读），IsSyncSF 改由群表 eq 稳定回填，其余随它空着由 preset 跳过。
            var wantFields = TAB_AM.show.concat(TAB_AM.fetchExtra || []).concat(PRESET.map(function (p) { return p.name; }));
            var reqIds = [], formulaIds = [];
            wantFields.forEach(function (nm) {
                var f = amState.fidByName[nm]; if (!f) return;
                var t = amState.id2type[f] || 'text';
                if (nm === 'IsSyncSF' || (/formula|filterUp/.test(t) && nm !== '是否需要AM关注')) return;   // IsSyncSF 走群表回填；「是否需要AM关注」公式列桥端经 fieldIds 可读真值，特批放行进主请求；其余公式列读不到、跳过补读
                if (reqIds.indexOf(f) === -1) reqIds.push(f);
            });
            amState.curFiltersJson = filtersJson;   // 供按需补读复用同一过滤条件
            amState.reqIds = reqIds;                // 懒加载分页复用同一字段白名单
            // 清空状态，由 amLoadMore 自动翻页读完全部再展示（pageSize=100）
            amState.records = [];
            amState.cursor = null;
            amState.done = false;
            amState.busy = false;
            amState.pages = 0;
            amPage = 1;
            ensureAmHost();   // 首次构建筛选条 + 卡片容器（filter bar + 卡片区一次性建立）
            renderAmCards();
            amLoadMore();
        }
        // 自动刷新：默认每 60s 自动重载当前数据。仍走「本地缓存优先」取数（见 amLoadMore/amLocalSnapshot），
        // 不强制转远程，避免给 AI 表格后端增加负载；审阅状态等写回已同步进本地缓存（applyDirty），刷新即反映。
        // 面板卸载/关闭自动刷新时停止空转。
        var amRefreshTimer = null;
        function startAmAutoRefresh() {
            if (amRefreshTimer) return;
            amRefreshTimer = setInterval(function () {
                try {
                    if (!document.querySelector('[data-role="sfampanel"]')) return; // 面板已卸载
                    if (amState.busy) return;                          // 上一次拉取还在进行，跳过本轮
                    if (!(amCurLogin || '').trim()) return;            // 未取到账号
                    var d = new Date();
                    var p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
                    amLastRefresh = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
                    refreshAmFilterBar();                              // 更新「刷新 HH:MM:SS」显示
                    doAmQuery();                                       // 触发重载（内部走 amLoadMore → 本地优先）
                } catch (e) {}
            }, 30000);
        }
        // 懒加载分页：会话数据始终远程逐页拉取；IsSyncSF 改从本地群映射缓存匹配（替代远程逐群 eq）。
// 首次调用建立 amState.isyncMap：桥本地 /cache/isync 的 群名→IsSyncSF 映射；读不到则置空（匹配跳过=尽力而为）。
        function amEnsureIsyncMap() {
            if (amState.isyncMapLoaded) return Promise.resolve();
            amState.isyncMapLoaded = true;
            return bridgeGet('/cache/isync').then(function (res) {
                if (res && res.code === 0 && res.map) {
                    amState.isyncMap = res.map;
                    amState.isyncMapSync = (res.mapStartSync && Object.keys(res.mapStartSync).length) ? res.mapStartSync : null;
                    amState.isyncMapStale = !!res.stale;
                } else { amState.isyncMap = null; amState.isyncMapSync = null; }
            }).catch(function () { amState.isyncMap = null; amState.isyncMapSync = null; });
        }
        // 解析 ISO/常见日期串 → [Y,M,D]；无法解析返回 null
        function amDateParts(v) {
            if (v == null) return null;
            var m = String(v).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
            if (!m) return null;
            return [ +m[1], +m[2], +m[3] ];
        }
        // a < b（日期数组 [Y,M,D]，仅比大小需要的部分）
        function amDateLess(a, b) {
            for (var i = 0; i < 3; i++) { if (a[i] < b[i]) return true; if (a[i] > b[i]) return false; }
            return false;
        }
        // 从本地映射给一批会话回填可筛字段：IsSyncSF（map）+「结束日是否不早于StartSyncDate」（mapStartSync，本地复现公式）。
        // 群名在 map 内才回填；不在/无缓存跳过（尽力而为）。
        function backfillIsyncLocal(rows) {
            var map = amState.isyncMap;
            var mapSync = amState.isyncMapSync;
            var sessNameFid = amState.fidByName['群名'];
            var issyncFid = amState.fidByName['IsSyncSF'];
            var startFid = amState.fidByName['开始时间'];
            var endFid = amState.fidByName['结束时间'];
            var resultFid = amState.fidByName['结束日是否不早于StartSyncDate'];
            if (!sessNameFid) return;
            rows.forEach(function (r) {
                var v = (r.cells || {})[sessNameFid];
                if (v == null) return;
                var name = typeof v === 'object' ? (v.name !== undefined ? String(v.name) : (v.text || '')) : String(v);
                name = String(name || '').trim();
                if (!name) return;
                r.cells = r.cells || {};
                // IsSyncSF（singleSelect 稳定，cellTextify → 'yes'/'no'，preset eq 'Yes' 命中）
                if (issyncFid && map) {
                    var sync = map[name];
                    if (sync !== undefined && sync !== '' && sync !== null) r.cells[issyncFid] = { name: sync };
                }
                // 「结束日是否不早于StartSyncDate」本地复现：IFERROR( IF(结束时间空?开始时间:结束时间) < StartSyncDate日期, "No","Yes" )
                if (resultFid && mapSync) {
                    var ss = mapSync[name];
                    var sParts = ss ? amDateParts(ss) : null;
                    if (sParts) {
                        var endRaw = r.cells[endFid];
                        if (endRaw == null || endRaw === '') endRaw = r.cells[startFid];
                        var eParts = endRaw ? amDateParts(endRaw) : null;
                        if (eParts) r.cells[resultFid] = { name: amDateLess(eParts, sParts) ? 'No' : 'Yes' };
                    }
                }
            });
        }
        // 本地复算「是否需要AM关注」：公式 = IF(OR(REGEXTEST(会话全文,"请提前做好资金安排"),
        //   REGEXTEST(会话全文,"每周汇见")), "No", "Yes")。来自 AI 表格公式列（跨字段计算，桥端读不到），
        // 改由本地用个人缓存里的「会话全文」复算，使 presetPass eq 'Yes' 可命中。
        // 依赖 rec.cells[全文字段] 非空；空则跳过（尽力而为，等远端字段就绪或缓存补拉后重查）。
        function backfillNeedAmAttention(rows) {
            var fullFid = amState.fidByName['会话全文'];
            var attFid = amState.fidByName['是否需要AM关注'];
            if (!fullFid || !attFid) return;
            rows.forEach(function (r) {
                if (!r || !r.cells) return;
                var fullCell = r.cells[fullFid];
                var full = (fullCell == null) ? '' : String(typeof fullCell === 'object'
                    ? (fullCell.text !== undefined ? fullCell.text
                        : (fullCell.markdown !== undefined ? fullCell.markdown   // richText 值常为 {markdown:...}；只取 text/value 会漏 → 复算失败 → week 全放行
                            : (fullCell.value != null ? String(fullCell.value) : '')))
                    : fullCell);
                if (!full) return;   // 无会话全文 → 无法本地判定，跳过（preset 顺势放行）
                var no = (/请提前做好资金安排/.test(full)) || (/每周汇见/.test(full));
                r.cells[attFid] = { name: no ? 'No' : 'Yes' };
            });
        }
        // 自动翻页加载：会话数据始终远程逐页拉取；IsSyncSF 从本地群映射匹配（替代远程逐群 eq）。
        // pageSize=100，自动循环翻完所有页直到读完，无需点击「加载更多」；进度实时刷新。
        // 数据源：优先本地个人预热缓存（归属当前 AM 的记录，秒回、不碰远程）。命中则一次读完；
        // 缓存未命中/为空/该 AM 未预热 → 回退远程逐页（former 行为）。本地缓存里的记录结构与远程一致
        // （r.cells[fid]），且已含展示 8 列 + 会话全文（供本地复算是否需要AM关注），可直接走 presetPass。
        function amLocalSnapshot(am) {
            if (!am) return Promise.resolve(null);   // 空=查全部，本地个人缓存按 AM 归属，无法覆盖「全部」→ 用远程
            return bridgeGet('/personal/cache?name=' + encodeURIComponent(am)).then(function (res) {
                if (!res || res.code !== 0 || !res.records || !res.records.length) return null;
                return { records: res.records, stale: !!res.stale };
            }).catch(function () { return null; });
        }
        // 远程回退：逐页拉取（former 行为），IsSyncSF/是否需要AM关注 均走本地回填 + 本地复算后 presetPass。
        function amRemoteTick() {
            var filtersJson = amState.curFiltersJson;
            return bridgePage(TAB_AM.base, TAB_AM.table, amState.cursor, amState.pageSize, filtersJson, amState.reqIds.join(',')).then(function (pg) {
                amState.cursor = pg.next ? pg.next : null;
                if (!amState.cursor) amState.done = true;    // 无下一页 → 全部读完
                var rows = pg.records || [];
                backfillIsyncLocal(rows);
                backfillNeedAmAttention(rows);
                var kept = rows.filter(function (r) { return presetPass(r, PRESET_BASE).pass; });
                if (kept.length) {
                    amState.records = amState.records.concat(kept).sort(function (a, b) { return String(amSortKey(b, '结束时间')).localeCompare(String(amSortKey(a, '结束时间'))); });
                }
                amState.pages = (amState.pages || 0) + 1;
                renderAmCards();
                status(amState.done ? '已全部加载 ' + amState.records.length + ' 条' : '已加载 ' + amState.records.length + ' 条（第 ' + amState.pages + ' 页…）');
                // 自动翻下一页，直到读完或达到安全页数上限
                if (!amState.done && (amState.pages < 2000)) return amRemoteTick();
            });
        }
        function amLoadMore() {
            if (amState.busy || amState.done) return;
            amState.busy = true;
            renderAmMoreBar();
            var seq = amState.isyncMapLoaded ? Promise.resolve() : amEnsureIsyncMap();
            return seq.then(function () {
                if (amState.done) return;
                // 本地优先：归属当前 AM 的记录若已预热，直接用本地快照，跳过远程逐页
                return amLocalSnapshot(amState.curAm).then(function (snap) {
                    if (snap) {
                        amState.cursor = null; amState.done = true;
                        var rows = snap.records;
                        backfillIsyncLocal(rows);
                        backfillNeedAmAttention(rows);
                        var kept = rows.filter(function (r) { return presetPass(r, PRESET_BASE).pass; });
                        if (kept.length) {
                            amState.records = amState.records.concat(kept).sort(function (a, b) { return String(amSortKey(b, '结束时间')).localeCompare(String(amSortKey(a, '结束时间'))); });
                        }
                        amState.pages = 1;
                        renderAmCards();
                        status('已加载 ' + amState.records.length + ' 条' + (snap.stale ? '（本地缓存稍旧）' : '（本地快照）'));
                        return;
                    }
                    // 本地未命中 → 回退远程逐页
                    return amRemoteTick();
                });
            }).then(function () {
                amState.busy = false;
                amState.done = true;   // 自动循环结束 = 全部读毕
                renderAmMoreBar();
            }).catch(function (e) {
                amState.busy = false;
                renderAmMoreBar();
                status('加载中断');
                bodyEl.innerHTML += '<div style="padding:8px;color:#b4540e;">' + escapeHtml((e && e.message) || String(e)) + '</div>';
            });
        }
        // 渲染加载进度条：done 显示已全部；busy 显示自动加载中；其它可点继续
        function renderAmMoreBar() {
            if (!amMoreBar) return;
            amMoreBar.innerHTML = amState.done
                ? '<span style="font-size:0.72rem;color:#8792a2;">已全部加载（共 ' + amState.records.length + ' 条）</span>'
                : '<span style="font-size:0.72rem;color:#1677ff;">' + (amState.busy ? '自动加载中…（已 ' + amState.records.length + ' 条）' : '点击继续加载') + '</span>';
        }
        function amSortKey(rec, nm) {
            var s = String(fieldVal(rec, nm) || '').trim();
            var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
            if (m) return 'D' + m[1] + ('0' + m[2]).slice(-2) + ('0' + m[3]).slice(-2);
            var num = parseFloat(s);
            if (!isNaN(num) && String(num) !== '') return 'N' + new Array(14 - String(Math.floor(num)).length).join('0') + num;
            return 'S' + s;
        }
        // （无手动搜索框/查询按钮：仅按当前登录账号自动取数）

        // ---------- 卡片宿主 + 顶部筛选条（兼容 AI表格交互：chips 编辑/删除、添加筛选）----------
        function ensureAmHost() {
            if (amHostNode) return;
            amCols = TAB_AM.show.filter(function (nm) { return amState.fidByName[nm]; }).map(function (nm) { return { name: nm, fid: amState.fidByName[nm] }; });
            // 全字段候选：不局限于展示列，包含公式/关联列等所有字段，供「添加筛选」选到任何可筛字段
            amAllCols = Object.keys(amState.fid2name || {}).map(function (fid) { return { name: amState.fid2name[fid], fid: fid, type: amState.id2type[fid] || 'text' }; });
            amHostNode = document.createElement('div');
            amHostNode.setAttribute('data-role', 'amhost');
            amHostNode.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
            // 顶部筛选条（AI表格同款：＋ 添加筛选 + chips + 命中数）
            amFilterBar = document.createElement('div');
            amFilterBar.setAttribute('data-role', 'amfilbar');
            amFilterBar.style.cssText = 'padding:6px 10px;font-size:0.76rem;background:#fff;border:1px solid #e5e5e5;border-radius:4px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
            amFilterBar.innerHTML =
                '<span style="color:#555">筛选：</span>' +
                '<button data-amvenue="add" title="添加筛选条件" style="padding:2px 10px;font-size:0.74rem;cursor:pointer;border:1px dashed #1677ff;border-radius:3px;background:#fff;color:#1677ff">＋ 添加筛选</button>' +
                '<span data-role="amchips" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"></span>' +
                '<span data-role="amlast" style="font-size:0.68rem;color:#bbb;margin-left:auto;margin-right:8px"></span>' +
                '<span data-role="aminfo" style="font-size:0.72rem;color:#999;font-weight:600"></span>';
            amHostNode.appendChild(amFilterBar);
            // 顶部工具条：仅「一键打开本页全部 WCL 链接」（逐批延迟打开）
            amPagerTop = document.createElement('div');
            amPagerTop.setAttribute('data-role', 'ampagertop');
            amPagerTop.style.cssText = 'padding:4px 10px;font-size:0.74rem;background:#fff;border:1px solid #e5e5e5;border-radius:4px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
            amPagerTop.innerHTML = '';
            amHostNode.appendChild(amPagerTop);
            amCardsWrap = document.createElement('div');
            amCardsWrap.setAttribute('data-role', 'amcards');
            amCardsWrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
            amHostNode.appendChild(amCardsWrap);
            // 折叠/展开：点击卡片头部切换详情体显示（事件委托，无需逐张绑定）
            amCardsWrap.addEventListener('click', function (e) {
                var toggle = e.target.closest('[data-am-toggle]');
                if (toggle) {
                    var card = toggle.closest('.sfam-card');
                    var body = card ? card.querySelector('.sfam-body') : null;
                    var arrow = toggle.querySelector('.sfam-arrow');
                    if (body) body.style.display = (body.style.display === 'none') ? 'block' : 'none';
                    if (arrow) arrow.textContent = (body && body.style.display === 'block') ? '▼' : '▶';
                }
            });
            amMoreBar = document.createElement('div');
            amMoreBar.setAttribute('data-role', 'ammore');
            amMoreBar.style.cssText = 'padding:2px 0;';
            amHostNode.appendChild(amMoreBar);
            // 底部工具条：分页（上一页 | 页码/总数 | 下一页 | 每页条数）
            amPagerBottom = document.createElement('div');
            amPagerBottom.setAttribute('data-role', 'ampagerbottom');
            amPagerBottom.style.cssText = 'padding:4px 10px;font-size:0.74rem;background:#fff;border:1px solid #e5e5e5;border-radius:4px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
            amPagerBottom.innerHTML = '';
            amHostNode.appendChild(amPagerBottom);
            renderAmTab();
            // 「加载更多」兜底：自动循环已无需点击；若中途中断，点击进度条可继续加载剩余页
            amMoreBar.addEventListener('click', function (e) {
                if (!amState.busy && !amState.done) amLoadMore();
            });
            // 筛选条事件
            amFilterBar.addEventListener('click', function (e) {
                var add = e.target.closest('[data-amvenue=add]');
                if (add) { openAmFilterEditor(''); return; }
                var ytd = e.target.closest('[data-role=amytd]');
                if (ytd) { amOnlyToday = !amOnlyToday; amPage = 1; renderAmCards(); return; }
                // 「AM日常打标」/「每周汇见」互斥单选：点中=切到该态（另一项自动关），再点一次=两关。
                var amdk = e.target.closest('[data-role=amdk]');
                if (amdk) { amFocusMode = (amFocusMode === 'daily') ? '' : 'daily'; amPage = 1; renderAmCards(); return; }
                var amwk = e.target.closest('[data-role=amwk]');
                if (amwk) { amFocusMode = (amFocusMode === 'week') ? '' : 'week'; amPage = 1; renderAmCards(); return; }
                // 「未审阅」开关：点击切换，只留 WCL已审阅 为空的记录
                var amur = e.target.closest('[data-role=amur]');
                if (amur) { amUnreviewed = !amUnreviewed; amPage = 1; renderAmCards(); return; }
                var chipdel = e.target.closest('[data-fchip-del]');
                if (chipdel) { delete curFilters[chipdel.getAttribute('data-fchip-del')]; amPage = 1; renderAmCards(); return; }
                var chip = e.target.closest('[data-fchip]');
                if (chip) { openAmFilterEditor(chip.getAttribute('data-fchip')); return; }
            });
            // 顶部工具条事件：一键打开本页全部 WCL 链接
            amPagerTop.addEventListener('click', function (e) {
                var open = e.target.closest('[data-am-openwcl]');
                if (open) { amOpenPageWcl(); return; }
            });
            // 底部工具条事件：上一页/下一页/每页条数
            amPagerBottom.addEventListener('click', function (e) {
                var prev = e.target.closest('[data-am-pager=prev]');
                if (prev) { amGoPage(amPage - 1); return; }
                var next = e.target.closest('[data-am-pager=next]');
                if (next) { amGoPage(amPage + 1); return; }
            });
            amPagerBottom.addEventListener('change', function (e) {
                var ps = e.target.closest('[data-am-pagesize]');
                if (ps) { amPageSize = Math.max(1, parseInt(ps.value, 10) || 20); amPage = 1; renderAmCards(); }
            });
            }
        // 「仅看近两天」判定：记录「结束时间」落在 前天或昨天（本地 前天00:00 到 今日00:00 之间）
        function amIsYesterday(rrec) {
            var eqfid = amState.fidByName['结束时间'];
            if (eqfid == null || !rrec || !rrec.cells || rrec.cells[eqfid] == null) return false;
            var v = rrec.cells[eqfid];
            var s = (v && typeof v === 'object' && v.value != null) ? v.value : v;
            if (s == null) return false;
            var d = new Date(String(s));
            if (isNaN(d.getTime())) return false;
            var now = new Date();
            var yStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2);   // 前天 00:00
            var yEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate());          // 今日 00:00
            return d >= yStart && d < yEnd;
        }
        // 渲染卡片（默认展开全部字段）+ 刷新顶部筛选条/chips/命中数
        function amFilteredList() {
            return amState.records.filter(function (r) {
                if (amOnlyToday && !amIsYesterday(r)) return false;
                if (amUnreviewed && !amIsUnreviewed(r)) return false;   // 「未审阅」开关：开启时只留 WCL已审阅 为空
                if (!amIsFocusOk(r)) return false;   // 视图层专注闸：daily=仅Yes / week=仅No / ''=不限；与「每周汇见」「AM日常打标」快捷开关联动
                for (var fid in curFilters) {
                    if (curFilters[fid] && !amRowMatch(fid, curFilters[fid], r)) return false;
                }
                return true;
            });
        }
        function amGoPage(p) {
            var min = 1, max = Math.max(1, Math.ceil(amFilteredList().length / amPageSize));
            amPage = Math.min(max, Math.max(min, p || 1));
            renderAmCards();
        }
        function renderAmCards() {
            if (!amHostNode) return;
            var list = amFilteredList();
            var maxPage = Math.max(1, Math.ceil(list.length / amPageSize));
            if (amPage < 1) amPage = 1; if (amPage > maxPage) amPage = maxPage;
            var start = (amPage - 1) * amPageSize, pageRecs = list.slice(start, start + amPageSize);
            amCardsWrap.innerHTML = pageRecs.map(function (rec, i) {
                // 折叠头：▶ + 群名 + WCL链接 + WCL编号
                var gname = fieldVal(rec, '群名'); if (!gname || gname === '—') gname = '';
                var wclUrl = '', wclText = '';
                var wclRaw = (rec.cells || {})[amState.fidByName['WCL链接']];
                if (wclRaw && typeof wclRaw === 'object' && wclRaw.link) { wclUrl = wclRaw.link; wclText = wclRaw.text || wclRaw.link; }
                else { wclText = fieldVal(rec, 'WCL链接') || ''; }
                var wclNo = fieldVal(rec, 'WCL编号'); if (!wclNo || wclNo === '—') wclNo = '';
                var headHtml =
                    '<div class="sfam-head" data-am-toggle data-idx="' + (start + i) + '" data-rid="' + escapeHtml(rec.recordId || '') + '" style="display:flex;align-items:center;gap:6px;cursor:pointer;padding:2px 0;">' +
                        '<span class="sfam-arrow" style="flex:0 0 auto;color:#1677ff;font-size:0.6rem;">▶</span>' +
                        '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:#1f2329;">' + escapeHtml(gname || '—') + '</span>' +
                        (wclUrl ? '<a class="sfam-wcl" href="' + escapeHtml(wclUrl) + '" target="_blank" rel="noopener" style="flex:0 1 auto;max-width:46%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#1677ff;text-decoration:none;" title="' + escapeHtml(wclText) + '">' + escapeHtml(wclText) + '</a>'
                                  : '<span style="flex:0 1 auto;max-width:46%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#8792a2;">' + escapeHtml(wclText || '—') + '</span>') +
                        (wclNo ? '<span style="flex:0 0 auto;color:#5e718d;font-size:0.7rem;">' + escapeHtml(wclNo) + '</span>' : '') +
                    '</div>';
                // 折叠体：全部字段行（默认隐藏）
                var rows = amCols.map(function (c) {
                    var v = fieldVal(rec, c.name) || '—';
                    var raw = (c.fid != null && rec.cells) ? rec.cells[c.fid] : null;
                    var html = escapeHtml(v);
                    if (c.name === 'WCL链接' && raw && typeof raw === 'object' && raw.link) {
                        html = '<a href="' + escapeHtml(raw.link) + '" target="_blank" rel="noopener" style="color:#1677ff">' + escapeHtml(raw.text || raw.link) + '</a>';
                    }
                    return '<div style="display:flex;gap:8px;align-items:flex-start;padding:2px 0;">' +
                        '<span style="flex:0 0 110px;color:#5e718d;font-weight:600;">' + escapeHtml(c.name) + '</span>' +
                        '<span style="flex:1;min-width:0;word-break:break-word;white-space:pre-wrap;">' + html + '</span></div>';
                }).join('');
                var rid = rec.recordId || '';
                return '<div class="sfam-card" data-idx="' + (start + i) + '" data-rid="' + escapeHtml(rid) + '" style="border:1px solid #e5e5e5;border-radius:6px;background:#fff;padding:4px 10px 4px 10px;">' + headHtml +
                    '<div class="sfam-body" style="display:none;border-top:1px dashed #e5e5e5;margin-top:4px;padding-top:4px;">' + rows + '</div>' +
                    '</div>';
            }).join('') || '<div style="padding:10px;color:#8792a2;">无匹配记录，清空筛选后重试。</div>';
            renderAmPager();
            refreshAmFilterBar();
        }
        // 渲染分页/一键打开工具条：顶部=一键打开按钮；底部=页码/总数 + 每页条数
        function renderAmPager() {
            if (!amHostNode) { if (amPagerTop) amPagerTop.innerHTML = ''; if (amPagerBottom) amPagerBottom.innerHTML = ''; return; }
            var list = amFilteredList();
            var maxPage = Math.max(1, Math.ceil(list.length / amPageSize));
            if (amPage > maxPage) amPage = maxPage; if (amPage < 1) amPage = 1;
            // 顶部：仅一键打开（逐批延迟）
            if (amPagerTop) {
                amPagerTop.innerHTML = '<button data-am-openwcl title="在当前页（最多 ' + amPageSize + ' 条）逐批延迟打开各卡片的 WCL 链接" style="padding:3px 10px;font-size:0.72rem;cursor:pointer;background:#0b5cab;color:#fff;border:none;border-radius:3px">一键打开本页全部 WCL 链接</button>' +
                    '<span data-am-openmsg style="font-size:0.7rem;color:#8792a2;"></span>';
            }
            // 底部：分页 + 每页条数
            if (amPagerBottom) {
                var sel = '<select data-am-pagesize style="padding:2px 4px;font-size:0.72rem;border:1px solid #ccc;border-radius:3px;cursor:pointer">';
                AM_PAGE_SIZES.forEach(function (n) { sel += '<option value="' + n + '"' + (n === amPageSize ? ' selected' : '') + '>' + n + '</option>'; });
                sel += '</select>';
                amPagerBottom.innerHTML =
                    '<button data-am-pager="prev"' + (amPage <= 1 ? ' style="padding:2px 8px;font-size:0.72rem;cursor:pointer;border:1px solid #ccc;border-radius:3px;background:#f5f5f5;color:#aaa"' : ' style="padding:2px 8px;font-size:0.72rem;cursor:pointer;border:1px solid #1677ff;color:#1677ff;border-radius:3px;background:#fff"') + '>‹ 上一页</button>' +
                    '<span style="color:#555">第 <b>' + amPage + '</b> / ' + maxPage + ' 页 · 共 ' + list.length + ' 条</span>' +
                    '<button data-am-pager="next"' + (amPage >= maxPage ? ' style="padding:2px 8px;font-size:0.72rem;cursor:pointer;border:1px solid #ccc;border-radius:3px;background:#f5f5f5;color:#aaa"' : ' style="padding:2px 8px;font-size:0.72rem;cursor:pointer;border:1px solid #1677ff;color:#1677ff;border-radius:3px;background:#fff"') + '>下一页 ›</button>' +
                    '<span style="color:#777">每页</span>' + sel + '<span style="color:#777">条</span>';
            }
        }
        // 一键逐批延迟打开本页全部 WCL 链接：降低一次性多开被弹窗拦截的概率
        function amOpenPageWcl() {
            var msg = amPagerTop ? amPagerTop.querySelector('[data-am-openmsg]') : null;
            var list = amFilteredList();
            if (!list.length) { status('本页无记录可打开'); if (msg) msg.textContent = '本页无记录'; return; }
            var maxPage = Math.max(1, Math.ceil(list.length / amPageSize));
            if (amPage > maxPage) amPage = maxPage;
            var start = (amPage - 1) * amPageSize, pageRecs = list.slice(start, start + amPageSize);
            var links = [], seen = {};
            pageRecs.forEach(function (rec) {
                var u = fieldVal(rec, 'WCL链接');
                if (!u || u === '—') return;
                if (seen[u]) return; seen[u] = true;
                links.push(u);
            });
            if (!links.length) { status('本页记录没有可打开的 WCL 链接'); if (msg) msg.textContent = '本页无链接'; return; }
            status('正在逐批打开 ' + links.length + ' 个 WCL 链接…');
            if (msg) msg.textContent = '0/' + links.length;
            var i = 0;
            (function nextOne() {
                if (i >= links.length) { if (msg) msg.textContent = '已尝试全部 ( ' + links.length + ' 个 )'; status('已尝试打开 ' + links.length + ' 个 WCL 链接'); return; }
                var u = links[i++];
                try { window.open(u, '_blank', 'noopener'); } catch (e) {}
                if (msg) msg.textContent = i + '/' + links.length;
                setTimeout(nextOne, 350);   // 每 350ms 开一个，留出间隔规避拦截
            })();
        }
        function refreshAmFilterBar() {
            if (!amFilterBar) return;
            var chips = amFilterBar.querySelector('[data-role=amchips]');
            // 「仅看近两天」快速开关（默认开）：点击切换；与其它筛选叠加（AND）
            var ytd = amFilterBar.querySelector('[data-role=amytd]');
            if (!ytd) {
                ytd = document.createElement('span');
                ytd.setAttribute('data-role', 'amytd');
                ytd.title = '仅显示结束时间为前天或昨天的记录（点击切换，默认开启）';
                ytd.style.cssText = 'cursor:pointer;padding:1px 8px;border-radius:3px;font-size:0.72rem;user-select:none;align-self:flex-start;';
                amFilterBar.insertBefore(ytd, chips);
            }
            ytd.textContent = amOnlyToday ? '仅看近两天 ✓' : '仅看近两天 ✗';
            ytd.style.background = amOnlyToday ? '#e6f7ee' : '#f2f3f5';
            ytd.style.border = '1px solid ' + (amOnlyToday ? '#95de64' : '#ccc');
            ytd.style.color = amOnlyToday ? '#52c41a' : '#555';
            // 「AM日常打标」/「每周汇见+金融假日历」快捷开关（互斥单选）：默认选中 AM日常打标（仅关注=Yes）；
            // 点「AM日常打标」→ daily（仅Yes）；点「每周汇见」→ week（仅No）；再点选中项 → 两关。每次只有一个亮。
            function amFocusBtn(role, on, label, title, bg, border, color) {
                var el = amFilterBar.querySelector('[data-role=' + role + ']');
                if (!el) {
                    el = document.createElement('span');
                    el.setAttribute('data-role', role);
                    el.title = title;
                    el.style.cssText = 'cursor:pointer;padding:1px 8px;border-radius:3px;font-size:0.72rem;user-select:none;align-self:flex-start;';
                    amFilterBar.insertBefore(el, chips);
                }
                el.textContent = label + (on ? ' ✓' : ' ✗');
                el.style.background = on ? bg : '#f2f3f5';
                el.style.border = '1px solid ' + (on ? border : '#ccc');
                el.style.color = on ? color : '#555';
            }
            amFocusBtn('amdk', amFocusMode === 'daily', 'AM日常打标',
                '仅展示「是否需要AM关注=Yes」的记录（AM日常打标，默认开启；与每周汇见互斥）',
                '#e6f7ee', '#95de64', '#389e0d');
            amFocusBtn('amwk', amFocusMode === 'week', '每周汇见+金融假日历',
                '仅展示「是否需要AM关注=No」的记录（每周汇见/金融假日历；与AM日常打标互斥）',
                '#fff1f0', '#ffa39e', '#cf1322');
            amFocusBtn('amur', amUnreviewed, '未审阅',
                '仅展示「WCL已审阅」为空=未审阅的记录（默认开启；点击切换）',
                '#e6f0ff', '#91caff', '#1677ff');
            var lastEl = amFilterBar.querySelector('[data-role=amlast]');
            if (lastEl) lastEl.textContent = amLastRefresh ? ('刷新 ' + amLastRefresh) : '';
            chips.innerHTML = '';
            Object.keys(curFilters).forEach(function (fid) {
                if (!curFilters[fid]) return;
                var d = amCurFilterDesc(fid);
                var c = document.createElement('span');
                c.setAttribute('data-fchip', fid);
                c.title = '点击编辑此条件';
                c.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:1px 6px;background:#eef4ff;border:1px solid #d6e4ff;border-radius:3px;cursor:pointer;font-size:0.72rem;color:#1677ff';
                c.innerHTML = '<span>' + escapeHtml(amfname(fid)) + ': ' + escapeHtml(d) + '</span><button data-fchip-del="' + fid + '" title="移除此条件" style="border:none;background:none;cursor:pointer;color:#1677ff;font-size:0.8rem;line-height:1">×</button>';
                chips.appendChild(c);
            });
            var info = amFilterBar.querySelector('[data-role=aminfo]');
            var total = amState.records.length;
            var matched = amFilteredList().length;   // 含「近两天」/「AM日常打标」「每周汇见」快捷开关 + 手动筛选
            info.textContent = (amHasActiveFilter() || amOnlyToday || amFocusMode || amUnreviewed) ? '命中 ' + matched + '/' + total + ' 条' : '共 ' + total + ' 条';
        }

        // ---------- 筛选编辑器（AI表格同款弹层：搜字段 → 选类型控件 → 确定/清除）----------
        function openAmFilterEditor(fid) {
            closeAmFilterEditor();
            if (!amHostNode) return;
            var ed = document.createElement('div');
            ed.setAttribute('data-role', 'amfted');
            ed.style.cssText = 'position:absolute;left:10px;right:10px;top:46px;z-index:99998;background:#fff;border:1px solid #d0d0d0;border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.18);padding:10px;font-size:0.76rem;color:#333;';
            amHostNode.style.position = 'relative';
            var h = '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">' +
                '<b style="font-size:0.82rem">添加/编辑筛选条件</b>' +
                '<button data-amft="close" style="border:none;background:none;cursor:pointer;font-size:1rem;color:#999">✕</button></div>';
            h += '<input data-amft="search" placeholder="🔍 搜索字段…（输入字段名过滤）" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #ccc;border-radius:4px;font-size:0.75rem">';
            h += '<div data-amft="fieldlist" style="max-height:180px;overflow:auto;border:1px solid #eee;border-radius:4px;margin-top:6px;padding:2px"></div>';
            h += '<div data-amft="cond" style="margin-top:8px;display:none"></div>';
            ed.innerHTML = h;
            amHostNode.appendChild(ed);
            amRenderFieldList(ed, fid || '');
            if (fid) amSelectEditField(ed, fid);
            var search = ed.querySelector('[data-amft=search]');
            if (search) { search.focus(); if (fid) search.value = amfname(fid); }
            amHostNode.addEventListener('click', amFilterEditorClick);
            amHostNode.addEventListener('input', amFilterEditorInput);
        }
        function amRenderFieldList(ed, kw) {
            var list = ed.querySelector('[data-amft=fieldlist]');
            if (!list) return;
            kw = String(kw || '').toLowerCase().trim();
            var shown = 0;
            list.innerHTML = '';
            (amAllCols.length ? amAllCols : amCols).forEach(function (c) {
                var nm = c.name;
                if (kw && nm.toLowerCase().indexOf(kw) === -1) return;
                shown++;
                var active = curFilters[c.fid] ? ' ★' : '';
                var row = document.createElement('div');
                row.setAttribute('data-amft', 'field');
                row.setAttribute('data-fid', c.fid);
                row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:4px 6px;cursor:pointer;border-radius:3px;font-size:0.74rem';
                row.innerHTML = '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(nm) + '</span>' +
                    '<span style="color:#aaa;font-size:0.68rem;flex:0 0 auto;margin-left:8px">' + escapeHtml(amState.id2type[c.fid] || '') + active + '</span>';
                row.onmouseenter = function () { this.style.background = '#f0f6ff'; };
                row.onmouseleave = function () { this.style.background = ''; };
                list.appendChild(row);
            });
            if (!shown) list.innerHTML = '<div style="color:#999;padding:6px">无匹配字段</div>';
        }
        // 按需补读单个字段（公式/关联列 + 未在取数列的普通字段）：
        // 选中该字段筛选时才定向读取并回填，避免启动时全量翻读卡顿。
        // 关键：不在展示列/fetchExtra 的字段主请求没带回，若不补读会整体按空处理，
        // 导致筛「为空/不为空」恒真/恒假（等于没过滤）。这里只要已加载记录缺该字段就补。
        function amEnsureFieldData(fid) {
            if (fid == null) return;
            var byId = {};
            var need = 0;
            (amState.records || []).forEach(function (r) {
                if (r.recordId) byId[r.recordId] = r;
                if (r.recordId && (!r.cells || r.cells[fid] === undefined)) need++;
            });
            if (!need) return;   // 已回填过
            readFieldAll(TAB_AM.base, TAB_AM.table, amState.curFiltersJson, fid).then(function (fieldRows) {
                fieldRows.forEach(function (fr) {
                    var tgt = byId[fr.recordId];
                    if (tgt && fr.cells && fr.cells[fid] !== undefined) { tgt.cells = tgt.cells || {}; tgt.cells[fid] = fr.cells[fid]; }
                });
                renderAmCards();
            }).catch(function () {});
        }
        function amSelectEditField(ed, fid) {
            var cond = ed.querySelector('[data-amft=cond]');
            if (!cond) return;
            var t = amState.id2type[fid] || 'text';
            amEnsureFieldData(fid);   // 公式/关联列按需补读（异步，不阻塞筛选框）
            var cur = curFilters[fid] || {};
            var isTextType = (t === 'text' || t === 'richText' || t === 'url' || t === 'formula' || t === 'filterUp');
            var hh = '<div style="font-weight:600;margin-bottom:6px">字段：' + escapeHtml(amfname(fid)) + ' <span style="color:#aaa;font-weight:400">(' + escapeHtml(t) + ')</span></div>';
            if (amIsSelType(t)) {
                var cand = amColCandidates(fid);
                var keys = Object.keys(cand);
                var sel = cur.values || [];
                hh += '<div style="max-height:150px;overflow:auto;border:1px solid #eee;border-radius:4px;padding:4px">';
                if (!keys.length) hh += '<div style="color:#999">（无数据）</div>';
                keys.forEach(function (k2) {
                    var checked = sel.indexOf(k2) !== -1;
                    hh += '<label style="display:flex;gap:5px;align-items:center;margin:2px 0;cursor:pointer"><input type="checkbox" data-amfval="' + escapeHtml(k2) + '" ' + (checked ? 'checked' : '') + ' style="margin:0"> <span>' + escapeHtml(k2) + '</span> <span style="color:#bbb;font-size:0.62rem">' + cand[k2] + '</span></label>';
                });
                hh += '</div>';
            } else if (amIsDateType(t)) {
                hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>从</span><input data-amfdate="start" type="date" value="' + (cur.start || '') + '" style="flex:1;padding:3px;font-size:0.74rem"></div>';
                hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>至</span><input data-amfdate="end" type="date" value="' + (cur.end || '') + '" style="flex:1;padding:3px;font-size:0.74rem"></div>';
            } else if (amIsNumType(t)) {
                hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>≥</span><input data-amfnum="min" type="number" value="' + (cur.min != null ? cur.min : '') + '" style="flex:1;padding:3px;font-size:0.74rem"></div>';
                hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>≤</span><input data-amfnum="max" type="number" value="' + (cur.max != null ? cur.max : '') + '" style="flex:1;padding:3px;font-size:0.74rem"></div>';
            } else {
                var fmode = cur.mode || 'contain';
                hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px">';
                hh += '<select data-amfmode="text" title="文本匹配方式" style="padding:3px 6px;border:1px solid #ccc;border-radius:3px;font-size:0.74rem">' +
                    '<option value="contain"' + (fmode === 'contain' ? ' selected' : '') + '>包含</option>' +
                    '<option value="empty"' + (fmode === 'empty' ? ' selected' : '') + '>为空</option>' +
                    '<option value="notEmpty"' + (fmode === 'notEmpty' ? ' selected' : '') + '>不为空</option>' +
                    '</select>';
                hh += '</div>';
                hh += '<input data-amftext="text" placeholder="输入关键字，包含匹配…" value="' + escapeHtml(cur.text || '') + '" style="width:100%;box-sizing:border-box;padding:5px 8px;border:1px solid #ccc;border-radius:4px;font-size:0.74rem">';
            }
            hh += '<div style="margin-top:8px;display:flex;gap:6px;justify-content:flex-end">' +
                '<button data-amft="clear" style="padding:4px 10px;font-size:0.72rem;cursor:pointer">清除此项</button>' +
                '<button data-amft="ok" style="padding:4px 14px;font-size:0.72rem;cursor:pointer;background:#1677ff;color:#fff;border:none;border-radius:3px">确定筛选</button></div>';
            cond.innerHTML = hh;
            if (isTextType && (fmode === 'empty' || fmode === 'notEmpty')) {
                var tInp = cond.querySelector('[data-amftext=text]');
                if (tInp) tInp.style.display = 'none';
            }
            cond.style.display = 'block';
            cond.setAttribute('data-fid', fid);
        }
        function amApplyFilter(ed, fid) {
            if (!ed) return;
            var cond = ed.querySelector('[data-amft=cond]');
            if (!cond) return;
            var t = amState.id2type[fid] || 'text';
            var f = {};
            if (amIsSelType(t)) {
                f.values = [];
                cond.querySelectorAll('input[data-amfval]:checked').forEach(function (c) { f.values.push(c.getAttribute('data-amfval')); });
                // 保留“(空)”选项：勾选它 = 筛该字段为空的记录（多选时与具体值做“或”）
            } else if (amIsDateType(t)) {
                f.start = cond.querySelector('[data-amfdate=start]').value || null;
                f.end = cond.querySelector('[data-amfdate=end]').value || null;
            } else if (amIsNumType(t)) {
                var mn = cond.querySelector('[data-amfnum=min]').value;
                var mx = cond.querySelector('[data-amfnum=max]').value;
                f.min = (mn === '' || mn == null) ? null : parseFloat(mn);
                f.max = (mx === '' || mx == null) ? null : parseFloat(mx);
            } else {
                var msel = cond.querySelector('[data-amfmode=text]');
                f.mode = msel ? msel.value : 'contain';
                f.text = cond.querySelector('[data-amftext=text]').value || null;
            }
            f.type = t;
            var isTxtM = (t === 'text' || t === 'richText' || t === 'url' || t === 'formula' || t === 'filterUp');
            var has = (f.values && f.values.length) || (f.text && f.text !== '') || (isTxtM && (f.mode === 'empty' || f.mode === 'notEmpty')) || (f.min != null) || (f.max != null) || (f.start) || (f.end);
            if (has) curFilters[fid] = f; else delete curFilters[fid];
        }
        function amFilterEditorClick(e) {
            var cl = e.target.closest('[data-amft=close]');
            if (cl) { closeAmFilterEditor(); return; }
            var fld = e.target.closest('[data-amft=field]');
            if (fld) { amSelectEditField(amHostNode.querySelector('[data-role=amfted]'), fld.getAttribute('data-fid')); return; }
            var ok = e.target.closest('[data-amft=ok]');
            if (ok) {
                var fdid = ok.closest('[data-amft=cond]').getAttribute('data-fid');
                amApplyFilter(amHostNode.querySelector('[data-role=amfted]'), fdid);
                closeAmFilterEditor();
                amPage = 1; renderAmCards();
                return;
            }
            var clr = e.target.closest('[data-amft=clear]');
            if (clr) {
                var fdid2 = clr.closest('[data-amft=cond]').getAttribute('data-fid');
                delete curFilters[fdid2];
                closeAmFilterEditor();
                amPage = 1; renderAmCards();
                return;
            }
            var md = e.target.closest('[data-amfmode=text]');
            if (md) {
                var inp = md.parentNode.parentNode.querySelector('[data-amftext=text]');
                if (inp) inp.style.display = (md.value === 'empty' || md.value === 'notEmpty') ? 'none' : '';
                return;
            }
        }
        function amFilterEditorInput(e) {
            var search = e.target.closest('[data-amft=search]');
            if (!search) return;
            var ed = amHostNode.querySelector('[data-role=amfted]');
            amRenderFieldList(ed, search.value);
            var rows = ed.querySelectorAll('[data-amft=field]');
            if (rows.length === 1) amSelectEditField(ed, rows[0].getAttribute('data-fid'));
        }
        function closeAmFilterEditor() {
            if (!amHostNode) return;
            var p = amHostNode.querySelector('[data-role=amfted]');
            if (p) p.remove();
            amHostNode.removeEventListener('click', amFilterEditorClick);
            amHostNode.removeEventListener('input', amFilterEditorInput);
        }

        // ---------- 启动：拉 AM 表字段，初始化 AM工作台 ----------
        var loading = bodyEl.innerHTML;
        bridgeHealthy().then(function (ok) {
            if (!ok) { status('本地桥未启动'); bodyEl.innerHTML = '<div style="padding:8px;color:#b4540e;">请先启动 dws-bridge（双击 start-bridge.bat）</div>'; return; }
            return bridgeFields(TAB_AM.base, TAB_AM.table, amState.id2type).then(function (m) {
                if (!m) return null;
                amState.fid2name = m; amState.fidByName = nameToIdMap(m); return m;
            });
        }).then(function (fm) {
            if (!fm) { status('未取到 AM 字段'); bodyEl.innerHTML = '<div style="padding:8px;color:#b4540e;">未取到 AM 表格字段</div>'; return; }
            status('就绪：按当前登录账号取数');
            bodyEl.innerHTML = '';
            renderAmTab();
            // 仅按当前登录账号取数（不做手动搜索）；当前用户读不到（如 guest）则只提示，不整表查询。
            var curName = '';
            try { curName = resolveCurrentUserName(); } catch (e) {}
            amCurLogin = curName;
            if (!amCurLogin) { status('未识别当前登录账号'); amSetLoginLabel(''); return; }
            amSetLoginLabel(amCurLogin);
            doAmQuery();
            startAmAutoRefresh();
        }).catch(function (e) {
            status('初始化失败');
            bodyEl.innerHTML = '<div style="padding:8px;color:#b4540e;">' + escapeHtml((e && e.message) || String(e)) + '</div>';
        });
    }

    // ---------- 入口：SPA 路由变化动态挂/卸载 ----------
    function ensureUi() {
        var on = isTarget();
        var prev = document.querySelectorAll('[data-role="sfampanel"]');
        if (on) {
            // 去重：任何残留/叠加的旧面板先移除，只留最新一个，避免多面板叠加挡住点击
            var keep = false;
            for (var i = 0; i < prev.length; i++) {
                if (!keep) { keep = true; continue; }
                try { if (prev[i].parentNode) prev[i].parentNode.removeChild(prev[i]); } catch (e) {}
            }
            var pan = document.querySelector('[data-role="sfampanel"]');
            if (!pan) { try { initPanel(); } catch (e) { console.log('[SF-AM] initPanel 失败', e); } }
        } else {
            for (var j = 0; j < prev.length; j++) { try { if (prev[j].parentNode) prev[j].parentNode.removeChild(prev[j]); } catch (e) {} }
        }
    }
    var _lastPath = location.pathname;
    ensureUi();
    setInterval(function () {
        try { if (location.pathname !== _lastPath) { _lastPath = location.pathname; ensureUi(); } } catch (e) {}
    }, 600);
})();