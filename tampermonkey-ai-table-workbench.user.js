// ==UserScript==
// @name         sf wcl表格工作台
// @version      3.2.0
// @description  粘贴（或留空直接用当前页）AI表格链接 → 列名走登录态 config/query，数据走 MCP query_records 分页；首屏即刻出表、逐页追加、游标防死循环、逐页超时与错误提示；长文本折叠、每列筛选、单元格写入(update_records)、新增行(create_records)。MCP 地址面板内填一次即记住，不再弹窗。
// @namespace    https://alidocs.dingtalk.com
// 悬浮球已按用户要求移除：不再在任意页面注入 📊 表格胶囊，仅保留 SF wecom 详情页的「AI表格同步」面板。
// @match        https://*/*
// @match        http://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      mcp-gw.dingtalk.com
// @connect      alidocs.dingtalk.com
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';
    try { console.log('[AI表格] 脚本启动 v3.1.3 on ' + location.host); } catch (e) {}

    var VER = '3.2.0';
    var K = { url: 'demo_mcpServerUrl', base: 'demo_baseId', table: 'demo_tableId', lastLink: 'demo_lastLink', base_parsed: 'demo_baseParsed' };
    var DEFAULT_BASE = '14lgGw3P8val5rDrIZmdmB2dJ5daZ90D';
    // 面板宽度策略：按「视口比例」伸缩 + 记忆（方案1）。默认宽=视口*0.38；手动拖拽后折算为比例存盘。
    // 兼容旧版绝对像素(aitbl_panel_w): 首次升级时若只有旧像素值，可换算成比例，避免之前拖出的宽度丢失。
    var AITBL_DEF_RATIO = 0.38, AITBL_MINW = 320;
    var DEFAULTPW = (function () {
        try {
            var r = parseFloat(localStorage.getItem('aitbl_panel_w_ratio'));
            if (r > 0 && r <= 1) return Math.round(Math.max(AITBL_MINW, Math.min(r * window.innerWidth, window.innerWidth)));
            var w = parseInt(localStorage.getItem('aitbl_panel_w'), 10);   // 旧像素值迁移
            if (w >= 320 && w <= 5000) return w;
            return Math.round(AITBL_DEF_RATIO * window.innerWidth);
        } catch (e) { return Math.round(AITBL_DEF_RATIO * window.innerWidth); }
    })();
    function aitblApplyPanelWidth(ratio) {
        var maxW = window.innerWidth;
        var w = Math.max(AITBL_MINW, Math.min(Math.round(ratio * maxW), maxW - 8));
        if (PANEL) PANEL.style.width = w + 'px';
        return w;
    }
    function aitblSaveRatio(width, innerW) {
        try { localStorage.setItem('aitbl_panel_w_ratio', String(Math.max(0.1, Math.min(1, (width || PANEL.offsetWidth) / (innerW || window.innerWidth))))); } catch (e) {}
    }

    // ---------- 内嵌已知表字段映射（tableId → {fieldId: 列名}）----------
    var BUILTIN_FIELDS = {
        'DBNF5fk': {
            'P5bcBsW': '业务线', 'rN2hgFo': '质检点', 'orfzhUo': 'Task ID', 'Ne16VeC': 'Service ID',
            'S8ofaIM': '复核任务ID', 'xruBlyq': '更新时间', 'VEumuSk': '人机一致', 'spljQAh': '期望结果',
            'UT8KE8n': '实际结果', 'x48Q2ch': 'AI判定理由', 'DKXT1d3': '人工复核原因', 'T41vHhY': 'RCA文本',
            'nHhaPDh': '会话回溯', 'FaoT1H6': '修复状态', 'qZkWr14': '已修复闭合', 'i9Dg2dB': '新语料指针',
            'NX7WhuM': 'Case解法', 'VnSEk3K': '修复链路', 'E2G5oop': '跟进人'
        }
    };

    // ---------- 配置 ----------
    function readCfg() {
        // url 优先复用 popup「AI 分析」共享 MCP 地址（tp_mcp_url，与 ticketpilot/aicc 等共用），
        // 未配置时回退到本面板专属的 demo_mcpServerUrl（面板内 ⚙ 手动填过仍有效）
        var url = GM_getValue(K.url, '');
        if (!url) url = GM_getValue('tp_mcp_url', '');
        return {
            url: url,
            base: GM_getValue(K.base, ''),
            table: GM_getValue(K.table, ''),
            lastLink: GM_getValue(K.lastLink, ''),
            baseParsed: GM_getValue(K.base_parsed, '')
        };
    }
    function saveCfg(c) {
        if (c.url)  GM_setValue(K.url, c.url);
        if (c.base) GM_setValue(K.base, c.base);
        if (c.table)GM_setValue(K.table, c.table);
        if (c.baseParsed) GM_setValue(K.base_parsed, c.baseParsed);
        GM_setValue(K.lastLink, c.lastLink || '');
    }

    // 从表格链接解析 baseId/tableId（baseId 缺失时由调用方用已存 base 兜底）
    function parseTableUrl(url) {
        if (!url) return null;
        var decoded = url;
        try { decoded = decodeURIComponent(url); } catch (e) {}
        var m = decoded.match(/alidocs\.dingtalk\.com\/i\/nodes\/([A-Za-z0-9]+)/);
        var baseId = m ? m[1] : null;
        var s = decoded.match(/[?&]sheetId=([A-Za-z0-9]+)/);
        var t = decoded.match(/[?&]tableId=([A-Za-z0-9]+)/);
        var tableId = s ? s[1] : (t ? t[1] : null);
        var v = decoded.match(/[?&]viewId=([A-Za-z0-9]+)/);
        var viewId = v ? v[1] : null;
        return tableId ? { baseId: baseId, tableId: tableId, viewId: viewId } : null;
    }

    // ---------- 登录态同源 JSON 请求 ----------
    // 用 GM_xmlhttpRequest（@connect 放行域内 127.0.0.1/localhost 与 alidocs）：在 https 页面里
    // 页面原生 fetch 受页面 CORS/混合内容策略限制，GM_xmlhttpRequest 由油猴 @connect 白名单放行，更稳
    function fetchJson(url) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'GET', url: url,
                headers: { 'Accept': 'application/json' },
                onload: function (r) {
                    try { resolve(JSON.parse(r.responseText)); }
                    catch (e) { reject(new Error('JSON解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('请求失败(网络)')); },
                ontimeout: function () { reject(new Error('请求超时')); }
            });
        });
    }

    // 登录态 config/query 拿当前表字段映射（秒回 JSON）；失败返回 null
    function fetchFieldMap(tableId) {
        var url = 'https://alidocs.dingtalk.com/nt/api/user/view/' + encodeURIComponent(tableId) + '/config/query';
        return fetchJson(url).then(function (res) {
            var data = res && (res.data || res);
            var content = data && data.documentContent && data.documentContent.checkpoint && data.documentContent.checkpoint.content;
            if (!content) return null;
            var cfg;
            try { cfg = typeof content === 'string' ? JSON.parse(content) : content; } catch (e) { return null; }
            var sheet = cfg.sheetMap && cfg.sheetMap[tableId];
            if (!sheet || !sheet.fieldMap) return null;
            var id2name = {};
            Object.keys(sheet.fieldMap).forEach(function (fid) {
                var f = sheet.fieldMap[fid];
                if (f && f.name && !f.deleted) id2name[fid] = f.name;
            });
            return Object.keys(id2name).length ? id2name : null;
        }).catch(function () { return null; });
    }

    // 登录态取记录总数（用于进度与提前收敛）；失败返回 null
    function fetchRecordCount(tableId) {
        var url = 'https://alidocs.dingtalk.com/nt/api/sheets/' + encodeURIComponent(tableId) + '/record/count';
        return fetchJson(url).then(function (res) {
            var d = (res && res.data !== undefined) ? res.data : res;
            if (typeof d === 'number') return d;
            if (d && typeof d.count === 'number') return d.count;
            if (d && typeof d.recordCount === 'number') return d.recordCount;
            return null;
        }).catch(function () { return null; });
    }

    // ---------- 视图筛选解析（复用 config/query 同一份 content，避免二次请求）----------
    // GET /nt/api/user/view/{tableId}/config/query 返回的 checkpoint.content 里含字段映射与视图筛选。
    function fetchViewConfigContent(tableId) {
        var url = 'https://alidocs.dingtalk.com/nt/api/user/view/' + encodeURIComponent(tableId) + '/config/query';
        return fetchJson(url).then(function (res) {
            var data = res && (res.data || res);
            var content = data && data.documentContent && data.documentContent.checkpoint && data.documentContent.checkpoint.content;
            if (!content) return null;
            try { return typeof content === 'string' ? JSON.parse(content) : content; } catch (e) { return null; }
        }).catch(function () { return null; });
    }
    // 16 位以上裸整数转字符串，避免 JSON.parse 丢精度
    function quoteBigInts(text) {
        return String(text || '').replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"');
    }
    function findViewNode(node, viewId, depth) {
        if (!node || typeof node !== 'object' || depth > 12) return null;
        if (!Array.isArray(node)) {
            var ids = ['id', 'viewId', 'uuid', 'viewUuid', 'configId'];
            for (var i = 0; i < ids.length; i++) {
                if (String(node[ids[i]] || '') === viewId) return node;
            }
        }
        for (var k in node) {
            var r = findViewNode(node[k], viewId, depth + 1);
            if (r) return r;
        }
        return null;
    }
    function isFilterObj(o) {
        return !!o && typeof o === 'object' && !Array.isArray(o) &&
            typeof o.fieldId === 'string' && o.fieldId &&
            (typeof o.symbol === 'string' || typeof o.operator === 'string');
    }
    function normFilter(o) {
        var v = o.value;
        if (v === undefined) v = (o.values === undefined ? null : o.values);
        if (Array.isArray(v) && v.length === 1) v = v[0];
        if (typeof v === 'number' && !isFinite(v)) v = null;
        var ver = (typeof o.version === 'number' && isFinite(o.version) && o.version >= 0 && o.version <= 100000) ? o.version : 1;
        return {
            fieldId: o.fieldId,
            link: (typeof o.link === 'string' && o.link) ? o.link : 'AND',
            symbol: o.symbol || o.operator,
            value: v == null ? null : v,
            version: ver
        };
    }
    function keyIsFilterCtx(k) { return /filter|condition|criteria|where/i.test(String(k || '')); }
    function keyIsColumnCtx(k) { return /column|columns|fieldList|fields|sort|group/i.test(String(k || '')); }
    function collectFilters(node, out, depth, ctx, allowAny, skipCols) {
        if (!node || typeof node !== 'object' || depth > 14) return;
        if (Array.isArray(node)) {
            for (var i = 0; i < node.length; i++) collectFilters(node[i], out, depth + 1, ctx, allowAny, skipCols);
            return;
        }
        if (isFilterObj(node)) { if (ctx || allowAny) out.push(normFilter(node)); return; }
        for (var k in node) {
            if (skipCols && !ctx && keyIsColumnCtx(k)) continue;
            collectFilters(node[k], out, depth + 1, ctx || keyIsFilterCtx(k), allowAny, skipCols);
        }
    }
    function uniqFilters(list) {
        var seen = {}, out = [];
        for (var i = 0; i < list.length; i++) {
            var f = list[i], key = f.fieldId + '|' + f.symbol + '|' + JSON.stringify(f.value);
            if (seen[key]) continue;
            seen[key] = 1; out.push(f);
        }
        return out;
    }
    function extractViewFilters(content, viewId) {
        if (!content) return [];
        var node = viewId ? findViewNode(content, viewId, 0) : null;
        var base = node || content;
        var out = [];
        collectFilters(base, out, 0, false, false, false);
        if (!out.length) collectFilters(base, out, 0, false, true, true);
        return uniqFilters(out);
    }

    // ---------- 视图筛选 → DWS --filters ----------
    // DWS 操作符: eq ne exist un_exist lt gt lte gte contain exclusive all_of any_of none_of date_eq before after not_before not_after
    // 无法翻译的符号跳过（不影响读，返回 skipped 供面板提示）。
    var DWS_SYMBOL_MAP = {
        contains: 'contain', notContains: 'exclusive', notContain: 'exclusive',
        equals: 'eq', equal: 'eq', is: 'eq', equalsTo: 'eq',
        notEquals: 'ne', notEqual: 'ne', isNot: 'ne',
        isEmpty: 'un_exist', isEmptyField: 'un_exist', empty: 'un_exist',
        isNotEmpty: 'exist', isNotEmptyField: 'exist', notEmpty: 'exist',
        isGreater: 'gt', greaterThan: 'gt', isGreaterThan: 'gt',
        isGreaterOrEqual: 'gte', greaterOrEqual: 'gte', isGreaterOrEqualThan: 'gte',
        isLess: 'lt', lessThan: 'lt', isLessThan: 'lt',
        isLessOrEqual: 'lte', lessOrEqual: 'lte', isLessOrEqualThan: 'lte',
        before: 'before', isBefore: 'before',
        after: 'after', isAfter: 'after',
        notBefore: 'not_before', notAfter: 'not_after',
        dateEquals: 'date_eq', date_eq: 'date_eq', equalsDate: 'date_eq',
        inSet: 'any_of', isAnyOf: 'any_of', anyOf: 'any_of', isSelected: 'any_of',
        notInSet: 'none_of', isNoneOf: 'none_of', noneOf: 'none_of', notSelected: 'none_of',
        allOf: 'all_of', isAllOf: 'all_of'
    };
    // 单选/多选取选项名；日期戳归一为 YYYY-MM-DD
    function normFilterValue(op, v) {
        if (v == null) return null;
        if (typeof v === 'object') {
            if (v.name !== undefined) return String(v.name);
            if (v.value !== undefined) return normFilterValue(op, v.value);
            if (Array.isArray(v)) { return v.map(function (x) { return normFilterValue(op, x); }); }
            try { v = JSON.stringify(v); } catch (e) { return String(v); }
        }
        var s = String(v);
        if (op === 'before' || op === 'after' || op === 'not_before' || op === 'not_after' || op === 'date_eq') {
            var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
            if (m) return m[0];
            var iso = s.match(/(\d{4})-(\d{2})-(\d{2})T/);
            if (iso) return iso[0];
        }
        return s;
    }
    function toDwsFilters(filters) {
        var result = { json: '', applied: 0, skipped: 0, ops: [] };
        if (!filters || !filters.length) return result;
        var operands = [], allOr = true;
        filters.forEach(function (f) {
            var rawIn = String(f.symbol || '').toLowerCase();
            // 反向映射：也算上已映射过的 DWS 操作符名，兼容从配置直接拿到的 DWS ops
            var op = DWS_SYMBOL_MAP[rawIn];
            if (!op) op = DWS_SYMBOL_MAP[rawIn.replace(/^is_?/, '')];
            var known = {
                'eq': 1, 'ne': 1, 'exist': 1, 'un_exist': 1, 'lt': 1, 'gt': 1,
                'lte': 1, 'gte': 1, 'contain': 1, 'exclusive': 1, 'all_of': 1,
                'any_of': 1, 'none_of': 1, 'date_eq': 1, 'before': 1, 'after': 1,
                'not_before': 1, 'not_after': 1
            };
            if (!op || !known[op]) { result.skipped++; return; }
            var val = normFilterValue(op, f.value);
            // exist/un_exist 无值操作数
            if (op === 'exist' || op === 'un_exist') {
                operands.push({ operator: op, operands: [f.fieldId] });
            } else if (op === 'all_of' || op === 'any_of' || op === 'none_of') {
                var arr = Array.isArray(val) ? val : (val == null ? [] : [val]);
                operands.push({ operator: op, operands: [f.fieldId].concat(arr) });
            } else {
                operands.push({ operator: op, operands: [f.fieldId, val == null ? '' : val] });
            }
            if (String(f.link || 'AND').toUpperCase() !== 'OR') allOr = false;
            result.ops.push(f.fieldId + '@' + op);
            result.applied++;
        });
        if (operands.length) {
            result.json = JSON.stringify({ operator: allOr ? 'or' : 'and', operands: operands });
        }
        return result;
    }

    // ---------- MCP JSON-RPC（数据层）----------
    function rpc(url, method, params, timeout) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'POST', url: url,
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
                data: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: method, params: params || {} }),
                timeout: timeout || 25000,
                onload: function (r) {
                    try {
                        var body = JSON.parse(r.responseText);
                        if (body.error) return reject(new Error(body.error.message || JSON.stringify(body.error)));
                        resolve(body.result || body);
                    } catch (e) { reject(new Error('JSON解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('请求失败(网络)')); },
                ontimeout: function () { reject(new Error('请求超时(25s)')); }
            });
        });
    }
    function toolCall(url, name, args) {
        return rpc(url, 'tools/call', { name: name, arguments: args })
            .then(function (res) {
                var c = res && res.content && res.content[0];
                if (c && c.type === 'text') {
                    var p = JSON.parse(c.text);
                    if (p.status === 'error') throw new Error('MCP API: ' + (p.error && (p.error.code + ' - ' + p.error.message)));
                    return p;
                }
                return res;
            });
    }
    // 先握手再查询；initialize 失败也继续尝试（部分网关无状态）
    function ensureInit(url) {
        return rpc(url, 'initialize', {
            protocolVersion: '2024-11-05', capabilities: {},
            clientInfo: { name: 'ai-table-workbench', version: VER }
        }).catch(function () { return null; });
    }

    // ---------- 单元格值解析 ----------
    function renderVal(x) {
        if (x == null) return '';
        if (typeof x === 'object') return x.name !== undefined ? String(x.name) : JSON.stringify(x);
        return String(x);
    }
    function cellValue(v) {
        if (v == null) return '';
        if (Array.isArray(v)) {
            if (v.length && v[0] && v[0].value !== undefined) {
                return v[0].value.map(renderVal).join(', ');
            }
            return v.map(renderVal).join(', ');
        }
        if (typeof v === 'object') {
            if (v.name !== undefined) return String(v.name);
            if (v.value !== undefined) return cellValue(v.value);
            try { return JSON.stringify(v); } catch (e) { return String(v); }
        }
        return String(v);
    }
    // 提取选项类字段的选项名数组（singleSelect/multipleSelect）
    // richText 字段(如人工复核备注)值存 Quill Delta 数组 [{insert:"文本"},...]。
    // 拼接所有 insert 的纯文本（其余属性如 attributes/link 忽略），供 textarea 展示与比较。
    function richTextToText(v) {
        if (v == null) return '';
        // dws 序列化 richText 字段为 { markdown: "..." }（见会话摘要 kGYcGHb），优先取 markdown
        if (typeof v === 'object' && !Array.isArray(v) && v.markdown != null) return String(v.markdown);
        if (Array.isArray(v)) {
            // 兼容 Quill Delta [{insert:"..."}]（若历史数据或其它通道用此格式）
            var parts = [];
            v.forEach(function (op) {
                if (op && typeof op.insert === 'string') parts.push(op.insert);
            });
            return parts.join('');
        }
        if (typeof v === 'string') return v;
        try { return JSON.stringify(v); } catch (e) { return String(v); }
    }
    // 把纯文本包成 richText 写入结构。空串同样返回 { markdown: "" }：richText 字段不接收裸空串
    // （实验证实 "the value \"\" is invalid"），清空也必须用完整结构。非空则用 { markdown:"..." }。
    function textToRichText(txt) {
        var s = String(txt == null ? '' : txt);
        return { markdown: s };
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

    // ---------- 分页流式读取 ----------
    // hooks: onTick(pages, loaded, count) / onPage(addedRecords, loaded, page) / onDone(loaded)
    function streamQuery(cfg, top, count, hooks) {
        var seen = {};
        var pages = 0, loaded = 0, effLimit = 100;
        var MAXPAGES = 60;

        function onePage(cursor) {
            hooks.onTick(pages, loaded, count);
            function build(lim) {
                var a = { baseId: top.base, tableId: top.table, limit: lim };
                if (cursor) a.nextCursor = cursor;
                return a;
            }
            return toolCall(cfg.url, 'query_records', build(effLimit)).catch(function (e) {
                if (effLimit > 50) { effLimit = 50; return toolCall(cfg.url, 'query_records', build(50)); }
                throw e;
            }).then(function (res) {
                pages++;
                var data = (res && res.data) || res || {};
                var recs = data.records || [];
                loaded += recs.length;
                hooks.onPage(recs, loaded, pages);
                var next = data.nextCursor || null;
                try { console.log('[AI表格] 第' + pages + '页 返回' + recs.length + '条 累计' + loaded + ' next=' + next); } catch (e) {}
                if (!next) return;
                if (seen[next]) throw new Error('游标重复(' + next + ')，已停止于第' + pages + '页，避免死循环');
                seen[next] = true;
                if (count && loaded >= count) return;
                if (pages >= MAXPAGES) throw new Error('达到最大页数' + MAXPAGES + '仍未结束');
                return onePage(next);
            });
        }
        return ensureInit(cfg.url).then(function () { return onePage(null); });
    }

    // ---------- UI ----------
    var PANEL = null;
    var state = { records: [], id2name: {}, id2type: {}, rowHtml: [], cols: [], tableId: '', total: null, skipComputed: false };
    var CELLSTORE = {};       // 长文本全量值缓存，避免塞进 DOM 属性
    var curFilters = {};      // { fid: {type, mode, values:[...]|text|min|max} }
    var openFltr = null;      // 当前展开的筛选列 fid
    // 从已加载记录收集某列的候选值（选项列）：{ 值串: [count] }
    function colCandidates(fid) {
        var seen = {};
        (state.records || []).forEach(function (r) {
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
    function isSelType(t) { return t === 'singleSelect' || t === 'multipleSelect'; }
    function isNumType(t) { return t === 'number'; }
    function isDateType(t) { return t === 'date' || t === 'createdTime' || t === 'lastModifiedTime'; }
    // 计算列：公式/筛选升级列。这类列在部分表上会触发后端"计算字段未就绪"（InvalidRequest.DataNotReady），
    // 全表读取/筛选会因此失败。读取时排除它们可稳定绕开（实测 QHaxUHT 排除 formula+filterUp 后正常）。
    function isComputedType(t) { return t === 'formula' || t === 'filterUp'; }

    function fname(id) { return state.id2name[id] || id; }

    function buildPanel() {
        if (PANEL && document.body.contains(PANEL)) return PANEL;
        PANEL = document.createElement('div');
        PANEL.id = 'aitbl-panel';
        // 记忆的面板纵向位置（top），默认 0（贴顶）；横向固定贴右；宽度按视口比例（方案1）
        var savedTop = 0;
        try { savedTop = parseInt(localStorage.getItem('aitbl_panel_top'), 10) || 0; } catch (e) {}
        var w0 = aitblApplyPanelWidth(DEFAULTPW / (window.innerWidth || 1) || AITBL_DEF_RATIO);
        PANEL.style.cssText = 'position:fixed;right:0;top:' + savedTop + 'px;width:' + w0 + 'px;height:' + Math.max(200, window.innerHeight - savedTop) + 'px;max-height:100vh;z-index:999999;background:#fff;box-shadow:-2px 0 12px rgba(0,0,0,.2);display:flex;flex-direction:column;font:13px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif;color:#222;';
        // 左边缘拖拽条：调面板宽度，记忆到 localStorage
        var rzk = document.createElement('div');
        rzk.style.cssText = 'position:absolute;left:0;top:0;width:6px;height:100%;cursor:col-resize;z-index:5;';
        rzk.setAttribute('title', '拖拽调整宽度');
        rzk.addEventListener('mousedown', function (e) {
            e.preventDefault();
            var startX = e.clientX;
            var startW = PANEL.offsetWidth;
            function onMove(ev) {
                var w = startW + (startX - ev.clientX);   // 面板贴右，往左拖变宽
                w = Math.max(320, Math.min(w, window.innerWidth));
                PANEL.style.width = w + 'px';
            }
            function onUp() {
                aitblSaveRatio(PANEL.offsetWidth, window.innerWidth);   // 拖拽结果折算为比例记忆
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            }
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
        PANEL.appendChild(rzk);
        // 窗口尺寸变化时，按已存比例同步伸缩面板宽度（保留手动拖拽产生的新比例）
        window.addEventListener('resize', function () {
            if (!PANEL || !document.body.contains(PANEL)) return;
            var r = parseFloat(localStorage.getItem('aitbl_panel_w_ratio')) || AITBL_DEF_RATIO;
            aitblApplyPanelWidth(r);
        });
        var head = document.createElement('div');
        head.style.cssText = 'padding:10px 14px;border-bottom:1px solid #eee;background:#fafafa;display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:grab;';
        head.innerHTML =
            '<span title="拖动调整面板上下位置" style="cursor:grab;color:#888;font-size:13px;user-select:none">⠿</span>' +
            '<b style="margin-right:4px">AI表格 · ' + VER + '</b>' +
            '<input placeholder="粘贴 AI 表格链接（留空则用当前页）" style="flex:1;min-width:220px;padding:5px 8px;border:1px solid #ccc;border-radius:4px;font-size:12px">' +
            '<button data-act="load" style="padding:5px 12px;border:none;border-radius:4px;background:#1677ff;color:#fff;cursor:pointer;font-size:12px">读取</button>' +
            '<button data-act="cfg" title="MCP 数据层配置" style="padding:5px 8px;border:1px solid #ccc;border-radius:4px;background:#fff;cursor:pointer;font-size:12px">⚙</button>' +
            '<button data-act="close" style="padding:5px 8px;border:1px solid #ccc;border-radius:4px;background:#fff;cursor:pointer;font-size:12px">✕</button>';
        // 头部拖拽：上下移动面板位置并记忆（点击输入框/按钮时不触发）
        head.addEventListener('mousedown', function (e) {
            if (!(e.target.closest ? (e.target.closest('input,button') || e.target.closest('[data-act]')) : (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON'))) {
                e.preventDefault();
                var startY = e.clientY;
                var startTop = PANEL.offsetTop;
                function onMove(ev) {
                    var t = startTop + (ev.clientY - startY);
                    t = Math.max(0, Math.min(t, window.innerHeight - 60));
                    PANEL.style.top = t + 'px';
                    PANEL.style.height = Math.max(200, window.innerHeight - t) + 'px';
                }
                function onUp() {
                    try { localStorage.setItem('aitbl_panel_top', String(PANEL.offsetTop)); } catch (e) {}
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                    head.style.cursor = 'grab';
                }
                head.style.cursor = 'ns-resize';
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            }
        });
        PANEL.appendChild(head);

        var cfgRow = document.createElement('div');
        cfgRow.id = 'aitbl-cfgrow';
        cfgRow.style.cssText = 'display:none;padding:8px 14px;border-bottom:1px solid #eee;background:#fffbe6;font-size:12px;color:#664d03;';
        cfgRow.innerHTML =
            '<div style="margin-bottom:4px">数据层 MCP 地址（含 ?key=，只填一次，自动记住）：</div>' +
            '<input id="aitbl-cfgurl" placeholder="https://mcp-gw.dingtalk.com/server/xxx?key=xxx" style="width:72%;padding:4px 6px;border:1px solid #ccc;border-radius:3px;font-size:12px">' +
            '<button data-act="savecfg" style="margin-left:6px;padding:4px 10px;border:none;border-radius:3px;background:#1677ff;color:#fff;cursor:pointer;font-size:12px">保存</button>';
        PANEL.appendChild(cfgRow);

        var toolbar = document.createElement('div');
        toolbar.setAttribute('data-role','toolbar');
        toolbar.style.cssText = 'padding:6px 14px;border-bottom:1px solid #eee;background:#fff;display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;color:#555;';
        toolbar.innerHTML =
            '<span id="aitbl-meta">未读取</span>' +
            '<div id="aitbl-progwrap" style="display:none;flex:1;min-width:160px;height:10px;background:#f0f0f0;border-radius:5px;overflow:hidden"><div id="aitbl-prog" style="height:100%;width:0;background:#1677ff;transition:width .2s"></div></div>' +
            '<button data-act="qrow" style="margin-left:auto;padding:4px 10px;border:none;border-radius:4px;background:#e6f4ff;color:#0958d9;cursor:pointer;font-size:12px">🔍 按人查</button>' +
            '<button data-act="addrow" style="padding:4px 10px;border:1px solid #1677ff;border-radius:4px;background:#fff;color:#1677ff;cursor:pointer;font-size:12px">+ 新增行</button>';
        PANEL.appendChild(toolbar);

        // 常显引导提示：数据量大时先筛自己的数据再读取（不必点开筛选行也能看到）
        var qrGuide = document.createElement('div');
        qrGuide.setAttribute('data-role','qrguide');
        qrGuide.style.cssText = 'padding:5px 14px;border-bottom:1px solid #eee;background:#fffcf0;font-size:11px;color:#b8860b;line-height:1.5;';
        qrGuide.textContent = '提示：数据量大时，请用下方「按字段读取」先筛自己的数据再读取（如选「AM（归属人）」，填你的名字），可避免拉全表、更快。';
        PANEL.appendChild(qrGuide);

        // 按字段筛选读取行：选字段 + 操作符 + 输入值，读取时桥端只查符合该条件的记录（不进全表、不碰计算列）
        var filterRow = document.createElement('div');
        filterRow.setAttribute('data-role','qrow');
        filterRow.style.cssText = 'display:flex;padding:6px 14px;border-bottom:1px solid #eee;background:#f6fbff;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#555;';
        filterRow.innerHTML =
            '<b>🔍 按字段读取</b>' +
            '<input data-qr="field" list="aitbl-qr-fieldlist" placeholder="填/选字段名，如：AM（归属人）" style="width:170px;padding:3px 6px;border:1px solid #ccc;border-radius:3px;font-size:12px">' +
            '<datalist id="aitbl-qr-fieldlist"></datalist>' +
            '<select data-qr="op" style="padding:3px 6px;border:1px solid #ccc;border-radius:3px;font-size:12px" title="DWS 桥操作符">' +
            '<option value="contain">包含</option>' +
            '<option value="eq">等于</option>' +
            '<option value="ne">不等于（整值）</option>' +
            '<option value="exist">不为空</option>' +
            '<option value="un_exist">为空</option>' +
            '</select>' +
            '<input data-qr="val" placeholder="输入值，如 Carmen Liang" style="min-width:180px;padding:4px 8px;border:1px solid #ccc;border-radius:3px;font-size:12px">' +
            '<button data-qr="read" style="padding:4px 10px;border:none;border-radius:3px;background:#1677ff;color:#fff;cursor:pointer;font-size:12px">读取</button>' +
            '<span data-qr="hint" style="color:#999;font-size:11px"></span>';
        PANEL.appendChild(filterRow);

        // 常显筛选条（固定在头部，不随表格滚动）：添加筛选按钮 + 已生效条件 chips + 命中数
        var filbar = document.createElement('div');
        filbar.setAttribute('data-role', 'filbar');
        filbar.style.cssText = 'padding:6px 10px;font-size:12px;background:#fff;border-bottom:1px solid #e5e5e5;display:flex;align-items:center;gap:8px;flex-wrap:wrap';
        filbar.innerHTML =
            '<span style="color:#555">筛选：</span>' +
            '<button data-filbar="add" title="添加筛选条件" style="padding:2px 10px;font-size:12px;cursor:pointer;border:1px dashed #1677ff;border-radius:3px;background:#fff;color:#1677ff">＋ 添加筛选</button>' +
            '<span data-role="filbar-chips" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"></span>' +
            '<span data-role="filbar-info" style="margin-left:auto;font-size:11px;color:#999;font-weight:600"></span>';
        PANEL.appendChild(filbar);
        // 筛选条固定头部，事件独立监听（不冒泡到 body，因 body 是其后兄弟中滚动区的祖先）
        filbar.addEventListener('click', function (e) {
            var add = e.target.closest('[data-filbar=add]');
            if (add) { openFilterEditor(body, ''); return; }
            var chipdel = e.target.closest('[data-fchip-del]');
            if (chipdel) { delete curFilters[chipdel.getAttribute('data-fchip-del')]; renderFiltered(body); return; }
            var chip = e.target.closest('[data-fchip]');
            if (chip) { openFilterEditor(body, chip.getAttribute('data-fchip')); return; }
        });

        // 为空/不为空 时不需要值：隐藏输入框，避免误导
        filterRow.addEventListener('change', function (e) {
            var op = e.target.closest('[data-qr=op]');
            if (!op) return;
            var noVal = (op.value === 'exist' || op.value === 'un_exist');
            var v = filterRow.querySelector('[data-qr=val]');
            if (v) { v.style.display = noVal ? 'none' : ''; }
        });

        var body = document.createElement('div');
        body.style.cssText = 'flex:1;overflow:auto;min-width:0;padding:0;';
        body.setAttribute('data-role','body');
        // 事件委托只绑一次（后续重绘表头/追加行都不再重复绑定）
        body.addEventListener('click', function (e) {
            // 顶部 filter bar：添加筛选
            var add = e.target.closest('[data-filbar=add]');
            if (add) { openFilterEditor(body, ''); return; }
            // chips：点条件体编辑、点 × 删除该条件
            var chipdel = e.target.closest('[data-fchip-del]');
            if (chipdel) { delete curFilters[chipdel.getAttribute('data-fchip-del')]; renderFiltered(body); return; }
            var chip = e.target.closest('[data-fchip]');
            if (chip) { openFilterEditor(body, chip.getAttribute('data-fchip')); return; }
            // 列头字段名 → 为该列添加筛选
            var ec = e.target.closest('[data-act=editcol]');
            if (ec) { openFilterEditor(body, ec.getAttribute('data-fid')); return; }
            // 编辑器内
            var closeEd = e.target.closest('[data-fted=close]');
            if (closeEd) { closeFilterEditor(body); return; }
            var fld = e.target.closest('[data-fted=field]');
            if (fld) { selectEditField(body, fld.getAttribute('data-fid')); return; }
            var ok = e.target.closest('[data-fted=ok]');
            if (ok) {
                var fdid = ok.closest('[data-fted=cond]').getAttribute('data-fid');
                applyFted(body, fdid);
                closeFilterEditor(body);
                renderFiltered(body);
                return;
            }
            var clr = e.target.closest('[data-fted=clear]');
            if (clr) {
                var fdid2 = clr.closest('[data-fted=cond]').getAttribute('data-fid');
                delete curFilters[fdid2];
                closeFilterEditor(body);
                renderFiltered(body);
                return;
            }
            var b = e.target.closest('[data-act=edit]');
            if (b) { editRow(body, state.cols, +b.getAttribute('data-idx')); return; }
            var d = e.target.closest('[data-act=detail]');
            if (d) { showRecordDetail(+d.getAttribute('data-idx')); return; }
            var l = e.target.closest('.aitbl-long');
            if (l) {
                var td = l.closest('td');
                var k = td.getAttribute('data-key');
                td.style.maxWidth = '640px';
                td.style.whiteSpace = 'normal';
                td.textContent = CELLSTORE[k] || '';
            }
        });
        body.addEventListener('input', function (e) {
            var search = e.target.closest('[data-fted=search]');
            if (search) { renderFieldList(body, search.value); var rows = body.querySelectorAll('[data-fted=field]'); if (rows.length === 1) selectEditField(body, rows[0].getAttribute('data-fid')); return; }
        });
        // 悬停行时显示该行第一列的「展开记录」按钮；移出隐藏
        body.addEventListener('mouseover', function (e) {
            var tr = e.target.closest('tr[data-idx]');
            var b = tr && tr.querySelector('[data-act=detail]');
            if (b) b.style.display = '';
        });
        body.addEventListener('mouseout', function (e) {
            // 仅当真正离开该行（进入非本行元素）时隐藏
            if (e.relatedTarget && e.target === e.relatedTarget) return;
            if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('tr[data-idx]') === e.target.closest('tr[data-idx]')) return;
            var tr = e.target.closest('tr[data-idx]');
            var b = tr && tr.querySelector('[data-act=detail]');
            if (b) b.style.display = 'none';
        });
        body.addEventListener('change', function (e) {
            // 文本匹配方式切换：为空/不为空 时隐藏关键字输入
            var md = e.target.closest('[data-ftmode=text]');
            if (md) {
                var inp = e.target.parentNode.parentNode.querySelector('[data-fttext=text]');
                if (inp) inp.style.display = (md.value === 'empty' || md.value === 'notEmpty') ? 'none' : '';
                return;
            }
            if (e.target.closest('[data-fted=cond]')) { return; } // 确定时统一应用
        });
        PANEL.appendChild(body);
        document.body.appendChild(PANEL);

        head.addEventListener('click', function (e) {
            var b = e.target.closest('[data-act]');
            if (b) {
                var act = b.getAttribute('data-act');
                if (act === 'close') { PANEL.style.display = 'none'; }
                else if (act === 'cfg') { showCfgRow(cfgRow.style.display === 'none'); }
                else if (act === 'savecfg') {
                    var u = PANEL.querySelector('#aitbl-cfgurl').value.trim();
                    if (u) {
                        GM_setValue(K.url, u);            // 本面板专属 key
                        GM_setValue('tp_mcp_url', u);     // 同步共享 MCP（popup「AI 分析」与 ticketpilot/aicc 同认）
                        setMeta('MCP 地址已保存');
                    }
                    showCfgRow(false);
                }
                else if (act === 'load') {
                    var lnk = head.querySelector('input').value.trim();
                    startLoad(lnk, b);
                }
                return;
            }
        });
        toolbar.addEventListener('click', function (e) {
            var b = e.target.closest('[data-act]');
            if (!b) return;
            var act = b.getAttribute('data-act');
            if (act === 'addrow') { addRow(PANEL); return; }
            if (act === 'qrow') {
                // 筛选行常显在头部；点击按人查即聚焦字段输入框
                filterRow.style.display = 'flex';
                var fi = filterRow.querySelector('[data-qr=field]');
                if (fi) fi.focus();
                return;
            }
        });
        filterRow.addEventListener('click', function (e) {
            var rd = e.target.closest('[data-qr=read]');
            if (!rd) return;
            var fidRaw = filterRow.querySelector('[data-qr=field]').value;
            var op = filterRow.querySelector('[data-qr=op]').value;
            var val = filterRow.querySelector('[data-qr=val]').value.trim();
            var hint = filterRow.querySelector('[data-qr=hint]');
            if (!fidRaw) { hint.textContent = '请先填写或选择要筛选的字段'; return; }
            var fid = resolveFieldFid(fidRaw);
            var needVal = (op !== 'exist' && op !== 'un_exist');
            if (needVal && !val) { hint.textContent = '请输入值（或选 不为空/为空）'; return; }
            var lnk = head.querySelector('input').value.trim();
            // 读取时按 [字段 操作符 值] 只查符合条件的记录；exist/un_exist 无值
            startLoad(lnk, rd, { filterFid: fid, filterOp: op, filterVal: val, onDone: function (n) { hint.textContent = n + ' 条记录'; } });
        });
        return PANEL;
    }

    function showCfgRow(show) {
        var row = PANEL && PANEL.querySelector('#aitbl-cfgrow');
        if (!row) return;
        row.style.display = show ? 'block' : 'none';
        if (show) {
            var inp = PANEL.querySelector('#aitbl-cfgurl');
            if (inp && !inp.value) inp.value = readCfg().url || '';
        }
    }

    // 列顺序：已知表先用内嵌清单（与视图一致），再补映射里的其它字段。
    // 兜底：当内嵌映射与在线列名都拿不到（id2name 空）时，直接扫描已读记录里出现的字段ID当列，
    // 保证即使列名解析失败，数据（r.cells[fid]）也能渲染出来（表头暂时显示原始字段ID）。
    // 字段显示白名单：只保留这些字段（按字段名匹配），其余列一律隐藏。
    // 留空数组 = 全部显示（关闭白名单）。若表中某个白名单字段不存在则自动跳过。
    var KEEP_FIELDS = [
        'session_id', '群名', 'AM_Roster', '服务类型',
        '开始时间', '结束时间', 'WCL链接', 'WCL编号',
        '合并次数(供参考)', '人工复核状态', '人工复核备注'
    ];
    function colsFromMapping() {
        var out = [], seen = {};
        // 若启用白名单，仅收录命中的字段（按名称）；否则全列（剔除公式/计算列按需）。
        var keepByName = KEEP_FIELDS && KEEP_FIELDS.length ? {} : null;
        if (keepByName) {
            KEEP_FIELDS.forEach(function (nm) {
                for (var fid in state.id2name) {
                    if (String(state.id2name[fid]) === nm) { keepByName[fid] = nm; break; }
                }
            });
        }
        function add(fid) {
            if (state.skipComputed && isComputedType(state.id2type[fid])) return;
            if (keepByName) { if (!keepByName[fid]) return; }
            if (!seen[fid]) { seen[fid] = true; out.push(fid); }
        }
        var builtin = BUILTIN_FIELDS[state.tableId];
        if (builtin) Object.keys(builtin).forEach(add);
        Object.keys(state.id2name || {}).forEach(add);
        if (!out.length) {
            (state.records || []).forEach(function (r) {
                if (r && r.cells) Object.keys(r.cells).forEach(add);
            });
        }
        return out;
    }

    // 预设前置筛选：读取完成后自动套用（前端过滤）。每项 {name: 字段名, op, val}
    // op: contain=含 / notContain=不含 / notEmpty=不为空
    // 用于除「按人查」之外，自动先过滤出本业务相关的记录。
    var PRESET_FILTERS = [
        { name: 'IsSyncSF', op: 'contain', val: 'Yes' },
        { name: 'AM_Roster', op: 'notEmpty', val: '' },
        { name: 'session_id', op: 'notContain', val: 'sfonly-' },
        { name: '结束日是否不早于StartSyncDate', op: 'contain', val: 'Yes' },
        { name: '是否需要AM关注', op: 'contain', val: 'Yes' }
    ];
    // 读取完成后把预设条件套进 curFilters（按字段名解析成 fid），命中即触发前端过滤。
    function applyPresetFilters(body) {
        var added = 0;
        PRESET_FILTERS.forEach(function (p) {
            var fid = null;
            for (var f in state.id2name) {
                if (String(state.id2name[f]) === p.name) { fid = f; break; }
            }
            if (!fid) return;                       // 表里没有该字段，跳过
            if (curFilters[fid]) return;            // 已有同字段条件（用户设过），不覆盖
            var f = { type: state.id2type[fid] || 'text' };
            if (p.op === 'contain') { f.mode = 'contain'; f.text = p.val; }
            else if (p.op === 'notContain') { f.mode = 'notContain'; f.text = p.val; }
            else if (p.op === 'notEmpty') { f.mode = 'notEmpty'; }
            curFilters[fid] = f;
            added++;
        });
        if (added) renderFiltered(body);
    }

    function setMeta(t) {
        var el = PANEL && PANEL.querySelector('#aitbl-meta');
        if (el) el.textContent = t;
    }
    function setProg(show, loaded, count, pages) {
        var wrap = PANEL && PANEL.querySelector('#aitbl-progwrap');
        var bar = PANEL && PANEL.querySelector('#aitbl-prog');
        if (!wrap || !bar) return;
        wrap.style.display = show ? 'flex' : 'none';
        if (!show) { bar.style.width = '0'; return; }
        var pct = (count && count > 0) ? Math.min(loaded / count * 100, 99) : Math.min(pages * 15, 90);
        bar.style.width = pct + '%';
    }
    function progressText(pages, loaded, count) {
        return '读取中… 第 ' + pages + ' 页 · 已读 ' + loaded + ' 条' + (count ? ' / 共≈' + count : '');
    }

    // ---------- 读取主流程 ----------
    // ---------- 本地 DWS 桥（数据层，免 MCP key）----------
    var BRIDGE = 'http://127.0.0.1:9080';
    // 桥请求统一走 GM_xmlhttpRequest（后台 fetch 桥）：https 页面里的普通 fetch 会被页面
    // 的跨域/混合内容策略屏蔽，而 GM_xmlhttpRequest 经扩展 host_permissions 放行，与
    // at-robot-assistant 探 127.0.0.1 端口同一通道。
    function bridgeXhr(url, timeout) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'GET', url: url,
                timeout: timeout || 20000,
                onload: function (r) {
                    if (r.status !== 200) return reject(new Error('桥 HTTP ' + r.status));
                    try { resolve(JSON.parse(r.responseText)); }
                    catch (e) { reject(new Error('桥 JSON 解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('桥请求失败')); },
                ontimeout: function () { reject(new Error('桥请求超时')); }
            });
        });
    }
    function bridgeGet(path) {
        return bridgeXhr(BRIDGE + path).catch(function () { return null; });
    }
    function bridgeHealthy() {
        return bridgeGet('/health').then(function (h) { return !!(h && h.ok); });
    }
    // 桥写请求：POST JSON body 到桥（录创建/更新），dws 已连通即可用，无需 MCP key
    function bridgeWrite(path, payload) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'POST', url: BRIDGE + path,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload),
                timeout: 30000,
                onload: function (r) {
                    if (r.status !== 200) return reject(new Error('写桥 HTTP ' + r.status));
                    try { resolve(JSON.parse(r.responseText)); }
                    catch (e) { reject(new Error('写桥 JSON 解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('写桥请求失败')); },
                ontimeout: function () { reject(new Error('写桥请求超时')); }
            });
        });
    }
    function bridgeWriteOk(res) {
        return !!(res && (res.success || res.code === 0));
    }
    // 桥 POST 通用（入写队列/写配置等）：POST JSON body 到桥，返回解析后 JSON
    function bridgePost(path, payload) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'POST', url: BRIDGE + path,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload || {}),
                timeout: 30000,
                onload: function (r) {
                    if (r.status !== 200) return reject(new Error('桥 POST HTTP ' + r.status));
                    try { resolve(JSON.parse(r.responseText)); }
                    catch (e) { reject(new Error('桥 POST JSON 解析失败: ' + e.message)); }
                },
                onerror: function () { reject(new Error('桥 POST 请求失败')); },
                ontimeout: function () { reject(new Error('桥 POST 请求超时')); }
            });
        });
    }
    // 桥字段 → {fid: 列名}
    function bridgeFields(base, table) {
        return bridgeGet('/fields?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table)).then(function (res) {
            if (!res || !res.data || !res.data.fields) return null;
            var m = {};
            res.data.fields.forEach(function (f) { m[f.fieldId] = f.fieldName; state.id2type[f.fieldId] = f.type || 'text'; });
            return Object.keys(m).length ? m : null;
        });
    }
    // 桥视图筛选：dws aitable view get filter 返回 {operator, operands}（已是 DWS 操作符方言）
    function bridgeViewFilter(base, table, viewId) {
        var p = '/view?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table) + '&viewId=' + encodeURIComponent(viewId);
        return bridgeGet(p).then(function (res) {
            if (!res || !res.data || !res.data.operands) return null;
            return res.data;
        });
    }
    // 相对日期（{type:'relative', offset, period}）→ 绝对日期串 YYYY-MM-DD（仅日期比较 op 用）
    function computeRelativeDate(off, period) {
        var now = new Date();
        period = String(period || '').toLowerCase();
        if (period === 'year') now.setFullYear(now.getFullYear() + (off || 0));
        else if (period === 'month') now.setMonth(now.getMonth() + (off || 0));
        else if (period === 'week') now.setDate(now.getDate() + 7 * (off || 0));
        else if (period === 'day') now.setDate(now.getDate() + (off || 0));
        else if (period === 'hour') now.setHours(now.getHours() + (off || 0));
        var y = now.getFullYear(), mo = ('0' + (now.getMonth() + 1)).slice(-2), d = ('0' + now.getDate()).slice(-2);
        return y + '-' + mo + '-' + d;
    }
    // 把视图 filter 归一成可交给 DWS record query --filters 的 JSON；解析不了的（$ME 当前人/空值/相对日期外的对象）跳过并计数
    function resolveFilterVal(op, v) {
        if (v == null) return null;
        if (Array.isArray(v)) { var l = []; for (var i = 0; i < v.length; i++) { var x = resolveFilterVal(op, v[i]); if (x != null && typeof x !== 'object') l.push(x); } return l.length ? l : null; }
        if (typeof v === 'object') {
            if (v.type === 'relative') return computeRelativeDate(v.offset, v.period);
            if (v.name != null) return String(v.name);
            if (v.value != null) return resolveFilterVal(op, v.value);
            return null;
        }
        if (typeof v === 'number') return String(v);
        var s = String(v);
        if (/^\$/.test(s)) return null;   // $ME 等当前用户/动态变量，DWS 无法解析
        return s;
    }
    function normalizeViewFilter(viewFilter) {
        var res = { json: '', applied: 0, skipped: 0, found: 0, conds: [], topOp: 'and' };
        if (!viewFilter || !viewFilter.operands || !viewFilter.operands.length) return res;
        var KNOWN = { eq: 1, ne: 1, exist: 1, un_exist: 1, lt: 1, gt: 1, lte: 1, gte: 1, contain: 1, exclusive: 1, all_of: 1, any_of: 1, none_of: 1, date_eq: 1, before: 1, after: 1, not_before: 1, not_after: 1 };
        res.found = viewFilter.operands.length;
        res.topOp = (String(viewFilter.operator || '').toLowerCase() === 'or') ? 'or' : 'and';
        var prims = [];
        viewFilter.operands.forEach(function (o) {
            var op = String(o.operator || '').toLowerCase();
            var args = o.operands || [];
            var fid = args[0];
            if (!fid || !KNOWN[op]) { res.skipped++; return; }
            if (op === 'exist' || op === 'un_exist') { prims.push({ operator: op, operands: [fid] }); res.applied++; return; }
            var rv = resolveFilterVal(op, args[1]);
            if (rv == null) { res.skipped++; return; }
            if (typeof rv === 'object') {  // 数组值：eq/contain→any_of，ne/exclusive→none_of
                var l = rv;
                if (!l.length) { res.skipped++; return; }
                var o2 = (op === 'eq' || op === 'contain') ? 'any_of' : ((op === 'ne' || op === 'exclusive') ? 'none_of' : op);
                prims.push({ operator: o2, operands: [fid].concat(l) });
                res.applied++; return;
            }
            prims.push({ operator: op, operands: [fid, rv] });
            res.applied++;
        });
        res.conds = prims;
        if (prims.length) res.json = JSON.stringify({ operator: res.topOp, operands: prims });
        return res;
    }
    // ---- 视图多条件分批：DWS and 单次上限 3 个操作数，>3 时拆成多组取交集（and）/并集（or） ----
    function bridgeAll(base, table, filtersJson, pageLimit) {
        var p = '/records?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table) + '&all=1';
        if (filtersJson) p += '&filters=' + encodeURIComponent(filtersJson);
        p += '&pageLimit=' + (pageLimit || 60);
        return bridgeGet(p).then(function (res) {
            if (!res || !res.data || !res.data.records) return [];
            return res.data.records;
        });
    }
    function chunkConds(cs, n) { var a = []; for (var i = 0; i < cs.length; i += n) a.push(cs.slice(i, i + n)); return a; }
    function andJson(cs) { return JSON.stringify({ operator: 'and', operands: cs }); }
    // 拉取视图的完整命中记录数组：≤3 条件单查流式收集；>3 分批后按 recordId 交/并集
    // 全部走「小页(limit 50) + 失败重试 2 次」——DWS 后端对过滤大页/计算字段未就绪会报错，须压小页并重试；
    // 重试仍失败则停止该组翻页、返回已收数据并置 truncated 标记（面板顶部提示，不整面板失败）
    function collectFiltered(base, table, filtersJson) {
        var collected = [], cursor = null, seen = {}, onepage = null;
        var info = { truncated: false };
        function pageOnce() {
            return bridgePage(base, table, cursor, 50, filtersJson).then(function (pg) {
                if (pg.err && pg.err.code !== 0) throw new Error(pg.err.message || '分页失败');
                collected = collected.concat(pg.records);
                if (!pg.next || seen[pg.next]) return;
                seen[pg.next] = 1; cursor = pg.next; return pageOnce();
            });
        }
        function retf(n) {
            if (n <= 0) return pageOnce();
            return pageOnce().catch(function (e) { info.truncated = true; return retf(n - 1); });
        }
        return retf(2).then(function () { collected.truncated = info.truncated; return collected; });
    }
    function fetchViewSet(base, table, viewF) {
        var truncated = false;
        if (viewF.applied <= 3 && viewF.conds.length) {
            return collectFiltered(base, table, viewF.json).then(function (c) { c.truncated = !!c.truncated; return c; });
        }
        var batches;
        if (viewF.topOp === 'or') batches = viewF.conds.map(function (c) { return JSON.stringify({ operator: 'or', operands: [c] }); });
        else batches = chunkConds(viewF.conds, 3).map(andJson);
        if (!batches.length) return Promise.resolve([]);
        var maps = [];
        var seq = Promise.resolve();
        batches.forEach(function (j) { seq = seq.then(function () {
            return collectFiltered(base, table, j).then(function (collected) {
                if (collected.truncated) truncated = true;
                var m = {}; collected.forEach(function (r) { if (r && r.recordId) m[r.recordId] = r; }); maps.push(m);
            });
        }); });
        return seq.then(function () {
            if (!maps.length) return [];
            var out;
            if (viewF.topOp === 'or') { out = {}; maps.forEach(function (m) { for (var k in m) out[k] = m[k]; }); }
            else { out = {}; var first = maps[0]; for (var k in first) { if (maps.every(function (m) { return m[k]; })) out[k] = first[k]; } }
            var arr = []; for (var k in out) arr.push(out[k]); return arr;
        }).then(function (arr) { arr.truncated = truncated; return arr; });
    }
    // 桥翻页：返回 {records, next}；filtersJson 为可选 DWS --filters（JSON 字符串）；fieldIds 为逗号分隔列白名单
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
    // 桥流式分页（与 MCP streamQuery 同构的 hooks 契约）；filtersJson 为可选视图筛选；fieldIds 透传桥层
    // maxRetry：遇"计算字段未就绪"的单页最大重试数。full(带计算列)用较小值快速失败以便降级，skip(跳过)用较大值等后端恢复
    function bridgeStream(base, table, filtersJson, hooks, maxRetry) {
        // 始终用 state.cols 作为列白名单（它已排除用户裁剪列 & skipComputed 模式下的计算列）；
        // 空数组/无列时传空则全列拉取。
        var fieldIds = (state.cols && state.cols.length) ? state.cols.join(',') : '';
        return new Promise(function (resolve, reject) {
            var loaded = 0, pages = 0, seen = {}, next = null, MAXPAGES = 1000;
            // 单页拉取，带"计算字段未就绪"退避重试：该错误 retryable=true，隔递增间隔重试，等后端恢复。
            // 同一游标连续重试超过上限则放弃（防止无谓空转）。
            var MAX_RETRY = (maxRetry == null ? 8 : maxRetry), BASE_DELAY = 2500;
            function fetchPage(attempt) {
                return bridgePage(base, table, next || null, 100, filtersJson, fieldIds).then(function (pg) {
                    if (pg.err && pg.err.code !== 0) {
                        var retryable = !!(pg.err.detail && pg.err.detail.retryable) || /Calc fields|not ready|DataNotReady/i.test(pg.err.message || '');
                        if (retryable && attempt < MAX_RETRY) {
                            var delay = Math.min(BASE_DELAY * Math.pow(2, attempt - 1), 16000);
                            return new Promise(function (res2) { setTimeout(res2, delay); }).then(function () { return fetchPage(attempt + 1); });
                        }
                        return Promise.reject(new Error(pg.err.message || '桥返回空数据'));
                    }
                    return pg;
                });
            }
            function loop() {
                hooks.onTick(pages, loaded, null);
                fetchPage(1).then(function (pg) {
                    pages++;
                    loaded += pg.records.length;
                    hooks.onPage(pg.records, loaded, pages);
                    if (!pg.next) return resolve(loaded);
                    if (seen[pg.next]) return reject(new Error('游标重复(' + pg.next + ')，已停止于第' + pages + '页'));
                    seen[pg.next] = true;
                    if (pages >= MAXPAGES) return reject(new Error('达到最大页数' + MAXPAGES + '仍未结束'));
                    next = pg.next;
                    loop();
                }).catch(reject);
            }
            loop();
        });
    }

    function startLoad(link, btn, opt) {
        var p = parseTableUrl(link || location.href);
        if (!p) { setMeta('链接无法解析：请粘贴含 sheetId 的 AI 表格链接'); return; }
        var cfg = readCfg();
        var base = p.baseId || cfg.base || DEFAULT_BASE;
        saveCfg({ base: base, table: p.tableId, lastLink: link || location.href, baseParsed: p.tableId });
        cfg = readCfg();

        state.records = []; state.id2name = {}; state.rowHtml = []; state.cols = [];
        state.tableId = p.tableId; state.tableBase = base; state.total = null; CELLSTORE = {}; curFilters = {};
        if (btn) btn.disabled = true;
        setMeta('读取中… 正在连接数据源');
        setProg(true, 0, null, 0);

        var top = { base: base, table: p.tableId, viewId: p.viewId, filter: opt && opt.filterFid ? opt : null };

        // 数据源选路：本地 DWS 桥优先（免 MCP key），桥不可用时回退 MCP
        return bridgeHealthy().then(function (bridgeOk) {
            showCfgRow(false);
            if (bridgeOk) return loadDwsBridge(top, btn);
            if (!cfg.url) {
                setMeta('数据层未就绪：本地 DWS 桥未启动，且未配置 MCP 地址（点右上 ⚙ 粘贴 MCP 地址，或先启动 dws-bridge）');
                showCfgRow(true);
                return;
            }
            return loadMcp(cfg, top, btn);
        });
    }

    // 桥数据层：列名走 fields、数据走 records。当前按用户需求直接全表流式读取（不再套视图筛选）。
    // 读取前先探测这张表能否带计算列读：能→full 带计算列读完；彻底不能→直接 skip 跳过计算列读全表，
    // 不再"先 full 失败→清空从头重跑"。中途失败则保留下已读并报错，不自动清空。
    function loadDwsBridge(top, btn) {
        // mode: 'full'=带计算列读（尽量保留计算列）；'skip'=跳过计算列读（后端未就绪时用）
        state.skipComputed = false;
        var skippedCols = [];   // skip 模式被跳过的计算列名，供标注

        function run(mode) {
            var skeleton = false;
            state.skipComputed = (mode === 'skip');
            state.records = []; state.rowHtml = []; state.cols = []; CELLSTORE = {}; curFilters = {};
            return bridgeFields(top.base, top.table).then(function (live) {
                var src = live ? 'DWS桥 columns' : (BUILTIN_FIELDS[top.table] ? '内嵌字段映射' : '字段ID');
                state.id2name = live || BUILTIN_FIELDS[top.table] || {};
                state.cols = colsFromMapping();
                if (state.cols.length) { createContent(PANEL, state.cols); skeleton = true; }
                var filtersNote = (mode === 'skip')
                    ? ' · 已降级：跳过计算列' + (skippedCols.length ? '（' + skippedCols.slice(0, 3).join('、') + (skippedCols.length > 3 ? ' 等' : '') + '）' : '')
                    : ' · 全表读取（带计算列）';
                var qFilter = '';
                if (top.filter && top.filter.filterFid) {
                    // 按字段桥端筛选：操作符映射到 DWS 支持集（已实测）
                    // contain=包含(eq 全等/ne 全等不等 exist 不为空 un_exist 为空)
                    var fop = top.filter.filterOp || 'contain';
                    var opMap = { contain: 'contain', eq: 'eq', ne: 'ne', exist: 'exist', un_exist: 'un_exist' };
                    var dwsOp = opMap[fop] || 'contain';
                    var noVal = (dwsOp === 'exist' || dwsOp === 'un_exist');
                    var cond = noVal
                        ? { operator: dwsOp, operands: [top.filter.filterFid] }
                        : { operator: dwsOp, operands: [top.filter.filterFid, top.filter.filterVal] };
                    qFilter = JSON.stringify({ operator: 'and', operands: [cond] });
                    var opLabel = { contain: '含', eq: '等于', ne: '≠', exist: '不为空', un_exist: '为空' };
                    filtersNote = ' · 按 ' + fname(top.filter.filterFid) + ' ' + (opLabel[fop] || fop) + (noVal ? '' : ' "' + top.filter.filterVal + '"') + ' 读取';
                }
                // 中途失败：交给外层 .then/.catch 处理，不在此清空重跑
                return bridgeStream(top.base, top.table, qFilter, {
                    onTick: function (pages, loaded, count) {
                        setMeta(progressText(pages + 1, loaded, null) + filtersNote);
                        setProg(true, loaded, null, pages);
                    },
                    onPage: function (added, loaded, pages) {
                        if (!skeleton) {
                            state.records = state.records.concat(added);
                            state.cols = colsFromMapping();
                            createContent(PANEL, state.cols);
                            skeleton = true;
                        } else {
                            var startIdx = state.records.length;
                            added.forEach(function (r) { state.records.push(r); });
                            appendRecords(PANEL, added, state.cols, startIdx);
                        }
                        setMeta(progressText(pages, loaded, null) + filtersNote);
                        setProg(true, loaded, null, pages);
                    }
                }, 999).then(function () {
                    // 流式读完，自动套用预设前置筛选（前端过滤）
                    try {
                        var bd = PANEL && PANEL.querySelector('div[data-role=body]');
                        if (bd) applyPresetFilters(bd);
                    } catch (e) {}
                    return { src: src, filtersNote: filtersNote, label: '已读' };
                });
            });
        }
        // 收集此表所有计算列名（formula/filterUp），供 skip 标注
        function collectSkipped() {
            Object.keys(state.id2type || {}).forEach(function (fid) {
                if (state.id2type[fid] && (state.id2type[fid] === 'formula' || state.id2type[fid] === 'filterUp')) {
                    var nm = fname(fid);
                    if (skippedCols.indexOf(nm) === -1) skippedCols.push(nm);
                }
            });
        }

        // 探测：极小请求（带计算列 limit=1）看这张表带计算列能不能读通
        function probeFullOk() {
            return bridgeGet('/records?base=' + encodeURIComponent(top.base) + '&table=' + encodeURIComponent(top.table) + '&limit=1').then(function (res) {
                if (!res) return false;
                if (res.code && res.code !== 0) return false;
                return !!(res.data && res.data.records && res.data.records.length);
            }).catch(function () { return false; });
        }

        return probeFullOk().then(function (ok) {
            if (!ok) collectSkipped();
            return run(ok ? 'full' : 'skip');
        }).then(function (info) {
            if (btn) btn.disabled = false;
            setProg(false);
            // 带筛选完成：调 onDone 回填筛选行提示（N 条）
            if (top.filter && top.filter.onDone) top.filter.onDone(state.records.length);
            if (!state.records.length) { setMeta('表 ' + top.table + ' · 桥返回 0 行 · ' + info.src + info.filtersNote); return; }
            setMeta('表 ' + top.table + ' · ' + info.label + ' ' + state.records.length + ' 行 · ' + state.cols.length + ' 列 · ' + info.src + info.filtersNote);
        }).catch(function (e) {
            // 中途失败：保留已读到，不清空重跑
            if (btn) btn.disabled = false;
            setProg(false);
            setMeta('读取失败: ' + (e && e.message ? e.message : String(e)) + '（已读 ' + state.records.length + ' 条已保留，可重试或切跳过计算列模式）');
        });
    }

    // MCP 数据层（原流程，含列名/总数/分页）
    function loadMcp(cfg, top, btn) {
        var skeleton = false;
        setMeta('读取中… 正在获取列名');
        setProg(true, 0, null, 0);
        return fetchFieldMap(top.table).then(function (live) {
            var src = live ? 'config/query在线列名' : (BUILTIN_FIELDS[top.table] ? '内嵌字段映射' : '字段ID');
            state.id2name = live || BUILTIN_FIELDS[top.table] || {};
            state.cols = colsFromMapping();
            if (state.cols.length) { createContent(PANEL, state.cols); skeleton = true; }
            return fetchRecordCount(top.table).then(function (cnt) {
                state.total = cnt;
                return streamQuery(cfg, top, cnt, {
                    onTick: function (pages, loaded, count) {
                        setMeta(progressText(pages + 1, loaded, count));
                        setProg(true, loaded, count, pages);
                    },
                    onPage: function (added, loaded, pages) {
                        if (!skeleton) {
                            state.records = state.records.concat(added);
                            state.cols = colsFromMapping();
                            createContent(PANEL, state.cols);
                            skeleton = true;
                        } else {
                            var startIdx = state.records.length;
                            added.forEach(function (r) { state.records.push(r); });
                            appendRecords(PANEL, added, state.cols, startIdx);
                        }
                        setMeta(progressText(pages, loaded, state.total));
                        setProg(true, loaded, state.total, pages);
                    }
                }).then(function () { return { src: src }; });
            });
        }).then(function (info) {
            if (btn) btn.disabled = false;
            setProg(false);
            if (!state.records.length) {
                setMeta('表 ' + top.table + ' · 网关返回 0 行（该表数据未通过 MCP 返回，非链接错误）· ' + info.src);
                if (!skeleton) createContent(PANEL, state.cols);
                return;
            }
            if (!skeleton) { state.cols = colsFromMapping(); createContent(PANEL, state.cols); }
            setMeta('表 ' + top.table + ' · 已读 ' + state.records.length + ' 行 · ' + state.cols.length + ' 列 · ' + info.src);
        }).catch(function (e) {
            if (btn) btn.disabled = false;
            setProg(false);
            setMeta('读取失败: ' + e.message + '（已读 ' + state.records.length + ' 条已保留）');
        });
    }

    // ---------- 表格渲染 ----------
    var LONG = 120;
    function buildRowHtml(r, idx, cols) {
        var cellsHtml = cols.map(function (fid, ci) {
            var raw = r.cells ? r.cells[fid] : null;
            var val = cellValue(raw);
            var isLong = typeof val === 'string' && val.length > LONG;
            var shown = isLong ? val.slice(0, 90) + '…' : val;
            var key = idx + '_' + fid;
            if (isLong) CELLSTORE[key] = val;
            var td = '<td data-fid="' + fid + '"' + (isLong ? ' data-key="' + key + '"' : '') +
                ' style="border:1px solid #e5e5e5;padding:6px;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">';
            // 第一列后面放淡出的「展开记录」按钮（悬停本行可见，同 AI 表格行首按钮）
            if (ci === 0) {
                td += '<span class="aitbl-row-detail" data-act="detail" data-idx="' + idx + '" title="展开记录"' +
                    ' style="display:none;cursor:pointer;color:#fff;background:#1677ff;border-radius:3px;padding:0 5px;font-size:11px;line-height:18px;vertical-align:middle;margin-right:4px;user-select:none;white-space:nowrap">⤢ 展开</span>';
                td += '<span class="aitbl-first-cell">';
            }
            td += isLong
                ? '<span class="aitbl-long" data-long="1" title="点击展开" style="cursor:pointer;color:#1677ff">' + escapeHtml(shown) + ' <u>展开</u></span>'
                : escapeHtml(shown);
            if (ci === 0) td += '</span>';
            return td + '</td>';
        }).join('');
        var rid = r.recordId || ('r' + idx);
        return '<tr data-rid="' + rid + '" data-idx="' + idx + '">' + cellsHtml + '</tr>';
    }

    function createContent(panel, cols) {
        var body = panel.querySelector('div[data-role=body]');
        // 面板内滚动条加粗、常显，避免底部/右侧滚动轴看不清
        if (!document.getElementById('aitbl-scroll-style')) {
            var st = document.createElement('style');
            st.id = 'aitbl-scroll-style';
            st.textContent =
                '#aitbl-panel ::-webkit-scrollbar{width:12px;height:12px;}' +
                '#aitbl-panel ::-webkit-scrollbar-track{background:#f1f1f1;border-radius:6px;}' +
                '#aitbl-panel ::-webkit-scrollbar-thumb{background:#b8b8b8;border-radius:6px;border:2px solid #f1f1f1;}' +
                '#aitbl-panel ::-webkit-scrollbar-thumb:hover{background:#908090;}' +
                '#aitbl-panel ::-webkit-scrollbar-corner{background:#f1f1f1;}';
            document.head.appendChild(st);
        }
        // 筛选条已固定在头部（见 buildPanel 的 data-role=filbar），此处只渲染表格
        var html = '<table data-role="tbl" style="border-collapse:collapse;min-width:max-content;white-space:nowrap;font-size:12px">';
        html += '<thead style="position:sticky;top:0;z-index:10;background:#f7f7f7"><tr>';
        cols.forEach(function (fid) {
            html += '<th style="border:1px solid #e5e5e5;background:#f7f7f7;padding:8px 6px;z-index:10;min-width:120px;text-align:left;white-space:nowrap">';
            html += '<button data-act="editcol" data-fid="' + fid + '" title="为这一列添加筛选" style="border:none;background:none;cursor:pointer;font-weight:600;font-size:12px;color:#333;text-align:left;width:100%">' + escapeHtml(fname(fid)) + '</button>';
            html += '</th>';
        });
        html += '</tr></thead><tbody></tbody></table>';
        body.innerHTML = html;
        state.rowHtml = [];
        fillQrFieldSelect();
        if (state.records.length) appendRecords(panel, state.records.slice(), cols, 0);
    }

    // 用当前表的真实字段动态填充「按字段读取」的字段自动补全列表（字段名 → 可输入选择）
    function fillQrFieldSelect() {
        var dl = PANEL && document.getElementById('aitbl-qr-fieldlist');
        if (!dl) return;
        var html = '';
        (state.cols || []).forEach(function (fid) {
            html += '<option value="' + escapeHtml(fname(fid)) + '"></option>';
        });
        dl.innerHTML = html;
    }
    // 用户可能输入字段名；尝试反向解析回字段ID（精确名 → 含名 → 原样返回）
    function resolveFieldFid(name) {
        if (!name) return '';
        var n = String(name).trim();
        if (state.id2name[n]) return n;              // 直接就是 fid
        var lower = n.toLowerCase();
        for (var fid in state.id2name) {
            if (String(state.id2name[fid]).toLowerCase() === lower) return fid;   // 完全同名
        }
        for (var f2 in state.id2name) {
            if (String(state.id2name[f2]).toLowerCase().indexOf(lower) !== -1) return f2; // 包含
        }
        return n; // 找不到映射，原样当 fid 传（桥端可自行识别）
    }

    function appendRecords(panel, recs, cols, startIdx) {
        if (!recs.length) return;
        var body = panel.querySelector('div[data-role=body]');
        var tbody = body && body.querySelector('tbody');
        if (!tbody) return;
        var arr = [];
        recs.forEach(function (r, i) {
            var html = buildRowHtml(r, startIdx + i, cols);
            state.rowHtml.push(html);
            arr.push(html);
        });
        tbody.insertAdjacentHTML('beforeend', arr.join(''));
        if (hasActiveFilter()) renderFiltered(body);
    }

    function hasActiveFilter() {
        for (var k in curFilters) { if (curFilters[k]) return true; }
        return false;
    }

    // 单条记录在某列的原始值列表（用于选项/关键字/范围匹配），返回字符串数组
    function colRawVals(fid, rrec) {
        if (!rrec || !rrec.cells) return [];
        var v = rrec.cells[fid];
        if (v == null) return [];
        if (Array.isArray(v)) {
            var out = [];
            v.forEach(function (x) { var s = renderVal(x); if (s !== '') out.push(s); });
            return out;
        }
        var s = renderVal(v);
        return s === '' ? [] : [s];
    }

    function rowMatch(fid, f, rrec) {
        var vals = colRawVals(fid, rrec).map(function (s) { return s.toLowerCase(); });
        var t = state.id2type[fid];
        if (t === 'text' || t === 'richText' || t === 'url' || t === 'formula' || t === 'filterUp') {
            // 匹配方式：contain=包含 / notContain=不包含 / empty=为空 / notEmpty=不为空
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
        if (isDateType(t)) {
            if (f.start || f.end) {
                var d = parseFloat((vals[0] || '').replace(/[^\d]/g, '').slice(0, 8));
                if (isNaN(d)) return false;
                if (f.start) { var s = String(f.start).replace(/-/g, ''); if (d < parseFloat(s)) return false; }
                if (f.end) { var e = String(f.end).replace(/-/g, ''); if (d > parseFloat(e)) return false; }
            }
            return true;
        }
        // 选项列（singleSelect / multipleSelect / 其它）：f.values 非空则取交集
        if (f.values && f.values.length) {
            var want = f.values.map(function (s) { return String(s).toLowerCase(); });
            return want.some(function (w) { return vals.some(function (v) { return v.indexOf(w) !== -1; }); });
        }
        return true;
    }

    function renderFiltered(body) {
        var tbody = body.querySelector('tbody');
        if (!tbody) return;
        tbody.innerHTML = state.rowHtml.join('');
        var matched = 0, total = 0;
        tbody.querySelectorAll('tr[data-rid]').forEach(function (tr) {
            var idx = +tr.getAttribute('data-idx');
            var rrec = state.records[idx];
            total++;
            var ok = true;
            for (var fid in curFilters) {
                if (!rowMatch(fid, curFilters[fid], rrec)) { ok = false; break; }
            }
            if (ok) { matched++; } else { tr.style.display = 'none'; }
        });
        // 汇总：顶部固定 filter bar 的 chips + 命中数（筛选条在 body 之外，从 PANEL 查询）
        var filbarRoot = PANEL && PANEL.querySelector('[data-role=filbar]');
        var chips = filbarRoot && filbarRoot.querySelector('[data-role=filbar-chips]');
        if (chips) {
            chips.innerHTML = '';
            Object.keys(curFilters).forEach(function (fid) {
                if (!curFilters[fid]) return;
                var d = curFilterDesc(fid);
                var c = document.createElement('span');
                c.setAttribute('data-fchip', fid);
                c.title = '点击编辑此条件';
                c.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:1px 6px;background:#eef4ff;border:1px solid #d6e4ff;border-radius:3px;cursor:pointer;font-size:11px;color:#1677ff';
                c.innerHTML = '<span>' + escapeHtml(fname(fid)) + ': ' + escapeHtml(d) + '</span><button data-fchip-del="' + fid + '" title="移除此条件" style="border:none;background:none;cursor:pointer;color:#1677ff;font-size:13px;line-height:1">×</button>';
                chips.appendChild(c);
            });
        }
        var info = filbarRoot && filbarRoot.querySelector('[data-role=filbar-info]');
        if (info) info.textContent = hasActiveFilter() ? '命中 ' + matched + '/' + total + ' 行' : '共 ' + total + ' 行';
    }

    // 打开某列筛选面板（按字段类型给出不同控件）
    function openFilterEditor(body, fid) {
        closeFilterEditor(body);
        var bar = body.querySelector('[data-role=filbar]');
        // 字段搜索 + 字段可选列表
        var ed = document.createElement('div');
        ed.setAttribute('data-role', 'fteditor');
        ed.style.cssText = 'position:absolute;left:10px;right:10px;top:52px;z-index:99998;background:#fff;border:1px solid #d0d0d0;border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.18);padding:10px;font-size:12px;color:#333';
        var h = '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">' +
            '<b style="font-size:13px">添加/编辑筛选条件</b>' +
            '<button data-fted="close" style="border:none;background:none;cursor:pointer;font-size:15px;color:#999">✕</button></div>';
        h += '<input data-fted="search" placeholder="🔍 搜索字段…（输入字段名过滤）" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #ccc;border-radius:4px;font-size:12px">';
        h += '<div data-fted="fieldlist" style="max-height:180px;overflow:auto;border:1px solid #eee;border-radius:4px;margin-top:6px;padding:2px"></div>';
        h += '<div data-fted="cond" style="margin-top:8px;display:none"></div>';
        ed.innerHTML = h;
        body.style.position = 'relative';
        body.appendChild(ed);
        renderFieldList(body, fid || '');
        if (fid) selectEditField(body, fid);
        var search = ed.querySelector('[data-fted=search]');
        if (search) { search.focus(); if (fid) search.value = fname(fid); }
    }
    // 渲染可搜索字段列表
    function renderFieldList(body, kw) {
        var list = body.querySelector('[data-fted=fieldlist]');
        if (!list) return;
        kw = String(kw || '').toLowerCase().trim();
        var shown = 0;
        list.innerHTML = '';
        state.cols.forEach(function (fid) {
            var nm = fname(fid);
            if (kw && nm.toLowerCase().indexOf(kw) === -1) return;
            shown++;
            var active = curFilters[fid] ? ' ★' : '';
            var row = document.createElement('div');
            row.setAttribute('data-fted', 'field');
            row.setAttribute('data-fid', fid);
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:4px 6px;cursor:pointer;border-radius:3px;font-size:12px';
            row.innerHTML = '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(nm) + '</span>' +
                '<span style="color:#aaa;font-size:10px;flex:0 0 auto;margin-left:8px">' + escapeHtml(state.id2type[fid] || '') + active + '</span>';
            row.onmouseenter = function () { this.style.background = '#f0f6ff'; };
            row.onmouseleave = function () { this.style.background = ''; };
            list.appendChild(row);
        });
        if (!shown) list.innerHTML = '<div style="color:#999;padding:6px">无匹配字段</div>';
    }
    // 选中字段 → 渲染该列条件控件
    function selectEditField(body, fid) {
        var cond = body.querySelector('[data-fted=cond]');
        if (!cond) return;
        var t = state.id2type[fid] || 'text';
        var cur = curFilters[fid] || {};
        var isTextType = (t === 'text' || t === 'richText' || t === 'url' || t === 'formula' || t === 'filterUp');
        var hh = '<div style="font-weight:600;margin-bottom:6px">字段：' + escapeHtml(fname(fid)) + ' <span style="color:#aaa;font-weight:400">(' + escapeHtml(t) + ')</span></div>';
        if (isSelType(t)) {
            var cand = colCandidates(fid);
            var keys = Object.keys(cand);
            var sel = cur.values || [];
            hh += '<div style="max-height:150px;overflow:auto;border:1px solid #eee;border-radius:4px;padding:4px">';
            if (!keys.length) hh += '<div style="color:#999">（无数据）</div>';
            keys.forEach(function (k2) {
                var checked = sel.indexOf(k2) !== -1;
                hh += '<label style="display:flex;gap:5px;align-items:center;margin:2px 0;cursor:pointer"><input type="checkbox" data-ftval="' + escapeHtml(k2) + '" ' + (checked ? 'checked' : '') + ' style="margin:0"> <span>' + escapeHtml(k2) + '</span> <span style="color:#bbb;font-size:10px">' + cand[k2] + '</span></label>';
            });
            hh += '</div>';
        } else if (isDateType(t)) {
            hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>从</span><input data-ftdate="start" type="date" value="' + (cur.start || '') + '" style="flex:1;padding:3px;font-size:12px"></div>';
            hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>至</span><input data-ftdate="end" type="date" value="' + (cur.end || '') + '" style="flex:1;padding:3px;font-size:12px"></div>';
        } else if (isNumType(t)) {
            hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>≥</span><input data-ftnum="min" type="number" value="' + (cur.min != null ? cur.min : '') + '" style="flex:1;padding:3px;font-size:12px"></div>';
            hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px"><span>≤</span><input data-ftnum="max" type="number" value="' + (cur.max != null ? cur.max : '') + '" style="flex:1;padding:3px;font-size:12px"></div>';
        } else {
            var fmode = cur.mode || 'contain';
            hh += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px">';
            hh += '<select data-ftmode="text" title="文本匹配方式" style="padding:3px 6px;border:1px solid #ccc;border-radius:3px;font-size:12px">' +
                '<option value="contain"' + (fmode === 'contain' ? ' selected' : '') + '>包含</option>' +
                '<option value="empty"' + (fmode === 'empty' ? ' selected' : '') + '>为空</option>' +
                '<option value="notEmpty"' + (fmode === 'notEmpty' ? ' selected' : '') + '>不为空</option>' +
                '</select>';
            hh += '</div>';
            hh += '<input data-fttext="text" placeholder="输入关键字，包含匹配…" value="' + escapeHtml(cur.text || '') + '" style="width:100%;box-sizing:border-box;padding:5px 8px;border:1px solid #ccc;border-radius:4px;font-size:12px">';
        }
        hh += '<div style="margin-top:8px;display:flex;gap:6px;justify-content:flex-end">' +
            '<button data-fted="clear" style="padding:4px 10px;font-size:12px;cursor:pointer">清除此项</button>' +
            '<button data-fted="ok" style="padding:4px 14px;font-size:12px;cursor:pointer;background:#1677ff;color:#fff;border:none;border-radius:3px">确定筛选</button></div>';
        cond.innerHTML = hh;
        // 文本匹配方式：为空/不为空 时隐藏关键字输入框
        if (isTextType && (fmode === 'empty' || fmode === 'notEmpty')) {
            var tInp = cond.querySelector('[data-fttext=text]');
            if (tInp) tInp.style.display = 'none';
        }
        cond.style.display = 'block';
        cond.setAttribute('data-fid', fid);
    }
    function closeFilterEditor(body) {
        var p = body && body.querySelector('[data-role=fteditor]');
        if (p) p.remove();
        openFltr = null;
    }
    // 读取条件控件当前值 → 写入 curFilters[fid] → 重筛
    function applyFted(body, fid) {
        var cond = body.querySelector('[data-fted=cond]');
        if (!cond) return;
        var t = state.id2type[fid] || 'text';
        var f = {};
        if (isSelType(t)) {
            f.values = [];
            cond.querySelectorAll('input[data-ftval]:checked').forEach(function (c) { f.values.push(c.getAttribute('data-ftval')); });
            f.values = f.values.filter(function (v) { return v !== '(空)'; });
        } else if (isDateType(t)) {
            f.start = cond.querySelector('[data-ftdate=start]').value || null;
            f.end = cond.querySelector('[data-ftdate=end]').value || null;
        } else if (isNumType(t)) {
            var mn = cond.querySelector('[data-ftnum=min]').value;
            var mx = cond.querySelector('[data-ftnum=max]').value;
            f.min = (mn === '' || mn == null) ? null : parseFloat(mn);
            f.max = (mx === '' || mx == null) ? null : parseFloat(mx);
        } else {
            var msel = cond.querySelector('[data-ftmode=text]');
            f.mode = msel ? msel.value : 'contain';
            f.text = cond.querySelector('[data-fttext=text]').value || null;
        }
        f.type = t;
        var isTxtM = (t === 'text' || t === 'richText' || t === 'url' || t === 'formula' || t === 'filterUp');
        var has = (f.values && f.values.length) || (f.text && f.text !== '') || (isTxtM && (f.mode === 'empty' || f.mode === 'notEmpty')) || (f.min != null) || (f.max != null) || (f.start) || (f.end);
        if (has) curFilters[fid] = f; else delete curFilters[fid];
    }

    function curFilterDesc(fid) {
        var f = curFilters[fid];
        if (!f) return '';
        if (f.mode === 'empty') return '为空';
        if (f.mode === 'notEmpty') return '不为空';
        if (f.mode === 'notContain') return '不含"' + f.text + '"';
        if (f.text != null && f.text !== '') return '含"' + f.text + '"';
        if (f.min != null || f.max != null) return (f.min == null ? '≤' + f.max : (f.max == null ? '≥' + f.min : f.min + '~' + f.max));
        if (f.start || f.end) return (f.start || '') + '~' + (f.end || '');
        if (f.values && f.values.length) return '∈ ' + f.values.join('|');
        return '';
    }

    // ---------- 写入 ----------
    // 统一记录表单弹窗：mode='edit' 展开/编辑；mode='create' 新增。每字段一个可填输入框（多行）。
    // 保存仅提交与加载值不同的字段；展开即编辑。返回 Promise。
    function openRecordForm(mode, idx) {
        var cols = state.cols.length ? state.cols : colsFromMapping();
        if (!cols.length) { alert('没有可编辑的字段'); return Promise.resolve(); }
        var isEdit = (mode === 'edit');
        var rec = isEdit ? state.records[idx] : null;
        var orig = {}; // fid -> 原值（用于判改；text/singleSelect 为文本，multipleSelect 为选项名数组）
        var selStore = {}; // 仅 multipleSelect 类字段当前选择值（多值数组），用于胶囊展示/增删/保存
        cols.forEach(function (fid) {
            var t = state.id2type[fid];
            if (t === 'multipleSelect') {
                selStore[fid] = rec && rec.cells && rec.cells[fid] ? listValues(rec.cells[fid]) : [];
                orig[fid] = selStore[fid].slice();
            } else {
                orig[fid] = rec && rec.cells ? cellValue(rec.cells[fid]) : '';
            }
        });
        var PIL_COLORS = ['#f0eafb|#5b3fb0', '#fbf4d8|#8a6d1a', '#e7f6e7|#3e9b4f', '#e6f0ff|#2c5fd8', '#fdeef0|#c2455a'];
        function pillStyle(i) { var c = PIL_COLORS[i % PIL_COLORS.length].split('|'); return 'background:' + c[0] + ';color:' + c[1]; }
        function fieldIcon(fid2) {
            var t = state.id2type[fid2];
            if (t === 'singleSelect') return '◉';
            if (t === 'multipleSelect') return '☰';
            if (t === 'number') return '#';
            if (isDateType(t)) return '📅';
            if (isComputedType(t)) return 'ƒ';
            return '≡';
        }
        // 仅 multipleSelect 用胶囊编辑；singleSelect 与 text 一样用普通输入框
        function isSelEditType(fid2) { return state.id2type[fid2] === 'multipleSelect'; }

        var rows = cols.map(function (fid, fi) {
            var v = orig[fid] || '';
            var icon = fieldIcon(fid);
            var ro = (state.id2type[fid] === 'filterUp') || (isComputedType(state.id2type[fid])) || (state.id2type[fid] === 'createdTime' || state.id2type[fid] === 'lastModifiedTime');
            // 只读列：灰值展示（不输入）
            if (ro) {
                return '<div style="display:flex;align-items:flex-start;padding:12px 0">' +
                    '<div style="flex:0 0 150px;padding-right:16px;color:#1F2329;font-size:14px;font-weight:500;line-height:22px;white-space:nowrap"><span style="color:#9aa;margin-right:6px">' + icon + '</span>' + escapeHtml(fname(fid)) + '</div>' +
                    '<div style="flex:1;min-width:0;color:#999;font-size:14px;line-height:22px;white-space:pre-wrap;word-break:break-word">' + escapeHtml(v || '（只读）') + '</div></div>';
            }
            if (isSelEditType(fid)) {
                // 单选/多选：值列用一个 wrap 容器，由 renderSelPills() 统一渲染胶囊
                return '<div style="display:flex;align-items:flex-start;padding:12px 0">' +
                    '<div style="flex:0 0 150px;padding-right:16px;color:#1F2329;font-size:14px;font-weight:500;line-height:22px;white-space:nowrap"><span style="color:#9aa;margin-right:6px">' + icon + '</span>' + escapeHtml(fname(fid)) + '</div>' +
                    '<div data-sel-wrap="' + fid + '" style="flex:1;min-width:0;line-height:22px;display:flex;flex-wrap:wrap;gap:6px;align-items:center"></div></div>';
            }
            // 文本类：无边框行内输入（左标签右值，两端对齐）
            var isLong = (typeof v === 'string' && v.length > 60);
            var inpStyle = 'width:100%;box-sizing:border-box;border:none;border-bottom:1px solid #e8e8e8;background:transparent;font-size:14px;color:#1F2329;line-height:22px;font-family:inherit;resize:none;outline:none;padding:2px 0;';
            return '<div style="display:flex;align-items:flex-start;padding:12px 0">' +
                '<div style="flex:0 0 150px;padding-right:16px;color:#1F2329;font-size:14px;font-weight:500;line-height:22px;white-space:nowrap"><span style="color:#9aa;margin-right:6px">' + icon + '</span>' + escapeHtml(fname(fid)) + '</div>' +
                '<div style="flex:1;min-width:0">' +
                '<textarea data-fcell="' + fid + '" rows="' + (isLong ? 3 : 1) + '" placeholder="请输入内容" style="' + inpStyle + '">' + escapeHtml(v) + '</textarea>' +
                '</div></div>';
        }).join('');

        var box = document.createElement('div');
        box.style.cssText = 'position:absolute;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:32px 16px;z-index:20;';
        box.innerHTML =
            '<div style="background:#fff;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.28);max-width:680px;width:100%;max-height:86vh;display:flex;flex-direction:column;overflow:hidden">' +
            '<div style="padding:12px 16px;border-bottom:1px solid #eee;display:flex;align-items:center;font-weight:600;font-size:13px">' +
            '<span style="color:#1677ff;margin-right:6px">' + (isEdit ? '⤢' : '＋') + '</span>' +
            '<span>' + (isEdit ? '展开并编辑记录' : '新增记录') + (isEdit && rec && rec.recordId ? ' · ' + escapeHtml(rec.recordId) : '') + '</span>' +
            '<span style="flex:1"></span>' +
            '<button data-fm-close style="border:none;background:none;cursor:pointer;font-size:16px;color:#888" title="关闭">✕</button></div>' +
            '<div style="flex:1;overflow:auto;padding:12px 16px">' + rows + '</div>' +
            '<div style="padding:10px 16px;border-top:1px solid #eee;display:flex;justify-content:flex-end;gap:8px">' +
            '<button data-fm-cancel style="padding:6px 16px;font-size:12px;cursor:pointer;border:1px solid #ccc;border-radius:4px;background:#fff">取消</button>' +
            '<button data-fm-save style="padding:6px 20px;font-size:12px;cursor:pointer;border:none;border-radius:4px;background:#1677ff;color:#fff">' + (isEdit ? '保存修改' : '创建') + '</button></div></div>';

        function close() { if (box.parentNode) box.parentNode.removeChild(box); }
        box.addEventListener('click', function (e2) {
            if (e2.target === box) { close(); return; }
            if (e2.target.closest('[data-fm-close]') || e2.target.closest('[data-fm-cancel]')) { close(); return; }
            // 胶囊：删除某选值
            var delP = e2.target.closest('[data-sel-del]');
            if (delP) {
                var pP = delP.closest('[data-sel-pill]');
                var pfid = pP && pP.getAttribute('data-sel-pill');
                var pi = pP && pP.getAttribute('data-i');
                if (pfid != null && pi != null) { selStore[pfid].splice(parseInt(pi, 10), 1); renderSelPills(); }
                return;
            }
            // 胶囊：添加选值
            var addP = e2.target.closest('[data-sel-add]');
            if (addP) {
                var afid = addP.getAttribute('data-sel-add');
                var nm = window.prompt('输入选项名称', '');
                if (nm == null) return;
                nm = nm.trim();
                if (!nm) return;
                if (selStore[afid].indexOf(nm) === -1) { selStore[afid].push(nm); } else { alert('该选项已存在'); return; }
                renderSelPills();
                return;
            }
            var save = e2.target.closest('[data-fm-save]');
            if (!save) return;
            // 收集已改动字段：编辑只提交与加载值不同的；新增提交所有填了值的
            var cells = {}; var n = 0;
            box.querySelectorAll('[data-fcell]').forEach(function (el) {
                if (el.getAttribute('data-ro') === '1') return; // 只读列跳过
                var fid = el.getAttribute('data-fcell');
                var val = el.value || '';
                var cov = val;
                // 多选列：以胶囊选择为准（全量数组）；单选/文本走普通输入框值
                if (isSelEditType(fid)) {
                    cov = (selStore[fid] || []).slice();
                }
                if (!isEdit) {
                    var hasV = (typeof cov === 'string') ? (cov !== '') : (Array.isArray(cov) && cov.length);
                    if (hasV) { cells[fid] = cov; n++; }
                    return;
                }
                var same = (typeof cov === 'string') ? (cov === (orig[fid] || '')) : (arraySame(cov, orig[fid]));
                if (!same) { cells[fid] = cov; n++; } // 含清空的改动也提交
            });
            if (!n) { alert('没有改动字段'); return; }
            save.disabled = true; save.textContent = '保存中…';
            var recordId = isEdit ? (rec.recordId || null) : null;
            doWrite(isEdit ? 'update' : 'create', recordId, cells, n).then(function () {
                close();
                alert(isEdit ? ('已更新 ' + n + ' 个字段') : ('已新增一行（' + n + ' 个字段有值）'));
            }).catch(function (e) {
                save.disabled = false; save.textContent = isEdit ? '保存修改' : '创建';
                alert('保存失败: ' + e.message);
            });
        });
        // 重绘 select 胶囊（在 selStore 变化后调用）
        function renderSelPills() {
            Object.keys(selStore).forEach(function (fid) {
                var host = box.querySelector('[data-sel-wrap="' + fid + '"]');
                if (!host) return;
                var arr = (selStore[fid] || []).slice();
                var pills = arr.map(function (sv, si) {
                    return '<span data-sel-pill="' + fid + '" data-i="' + si + '" style="display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:2px 10px;font-size:13px;' + pillStyle(si) + '">' + escapeHtml(sv) +
                        '<span data-sel-del title="移除" style="cursor:pointer;font-weight:700;opacity:.65">×</span></span>';
                }).join('');
                var addB = '<button data-sel-add="' + fid + '" style="border:1px dashed #b7c6ef;border-radius:999px;background:#fff;color:#3a6fe0;cursor:pointer;padding:2px 12px;font-size:13px">＋ 添加</button>';
                host.innerHTML = (pills || '') + (pills ? '<span style="flex:0 0 100%"></span>' : '') + addB;
            });
            // 同步胶囊变化回 textarea 不可行（select 无 textarea），保存时改从 selStore 取值——已由保存循环处理
        }
        if (!PANEL) return Promise.resolve();
        PANEL.appendChild(box);
        renderSelPills();
        return Promise.resolve();
    }

    // 兼容：旧"展开记录"改名为统一表单入口
    function showRecordDetail(idx) { return openRecordForm('edit', idx); }
    function editRow(body, cols, idx) { return openRecordForm('edit', idx); }
    function addRow(panel) { return openRecordForm('create', null); }

    // 写入分发：优先本地 dws 桥；「更新既有记录」先进本地写队列(由桥错峰写回，减压 60 人并发)，
    // 「新增记录」无 recordId 无法入队，仍桥写/回退 MCP。
    function doWrite(kind, recordId, cells, ok) {
        // 目标表解析：工作台语境取 cfg/state；SF 详情页「AI表格同步」面板两者都空，
        // 回退到 SF_WCL(会话表 QHaxUHT)。否则定位/写入表不一致会抛「缺少目标表信息」。
        var _cfg = readCfg();
        var top = {
            base: _cfg.base || state.tableBase || (typeof SF_WCL === 'object' && SF_WCL.base) || DEFAULT_BASE,
            table: _cfg.table || state.tableId || (typeof SF_WCL === 'object' && SF_WCL.table)
        };
        if (!top.base || !top.table) return Promise.reject(new Error('缺少目标表信息'));
        return bridgeHealthy().then(function (bridgeOk) {
            if (!bridgeOk) {
                var cfg = readCfg();
                if (!cfg.url) throw new Error('本地 dws 桥未启动，且未配置 MCP 地址（点右上 ⚙，或先启动 dws-bridge）');
                var rec = { cells: cells };
                if (kind === 'update') rec.recordId = recordId;
                return toolCall(cfg.url, kind === 'update' ? 'update_records' : 'create_records', {
                    baseId: cfg.base, tableId: cfg.table,
                    records: [rec]
                });
            }
            // 桥可用：更新 → 优先「同步直写」AI 表格（阻塞等真实结果）。写成功 → 记录 synced 状态留痕；
            // 写失败 → 记录 failed 待桥定时重试（保留 3h/12 次兜底）。新增(无 recordId)仍直写。
            if (kind === 'update' && recordId) {
                var cellsObj = cells || {};
                // 1) 同步直写 AI 表格（真写入，拿到 dws 真实结果）
                return bridgeWrite('/record/update', { base: top.base, table: top.table, records: [{ recordId: recordId, cells: cellsObj }] })
                    .then(function (r) {
                        if (!bridgeWriteOk(r)) throw new Error((r && r.message) || 'AI 表格直写失败');
                        // 2) 写成功 → 入队一条 synced 作为同步状态留痕（只记录，不再写表）
                        return bridgePost('/write/enqueue', {
                            base: top.base, table: top.table, recordId: recordId, cells: cellsObj,
                            amName: sfName(), status: 'synced'
                        }).then(function (qr) {
                            if (!qr || qr.code !== 0) throw new Error((qr && qr.message) || '记录同步状态失败');
                            // 3) 直写成功 → 同步最新值到本地个人缓存对应记录（详情页刷新后仍显示新值）
                            return bridgePost('/personal/cache/apply', {
                                name: sfName(), recordId: recordId, cells: cellsObj
                            }).catch(function () { /* 缓存同步失败不影响已在线成功的写入 */ });
                        }).then(function () {
                            return { code: 0, message: 'AI 表格直写成功' };
                        });
                    })
                    .catch(function (writeErr) {
                        // 直写失败 → 记录 failed，交给桥定时重试（不丢数据）；把原失败原因带上
                        var msg = (writeErr && writeErr.message) || String(writeErr);
                        return bridgePost('/write/enqueue', {
                            base: top.base, table: top.table, recordId: recordId, cells: cellsObj,
                            amName: sfName(), status: 'failed'
                        }).then(function (qr) {
                            // 总是向上抛，让面板提示「直写失败 + 已入待重试队列」，避免误以为成功
                            throw new Error('AI 表格直写失败：' + msg + '（已进入本地待重试队列，会定时重试写回）');
                        });
                    });
            }
            var rec = { cells: cells };
            if (kind === 'update') rec.recordId = recordId;
            return bridgeWrite('/record/' + kind, { base: top.base, table: top.table, records: [rec] })
                .then(function (r) {
                    if (!bridgeWriteOk(r)) { var m = (r && r.message) || '桥写入未成功'; throw new Error(m); }
                    return r;
                });
        });
    }
    // 取当前用户名字（配置里最准，否则返回空串）
    function sfName() { return personalName || ''; }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, function (m) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
        });
    }
    // 数组值是否相等（多选增量提交判定用；orig 用 listValues 展平成字符串数组）
    function arraySame(a, b) {
        if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
        if (a.length !== b.length) return false;
        for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
    }

    // ---------- SF 微信聊天记录详情页 · AI表格同步面板 ----------
    // 在 sfcommunity…/wecom-chat-log/…/wclXXX 详情页左侧注入「AI表格同步」卡片，
    // 按 WCL编号 在 AI 表格(QHaxUHT)里定位记录，展示 11 个字段，可回写人工复核两列。
    var SF_WCL = { base: 'PwkYGxZV3ZkOOQXKu9vnDP62WAgozOKL', table: 'QHaxUHT' };
    var SF_SHOW = ['session_id', '群名', 'AM_Roster', '服务类型', '开始时间', '结束时间',
        'WCL链接', 'WCL编号', '合并次数(供参考)', '人工复核状态', '人工复核备注',
        'WCL已审阅', 'WCL审阅次数'];
    // 可编辑字段及其控件类型：select=下拉(人工复核状态)，textarea=多行备注。
    // WCL已审阅/WCL审阅次数 不再手动编辑：WCL已审阅=单个「已审阅」按钮(点击→次数+1)，WCL审阅次数=只读。
    var SF_EDIT = { '人工复核状态': 'select', '人工复核备注': 'textarea' };
    var personalName = '';   // 当前用户名字，首次配置写入桥端 personal-config.json
    // 是否 SF 微信详情页（域名 + 路径含 wecom-chat-log）
    function sfIsDetail() {
        try {
            // 仅 wecom-chat-log 会话语单的「某条记录」详情页（URL 形如 …/wecom-chat-log/<recordId>/wcl<数字>）才展示 AI表格同步面板，
            // 列表页、其它 SF 页面、其它域名一律不注入。
            return /sfcommunity\.mkt01\.worldfirst\.com\.cn/i.test(location.host) &&
                /\/wecom-chat-log\/[^/]+\/[^/]*wcl-?[0-9]+/i.test(location.pathname);
        } catch (e) { return false; }
    }
    // URL 尾部 wcl00687163 → 数字 00687163
    function sfWclNum() {
        var m = location.pathname.match(/wcl-?([0-9]+)/i);
        return m ? m[1] : null;
    }
    // 值规范化：只留数字（WCL-00687163 / wcl00687163 / 00687163 归一比较）
    function sfNorm(s) {
        return String(s == null ? '' : s).replace(/[^0-9]/g, '');
    }
    // 把 SF 卡片流式插入页面右侧卡片列。SF 两列布局，左右列 class 都是
    // .comm-layout-column（slds-large-size--6-of-12）；右侧列含 Service Tags/Activities/AM Service Tag。
    // 把「AI表格同步」卡片放到 Service Tags 右侧空白：找到 Service Tags 卡片壳，
    // 将其与我们的卡片一起放进一个 flex 双栏容器（左 1/2 = Service Tags，右 1/2 = AI表格）。
    // 这样并排填充 Service Tags 右侧空白，不遮挡、不影响下方 Activities 等卡片。
    // 四边四角自定义拉伸：面板四边/四角提供拖拽条，鼠标悬停显示对应双向箭头；
    // 尺寸记忆到 localStorage，网页缩放后仍保持用户设置的大小。
    // 注意：不引入内部滚动容器——卡片自身保持 overflow:auto，手柄作为其绝对定位子元素，
    // 避免「绝对定位填满 + auto 高度父元素」导致面板高度塌陷成 0。
    function attachResize(card, key, minW, minH) {
        minW = minW || 240; minH = minH || 160;
        try {
            var saved = JSON.parse(localStorage.getItem(key) || 'null');
            if (saved && saved.w) card.style.width = saved.w + 'px';
            if (saved && saved.h) { card.style.height = saved.h + 'px'; card.style.maxHeight = 'none'; }
        } catch (e) {}

        // ---- 8 个手柄：n/s/e/w 边缘 + 四角 ----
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
                // 钳制最小尺寸
                if (W < minW) { if (/w/.test(dirs)) L = st.l + (st.w - minW); W = minW; }
                if (H < minH) { if (/n/.test(dirs)) Tp = st.t + (st.h - minH); H = minH; }
                card.style.left = L + 'px';
                card.style.top = Tp + 'px';
                card.style.width = W + 'px';
                card.style.height = H + 'px';
                card.style.maxHeight = 'none';
            }
            function up() {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', mv);
                document.removeEventListener('mouseup', up);
                try { localStorage.setItem(key, JSON.stringify({ w: card.offsetWidth, h: card.offsetHeight })); } catch (err) {}
            }
            document.addEventListener('mousemove', mv);
            document.addEventListener('mouseup', up);
        }
    }
    // 拖拽标题栏移动整卡（改 left/top，摆脱 right 定位跟随）；坐标持久化，刷新恢复。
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
    function mountSfCard(card) {
        try { card.style.display = 'none'; } catch (e) {}
        var inserted = false;
        // 应用 fixed 定位并插入 body（始终贴视口右侧，不随页滚动），返回 true 表示本次已挂载
        function place(w, top, right) {
            if (inserted) return true;
            var GAP = right != null ? right : 14;
            card.style.cssText = 'position:fixed;right:' + GAP + 'px;top:' + top + 'px;z-index:999996;'
                + 'width:' + w + 'px;max-height:calc(100vh - ' + top + 'px - 24px);overflow:auto;'
                + 'box-sizing:border-box;margin:0;font-family:inherit;font-size:0.8125rem;color:#181818;'
                + 'box-shadow:0 1px 3px rgba(0,0,0,.1);';
            (document.body || document.documentElement).appendChild(card);
            card.style.display = '';
            inserted = true;
            return true;
        }
        // 动态停在主内容区右侧留白带：读主内容列(.comm-layout-column)右边缘，
        // 把卡片宽度设为它与右屏边的空隙，fixed 钉在右侧带内，不遮正文、贴近原生侧栏观感。
        function dock() {
            if (inserted) return;
            var col = document.querySelector('.comm-layout-column');
            var nav = document.querySelector('nav, [class*="siteforceNavigationBar"]');
            if (col) {
                var br = col.getBoundingClientRect();
                var rightSpace = Math.max(0, (window.innerWidth || document.documentElement.clientWidth) - br.right); // 主内容右边距（右侧留白带宽度）
                var GAP = 14;
                var w = Math.max(240, rightSpace - GAP - 8);    // 贴合留白带宽，不小于 240
                var top = nav ? (nav.getBoundingClientRect().bottom + 24) : 150;
                place(w, top, GAP);
                return;
            }
            setTimeout(dock, 500);
        }
        dock();
        // 兜底：主内容列长时间找不到（页面加载慢）也必须在 12s 后挂出来，且同样用 fixed 固定到右上，
        // 避免被追加到 body 文档流末尾滚到页面最底部。
        setTimeout(function () {
            if (!inserted) place(320, 150, 14);
        }, 12000);
    }
    function initSfPanel() {
        try { console.log('[SF同步] WeCom 详情页，启动 AI表格同步面板'); } catch (e) {}
        var wcl = sfWclNum();
        if (!sfIsDetail() || !wcl) return;
        var s = { rec: null, fid: {}, fname: {}, loaded: false, dirty: false };

        // ---- SF 原生 article.slds-card 卡片（对齐页面 AM Service Tag 卡片 DOM 形态）----
        var panel = document.createElement('article');
        panel.setAttribute('data-role', 'sfpanel');
        panel.setAttribute('class', 'slds-card sf-ai-table-card');
        panel.style.cssText = 'box-sizing:border-box;width:auto;max-width:none;margin:0;font-family:inherit;font-size:0.8125rem;color:#181818;';
        panel.innerHTML =
            '<div class="slds-card__header slds-grid slds-grid_align-spread" style="padding-top:0.75rem;padding-bottom:0.75rem;">' +
                '<div data-role="sfdrag" title="拖动移动面板" style="display:flex;align-items:center;gap:6px;cursor:grab;user-select:none;">' +
                    '<span style="color:#8792a2;font-size:0.8rem;">⠿</span>' +
                    '<div class="slds-media" style="margin:0;pointer-events:none;">' +
                        '<div class="slds-media__body" style="padding-top:1px;">' +
                            '<h2 class="slds-card__header-title"><a class="slds-card__header-link" style="color:#032d60;text-decoration:none;font-size:0.875rem;font-weight:700;cursor:default;">AI表格同步</a></h2>' +
                        '</div>' +
                    '</div>' +
                    '<span data-role="sfstatus" style="font-size:0.75rem;color:#5e718d;font-weight:600;align-self:center;">检查中…</span>' +
                '</div>' +
            '</div>' +
            '<div class="slds-card__body" data-role="sfbody" style="padding:0.25rem 1rem;"> </div>' +
            '<div class="slds-card__footer" data-role="sffoot" style="display:none;border-top:1px solid #e6edf2;text-align:right;padding:0.5rem 1rem;">' +
                '<span data-role="sfmsg" style="font-size:0.75rem;color:#a8460b;margin-right:8px;"></span>' +
                '<button data-role="sfsave" class="slds-button slds-button_brand" style="min-height:1.875rem;padding:0.25rem 1rem;">保存回写</button>' +
            '</div>';
        mountSfCard(panel);
        attachResize(panel, 'aitbl_sfpanel_size');
        var sfDragH = panel.querySelector('[data-role=sfdrag]');
        attachDrag(sfDragH, panel, 'aitbl_sfpanel_pos');

        var statusEl = panel.querySelector('[data-role=sfstatus]');
        var bodyEl = panel.querySelector('[data-role=sfbody]');
        var footEl = panel.querySelector('[data-role=sffoot]');
        var msgEl = panel.querySelector('[data-role=sfmsg]');
        var saveBtn = panel.querySelector('[data-role=sfsave]');
        function status(t) { try { if (statusEl) statusEl.textContent = t; } catch (e) {} }

        // ---- 绑定记录 ----
        function render() {
            if (!s.rec) return;
            var rows = '';
            SF_SHOW.forEach(function (nm) {
                var fid = s.fid[nm];
                var raw = (s.rec.cells && fid != null) ? s.rec.cells[fid] : null;
                var val = cellValue(raw);
                var names = listValues(raw);
                var edit = SF_EDIT[nm] ? true : false;
                // 显示字段：渲染单个去重后的值（cellValue 与 listValues 对多数字段同值，避免"黑+灰两份重复"）。
                // url 字段单独格式化为可点击链接，避免 cellValue 兜底输出原始 JSON。
                var ft = state.id2type[fid] || 'text';
                var valHtml;
                if (nm === 'WCL已审阅') {
                    // 单个「已审阅」按钮：点击 → 审阅次数+1 并写入已审阅=singleSelect「已审阅」（见 doReview）
                    valHtml = '<button data-sf-review="1" class="slds-button slds-button_outline-brand" style="min-height:2rem;padding:0.25rem 1rem;cursor:pointer;">' +
                        (cellValue(raw) === '已审阅' ? '再次已审阅' : '已审阅') + '</button>';
                } else if (nm === 'WCL审阅次数') {
                    // 审阅次数：只读展示数字（cellValue 取数值，避免 listValues 把 {value:[n]} 打成 JSON）
                    valHtml = '<span style="color:#181818;">' + escapeHtml(cellValue(raw) === '' ? '0' : cellValue(raw)) + '</span>';
                } else if (edit) {
                    var kind = SF_EDIT[nm];
                    var curStr = (kind === 'textarea') ? richTextToText(raw) : cellValue(raw);
                    if (kind === 'select') {
                        // 下拉选项（可空）：人工复核状态用「第N次无异议」系列，WCL已审阅用「已审阅/未审阅」
                        var opts = (nm === '人工复核状态')
                            ? (function () { var o = []; for (var ri = 1; ri <= 8; ri++) o.push('第' + ri + '次无异议'); o.push('第8次以上无异议'); return o; }())
                            : SF_WCL_REVIEW_OPTS;
                        var sel = '<select data-sf-fid="' + fid + '" data-sf-kind="select" class="slds-select" style="padding:0 0.5rem;height:2rem;width:100%;">' +
                                '<option value="">（空）</option>';
                        (opts || []).forEach(function (o) {
                            var hit = (String(o) === curStr) ? ' selected' : '';
                            sel += '<option value="' + escapeHtml(o) + '"' + hit + '>' + escapeHtml(o) + '</option>';
                        });
                        sel += '</select>';
                        valHtml = sel;
                    } else if (kind === 'textarea') {
                        valHtml = '<textarea data-sf-fid="' + fid + '" data-sf-kind="textarea" class="slds-textarea" style="min-height:54px;padding:0.5rem 0.75rem;" placeholder="（空）">' + escapeHtml(richTextToText(raw)) + '</textarea>';
                    } else {
                        valHtml = '<input data-sf-fid="' + fid + '" data-sf-kind="' + escapeHtml(kind) + '" class="slds-input" type="' + (kind === 'number' ? 'number' : 'text') + '" style="padding:0 0.75rem;height:2rem;" value="' + escapeHtml(curStr) + '">';
                    }
                } else if (ft === 'url' && raw && typeof raw === 'object' && raw.link) {
                    var lnkText = (raw.text != null ? raw.text : (raw.name != null ? raw.name : val)) || raw.link;
                    valHtml = '<a href="' + escapeHtml(raw.link) + '" target="_blank" rel="noopener" style="color:#0b5cab;word-break:break-word;">' + escapeHtml(lnkText) + '</a>';
                } else {
                    var owned = (names.length ? names.join(' / ') : val) || '—';
                    valHtml = '<span class="slds-truncate" style="word-break:break-word;white-space:normal;">' + escapeHtml(owned) + '</span>';
                }
                // 每 2 字段一行，双列并排（备注列占满整行）
                var full = (nm === '人工复核备注');
                rows += '<div class="slds-size_1-of-1' + (full ? '' : ' slds-medium-size_1-of-2') + '" style="box-sizing:border-box;padding:0 0.5rem 0.75rem;">' +
                        '<div class="slds-form-element" style="margin:0;">' +
                            '<span class="slds-form-element__label" style="color:#3e3e3c;font-size:0.75rem;font-weight:700;display:block;margin:0 0 0.25rem;">' + escapeHtml(nm) + '</span>' +
                            '<span class="slds-form-element__control"><span style="color:#181818;font-size:0.8125rem;">' + valHtml + '</span></span>' +
                        '</div>' +
                    '</div>';
            });
            bodyEl.innerHTML =
                (rows ? '<div class="slds-grid slds-wrap" style="padding:0.5rem 0.25rem;">' + rows + '</div>' : '<div style="padding:12px;color:#8792a2">无记录可展示</div>');
            footEl.style.display = 'block';
            bodyEl.querySelectorAll('input[data-sf-fid], textarea[data-sf-fid], select[data-sf-fid]').forEach(function (inp) {
                // 自动保存：select/number 失焦即存；text 用 input 防抖；textarea 失焦存。无需再点「保存回写」。
                if (inp.tagName === 'SELECT') {
                    inp.addEventListener('change', function () { scheduleSave(0); });
                } else if (inp.tagName === 'TEXTAREA') {
                    inp.addEventListener('blur', function () { scheduleSave(0); });
                } else if ((inp.type === 'number')) {
                    inp.addEventListener('blur', function () { scheduleSave(0); });
                } else {
                    inp.addEventListener('input', function () { scheduleSave(400); });
                }
            });
            // 「已审阅」按钮：点击 → 审阅次数+1 并写入已审阅=「已审阅」（singleSelect）
            bodyEl.querySelectorAll('button[data-sf-review]').forEach(function (btn) {
                btn.addEventListener('click', function () { doReview(); });
            });
        }
        // 当天「已审阅」记录：recordId + 本地日期 → 存【当天审到的次数值】prev。
        // 判定以此为准：今天是否已累加 = (prev!==null && 当前表里次数 === prev)。
        // 这样即使别人把次数改回 0（≠ prev），当天仍允许重新 +1——次数被改回说明当天实际没累加成功。
        function reviewTodayKey() {
            var d = new Date();
            var mo = (d.getMonth() + 1 < 10 ? '0' : '') + (d.getMonth() + 1);
            var da = (d.getDate() < 10 ? '0' : '') + d.getDate();
            return 'sfwcl_review_' + (s.rec.recordId || 'x') + '_' + d.getFullYear() + '-' + mo + '-' + da;
        }
        // 点击「已审阅」：读当前审阅次数(空按 0) → 在上面 +1 → 直写 审阅次数+已审阅=「已审阅」。
        // 每天最多 +1：localStorage 记当天审到的值 prev，仅当「表里次数仍 == prev」才判定今天已加过而拦截。
        function doReview() {
            var reviewFid = s.fid['WCL已审阅'];
            var countFid = s.fid['WCL审阅次数'];
            if (reviewFid == null || countFid == null) { msgEl.textContent = '缺少审阅字段'; return; }
            var todayKey = reviewTodayKey();
            var prev = null;
            try { var rawPrev = localStorage.getItem(todayKey); if (rawPrev != null) prev = parseInt(rawPrev, 10); } catch (e) {}
            var curCell = s.rec.cells && s.rec.cells[countFid];
            var cur = parseInt(cellValue(curCell), 10);
            if (isNaN(cur)) cur = 0;
            // 今天已审过：仅当 prev 有效且当前表值 == prev（即当天 +1 保持未被改）。被改回 0 则放行。
            if (prev != null && !isNaN(prev) && cur === prev) {
                msgEl.textContent = '今天已审阅过，次数不再累加';
                return;
            }
            var next = cur + 1;
            var cells = {};
            cells[reviewFid] = '已审阅';
            cells[countFid] = next;
            msgEl.textContent = '保存中…';
            doWrite('update', s.rec.recordId, cells).then(function (){
                try { localStorage.setItem(todayKey, String(next)); } catch (e) {}
                msgEl.textContent = '已审阅 ✓ 次数 ' + next;
                s.dirty = false;
                // 更新本地回显，供后续再次点击累加
                s.rec.cells[reviewFid] = { value: ['已审阅'] };
                s.rec.cells[countFid] = { value: [next] };
                // 重新渲染详情面板，让本地审阅次数显示同步到新值
                render();
            }, function (e) {
                msgEl.textContent = '保存失败：' + ((e && e.message) || String(e));
            });
        }
        var saveTimer = null;
        function scheduleSave(delay) {
            if (saveTimer) clearTimeout(saveTimer);
            msgEl.textContent = '待保存…';
            saveTimer = setTimeout(doSave, delay);
        }
        // 读取所有可编辑控件当前值，与记录原值比对，有变更才直写 AI 表格（返回是否提交了写入）
        function doSave() {
            saveTimer = null;
            var cells = {}, editAny = false;
            SF_SHOW.forEach(function (nm) {
                var fid = s.fid[nm];
                if (fid == null || !SF_EDIT[nm]) return;
                var kind = SF_EDIT[nm];
                var inp = bodyEl.querySelector('[data-sf-fid="' + fid + '"]');
                var cur = '';
                if (inp && inp.type === 'radio') {
                    var checked = bodyEl.querySelector('[data-sf-fid="' + fid + '"]:checked');
                    cur = checked ? checked.value : '';
                } else {
                    cur = inp ? inp.value : '';
                }
                // 原值对齐：textarea 用纯文本；(number 用 cellValue 字符串后归一)；其余用 cellValue
                var orig = (kind === 'textarea')
                    ? richTextToText(s.rec.cells && s.rec.cells[fid])
                    : cellValue(s.rec.cells && s.rec.cells[fid]);
                var next;
                if (kind === 'number') {
                    next = (cur === '' || cur == null) ? null : Number(cur);
                } else if (kind === 'textarea') {
                    next = { markdown: cur };
                } else {
                    next = cur;
                }
                // 归一比较：number 数值对齐去除尾零/小数差；备注用纯文本
                var origStr = String(orig == null ? '' : orig).trim();
                var nextStr = (kind === 'number')
                    ? String(next === '' || next == null ? '' : Number(next) + '')
                    : (kind === 'textarea' ? String(cur).trim() : String(next == null ? '' : next).trim());
                if (nextStr === origStr) return;
                cells[fid] = next;
                editAny = true;
            });
            if (!editAny) { msgEl.textContent = '已按当前值同步 ✓'; s.dirty = false; return false; }
            msgEl.textContent = '保存中…';
            s.dirty = true;
            // 成功/失败回显放到 doWrite 返回的 Promise 上，不用第 4 个 ok 回调（该回调在 doWrite 桥路径从未触发，会导致一直"保存中…"）
            doWrite('update', s.rec.recordId, cells).then(function () {
                msgEl.textContent = '已保存到 AI 表格 ✓';
                s.dirty = false;
                // 更新本地回显（备注存 markdown，回显也按 markdown 保存，供 richTextToText 读取）
                Object.keys(cells).forEach(function (f) {
                    if (f === s.fid['人工复核备注']) {
                        s.rec.cells[f] = cells[f] || { markdown: '' };
                    } else {
                        s.rec.cells[f] = { value: [cells[f]] };
                    }
                });
            }, function (e) {
                msgEl.textContent = '保存失败：' + ((e && e.message) || String(e));
                s.dirty = false;
            });
            return true;
        }
        // 「保存回写」按钮改为自动保存后不再需要，隐藏（保留 DOM 以便功能回退）
        try { saveBtn.style.display = 'none'; } catch (e) {}

        // ---- 定位记录：拿字段表 → 按 WCL编号 数字过滤 -(桥端 contain + 前端精确归一) ----
        // 读取辅助：优先带计算列读（full）；遇"计算字段未就绪"降级为跳过计算列(尤其 AM_Roster)的非计算列白名单(skip)，
        // 并对 Calc fields|not ready|DataNotReady 做递增退避重试。与 workbench bridgeStream 同策略，避免 all=1 空转。@@SF_READ@@
        function sfReadAll(base, table, filtersJson, wclPlain) {
            var defIds = [];
            SF_SHOW.forEach(function (nm) {
                var fid = s.fid[nm];
                if (fid != null) defIds.push(fid);
            });
            function page(cur, ids, attempt) {
                var fieldIds = ids.length ? ids.join(',') : '';
                return bridgePage(base, table, cur, 100, filtersJson, fieldIds).then(function (pg) {
                    if (pg.err && pg.err.code !== 0) {
                        var retryable = !!(pg.err.detail && pg.err.detail.retryable) || /Calc fields|not ready|DataNotReady/i.test(pg.err.message || '');
                        if (retryable && attempt < 8) {
                            var delay = Math.min(2500 * Math.pow(2, attempt - 1), 16000);
                            return new Promise(function (r) { setTimeout(r, delay); }).then(function () { return page(cur, ids, attempt + 1); });
                        }
                        return Promise.reject(new Error(pg.err.message || '桥返回空数据'));
                    }
                    return pg;
                });
            }
            // full 探测：带计算列 limit=1。能返回记录(计算列就绪)→带计算列读；否则降级 skip 非计算列白名单。
            return bridgeGet('/records?base=' + encodeURIComponent(base) + '&table=' + encodeURIComponent(table) + '&limit=1').then(function (res) {
                var fullOk = !!(res && res.code === 0 && res.data && res.data.records && res.data.records.length);
                var ids = fullOk ? defIds : [];
                if (!fullOk) {
                    SF_SHOW.forEach(function (nm) {
                        var fid = s.fid[nm];
                        if (fid == null) return;
                        if (/formula|filterUp/.test(state.id2type[fid] || '')) return;
                        ids.push(fid);
                    });
                }
                return page(null, ids, 1);
            }).then(function (pg) {
                var hit = null;
                (pg.records || []).forEach(function (r) {
                    var fid = s.fid['WCL编号'];
                    if (fid == null) return;
                    var rv = r && r.cells && r.cells[fid];
                    if (!hit && rv != null && sfNorm(cellValue(rv)) === wclPlain) hit = r;
                });
                return hit;
            });
        }
        status('连接本地桥…');
        // 先取字段映射（s.fid）供渲染；再读个人配置：有名字走「本地缓存优先」定位，无名字走配置交互
        bridgeHealthy().then(function (ok) {
            if (!ok) { status('本地桥未启动'); bodyEl.innerHTML = '<div style="padding:12px;color:#b4540e">请先启动 dws-bridge（双击 start-bridge.bat）</div>'; return; }
            return bridgeFields(SF_WCL.base, SF_WCL.table).then(function (map) {
                if (!map || !Object.keys(map).length) { status('未取到字段'); return; }
                s.fname = map;
                Object.keys(map).forEach(function (fid) { if (map[fid]) s.fid[map[fid]] = fid; });
                return bridgeGet('/personal/config').then(function (cfg) {
                    personalName = (cfg && cfg.name) || '';
                    if (!personalName) return showSfNameConfig();
                    return locateByWcl(wcl);
                });
            });
        }).catch(function (e) {
            status('加载失败');
            bodyEl.innerHTML = '<div style="padding:12px;color:#b4540e">' + escapeHtml((e && e.message) || String(e)) + '</div>';
        });

        // 按 WCL 数字定位记录：本地缓存优先，未命中→远程兜底（都查不到则提示）
        function locateByWcl(wcl) {
            status('按 WCL ' + wcl + ' 查找…');
            var wclPlain = sfNorm('WCL' + wcl);
            var wclFid = s.fid['WCL编号'];
            var tryRemote = function () {
                var filtersJson = wclFid
                    ? JSON.stringify({ operator: 'and', operands: [{ operator: 'contain', operands: [wclFid, wcl] }] })
                    : null;
                return sfReadAll(SF_WCL.base, SF_WCL.table, filtersJson, wclPlain).then(function (hit) {
                    if (!hit) { status('未找到匹配记录'); bodyEl.innerHTML = '<div style="padding:12px;color:#b4540e">未在 AI 表格中找到 WCL ' + wcl + ' 对应记录（本地缓存与远程均无）</div>'; return; }
                    s.rec = hit; status('已定位记录'); render();
                });
            };
            // 本地缓存优先（/personal/cache 同字段映射 s.fid 可解析）
            return bridgeGet('/personal/cache?name=' + encodeURIComponent(personalName)).then(function (r) {
                var hit = null;
                (r && r.records || []).forEach(function (rec) {
                    if (hit) return;
                    if (wclFid == null) return;
                    var rv = rec && rec.cells && rec.cells[wclFid];
                    if (rv != null && sfNorm(cellValue(rv)) === wclPlain) hit = rec;
                });
                if (hit) { s.rec = hit; status('已定位记录(本地缓存)'); render(); return; }
                status('本地缓存未命中，远程查找…');
                return tryRemote();
            }).catch(function () { return tryRemote(); });
        }

        // 首次未配置名字：不再在插件内嵌输入框做二次配置，只给一行引导，指向本地配置中心（唯一的配置入口）
        function showSfNameConfig() {
            status('请先在本地配置中心填写名字');
            var cfgUrl = (typeof BRIDGE === 'string' && BRIDGE) ? BRIDGE + '/' : 'http://127.0.0.1:9080/';
            bodyEl.innerHTML =
                '<div style="padding:12px">' +
                '<div style="font-size:0.8125rem;color:#181818;margin-bottom:6px">还没有我的名字。请在本地配置中心填一次（自动预热你的数据），刷新本页即可：</div>' +
                '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
                '<code style="flex:1;min-width:150px;padding:0.25rem 0.5rem;background:#f5f6fa;border:1px solid #e6e8ef;border-radius:3px;font-size:0.78rem">' + escapeHtml(cfgUrl) + '</code>' +
                '<button data-sfname="goto" style="padding:0.25rem 1rem;height:2rem;border:none;border-radius:3px;background:#1677ff;color:#fff;cursor:pointer;font-size:0.8125rem">去配置中心</button></div>' +
                '<div data-sfname="msg" style="font-size:0.72rem;color:#a8460b;margin-top:6px"></div></div>';
            var msgEl = bodyEl.querySelector('[data-sfname=msg]');
            var gotoBtn = bodyEl.querySelector('[data-sfname=goto]');
            gotoBtn.addEventListener('click', function () {
                try { window.open(cfgUrl, '_blank'); } catch (e) { msgEl.textContent = '请手动打开：' + cfgUrl; window.location.href = cfgUrl; }
            });
        }
    }

    // ---------- 悬浮球（已禁用）----------
    // 用户要求移除左下 📊 表格悬浮球，ensureUi 不再调用 addFab()；此函数保留以防回退，当前不注入。
    // 如需恢复，把 ensureUi 非详情页分支里的 addFab() 去掉即可。
    function addFab() {
        var fab = document.createElement('button');
        fab.setAttribute('data-aitbl-ui', 'fab');
        fab.textContent = '📊 表格';
        fab.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:999999;padding:8px 12px;border:none;border-radius:20px;background:#1677ff;color:#fff;font-size:13px;cursor:grab;box-shadow:0 2px 8px rgba(0,0,0,.25);';
        fab.title = '拖拽移动位置；点击展开表格面板';
        // 记忆的悬浮球位置（left/top），默认左下角
        var pos = { left: 16, top: null };
        try {
            var sp = JSON.parse(localStorage.getItem('aitbl_fab_pos') || 'null');
            if (sp && typeof sp.left === 'number') { pos = sp; }
        } catch (e) {}
        if (pos.top != null) {
            fab.style.left = pos.left + 'px';
            fab.style.top = pos.top + 'px';
            fab.style.bottom = 'auto';
        }
        // 拖拽移动悬浮球
        fab.addEventListener('mousedown', function (e) {
            e.preventDefault();
            var sx = e.clientX, sy = e.clientY;
            var ol = fab.offsetLeft, ot = fab.offsetTop;
            var moved = false;
            function onMove(ev) {
                var nl = ol + (ev.clientX - sx);
                var nt = ot + (ev.clientY - sy);
                nl = Math.max(0, Math.min(nl, window.innerWidth - fab.offsetWidth));
                nt = Math.max(0, Math.min(nt, window.innerHeight - fab.offsetHeight));
                fab.style.left = nl + 'px';
                fab.style.top = nt + 'px';
                fab.style.bottom = 'auto';
                if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 4) moved = true;
            }
            function onUp() {
                if (moved) {
                    try { localStorage.setItem('aitbl_fab_pos', JSON.stringify({ left: fab.offsetLeft, top: fab.offsetTop })); } catch (e) {}
                }
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                setTimeout(function () { fab.style.cursor = 'grab'; }, 0);
            }
            fab.style.cursor = 'move';
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
        fab.onclick = function () {
            var p = buildPanel();
            p.style.display = 'flex';
            var cfg = readCfg();
            var inp = p.querySelector('input');
            if (!inp.value) {
                inp.value = cfg.lastLink || (/[?&]sheetId=/.test(location.href) ? location.href : '');
            }
        };
        document.body.appendChild(fab);
        try { console.log('[AI表格] 悬浮球已挂载'); } catch (e) {}
    }
    // ---- 入口分流：按 URL 状态决定「AI表格同步面板」还是「通用表格悬浮球」----
    // SF 是 SPA，跳转页面不整页刷新；若只在首次加载跑一次，切换后旧面板会残留。
    // 因此监听 pathname(URL) 变化，动态按 sfIsDetail() 挂载/卸载，保证离开详情页面板即消失。
    function ensureUi() {
        var isDetail = sfIsDetail();
        var panel = document.querySelector('[data-role="sfpanel"]');
        // 悬浮球已按用户要求移除：不再注入通用悬浮球，移除任何残留实例。
        var fab = document.querySelector('[data-aitbl-ui="fab"]');
        if (fab && fab.parentNode) fab.parentNode.removeChild(fab);
        if (isDetail) {
            // 详情页：需要 AI表格同步面板
            if (!panel) { try { initSfPanel(); } catch (e) { console.log('[AI表格] initSfPanel 失败', e); } }
        } else {
            // 非详情页：卸载残留的 SF 面板（含 dock 未挂上/已挂上的）
            if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
        }
    }
    var _sfLastPath = location.pathname;
    ensureUi();
    setInterval(function () {
        try {
            if (location.pathname !== _sfLastPath) {
                _sfLastPath = location.pathname;
                ensureUi();
            }
        } catch (e) {}
    }, 600);
})();
