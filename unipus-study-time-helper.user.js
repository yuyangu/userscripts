// ==UserScript==
// @name         U校园 学习时长助手（保活 + 时长探测）
// @namespace    xiaobu.userscripts
// @version      1.0.0
// @description  U校园(uai.unipus.cn / ucontent.unipus.cn)：保持课程页活跃以累计"必修学习时长"，自动翻节，并抓取学习时长相关请求（study/duration/active/trade/progress），用于确认平台计时口径
// @author       小布
// @match        https://uai.unipus.cn/*
// @match        https://ucontent.unipus.cn/*
// @match        https://*.unipus.cn/*
// @run-at       document-idle
// @grant        none
// @updateURL    https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/unipus-study-time-helper.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/unipus-study-time-helper.user.js
// ==/UserScript==

(function () {
    'use strict';

    const KEY = 'up_study_helper_v1';
    const DEFAULTS = {
        KEEPALIVE: true,      // 保活（合成鼠标/滚动事件 + 音频上下文防节流）
        AUTO_NEXT: false,     // 自动点「下一节/下一个」
        NEXT_INTERVAL: 90,    // 自动翻页间隔（秒）
        KEEPALIVE_INTERVAL: 30, // 保活间隔（秒）
        SNIFF: true           // 抓取时长相关请求
    };
    const settings = Object.assign({}, DEFAULTS);
    try { Object.assign(settings, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) {}
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (e) {} };

    const log = (...a) => console.log('%c[U校园时长助手]', 'color:#2f81f7;font-weight:bold', ...a);
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    /* ===================== 1. 请求嗅探（找计时接口） ===================== */
    const hits = [];
    const HIT_RE = /study|duration|active|trade|progress|learn|timing/i;
    function recordHit(item) {
        hits.push(item);
        if (hits.length > 300) hits.shift();
        if (ui.elLog) {
            ui.elLog.textContent = hits.slice(-80).map(h =>
                '[' + h.t + '] ' + h.method + ' ' + h.url.replace(location.origin, '') + (h.body ? '  ' + h.body.slice(0, 120) : '')
            ).join('\n');
            ui.elLog.scrollTop = ui.elLog.scrollHeight;
        }
        log('嗅探', item.method, item.url, item.body || '');
    }
    function installFetchHook() {
        const of = window.fetch;
        if (!of || of.__upHooked) return;
        window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const method = (init && init.method) || (input && input.method) || 'GET';
            let body = '';
            try {
                if (init && typeof init.body === 'string') body = init.body;
                else if (init && init.body && typeof init.body.toString === 'function') body = String(init.body);
            } catch (e) {}
            const p = of.apply(this, arguments);
            if (settings.SNIFF && HIT_RE.test(url)) {
                recordHit({ t: new Date().toLocaleTimeString(), method, url, body });
                p.then(r => r.clone().text().then(t => {
                    const last = hits[hits.length - 1];
                    if (last && last.url === url) last.resp = (t || '').slice(0, 300);
                }).catch(() => {})).catch(() => {});
            }
            return p;
        };
        window.fetch.__upHooked = true;
        log('fetch 钩子已装');
    }
    function installXhrHook() {
        const OX = window.XMLHttpRequest;
        if (!OX || OX.__upHooked) return;
        const open = OX.prototype.open;
        const send = OX.prototype.send;
        OX.prototype.open = function (method, url) {
            this.__upMethod = method;
            this.__upUrl = url;
            return open.apply(this, arguments);
        };
        OX.prototype.send = function (body) {
            if (settings.SNIFF && this.__upUrl && HIT_RE.test(String(this.__upUrl))) {
                const rec = { t: new Date().toLocaleTimeString(), method: this.__upMethod, url: String(this.__upUrl), body: typeof body === 'string' ? body : '' };
                recordHit(rec);
                this.addEventListener('load', () => { try { rec.resp = String(this.responseText || '').slice(0, 300); } catch (e) {} });
            }
            return send.apply(this, arguments);
        };
        OX.__upHooked = true;
        log('XHR 钩子已装');
    }

    /* ===================== 2. 保活 ===================== */
    let audioCtx = null;
    function ensureAudio() {
        if (audioCtx) return audioCtx;
        try {
            const AC = window.AudioContext || window.webkitAudioContext;
            audioCtx = new AC();
            const osc = audioCtx.createOscillator();
            const g = audioCtx.createGain();
            g.gain.value = 0;
            osc.connect(g); g.connect(audioCtx.destination);
            osc.start();
            log('静音音频上下文已启动（防后台节流）');
        } catch (e) { log('音频上下文启动失败', e.message); }
        return audioCtx;
    }
    function poke() {
        try {
            const ev = (type, extra) => {
                const e = new MouseEvent(type, Object.assign({ bubbles: true, cancelable: true, view: window, clientX: 5, clientY: 5 }, extra || {}));
                document.dispatchEvent(e);
            };
            ev('mousemove');
            ev('mousedown'); ev('mouseup');
            window.dispatchEvent(new Event('focus'));
            const sc = document.scrollingElement || document.documentElement;
            if (sc) { sc.scrollTop = sc.scrollTop + 1; setTimeout(() => { sc.scrollTop = sc.scrollTop - 1; }, 120); }
            if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        } catch (e) {}
    }

    /* ===================== 3. 自动翻页 ===================== */
    const NEXT_TEXTS = ['下一节', '下一个', '下一页', '继续学习', '下一单元', '继续', 'Next'];
    function findNextButton() {
        const cands = Array.from(document.querySelectorAll('button, a, div[role="button"], span[role="button"]'));
        for (const el of cands) {
            const t = (el.innerText || el.textContent || '').trim();
            if (!t || t.length > 8) continue;
            if (!NEXT_TEXTS.some(x => t === x || t.indexOf(x) === 0)) continue;
            const cls = String(el.className || '');
            if (/disabled|disable/.test(cls)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            return el;
        }
        return null;
    }
    async function autoNextTick() {
        if (!settings.AUTO_NEXT) return;
        const btn = findNextButton();
        if (!btn) return;
        const t = (btn.innerText || '').trim();
        log('自动翻页：点击「' + t + '」');
        btn.click();
        await sleep(1500);
    }

    /* ===================== 4. UI ===================== */
    const ui = {};
    function buildUI() {
        const style = document.createElement('style');
        style.textContent = `
#ust-pill{position:fixed;right:18px;bottom:18px;z-index:2147483000;background:#2f81f7;color:#fff;border:none;border-radius:20px;padding:8px 14px;font:600 13px/1.2 -apple-system,Segoe UI,Microsoft YaHei,sans-serif;box-shadow:0 6px 22px rgba(47,129,247,.45);cursor:pointer;}
#ust-panel{position:fixed;right:18px;bottom:60px;z-index:2147483000;width:360px;max-height:80vh;overflow:auto;background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.55);font:13px/1.5 -apple-system,Segoe UI,Microsoft YaHei,sans-serif;display:none;}
#ust-panel.show{display:block;}
#ust-panel .hd{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:#0d1117;border-bottom:1px solid #30363d;border-radius:12px 12px 0 0;}
#ust-panel .bd{padding:10px 12px;}
#ust-panel .row{display:flex;justify-content:space-between;align-items:center;margin:6px 0;font-size:12px;color:#c9d1d9;}
#ust-panel button.b{width:100%;margin:6px 0;padding:8px;border-radius:8px;border:1px solid #30363d;background:#21262d;color:#e6edf3;font:600 12px/1.2 inherit;cursor:pointer;}
#ust-panel button.b:hover{background:#30363d;}
#ust-panel button.g{background:#238636;border-color:#2ea043;}
#ust-panel .stat{font:12px/1.6 Consolas,monospace;color:#8b949e;background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:8px;margin:6px 0;}
#ust-panel pre{margin:6px 0;background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:8px;height:150px;overflow:auto;font:11px/1.4 Consolas,monospace;color:#9da7b3;white-space:pre-wrap;}
`;
        document.head.appendChild(style);

        const pill = document.createElement('button');
        pill.id = 'ust-pill'; pill.textContent = '学习时长';
        pill.onclick = () => panel.classList.toggle('show');

        const panel = document.createElement('div');
        panel.id = 'ust-panel';
        panel.innerHTML = `
<div class="hd"><b>U校园 学习时长助手</b><span style="cursor:pointer;color:#8b949e" id="ust-x">×</span></div>
<div class="bd">
  <div class="stat" id="ust-stat">会话时长：00:00:00</div>
  <div class="row">保活（防挂起）<input type="checkbox" id="ust-ka"></div>
  <div class="row">自动翻节 <input type="checkbox" id="ust-nx"></div>
  <div class="row">翻节间隔(秒) <input type="number" id="ust-ni" style="width:64px"></div>
  <div class="row">抓取计时请求 <input type="checkbox" id="ust-sn"></div>
  <button class="b g" id="ust-poke">立即保活一次 / 解锁音频</button>
  <button class="b" id="ust-copy">复制抓到的请求</button>
  <button class="b" id="ust-clear">清空抓包</button>
  <pre id="ust-log">（等待请求…）</pre>
</div>`;
        document.body.appendChild(pill);
        document.body.appendChild(panel);

        ui.stat = panel.querySelector('#ust-stat');
        ui.elLog = panel.querySelector('#ust-log');
        ui.nx = panel.querySelector('#ust-nx');
        ui.ka = panel.querySelector('#ust-ka');
        ui.ni = panel.querySelector('#ust-ni');
        ui.sn = panel.querySelector('#ust-sn');
        ui.ka.checked = !!settings.KEEPALIVE;
        ui.nx.checked = !!settings.AUTO_NEXT;
        ui.ni.value = settings.NEXT_INTERVAL;
        ui.sn.checked = !!settings.SNIFF;
        ui.ka.onchange = () => { settings.KEEPALIVE = ui.ka.checked; save(); };
        ui.nx.onchange = () => { settings.AUTO_NEXT = ui.nx.checked; save(); };
        ui.ni.onchange = () => { settings.NEXT_INTERVAL = Math.max(10, parseInt(ui.ni.value, 10) || 90); ui.ni.value = settings.NEXT_INTERVAL; save(); };
        ui.sn.onchange = () => { settings.SNIFF = ui.sn.checked; save(); };
        panel.querySelector('#ust-x').onclick = () => panel.classList.remove('show');
        panel.querySelector('#ust-poke').onclick = () => { ensureAudio(); poke(); log('已手动保活'); };
        panel.querySelector('#ust-copy').onclick = () => {
            const txt = hits.map(h => [h.t, h.method, h.url, h.body || '', h.resp || ''].join('\t')).join('\n');
            navigator.clipboard.writeText(txt).then(() => log('已复制 ' + hits.length + ' 条'), () => log('复制失败'));
        };
        panel.querySelector('#ust-clear').onclick = () => { hits.length = 0; ui.elLog.textContent = '（已清空）'; };
    }

    /* ===================== 5. 启动 ===================== */
    let sessionStart = Date.now();
    function tickUI() {
        const s = Math.floor((Date.now() - sessionStart) / 1000);
        const hh = String(Math.floor(s / 3600)).padStart(2, '0');
        const mm = String(Math.floor(s % 3600 / 60)).padStart(2, '0');
        const ss = String(s % 60).padStart(2, '0');
        if (ui.stat) ui.stat.textContent = '本次会话：' + hh + ':' + mm + ':' + ss + '（需累计到课程要求时长才计分）';
    }

    function start() {
        installFetchHook();
        installXhrHook();
        buildUI();
        tickUI();
        setInterval(tickUI, 1000);
        setInterval(() => { if (settings.KEEPALIVE) poke(); }, Math.max(10, settings.KEEPALIVE_INTERVAL) * 1000);
        setInterval(() => { autoNextTick(); }, Math.max(10, settings.NEXT_INTERVAL) * 1000);
        // 首次交互解锁音频
        document.addEventListener('click', () => { ensureAudio(); }, { once: true });
        log('已启动 v1.0.0');
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();
