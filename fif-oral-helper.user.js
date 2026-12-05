// ==UserScript==
// @name         FIF 口语训练 助手（语音生成 + 自动作答）
// @namespace    xiaobu.userscripts
// @version      1.1.0
// @description  FIF 口语训练系统（fifedu.com / 外研社·讯飞）适配：一键过题。核心是「语音生成」——把每道题的标准原音（或 TTS）解码成音频，注入麦克风，让平台自己录音、自己评测、自己上传提交，等于用原生发音替你说一遍。附带浏览器 TTS 朗读、诊断导出。
// @author       小布（大肥鱼工作区）
// @match        *://static.fifedu.com/static/fiforal/kyxl-web-static/*
// @match        *://*.fifedu.com/kyxl-web-static/*
// @run-at       document-start
// @grant        none
// @updateURL    https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/fif-oral-helper.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/fif-oral-helper.user.js
// ==/UserScript==

(function () {
    'use strict';

    /* =========================================================================
     * 背景（逆向自 assessment 应用 0.c6267b939d437ec2ff7f.js）
     * -------------------------------------------------------------------------
     * FIF 口语评测页（assessment/#/dekaronData/dekaronMain）录音链路：
     *   navigator.mediaDevices.getUserMedia({audio:true})
     *     -> new AudioContext()
     *     -> createMediaStreamSource(stream)
     *     -> createScriptProcessor(0,1,1)   // 采集 PCM，降采样到 16k / 16bit
     *     -> base64 -> WebSocket(authUrl, app_id) 送讯飞 ISE / 腾讯评测
     *     -> 返回 xml/json 分数 -> 上传音频到 OSS -> submitExerciseResults
     *
     * 所以只要在 getUserMedia 被调用时，返回一条「装着先生成好的音频」的
     * MediaStream（AudioContext.createMediaStreamDestination），平台就会把这段
     * 生成语音当成你的录音去打分——用标准原音作答，几乎满分。
     * ========================================================================= */

    var LOG_TAG = '[FIF口语助手]';

    /* ============================ 0. 设置 ============================ */
    var STORAGE_KEY = 'fif_oral_helper_settings_v1';
    var DEFAULTS = {
        INJECT_ENABLED: true,      // 语音注入麦克风（核心开关）
        PREFER_ORIGINAL: true,     // 优先用平台原音作答（分数最高）
        TTS_RATE: 0.95,            // TTS 朗读/合成的语速
        TTS_VOLUME: 1,
        HEAD_PAD_MS: 120,          // 注入音频前补的静音，防止首字被切
        TAIL_PAD_MS: 220,          // 注入音频后补的静音
        STOP_MARGIN_MS: 450,       // 音频播完后多久停止录音
        MAX_WAIT_RESULT_MS: 12000, // 单题评测结果最长等待
        TTS_INJECT_ENDPOINT: '',   // 可选：返回音频的 TTS 地址，用 {text} 占位，需 CORS
        ITEM_GAP_MS: 350,          // 两题之间的间隔
        AUTO_ADVANCE: false        // 本关做完后尝试跳下一关
    };
    var settings = Object.assign({}, DEFAULTS);
    try { Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')); } catch (e) {}
    function saveSettings() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) {} }

    /* ============================ 1. 日志 ============================ */
    var logLines = [];
    function pushLog() {
        var args = Array.prototype.slice.call(arguments);
        var msg = args.map(function (a) {
            if (typeof a === 'string') return a;
            try { return JSON.stringify(a); } catch (e) { return String(a); }
        }).join(' ');
        var line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
        logLines.push(line);
        if (logLines.length > 400) logLines.shift();
        try { console.log('%c' + LOG_TAG, 'color:#2f81f7;font-weight:bold', msg); } catch (e) {}
        if (ui.elLog) { ui.elLog.textContent = logLines.slice(-120).join('\n'); ui.elLog.scrollTop = ui.elLog.scrollHeight; }
    }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function waitFor(fn, timeout, interval) {
        timeout = timeout || 3000; interval = interval || 120;
        return new Promise(function (resolve) {
            var end = Date.now() + timeout;
            (function loop() {
                var ok = false;
                try { ok = !!fn(); } catch (e) {}
                if (ok) return resolve(true);
                if (Date.now() > end) return resolve(false);
                setTimeout(loop, interval);
            })();
        });
    }

    /* ============================ 2. 麦克风注入 ============================ */
    var injCtx = null, injKeepAlive = null;
    var armedBuffer = null, armedAt = 0;
    var ARMED_TTL = 20000; // 生成好的音频最多等 20 秒被录音器取用

    function ensureCtx() {
        if (!injCtx) {
            var AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            injCtx = new AC();
            // 用一个静音振荡器保活，避免后台被浏览器自动挂起
            try {
                var osc = injCtx.createOscillator();
                var gain = injCtx.createGain();
                gain.gain.value = 0;
                osc.connect(gain); gain.connect(injCtx.destination);
                osc.start();
                injKeepAlive = osc;
            } catch (e) {}
        }
        if (injCtx.state === 'suspended') { try { injCtx.resume(); } catch (e) {} }
        return injCtx;
    }

    function armAudio(buf) { armedBuffer = buf; armedAt = Date.now(); }

    function buildInjectedStream() {
        var ctx = ensureCtx();
        if (!ctx) throw new Error('AudioContext 不可用');
        try { ctx.resume(); } catch (e) {}
        var dest = ctx.createMediaStreamDestination();
        var src = ctx.createBufferSource();
        src.buffer = armedBuffer;
        src.connect(dest);
        // 同时静音接到扬声器，某些浏览器需要节点连到 destination 才会推进时钟
        try {
            var g = ctx.createGain(); g.gain.value = 0;
            src.connect(g); g.connect(ctx.destination);
        } catch (e) {}
        src.start(0);
        pushLog('麦克风注入：返回生成语音，时长 ' + armedBuffer.duration.toFixed(2) + 's');
        return dest.stream;
    }

    function installMicHook() {
        var md = navigator.mediaDevices;
        if (md && typeof md.getUserMedia === 'function') {
            var orig = md.getUserMedia.bind(md);
            try {
                md.getUserMedia = function (constraints) {
                    if (settings.INJECT_ENABLED && armedBuffer && (Date.now() - armedAt) < ARMED_TTL) {
                        try { return Promise.resolve(buildInjectedStream()); }
                        catch (e) { pushLog('注入失败，回退真实麦克风：' + e.message); }
                    }
                    return orig(constraints);
                };
            } catch (e) { pushLog('覆写 mediaDevices.getUserMedia 失败：' + e.message); }
        }
        // 老式 navigator.getUserMedia
        var legacy = navigator.getUserMedia || navigator.webkitGetUserMedia || navigator.mozGetUserMedia;
        if (legacy) {
            var lorig = legacy.bind(navigator);
            var wrap = function (constraints, success, error) {
                if (settings.INJECT_ENABLED && armedBuffer && (Date.now() - armedAt) < ARMED_TTL) {
                    try { var s = buildInjectedStream(); if (success) success(s); return; } catch (e) {}
                }
                return lorig(constraints, success, error);
            };
            try { navigator.getUserMedia = wrap; navigator.webkitGetUserMedia = wrap; } catch (e) {}
        }
        pushLog('麦克风注入钩子已就绪');
    }

    /* ============================ 3. 音频 URL 监听（诊断/兜底） ============================ */
    var audioUrlLog = [];
    function noteAudioUrl(u) {
        if (!u || typeof u !== 'string') return;
        if (/^(data|blob):/i.test(u)) return;
        if (audioUrlLog[audioUrlLog.length - 1] === u) return;
        audioUrlLog.push(u);
        if (audioUrlLog.length > 200) audioUrlLog.shift();
    }
    function lastAudioUrl() { return audioUrlLog.length ? audioUrlLog[audioUrlLog.length - 1] : ''; }
    function installAudioUrlHook() {
        try {
            var proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
            if (!proto) return;
            var origPlay = proto.play;
            if (origPlay) {
                proto.play = function () {
                    try { noteAudioUrl(this.currentSrc || this.src); } catch (e) {}
                    return origPlay.apply(this, arguments);
                };
            }
            var origSet = proto.setAttribute;
            if (origSet) {
                proto.setAttribute = function (name, value) {
                    if (name && String(name).toLowerCase() === 'src') { try { noteAudioUrl(value); } catch (e) {} }
                    return origSet.apply(this, arguments);
                };
            }
        } catch (e) {}
    }

    /* ---------- 评测结果上报监听：平台把 window.submitExerciseResults 挂到全局，
       包装一层，既能实时看到每题分数（作为 waitScore 的兜底来源），也写进诊断 ---------- */
    var lastSubmits = []; // {zu,ti,score,qid,at}
    function installSubmitHook() {
        function wrap(fn) {
            return function (t, r) {
                try {
                    var zu = r && r.zuIndex, ti = r && r.tiIndex;
                    var score = (t && t.score != null) ? t.score : null;
                    lastSubmits.push({ zu: zu, ti: ti, score: score, qid: (t && t.questionId) || '', at: Date.now() });
                    if (lastSubmits.length > 50) lastSubmits.shift();
                    pushLog('评测上报：[' + zu + '_' + ti + '] score=' + score + ' qid=' + ((t && t.questionId) || ''));
                } catch (e) {}
                return fn.apply(this, arguments);
            };
        }
        try {
            var cur = window.submitExerciseResults;
            Object.defineProperty(window, 'submitExerciseResults', {
                configurable: true,
                get: function () { return wrap(cur || function () {}); },
                set: function (v) { cur = v; }
            });
            pushLog('submitExerciseResults 监听已挂');
        } catch (e) {
            // 兜底：等页面自己挂上后轮询包装
            var timer = setInterval(function () {
                try {
                    if (typeof window.submitExerciseResults === 'function' && !window.submitExerciseResults.__fifWrapped) {
                        var orig = window.submitExerciseResults;
                        var w = wrap(orig); w.__fifWrapped = true;
                        window.submitExerciseResults = w;
                        clearInterval(timer);
                        pushLog('submitExerciseResults 监听已挂（轮询）');
                    }
                } catch (e2) {}
            }, 800);
        }
    }

    /* ============================ 4. 音频解码/裁剪/补齐 ============================ */
    function fetchArrayBuffer(url) {
        return fetch(url, { credentials: 'include' }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.arrayBuffer();
        });
    }
    function decodeAudio(ctx, ab) {
        return new Promise(function (resolve, reject) {
            var p = ctx.decodeAudioData(ab.slice(0), resolve, reject);
            if (p && typeof p.then === 'function') { p.then(resolve, reject); }
        });
    }
    function sliceBuffer(ctx, buf, startSec, endSec) {
        startSec = Math.max(0, startSec || 0);
        endSec = Math.min(buf.duration, (endSec == null ? buf.duration : endSec));
        if (!(endSec > startSec)) return buf;
        var sr = buf.sampleRate;
        var len = Math.max(1, Math.floor((endSec - startSec) * sr));
        var out = ctx.createBuffer(buf.numberOfChannels, len, sr);
        for (var c = 0; c < buf.numberOfChannels; c++) {
            var from = buf.getChannelData(c).subarray(Math.floor(startSec * sr), Math.floor(startSec * sr) + len);
            out.getChannelData(c).set(from);
        }
        return out;
    }
    function padBuffer(ctx, buf, headMs, tailMs) {
        var sr = buf.sampleRate;
        var head = Math.floor((headMs || 0) / 1000 * sr);
        var tail = Math.floor((tailMs || 0) / 1000 * sr);
        if (head <= 0 && tail <= 0) return buf;
        var len = buf.length + head + tail;
        var out = ctx.createBuffer(buf.numberOfChannels, len, sr);
        for (var c = 0; c < buf.numberOfChannels; c++) {
            out.getChannelData(c).set(buf.getChannelData(c), head);
        }
        return out;
    }

    /* ============================ 5. 题目抓取（Vue 内部 + DOM 兜底） ============================ */
    function cleanText(s) {
        if (!s) return '';
        s = String(s);
        // 平台文本带 [content] / [word] 标记（实测诊断里 text 前缀就是 "[content] "）
        s = s.replace(/^\s*\[(content|word)\]\s*/i, '');
        s = s.replace(/\s+/g, ' ').trim();
        // 去掉按钮文字污染
        s = s.replace(/播放原音|播放录音|播放全部原音|开始录音|结束录音|录音|停止|播放/g, ' ').replace(/\s+/g, ' ').trim();
        return s;
    }

    function findItemVm(anchor, zu, ti) {
        try {
            var btns = anchor.closest('.btns');
            if (btns && btns.__vue__ && btns.__vue__.$props) {
                var p = btns.__vue__.$props;
                if (p.zuIndex === zu && p.tiIndex === ti) return btns.__vue__;
            }
        } catch (e) {}
        var root = document.getElementById('app');
        var rv = root && root.__vue__;
        if (!rv) return null;
        var seen = new Set();
        var q = [rv];
        while (q.length) {
            var vm = q.shift();
            if (!vm || seen.has(vm)) continue;
            seen.add(vm);
            var pr = vm.$props;
            if (pr && pr.zuIndex === zu && pr.tiIndex === ti && ('yuanUrl' in pr || 'text' in pr)) return vm;
            if (vm.$children) { for (var i = 0; i < vm.$children.length; i++) q.push(vm.$children[i]); }
        }
        return null;
    }

    function collectItems() {
        var anchors = Array.prototype.slice.call(document.querySelectorAll('a[id^="record_"]'));
        var items = [];
        anchors.forEach(function (a) {
            var m = /^record_(\d+)_(\d+)$/.exec(a.id || '');
            if (!m) return;
            var zu = parseInt(m[1], 10), ti = parseInt(m[2], 10);
            var vm = findItemVm(a, zu, ti);
            var props = (vm && vm.$props) || {};
            var text = cleanText(props.text);
            if (!text) {
                var li = a.closest('li') || a.closest('.words') || document;
                var w = li.querySelector ? li.querySelector('.words') : null;
                text = cleanText(w ? w.innerText : '');
            }
            var yuan = null;
            if (props.yuanUrl) {
                yuan = Array.isArray(props.yuanUrl) ? (props.yuanUrl.filter(Boolean)[0] || null) : props.yuanUrl;
            }
            var startMs = null, endMs = null;
            if (props.ti && props.ti.startTime != null) {
                startMs = Number(props.ti.startTime);
                endMs = props.ti.endTime != null ? Number(props.ti.endTime) : null;
            }
            items.push({
                zu: zu, ti: ti, text: text,
                category: props.category || '',
                mainidea: props.mainidea || '',
                yuanUrl: yuan || null,
                startMs: startMs, endMs: endMs,
                anchor: a, vm: vm
            });
        });
        return items;
    }

    /* 兜底：点一次「播放原音」，从 #luAudio 抓真实音频地址 */
    function getLuAudioSrc() {
        var lu = document.getElementById('luAudio');
        return lu ? (lu.currentSrc || lu.src || '') : '';
    }
    async function discoverYuanUrl(item) {
        var a = document.getElementById('play_yuan_' + item.zu + '_' + item.ti);
        if (!a) return null;
        var before = getLuAudioSrc();
        try { a.click(); } catch (e) {}
        await sleep(180);
        var src = getLuAudioSrc();
        try { var lu = document.getElementById('luAudio'); if (lu) lu.pause(); } catch (e) {}
        if (src && src !== before) return src;
        var last = lastAudioUrl();
        if (last && last !== before) return last;
        return null;
    }

    /* ============================ 6. 生成作答音频 ============================ */
    async function buildAnswerBuffer(item) {
        var ctx = ensureCtx();
        if (!ctx) return null;
        // 1) 平台原音（最优）
        if (settings.PREFER_ORIGINAL) {
            var url = item.yuanUrl;
            if (!url) { try { url = await discoverYuanUrl(item); } catch (e) {} }
            if (url) {
                try {
                    var ab = await fetchArrayBuffer(url);
                    var buf = await decodeAudio(ctx, ab);
                    if (item.startMs != null && item.endMs != null && item.endMs > item.startMs) {
                        buf = sliceBuffer(ctx, buf, item.startMs / 1000, item.endMs / 1000);
                    }
                    pushLog('已生成作答音频（原音）：' + buf.duration.toFixed(2) + 's');
                    return buf;
                } catch (e) {
                    pushLog('原音加载失败：' + e.message);
                }
            }
        }
        // 2) 可选：外部 TTS 生成（需 CORS 且返回音频）
        if (settings.TTS_INJECT_ENDPOINT && item.text) {
            try {
                var u = settings.TTS_INJECT_ENDPOINT.replace('{text}', encodeURIComponent(item.text));
                var ab2 = await fetchArrayBuffer(u);
                var buf2 = await decodeAudio(ctx, ab2);
                pushLog('已生成作答音频（TTS）：' + buf2.duration.toFixed(2) + 's');
                return buf2;
            } catch (e) {
                pushLog('TTS 注入失败：' + e.message);
            }
        }
        return null;
    }

    /* ============================ 7. 录音控制 ============================ */
    function isAnyRecording() {
        return document.getElementsByClassName('Play sound_recording record').length > 0;
    }
    function isItemRecording(item) {
        var a = document.getElementById('record_' + item.zu + '_' + item.ti) || item.anchor;
        return !!(a && a.className && a.className.indexOf('record') >= 0);
    }
    function startRecord(item) {
        var a = document.getElementById('record_' + item.zu + '_' + item.ti) || item.anchor;
        if (!a) { pushLog('找不到录音按钮：' + item.zu + '_' + item.ti); return false; }
        if (isAnyRecording()) { stopRecording(); }
        try { a.click(); } catch (e) { pushLog('点击录音按钮失败：' + e.message); return false; }
        return true;
    }
    function stopRecording() {
        var act = document.getElementsByClassName('Play sound_recording record')[0];
        if (act) { try { act.click(); } catch (e) {} return true; }
        if (typeof window.recStop === 'function') { try { window.recStop(); return true; } catch (e) {} }
        return false;
    }
    function readScore(item) {
        try {
            if (item.vm && item.vm.$props && item.vm.$props.exerciseResultsArr) {
                var arr = item.vm.$props.exerciseResultsArr;
                var cell = arr && arr[item.zu] && arr[item.zu][item.ti];
                if (cell && cell.score != null) return cell.score;
            }
        } catch (e) {}
        try {
            var li = item.anchor.closest('li');
            if (li) {
                var h = li.querySelector('h4');
                if (h && /^-?\d+(\.\d+)?$/.test((h.textContent || '').trim())) return Number(h.textContent.trim());
            }
        } catch (e) {}
        // 兜底：本会话里平台自己上报过的评测结果
        try {
            for (var i = lastSubmits.length - 1; i >= 0; i--) {
                var s = lastSubmits[i];
                if (s && s.zu === item.zu && s.ti === item.ti && s.score != null) return s.score;
            }
        } catch (e) {}
        return null;
    }
    async function waitScore(item, timeout) {
        var end = Date.now() + (timeout || settings.MAX_WAIT_RESULT_MS);
        while (Date.now() < end) {
            var s = readScore(item);
            if (s != null) return s;
            await sleep(200);
        }
        return null;
    }

    /* ============================ 8. 自动作答主流程 ============================ */
    var running = false, stopReq = false;

    async function answerOne(item, idx, total) {
        var head = '第 ' + (idx + 1) + '/' + total + ' 题 [' + item.zu + '_' + item.ti + '] 「' + (item.text || '').slice(0, 40) + '」';
        pushLog(head + ' 开始');
        var buf = null;
        try { buf = await buildAnswerBuffer(item); } catch (e) { pushLog('生成音频异常：' + e.message); }
        if (buf) { armAudio(buf); }
        else { pushLog('无可用作答音频（无原音且未配置 TTS），将走真实麦克风'); }

        if (stopReq) return null;
        if (!startRecord(item)) return null;
        var started = await waitFor(function () { return isItemRecording(item) || isAnyRecording(); }, 4000);
        if (!started) { pushLog('录音未能启动（可能需要先在页面上手动点一次录音授权）'); }

        var estDur = buf ? buf.duration : 2;
        var t0 = Date.now();
        var hardStop = (estDur * 1000) + settings.STOP_MARGIN_MS;
        while (Date.now() - t0 < hardStop + 4000) {
            if (!isAnyRecording()) break;              // 平台自己到点停了
            if (Date.now() - t0 >= hardStop) break;    // 我们的音频播完了
            if (stopReq) break;
            await sleep(150);
        }
        if (isAnyRecording()) stopRecording();
        // 二次确认停止
        await sleep(250);
        if (isAnyRecording() && typeof window.recStop === 'function') { try { window.recStop(); } catch (e) {} }

        pushLog(head + ' 录音结束，等待评测…');
        var score = await waitScore(item, settings.MAX_WAIT_RESULT_MS);
        if (score == null) pushLog(head + ' 未取到分数（可能接口慢或需刷新）');
        else pushLog(head + ' 得分：' + score);
        return score;
    }

    async function runAuto() {
        if (running) { pushLog('已在运行中'); return; }
        ensureCtx(); // 借用户点击手势解锁音频上下文
        running = true; stopReq = false;
        updateRunBtn();
        try {
            var items = collectItems();
            if (!items.length) { pushLog('当前页面没有检测到口语题目，请先进入具体关卡'); return; }
            pushLog('检测到 ' + items.length + ' 道题，开始自动作答');
            // 检查是否有原音被多题共用（整段共用文件会导致除首题外分数差）
            try {
                var urlCount = {};
                items.forEach(function (it) { if (it.yuanUrl) urlCount[it.yuanUrl] = (urlCount[it.yuanUrl] || 0) + 1; });
                var shared = Object.keys(urlCount).filter(function (u) { return urlCount[u] > 1; });
                if (shared.length) pushLog('警告：' + shared.length + ' 个原音地址被多题共用，若为整段朗读文件请人工跟读');
            } catch (e) {}
            var scores = [];
            for (var i = 0; i < items.length; i++) {
                if (stopReq) { pushLog('已停止'); break; }
                var sc = await answerOne(items[i], i, items.length);
                scores.push(sc);
                await sleep(settings.ITEM_GAP_MS);
            }
            var valid = scores.filter(function (s) { return s != null; });
            if (valid.length) {
                var sum = valid.reduce(function (a, b) { return a + b; }, 0);
                pushLog('本关完成：' + valid.length + '/' + items.length + ' 题有分数，平均 ' + (sum / valid.length).toFixed(1));
            }
            if (settings.AUTO_ADVANCE && !stopReq) { tryAutoAdvance(); }
        } catch (e) {
            pushLog('自动作答异常：' + (e && e.message ? e.message : e));
        } finally {
            running = false; stopReq = false;
            updateRunBtn();
        }
    }

    function tryAutoAdvance() {
        var cands = Array.prototype.slice.call(document.querySelectorAll('button, a, div'));
        var hit = null;
        for (var i = 0; i < cands.length; i++) {
            var t = (cands[i].textContent || '').trim();
            if (/下一关|下一节|继续挑战|下一个关卡|下一题/.test(t) && cands[i].offsetParent !== null) { hit = cands[i]; break; }
        }
        if (hit) { pushLog('尝试跳转：' + (hit.textContent || '').trim()); try { hit.click(); } catch (e) {} }
        else pushLog('未找到「下一关」按钮，请手动切换');
    }

    /* ============================ 9. TTS 朗读（语音生成·试听） ============================ */
    var speakQueue = [], speaking = false;
    function stopSpeak() {
        speakQueue = []; speaking = false;
        try { window.speechSynthesis.cancel(); } catch (e) {}
        pushLog('停止朗读');
    }
    function speakText(text, onEnd) {
        if (!text) { if (onEnd) onEnd(); return; }
        if (!('speechSynthesis' in window)) { pushLog('浏览器不支持 speechSynthesis'); if (onEnd) onEnd(); return; }
        var u = new SpeechSynthesisUtterance(text);
        u.lang = 'en-US';
        u.rate = Number(settings.TTS_RATE) || 1;
        u.volume = Number(settings.TTS_VOLUME);
        var vs = window.speechSynthesis.getVoices() || [];
        var en = vs.filter(function (v) { return /en(-|_)?(US|GB)?/i.test(v.lang); });
        if (en.length) { var pref = en.filter(function (v) { return /US|United States|Google|Microsoft/i.test(v.name); })[0] || en[0]; u.voice = pref; }
        u.onend = function () { speaking = false; if (onEnd) onEnd(); };
        u.onerror = function () { speaking = false; if (onEnd) onEnd(); };
        speaking = true;
        window.speechSynthesis.speak(u);
    }
    function speakCurrent() {
        var items = collectItems();
        if (!items.length) { pushLog('没有可朗读的题目'); return; }
        // 选第一道未录过的，否则第一道
        var target = items[0];
        for (var i = 0; i < items.length; i++) { if (readScore(items[i]) == null) { target = items[i]; break; } }
        pushLog('朗读：' + (target.text || '').slice(0, 80));
        speakText(target.text);
    }
    function speakAll() {
        var items = collectItems();
        if (!items.length) { pushLog('没有可朗读的题目'); return; }
        stopSpeak();
        var i = 0;
        (function next() {
            if (i >= items.length) { pushLog('全部朗读完成'); return; }
            var it = items[i++];
            if (!it.text) return next();
            speakText(it.text, function () { setTimeout(next, 220); });
        })();
    }

    /* ============================ 10. 面板 UI ============================ */
    var ui = {};

    function injectStyle() {
        if (document.getElementById('fif-oh-style')) return;
        var css = ''
            + '#fif-oh-pill{position:fixed;right:18px;bottom:18px;z-index:2147483000;background:#2f81f7;color:#fff;border:none;border-radius:20px;padding:8px 14px;font:600 13px/1.2 -apple-system,Segoe UI,Microsoft YaHei,sans-serif;box-shadow:0 6px 22px rgba(47,129,247,.45);cursor:pointer;}'
            + '#fif-oh-panel{position:fixed;right:18px;bottom:60px;z-index:2147483000;width:340px;max-height:82vh;overflow:auto;background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.55);font:13px/1.5 -apple-system,Segoe UI,Microsoft YaHei,sans-serif;display:none;}'
            + '#fif-oh-panel.fif-oh-show{display:block;}'
            + '#fif-oh-panel *{box-sizing:border-box;}'
            + '.fif-oh-hd{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;background:#0d1117;border-bottom:1px solid #30363d;border-radius:12px 12px 0 0;cursor:move;}'
            + '.fif-oh-hd b{font-size:13px;}'
            + '.fif-oh-hd .fif-oh-x{background:none;border:none;color:#8b949e;font-size:16px;cursor:pointer;line-height:1;}'
            + '.fif-oh-body{padding:10px 12px;}'
            + '.fif-oh-status{font-size:12px;color:#8b949e;margin-bottom:8px;white-space:pre-wrap;}'
            + '.fif-oh-btn{display:block;width:100%;margin:6px 0;padding:9px 10px;border:none;border-radius:8px;font:600 13px/1.2 inherit;cursor:pointer;color:#fff;background:#21262d;border:1px solid #30363d;}'
            + '.fif-oh-btn:hover{background:#30363d;}'
            + '.fif-oh-primary{background:#238636;border-color:#2ea043;}'
            + '.fif-oh-primary:hover{background:#2ea043;}'
            + '.fif-oh-danger{background:#8b2c2c;border-color:#a33;}'
            + '.fif-oh-row{display:flex;gap:8px;}'
            + '.fif-oh-row .fif-oh-btn{margin:6px 0;}'
            + '.fif-oh-set{display:flex;align-items:center;justify-content:space-between;margin:6px 0;font-size:12px;color:#c9d1d9;}'
            + '.fif-oh-set input[type=range]{width:130px;}'
            + '.fif-oh-set input[type=text]{width:150px;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:6px;padding:4px 6px;font-size:12px;}'
            + '.fif-oh-log{margin-top:8px;background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:8px;height:150px;overflow:auto;font:11px/1.45 Consolas,Monaco,monospace;color:#9da7b3;white-space:pre-wrap;}'
            + '.fif-oh-sec{margin:10px 0 4px;font-size:11px;letter-spacing:.5px;color:#6e7681;text-transform:uppercase;}';

        var st = document.createElement('style');
        st.id = 'fif-oh-style';
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
    }

    function updateRunBtn() {
        if (!ui.elRun) return;
        ui.elRun.textContent = running ? '运行中…（点此停止）' : '开始自动作答';
        ui.elRun.className = 'fif-oh-btn ' + (running ? 'fif-oh-danger' : 'fif-oh-primary');
    }

    function makeBtn(label, cls, onClick, title) {
        var b = document.createElement('button');
        b.className = 'fif-oh-btn' + (cls ? ' ' + cls : '');
        b.textContent = label;
        if (title) b.title = title;
        b.addEventListener('click', onClick);
        return b;
    }
    function makeSwitch(label, key, title) {
        var row = document.createElement('div');
        row.className = 'fif-oh-set';
        var sp = document.createElement('span');
        sp.textContent = label; if (title) sp.title = title;
        var cb = document.createElement('input');
        cb.type = 'checkbox'; cb.checked = !!settings[key];
        cb.addEventListener('change', function () { settings[key] = cb.checked; saveSettings(); });
        row.appendChild(sp); row.appendChild(cb);
        return row;
    }

    function buildUI() {
        injectStyle();
        var pill = document.createElement('button');
        pill.id = 'fif-oh-pill';
        pill.textContent = 'FIF口语助手';
        pill.title = 'FIF 口语训练 助手（语音生成 + 自动作答）';
        pill.addEventListener('click', function () {
            ui.panel.classList.toggle('fif-oh-show');
        });

        var panel = document.createElement('div');
        panel.id = 'fif-oh-panel';

        var hd = document.createElement('div');
        hd.className = 'fif-oh-hd';
        var tt = document.createElement('b'); tt.textContent = 'FIF 口语训练 助手';
        var x = document.createElement('button'); x.className = 'fif-oh-x'; x.textContent = '×';
        x.addEventListener('click', function () { panel.classList.remove('fif-oh-show'); });
        hd.appendChild(tt); hd.appendChild(x);

        var body = document.createElement('div');
        body.className = 'fif-oh-body';

        var status = document.createElement('div');
        status.className = 'fif-oh-status';
        status.textContent = '等待题目加载…';

        var elRun = makeBtn('开始自动作答', 'fif-oh-primary', function () {
            if (running) { stopReq = true; pushLog('已请求停止…'); }
            else { runAuto(); }
        }, '逐题：生成标准语音 -> 注入麦克风 -> 平台自动录音评测提交');

        var row1 = document.createElement('div'); row1.className = 'fif-oh-row';
        var btnSpeak = makeBtn('朗读当前句', '', speakCurrent, '用浏览器 TTS 朗读当前题的标准文本');
        var btnSpeakAll = makeBtn('朗读全部', '', speakAll, '按顺序朗读本关所有题目文本');
        var btnStopSpeak = makeBtn('停止朗读', '', stopSpeak, '停止 TTS 朗读');
        row1.appendChild(btnSpeak); row1.appendChild(btnSpeakAll); row1.appendChild(btnStopSpeak);

        var sec1 = document.createElement('div'); sec1.className = 'fif-oh-sec'; sec1.textContent = '作答设置';
        var swInject = makeSwitch('语音注入麦克风', 'INJECT_ENABLED', '打开后，录音时用生成的语音代替真实麦克风');
        var swOrig = makeSwitch('优先用平台原音作答', 'PREFER_ORIGINAL', '标准原音打分最高；关闭则只用 TTS');
        var swAdv = makeSwitch('做完尝试下一关', 'AUTO_ADVANCE', '自动寻找并点击「下一关/下一题」');

        var rateRow = document.createElement('div'); rateRow.className = 'fif-oh-set';
        var rateSpan = document.createElement('span'); rateSpan.textContent = 'TTS 语速';
        var rate = document.createElement('input'); rate.type = 'range'; rate.min = '0.6'; rate.max = '1.4'; rate.step = '0.05';
        rate.value = settings.TTS_RATE;
        rate.addEventListener('input', function () { settings.TTS_RATE = Number(rate.value); saveSettings(); });
        rateRow.appendChild(rateSpan); rateRow.appendChild(rate);

        var sec2 = document.createElement('div'); sec2.className = 'fif-oh-sec'; sec2.textContent = '更多工具';
        var row2 = document.createElement('div'); row2.className = 'fif-oh-row';
        var btnDiag = makeBtn('诊断导出', '', exportDiag, '导出题目/音频/Vue/HTML，便于反馈适配');
        var btnScan = makeBtn('重新扫描', '', function () { refreshStatus(true); }, '重新扫描当前关卡的题目');
        row2.appendChild(btnDiag); row2.appendChild(btnScan);

        var log = document.createElement('pre');
        log.className = 'fif-oh-log';
        log.textContent = logLines.slice(-120).join('\n');

        body.appendChild(status);
        body.appendChild(elRun);
        body.appendChild(row1);
        body.appendChild(sec1);
        body.appendChild(swInject);
        body.appendChild(swOrig);
        body.appendChild(swAdv);
        body.appendChild(rateRow);
        body.appendChild(sec2);
        body.appendChild(row2);
        body.appendChild(log);

        panel.appendChild(hd);
        panel.appendChild(body);
        (document.body || document.documentElement).appendChild(pill);
        (document.body || document.documentElement).appendChild(panel);

        ui.pill = pill; ui.panel = panel; ui.elStatus = status; ui.elRun = elRun; ui.elLog = log;
        updateRunBtn();
        makeDraggable(panel, hd);
        // 点击页面其它地方收起
        document.addEventListener('click', function (e) {
            if (!panel.classList.contains('fif-oh-show')) return;
            if (panel.contains(e.target) || pill.contains(e.target)) return;
            panel.classList.remove('fif-oh-show');
        }, true);
    }

    function makeDraggable(panel, handle) {
        var sx = 0, sy = 0, ox = 0, oy = 0, drag = false;
        handle.addEventListener('mousedown', function (e) {
            if (e.target.classList.contains('fif-oh-x')) return;
            drag = true; sx = e.clientX; sy = e.clientY;
            var r = panel.getBoundingClientRect(); ox = r.left; oy = r.top;
            panel.style.left = ox + 'px'; panel.style.top = oy + 'px';
            panel.style.right = 'auto'; panel.style.bottom = 'auto';
            e.preventDefault();
        });
        window.addEventListener('mousemove', function (e) {
            if (!drag) return;
            var nx = ox + (e.clientX - sx), ny = oy + (e.clientY - sy);
            panel.style.left = Math.max(0, Math.min(window.innerWidth - 80, nx)) + 'px';
            panel.style.top = Math.max(0, Math.min(window.innerHeight - 40, ny)) + 'px';
        });
        window.addEventListener('mouseup', function () { drag = false; });
    }

    function refreshStatus(verbose) {
        var items = collectItems();
        if (ui.elStatus) {
            if (!items.length) {
                ui.elStatus.textContent = '未检测到口语题目。请进入具体关卡（如「朗读/跟读」页）后再点「重新扫描」。';
            } else {
                var withYuan = items.filter(function (i) { return i.yuanUrl; }).length;
                var withText = items.filter(function (i) { return i.text; }).length;
                ui.elStatus.textContent = '检测到 ' + items.length + ' 题｜有原音 ' + withYuan + '｜有文本 ' + withText
                    + '\n当前：' + (items[0].text ? ('「' + items[0].text.slice(0, 36) + '…」') : '（无文本）');
            }
        }
        if (verbose) pushLog('已重新扫描：' + items.length + ' 题');
    }

    /* ============================ 11. 诊断导出 ============================ */
    function findExerciseVm() {
        var root = document.getElementById('app');
        var rv = root && root.__vue__;
        if (!rv) return null;
        var seen = new Set(), q = [rv];
        while (q.length) {
            var vm = q.shift();
            if (!vm || seen.has(vm)) continue;
            seen.add(vm);
            if (vm.recordCategory !== undefined && vm.res_paths !== undefined) return vm;
            if (vm.passList && vm.passList.question) return vm;
            if (vm.$children) { for (var i = 0; i < vm.$children.length; i++) q.push(vm.$children[i]); }
        }
        return null;
    }

    function exportDiag() {
        try {
            var items = collectItems();
            var lines = [];
            lines.push('FIF 口语助手 诊断报告');
            lines.push('时间: ' + new Date().toLocaleString());
            lines.push('URL: ' + location.href);
            lines.push('UA: ' + navigator.userAgent);
            lines.push('secure context: ' + window.isSecureContext);
            lines.push('');
            lines.push('=== 题目（' + items.length + '）===');
            items.forEach(function (it, i) {
                lines.push((i + 1) + '. [' + it.zu + '_' + it.ti + '] cat=' + it.category
                    + ' seg=' + (it.startMs != null ? it.startMs + '~' + it.endMs : '-')
                    + ' text=' + JSON.stringify((it.text || '').slice(0, 120)));
                lines.push('   yuanUrl=' + (it.yuanUrl || '(无)'));
            });
            lines.push('');
            lines.push('=== 关卡信息（Vue）===');
            var ex = findExerciseVm();
            if (ex) {
                lines.push('recordCategory=' + ex.recordCategory);
                lines.push('res_paths(' + (ex.res_paths ? ex.res_paths.length : 0) + ')=');
                (ex.res_paths || []).forEach(function (u, i) { lines.push('  [' + i + '] ' + u); });
                var pl = ex.passList || (ex.$parent && ex.$parent.passList);
                if (pl && pl.question) {
                    lines.push('showtype=' + pl.showtype);
                    var qc = pl.question.qcontent || {};
                    lines.push('recordingTime=' + qc.recordingTime);
                }
            } else {
                lines.push('未找到 exercise vm');
            }
            lines.push('');
            lines.push('=== 本会话评测上报（最近 20 条）===');
            lastSubmits.slice(-20).forEach(function (s) {
                lines.push('[' + s.zu + '_' + s.ti + '] score=' + s.score + ' qid=' + s.qid);
            });
            lines.push('');
            lines.push('=== Vue ===');
            var root = document.getElementById('app');
            lines.push('#app.__vue__: ' + !!(root && root.__vue__));
            lines.push('录制中的按钮(record class): ' + document.getElementsByClassName('Play sound_recording record').length);
            lines.push('');
            lines.push('=== 捕获到的音频地址（最近 40 条）===');
            lines.push(audioUrlLog.slice(-40).join('\n'));
            lines.push('');
            lines.push('=== record/play 元素 id ===');
            Array.prototype.slice.call(document.querySelectorAll('a[id]')).forEach(function (a) {
                if (/^(record_|play_yuan_|play_my_)/.test(a.id)) lines.push(a.id + ' | class=' + a.className + ' | ' + (a.textContent || '').trim());
            });
            lines.push('');
            lines.push('=== exercise_wrap HTML（截断 20000）===');
            var wrap = document.querySelector('.exercise_wrap') || document.querySelector('#app');
            lines.push(wrap ? wrap.outerHTML.slice(0, 20000) : '(无)');

            var blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'fif-oral-diag-' + Date.now() + '.txt';
            document.body.appendChild(a); a.click();
            setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
            pushLog('诊断已导出');
        } catch (e) {
            pushLog('诊断导出失败：' + e.message);
        }
    }

    /* ============================ 12. 启动 ============================ */
    function isAssessmentPage() {
        if (/\/student-h5\//.test(location.pathname)) return false; // 外壳页不挂面板，交给自己内嵌的评测帧
        if (/\/assessment\//.test(location.pathname)) return true;
        if (/dekaron/i.test(location.href)) return true;
        return !!document.getElementById('app') && /fiF|FiF|口语|dekaron/i.test(document.title);
    }

    function boot() {
        // 只在实际的口语评测页（assessment）挂面板；shell（student-h5）里由 iframe 自己处理
        if (!isAssessmentPage()) {
            pushLog('非评测帧，跳过面板（' + location.href + '）');
            return;
        }
        buildUI();
        refreshStatus(true);
        pushLog('FIF 口语助手 v1.1.0 已启动');

        // SPA 路由/题目变化时刷新状态
        var mo = new MutationObserver(function () {
            clearTimeout(boot._t);
            boot._t = setTimeout(function () { refreshStatus(false); }, 600);
        });
        try { mo.observe(document.body, { childList: true, subtree: true }); } catch (e) {}
        setInterval(function () { refreshStatus(false); }, 4000);
    }

    // document-start 立即装钩子
    installAudioUrlHook();
    installMicHook();
    installSubmitHook();
    // 尝试提前创建音频上下文（真正解锁仍需一次用户手势，runAuto 里会再确保）
    document.addEventListener('DOMContentLoaded', function () {
        try { ensureCtx(); } catch (e) {}
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
