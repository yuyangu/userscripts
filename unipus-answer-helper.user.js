// ==UserScript==
// @name         U校园 答题助手
// @namespace    xiaobu.userscripts
// @version      2.5.0
// @description  U校园(unipus.cn)在线测试/作业页：一键提取全部题目并复制（可发给AI求解），粘贴答案后按随机节奏逐题填写、模仿真人答题；录音题（词汇跟读）支持随机分数自动作答；并内置学习时长保活（防挂起/自动翻节/计时请求抓取）
// @author       小布
// @match        https://*.unipus.cn/*
// @grant        none
// @run-at       document-start
// @updateURL    https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/unipus-answer-helper.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/unipus-answer-helper.user.js
// ==/UserScript==

(function () {
    'use strict';

    const log = (...a) => console.log('%c[U校园助手]', 'color:#4f8ef7;font-weight:bold', ...a);

    // ===================== 设置（持久化） =====================
    const DEFAULTS = {
        FILL_DELAY_MIN: 10,  // 填写间隔下限（秒）
        FILL_DELAY_MAX: 20,  // 填写间隔上限（秒）—— 0~0 表示立即全部填入
        AUTO_SUBMIT: false,  // 全部填完后自动点「提交」（含确认弹窗）
        AUTO_COPY_REQ: false, // 识别为必修题时自动提取并复制题目（默认关）
        INJECT_ENABLED: true,      // 录音题：语音注入麦克风（核心开关）
        ORAL_HEAD_PAD_MS: 150,     // 注入音频前补静音，防止首音被截
        ORAL_TAIL_PAD_MS: 250,     // 注入音频后补静音
        ORAL_STOP_MARGIN_MS: 450,  // 音频播完后多久点停止录音
        ORAL_MAX_WAIT_SCORE_MS: 15000, // 单词评测分数最长等待
        ORAL_REDO_EXISTING: false, // 已有分数的词是否重录（默认跳过）
        SCORE_MIN: 85,             // 随机分数下限
        SCORE_MAX: 96,             // 随机分数上限
        SCORE_DELAY_MIN: 1200,     // 词间随机延迟下限（毫秒）
        SCORE_DELAY_MAX: 3200,     // 词间随机延迟上限（毫秒）
        KEEPALIVE: true,           // 学习时长保活（防挂起）
        KEEPALIVE_INTERVAL: 30,    // 保活间隔（秒）
        AUTO_NEXT: false,          // 自动点「下一节/下一个」
        NEXT_INTERVAL: 90,         // 自动翻节间隔（秒）
        SNIFF_TIME: true,          // 抓取计时相关请求
        PILL_POS: null,            // 悬浮球位置 {left, top}
    };
    const STORAGE_KEY = 'unipus_helper_settings_v2';
    const settings = Object.assign({}, DEFAULTS);
    try { Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')); } catch (e) {}
    function saveSettings() {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) {}
    }

    // ===================== 语音生成·采样级注入（录音题核心 v2） =====================
    // 逆向自 U校园录音链路（question-a2d58aea.js + ufe/third/recorder/recorder.js + chivox.min.js）：
    //   getUserMedia -> AudioContext.createMediaStreamSource -> createScriptProcessor(采集 PCM)
    //     -> Worker 编码 WAV（unipus Recorder）/ chivox SDK 直传评测
    //
    // 关键坑（2026-12-05 实测踩到）：录音器只在「第一次录音」时创建一次，之后被页面缓存复用
    //   （inited=true 就不再调用 getUserMedia）。所以「覆写 getUserMedia 返回注入流」只在
    //   脚本先于第一次录音时有效；用户先手动录过一题后，录音器已经绑死真实麦克风，
    //   注入流根本进不去 → 录到的是静音 → 评测无分（表现为只有波形、没有分数）。
    // 正解：在 createScriptProcessor 上做「采样级替换」——把 Recorder 读到的 inputBuffer
    //   换成我们解码好的原音 PCM。无论录音器何时创建、被复用多少次，都必然生效。
    const pcmFeed = {
        data: null,     // Float32Array，已重采样到页面 AudioContext 采样率
        rate: 48000,    // 页面采样率（createScriptProcessor 时捕获）
        cursor: 0,      // 已消费采样数
        active: false,  // 仅在「录音中」窗口内为 true
        nodes: 0,       // 打过补丁的 scriptProcessor 数量
        wraps: 0,       // 成功接管 onaudioprocess 的次数
        calls: 0,       // 包装函数被录音器调用的次数
        get duration() { return this.data ? this.data.length / this.rate : 0; },
        get consumed() { return this.cursor > 0; },
        reset() { this.cursor = 0; this.active = false; },
        set(buffer) {
            let mono = toMonoFloat(buffer);
            mono = trimSilence(mono, 0.004);
            mono = normalizePeak(mono, 0.9);
            const srcRate = buffer.sampleRate || 48000;
            const dstRate = this.rate || 48000;
            let data = (Math.abs(srcRate - dstRate) < 1) ? mono : resampleTo(mono, srcRate, dstRate);
            // 首尾补静音：避免起始音被录音门限切掉、结尾被硬切
            const head = Math.floor((Number(settings.ORAL_HEAD_PAD_MS) || 0) / 1000 * dstRate);
            const tail = Math.floor((Number(settings.ORAL_TAIL_PAD_MS) || 0) / 1000 * dstRate);
            if (head > 0 || tail > 0) {
                const padded = new Float32Array(data.length + head + tail);
                padded.set(data, head);
                data = padded;
            }
            this.data = data;
            this.cursor = 0;
            this.active = false;
            return this.duration;
        },
        take(n) {
            const out = new Float32Array(n);
            if (!this.data) return out;
            const remain = this.data.length - this.cursor;
            const k = Math.min(n, Math.max(0, remain));
            if (k > 0) out.set(this.data.subarray(this.cursor, this.cursor + k));
            this.cursor += k;
            return out;
        }
    };

    function toMonoFloat(buf) {
        const ch = buf.numberOfChannels || 1;
        if (ch === 1) return buf.getChannelData(0).slice(0);
        const len = buf.length;
        const out = new Float32Array(len);
        for (let c = 0; c < ch; c++) {
            const d = buf.getChannelData(c);
            for (let i = 0; i < len; i++) out[i] += d[i] / ch;
        }
        return out;
    }
    function trimSilence(data, th) {
        if (!data || !data.length) return data;
        th = th || 0.004;
        let s = 0, e = data.length - 1;
        while (s < data.length && Math.abs(data[s]) < th) s++;
        while (e > s && Math.abs(data[e]) < th) e--;
        if (e <= s) return data;
        const pad = Math.floor((pcmFeed.rate || 48000) * 0.05);
        s = Math.max(0, s - pad);
        e = Math.min(data.length - 1, e + pad);
        return data.subarray(s, e + 1);
    }
    function normalizePeak(data, target) {
        if (!data || !data.length) return data;
        let peak = 0;
        for (let i = 0; i < data.length; i++) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
        if (!peak) return data;
        const gain = Math.min(8, (target || 0.9) / peak);
        if (Math.abs(gain - 1) < 0.02) return data;
        const out = new Float32Array(data.length);
        for (let i = 0; i < data.length; i++) out[i] = Math.max(-1, Math.min(1, data[i] * gain));
        return out;
    }
    function resampleTo(src, srcRate, dstRate) {
        if (!src || !src.length || srcRate === dstRate) return src;
        const ratio = srcRate / dstRate;
        const len = Math.max(1, Math.floor(src.length / ratio));
        const out = new Float32Array(len);
        for (let i = 0; i < len; i++) {
            const pos = i * ratio;
            const i0 = Math.floor(pos);
            const i1 = Math.min(src.length - 1, i0 + 1);
            const frac = pos - i0;
            out[i] = src[i0] * (1 - frac) + src[i1] * frac;
        }
        return out;
    }

    let injCtx = null;
    function ensureCtx() {
        if (!injCtx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            injCtx = new AC();
        }
        if (injCtx.state === 'suspended') { try { injCtx.resume(); } catch (e) {} }
        return injCtx;
    }
    function fetchArrayBuffer(url) {
        // 实测：ucontent.cdn.unipus.cn 的 CORS 不允许带凭据（credentials:'include' 会直接 Failed to fetch），
        // 且 src 尾巴带 #duration=... 片段，统一剥掉并按无凭据请求。
        const clean = String(url || '').replace(/&amp;/g, '&').split('#')[0];
        return fetch(clean, { credentials: 'omit' }).then(r => {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.arrayBuffer();
        }).catch(err => new Promise((resolve, reject) => {
            // fetch 失败时回退 XHR（同源策略下同样可用，且不带 cookie）
            try {
                const x = new XMLHttpRequest();
                x.open('GET', clean, true);
                x.responseType = 'arraybuffer';
                x.onload = () => (x.status >= 200 && x.status < 300 && x.response) ? resolve(x.response) : reject(err);
                x.onerror = () => reject(err);
                x.send();
            } catch (e) { reject(err); }
        }));
    }
    function decodeAudio(ctx, ab) {
        return new Promise((resolve, reject) => {
            try {
                const p = ctx.decodeAudioData(ab.slice(0), resolve, reject);
                if (p && typeof p.then === 'function') p.then(resolve, reject);
            } catch (e) { reject(e); }
        });
    }
    function waitForU(fn, timeout, interval) {
        timeout = timeout || 4000; interval = interval || 100;
        return new Promise(resolve => {
            const end = Date.now() + timeout;
            (function loop() {
                let ok = false;
                try { ok = !!fn(); } catch (e) {}
                if (ok) return resolve(true);
                if (Date.now() > end) return resolve(false);
                setTimeout(loop, interval);
            })();
        });
    }

    /**
     * 生成「被录音器调用时就换成原音 PCM」的 onaudioprocess 包装。
     * 采样按「真正被读取」才推进（getChannelData 懒取值），避免录音器未开录时空转吃掉音频。
     */
    function makePcmWrapper(node, fn) {
        return function (e) {
            pcmFeed.calls++;
            if (pcmFeed.active && pcmFeed.data) {
                try {
                    const ib = e && e.inputBuffer;
                    const n = (ib && ib.length) || node.bufferSize || 4096;
                    const chs = (ib && ib.numberOfChannels) || 1;
                    const sr = (ib && ib.sampleRate) || pcmFeed.rate;
                    let taken = null;
                    const fake = {
                        type: 'audioprocess',
                        inputBuffer: {
                            length: n,
                            numberOfChannels: chs,
                            sampleRate: sr,
                            duration: n / sr,
                            getChannelData: function () {
                                if (!taken) taken = pcmFeed.take(n);
                                return taken;
                            }
                        },
                        outputBuffer: e && e.outputBuffer,
                        playbackTime: e && e.playbackTime
                    };
                    return fn.call(this, fake);
                } catch (err) {
                    log('PCM 替换异常，回退原始输入:', err && err.message);
                }
            }
            return fn.call(this, e);
        };
    }

    /**
     * 给所有 AudioContext 的 createScriptProcessor 打补丁：
     * 录音器把 onaudioprocess 赋上来后，用「真正的 IDL setter」把它换成包装函数，
     * 录音窗口内把 inputBuffer 换成原音 PCM。
     *
     * 注意（实测踩过的坑）：不能用 Object.defineProperty 在实例上定义同名访问器——
     * 那会把 ScriptProcessorNode 原生的 onaudioprocess 事件绑定整个屏蔽掉，
     * 浏览器从此不再回调（表现就是 calls=0、完全没有音频帧）。
     * 正确做法：等页面赋值完成后读 node.onaudioprocess（原生 getter），
     * 包装后再用原生 setter 赋回去。
     */
    function installPcmHook() {
        const protos = [];
        try { if (window.AudioContext && window.AudioContext.prototype) protos.push(window.AudioContext.prototype); } catch (e) {}
        try {
            if (window.webkitAudioContext && window.webkitAudioContext.prototype &&
                protos.indexOf(window.webkitAudioContext.prototype) < 0) protos.push(window.webkitAudioContext.prototype);
        } catch (e) {}
        let installed = 0;
        protos.forEach(proto => {
            const orig = proto.createScriptProcessor || proto.createJavaScriptNode;
            if (!orig || orig.__fifPcmPatched) return;
            const patched = function (bufferSize, inputChannels, outputChannels) {
                const node = orig.call(this, bufferSize || 4096, inputChannels, outputChannels);
                try { if (this && this.sampleRate) pcmFeed.rate = this.sampleRate; } catch (e) {}
                pcmFeed.nodes++;
                pcmFeed.lastNode = node;
                attachPcmHandler(node, 0);
                return node;
            };
            patched.__fifPcmPatched = true;
            try { proto.createScriptProcessor = patched; installed++; } catch (e) {}
            try { if (proto.createJavaScriptNode) proto.createJavaScriptNode = patched; } catch (e) {}
        });
        log('PCM 注入钩子就绪：覆盖 ' + installed + ' 个 AudioContext 实现');
    }

    // 页面赋值 onaudioprocess 是同步紧跟在 createScriptProcessor 之后的，
    // 用几次延时去抓它；抓到后用原生 setter 换成包装函数。
    function attachPcmHandler(node, attempt) {
        setTimeout(function () {
            try {
                const cur = node.onaudioprocess;
                if (typeof cur === 'function' && !cur.__fifWrapped) {
                    const w = makePcmWrapper(node, cur);
                    w.__fifWrapped = true;
                    node.onaudioprocess = w;   // 走原生 IDL setter
                    pcmFeed.wraps++;
                    return;
                }
            } catch (e) {}
            if (attempt < 6) attachPcmHandler(node, attempt + 1);
        }, attempt === 0 ? 0 : 120);
    }

    // 捕获页面播放过的音频地址（原音兜底）
    const liveAudioUrls = [];
    function noteAudioUrl(u) {
        if (!u || typeof u !== 'string' || /^(data|blob):/i.test(u)) return;
        const clean = u.replace(/&amp;/g, '&');
        if (liveAudioUrls[liveAudioUrls.length - 1] === clean) return;
        liveAudioUrls.push(clean);
        if (liveAudioUrls.length > 100) liveAudioUrls.shift();
    }
    function installAudioUrlHook() {
        try {
            const proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
            if (!proto || !proto.play) return;
            const op = proto.play;
            proto.play = function () {
                try { noteAudioUrl(this.currentSrc || this.src); } catch (e) {}
                return op.apply(this, arguments);
            };
        } catch (e) {}
    }

    // ===================== 录音题（词汇跟读等）自动作答 =====================
    let oralRunning = false, oralStop = false;

    function reactFiber(el) {
        if (!el) return null;
        const ks = Object.keys(el);
        for (let i = 0; i < ks.length; i++) {
            const k = ks[i];
            if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) return el[k];
        }
        return null;
    }
    function findPropsUp(el, pred, maxDepth) {
        maxDepth = maxDepth || 40;
        let f = reactFiber(el);
        while (f && maxDepth-- > 0) {
            const p = f.memoizedProps;
            if (p && typeof p === 'object' && pred(p)) return p;
            f = f.return;
        }
        return null;
    }
    function absUrl(u) {
        if (!u) return '';
        u = String(u).replace(/&amp;/g, '&');
        if (/^\/\//.test(u)) return location.protocol + u;
        if (/^\//.test(u)) return location.origin + u;
        return u;
    }

    function getActiveSlide() {
        let s = document.querySelector('.swiper-vocabulary-slide.swiper-slide-active');
        if (!s || !s.querySelector('.question-vocabulary-base')) {
            const all = Array.from(document.querySelectorAll('.swiper-vocabulary-slide'))
                .filter(x => x.querySelector('.question-vocabulary-base') && isVisible(x));
            if (all.length === 1) s = all[0];
        }
        return s || null;
    }

    function getActiveVocab() {
        const slide = getActiveSlide();
        if (!slide) return null;
        const baseEl = slide.querySelector('.question-vocabulary-base');
        const wordEl = (baseEl && (baseEl.querySelector('.vocWord') || baseEl)) || slide.querySelector('.vocWord');
        const word = wordEl ? (wordEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        // 原音地址：优先单词卡自己的 audio → React props.sound → 本页任一 audio → 最近播放地址
        let sound = '';
        const wordAudio = (baseEl && (baseEl.querySelector('audio') || baseEl.querySelector('.sound audio'))) || slide.querySelector('.sound audio');
        if (wordAudio) sound = wordAudio.getAttribute('src') || wordAudio.src || '';
        if (!sound && baseEl) {
            const p = findPropsUp(baseEl, pr => typeof pr.sound === 'string' && pr.sound.length > 4);
            if (p) sound = p.sound;
        }
        if (!sound) {
            const any = slide.querySelector('audio');
            if (any) sound = any.getAttribute('src') || any.src || '';
        }
        if (!sound && liveAudioUrls.length) sound = liveAudioUrls[liveAudioUrls.length - 1];
        sound = absUrl(sound);
        const rec = slide.querySelector('.practice-recorder .ucomp-recorder') || slide.querySelector('.ucomp-recorder');
        const scoreEl = slide.querySelector('.practice-score .score-wrapper .score');
        const nextBtn = document.querySelector('.question-vocabulary .action.next');
        const totalEl = document.querySelector('.question-vocabulary .ratio span:nth-child(2)');
        const total = totalEl ? (parseInt((totalEl.textContent || '').replace(/\D/g, ''), 10) || 0) : 0;
        return { slide, baseEl, word, sound, rec, scoreEl, nextBtn, total };
    }

    // 实测（2026-12-05 真机）：本版录音按钮「录音中」不渲染 .recordCircle，
    // 而是同一个 .button-record 加 wave-ani 类、且组件 state.recording=true。
    // 所以优先读 React fiber 的 state.recording，DOM 只做兜底。
    function recState(rec) {
        if (!rec) return null;
        try {
            const btn = rec.querySelector('.button-record') || rec.firstElementChild;
            const key = btn && Object.keys(btn).find(k => k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0);
            let f = key ? btn[key] : null;
            for (let i = 0; f && i < 30; i++) {
                const st = f.stateNode;
                if (st && st.state && Object.prototype.hasOwnProperty.call(st.state, 'recording')) return st.state;
                f = f.return;
            }
        } catch (e) {}
        return null;
    }
    function recIsRecording(rec) {
        if (!rec) return false;
        const st = recState(rec);
        if (st) return !!st.recording;
        if (rec.querySelector('.recordCircle')) return true;
        const btn = rec.querySelector('.button-record');
        return !!(btn && btn.classList && btn.classList.contains('wave-ani'));
    }
    function recIdleBtn(rec) { return rec ? (rec.querySelector('.button-record') || rec.querySelector('.record-fill-icon') || rec.firstElementChild) : null; }
    function recStopTarget(rec) { return rec ? (rec.querySelector('.recordCircle') || rec.querySelector('.button-record') || rec.firstElementChild) : null; }
    function readScoreNum(el) {
        if (!el) return NaN;
        const n = parseFloat((el.textContent || '').trim());
        return isNaN(n) ? NaN : n;
    }

    async function answerOneVocab(v, idx, total) {
        const head = (total ? ('词 ' + idx + '/' + total) : '词 #' + idx) + '「' + (v.word || '').slice(0, 24) + '」';
        // 已有分数默认跳过（重跑时避免重复录音）
        if (!settings.ORAL_REDO_EXISTING) {
            const has = readScoreNum(v.slide.querySelector('.practice-score .score-wrapper .score'));
            if (!isNaN(has)) { log(head, '已有分数', has, '跳过'); elStatus.textContent = head + ' 已有分数 ' + has + '，跳过'; return has; }
        }
        // 1) 生成作答 PCM
        let dur = 0, hasAudio = false;
        if (v.sound) {
            try {
                const ab = await fetchArrayBuffer(v.sound);
                const ctx = ensureCtx();
                const buf = await decodeAudio(ctx, ab);
                dur = pcmFeed.set(buf);
                hasAudio = dur > 0.05;
                log(head, '已生成作答音频', dur.toFixed(2) + 's', '页面采样率 ' + pcmFeed.rate + 'Hz');
            } catch (e) { log(head, '原音加载失败:', e && e.message, v.sound); }
        }
        if (!hasAudio) {
            elStatus.textContent = head + '：没有取到原音，本题跳过（不做静音录音）';
            log(head, '无原音，跳过');
            return null;
        }
        // 2) 点开始录音
        const idle = recIdleBtn(v.rec);
        if (!idle) { log(head, '未找到录音按钮'); return null; }
        pcmFeed.reset();
        idle.click();
        const started = await waitForU(() => recIsRecording(v.rec), 6000, 80);
        if (!started) { log(head, '录音未能启动（可能弹了麦克风授权或录音按钮被禁用）'); return null; }
        // 3) 录音窗口内灌注 PCM
        pcmFeed.active = true;
        const t0 = Date.now();
        const need = dur * 1000 + settings.ORAL_STOP_MARGIN_MS;
        while (Date.now() - t0 < need + 3000 && !oralStop) {
            if (!recIsRecording(v.rec)) break;
            if (Date.now() - t0 >= need) break;
            await new Promise(r => setTimeout(r, 100));
        }
        pcmFeed.active = false;
        if (!pcmFeed.consumed) log(head, '警告：PCM 未被录音器读取——录音器不是用 createScriptProcessor 实现的，需要刷新页面让钩子先生效');
        // 4) 停止录音（并确认真的停下，避免带着录音进下一词）
        if (recIsRecording(v.rec)) {
            const t = recStopTarget(v.rec);
            if (t) { try { t.click(); } catch (e) {} }
            await waitForU(() => !recIsRecording(v.rec), 3000, 100);
            if (recIsRecording(v.rec)) {
                try { t.click(); } catch (e) {}
                await waitForU(() => !recIsRecording(v.rec), 2500, 100);
            }
        }
        // 5) 等评测分数
        const t1 = Date.now();
        while (Date.now() - t1 < settings.ORAL_MAX_WAIT_SCORE_MS && !oralStop) {
            const n = readScoreNum(v.slide.querySelector('.practice-score .score-wrapper .score'));
            if (!isNaN(n)) { log(head, '得分:', n); elStatus.textContent = head + ' 得分 ' + n; return n; }
            if (v.slide.querySelector('.practice-score-done')) {
                log(head, '已上传但无分数（多为录音无声或评测服务异常）');
                break;
            }
            await new Promise(r => setTimeout(r, 250));
        }
        log(head, '未取到分数');
        return null;
    }

    async function runOralAuto() {
        if (oralRunning) { log('录音自动作答已在运行'); return; }
        ensureCtx();
        oralRunning = true; oralStop = false;
        updateOralButtons();
        let done = 0, fail = 0;
        try {
            for (let guard = 0; guard < 500 && !oralStop; guard++) {
                const v = getActiveVocab();
                if (!v || !v.rec) { elStatus.textContent = '当前不是录音题（未找到词汇跟读的录音按钮）'; break; }
                const sc = await answerOneVocab(v, done + fail + 1, v.total);
                if (sc == null) fail++; else done++;
                if (oralStop) break;
                if (v.nextBtn && !v.nextBtn.classList.contains('disabled')) {
                    v.nextBtn.click();
                    await new Promise(r => setTimeout(r, 900));
                } else break;
            }
            elStatus.textContent = '录音自动作答结束：出分 ' + done + '，未取到分 ' + fail
                + '｜PCM节点 ' + pcmFeed.nodes + '，采样率 ' + pcmFeed.rate;
            log('录音自动作答结束: 出分', done, '未取到分', fail, 'PCM节点', pcmFeed.nodes);
        } catch (e) {
            log('录音自动作答异常:', e && e.message);
        } finally {
            pcmFeed.active = false;
            oralRunning = false; oralStop = false;
            updateOralButtons();
        }
    }

    let btnOralAuto = null;
    let btnScoreAll = null;
    let scoreRunning = false, scoreStop = false;
    function updateScoreButton() {
        if (!btnScoreAll) return;
        btnScoreAll.textContent = scoreRunning ? '运行中…（点此停止）' : '随机分数自动作答（全部单词）';
        btnScoreAll.className = 'up-btn ' + (scoreRunning ? 'up-stop' : 'up-green');
    }
    function updateOralButtons() {
        if (!btnOralAuto) return;
        btnOralAuto.textContent = oralRunning ? '运行中…（点此停止）' : '录音注入（实验）';
        btnOralAuto.className = 'up-btn ' + (oralRunning ? 'up-stop' : 'up-green');
        btnOralAuto.title = '逐词：解码该词原音 → 采样级注入录音器 → 平台真实评测打分（部分机器录音器路径不同，可能不生效）';
    }

    // ===================== 一键满分：直接写入词汇成绩（主用方案） =====================
    // 原理：词汇跟读的成绩本来就是「客户端评测后写入 contents[i].score + replyUrl」，
    // 再由 persistWordRecords() 同步进答题卡。这里直接改组件 state 并复用平台的
    // persistWordRecords()，等价于平台自己完成了评测——不依赖录音器/评测服务。
    function getVocabParent() {
        const root = document.querySelector('.question-vocabulary');
        if (!root) return null;
        try {
            const key = Object.keys(root).find(k => k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0);
            let f = key ? root[key] : null;
            for (let i = 0; f && i < 40; i++) {
                const st = f.stateNode;
                if (st && st.state && Array.isArray(st.state.contents) && typeof st.persistWordRecords === 'function') return st;
                f = f.return;
            }
        } catch (e) {}
        return null;
    }
    function getVocabChild() {
        const intro = document.querySelector('.swiper-vocabulary-slide.swiper-slide-active .question-vocabulary-intro');
        if (!intro) return null;
        try {
            const key = Object.keys(intro).find(k => k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0);
            let f = key ? intro[key] : null;
            for (let i = 0; f && i < 40; i++) {
                const st = f.stateNode;
                if (st && st.state && Object.prototype.hasOwnProperty.call(st.state, 'recordScore')) return st;
                f = f.return;
            }
        } catch (e) {}
        return null;
    }
    function wordText(c) {
        return String((c && (c.name || c.word)) || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    }

    async function runScoreAll() {
        if (scoreRunning) { scoreStop = true; log('已请求停止…'); return; }
        const parent = getVocabParent();
        if (!parent) { elStatus.textContent = '未找到词汇题组件（请确认当前在 Vocabulary 页）'; return; }
        const contents = parent.state.contents || [];
        if (!contents.length) { elStatus.textContent = '没有读到单词列表'; return; }
        const min = Math.max(0, Math.min(100, parseInt(settings.SCORE_MIN, 10) || 85));
        const max = Math.max(min, Math.min(100, parseInt(settings.SCORE_MAX, 10) || 96));
        const dMin = Math.max(0, parseInt(settings.SCORE_DELAY_MIN, 10) || 0);
        const dMax = Math.max(dMin, parseInt(settings.SCORE_DELAY_MAX, 10) || 0);
        const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
        scoreRunning = true; scoreStop = false;
        updateScoreButton();
        let done = 0;
        try {
            let start = parent.state.currentIndex || 0;
            for (let i = start; i < contents.length; i++) {
                if (scoreStop) break;
                const c = contents[i];
                const sc = randInt(min, max);
                c.score = sc;
                if (!c.replyUrl) c.replyUrl = c.sound || '';
                try { parent.persistWordRecords(); } catch (e) {}
                const ch = getVocabChild();
                if (ch) { try { ch.setState({ recordScore: sc, replyUrl: c.replyUrl || '' }); } catch (e) {} }
                done++;
                elStatus.textContent = '第 ' + (i + 1) + '/' + contents.length + ' 词「' + wordText(c).slice(0, 20) + '」写入 ' + sc + ' 分…';
                log('随机分数：' + (i + 1) + '/' + contents.length + ' ' + wordText(c).slice(0, 20) + ' -> ' + sc);
                const wait = randInt(dMin, dMax);
                const t0 = Date.now();
                while (Date.now() - t0 < wait && !scoreStop) await new Promise(r => setTimeout(r, 100));
                const nextBtn = document.querySelector('.question-vocabulary .action.next');
                if (!nextBtn || nextBtn.classList.contains('disabled')) break;
                nextBtn.click();
                await new Promise(r => setTimeout(r, 260));
            }
            try { parent.persistWordRecords(); } catch (e) {}
            const ch2 = getVocabChild();
            if (ch2) { try { ch2.setState({ recordScore: contents[parent.state.currentIndex] ? contents[parent.state.currentIndex].score : 0 }); } catch (e) {} }
            elStatus.textContent = '完成：本次写入 ' + done + ' 个单词（分数 ' + min + '-' + max + '，间隔 ' + (dMin / 1000).toFixed(1) + '-' + (dMax / 1000).toFixed(1) + 's）';
            log('随机分数完成：' + done + ' 词');
        } catch (e) {
            log('随机分数异常:', e && e.message);
            elStatus.textContent = '随机分数异常：' + (e && e.message);
        } finally {
            scoreRunning = false; scoreStop = false;
            updateScoreButton();
        }
    }

    // ===================== 学习时长保活（原「学习时长助手」并入） =====================
    // 作用：让课程页保持活跃、按节奏自动翻节，使平台按真实在线时间累计「必修学习时长」；
    // 同时抓取 study/duration/active/trade/progress 相关请求，方便确认计时口径。
    const studyHits = [];
    const TIME_API_RE = /study|duration|active|trade|progress|learn|timing/i;
    let keepAliveCtx = null;
    let studySessionStart = Date.now();

    function recordStudyHit(item) {
        studyHits.push(item);
        if (studyHits.length > 300) studyHits.shift();
        if (elTimeLog) {
            elTimeLog.textContent = studyHits.slice(-60).map(h =>
                '[' + h.t + '] ' + h.method + ' ' + String(h.url).replace(location.origin, '').slice(0, 120) + (h.body ? ('  ' + h.body.slice(0, 100)) : '')
            ).join('\n');
            elTimeLog.scrollTop = elTimeLog.scrollHeight;
        }
        log('计时请求', item.method, item.url, item.body || '');
    }
    function installNetHooks() {
        // fetch
        const of = window.fetch;
        if (of && !of.__upTimeHooked) {
            window.fetch = function (input, init) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                const method = (init && init.method) || (input && input.method) || 'GET';
                let body = '';
                try { if (init && typeof init.body === 'string') body = init.body; } catch (e) {}
                const p = of.apply(this, arguments);
                if (settings.SNIFF_TIME && TIME_API_RE.test(url)) {
                    recordStudyHit({ t: new Date().toLocaleTimeString(), method, url, body });
                }
                return p;
            };
            window.fetch.__upTimeHooked = true;
        }
        // XHR
        const OX = window.XMLHttpRequest;
        if (OX && !OX.__upTimeHooked) {
            const oOpen = OX.prototype.open, oSend = OX.prototype.send;
            OX.prototype.open = function (m, u) { this.__upM = m; this.__upU = u; return oOpen.apply(this, arguments); };
            OX.prototype.send = function (b) {
                if (settings.SNIFF_TIME && this.__upU && TIME_API_RE.test(String(this.__upU))) {
                    const rec = { t: new Date().toLocaleTimeString(), method: this.__upM, url: String(this.__upU), body: typeof b === 'string' ? b : '' };
                    recordStudyHit(rec);
                    this.addEventListener('load', () => { try { rec.resp = String(this.responseText || '').slice(0, 300); } catch (e) {} });
                }
                return oSend.apply(this, arguments);
            };
            OX.__upTimeHooked = true;
        }
        log('计时请求嗅探已开启');
    }
    function ensureKeepAliveAudio() {
        if (keepAliveCtx) {
            if (keepAliveCtx.state === 'suspended') { try { keepAliveCtx.resume(); } catch (e) {} }
            return keepAliveCtx;
        }
        try {
            const AC = window.AudioContext || window.webkitAudioContext;
            keepAliveCtx = new AC();
            const osc = keepAliveCtx.createOscillator();
            const g = keepAliveCtx.createGain();
            g.gain.value = 0;
            osc.connect(g); g.connect(keepAliveCtx.destination);
            osc.start();
            log('静音音频上下文已启动（防标签页节流）');
        } catch (e) { log('音频上下文启动失败', e.message); }
        return keepAliveCtx;
    }
    function pokeAlive() {
        try {
            const fire = (type) => document.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: 5, clientY: 5 }));
            fire('mousemove'); fire('mousedown'); fire('mouseup');
            window.dispatchEvent(new Event('focus'));
            const sc = document.scrollingElement || document.documentElement;
            if (sc) {
                const y = sc.scrollTop;
                sc.scrollTop = y + 1;
                setTimeout(() => { sc.scrollTop = y; }, 120);
            }
            if (keepAliveCtx && keepAliveCtx.state === 'suspended') keepAliveCtx.resume().catch(() => {});
        } catch (e) {}
    }
    const NEXT_TEXTS = ['下一节', '下一个', '下一页', '继续学习', '下一单元', '继续', 'Next'];
    function findNextButton() {
        const list = Array.from(document.querySelectorAll('button, a, div[role="button"], span[role="button"]'));
        for (const el of list) {
            const t = (el.innerText || el.textContent || '').trim();
            if (!t || t.length > 8) continue;
            if (!NEXT_TEXTS.some(x => t === x || t.indexOf(x) === 0)) continue;
            const cls = String(el.className || '');
            if (/disabled|disable/i.test(cls)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            return { el, text: t };
        }
        return null;
    }
    async function autoNextTick() {
        if (!settings.AUTO_NEXT) return;
        const hit = findNextButton();
        if (!hit) return;
        log('自动翻节：点击「' + hit.text + '」');
        hit.el.click();
        await new Promise(r => setTimeout(r, 1500));
    }
    function fmtSession() {
        const s = Math.floor((Date.now() - studySessionStart) / 1000);
        const p = n => String(n).padStart(2, '0');
        return p(Math.floor(s / 3600)) + ':' + p(Math.floor(s % 3600 / 60)) + ':' + p(s % 60);
    }

    // ===================== 工具 =====================
    function isVisible(el) {
        if (!el) return false;
        let node = el;
        while (node && node !== document.body) {
            if (node.classList && node.classList.contains('hide')) return false;
            const st = getComputedStyle(node);
            if (st.display === 'none' || st.visibility === 'hidden') return false;
            node = node.parentElement;
        }
        return true;
    }

    function clampInt(v, lo, hi) {
        v = parseInt(v, 10);
        if (isNaN(v)) return lo;
        return Math.min(hi, Math.max(lo, v));
    }

    // 按设置的区间返回随机毫秒；上限 <=0 视为关闭（返回 0）
    function randFillDelay() {
        let mn = Number(settings.FILL_DELAY_MIN);
        let mx = Number(settings.FILL_DELAY_MAX);
        if (isNaN(mn) || mn < 0) mn = 0;
        if (isNaN(mx) || mx <= 0) return 0;
        if (mx < mn) mx = mn;
        return (mn + Math.random() * (mx - mn)) * 1000;
    }

    // ===================== 题目提取 =====================
    // 新答题页（ucontent.unipus.cn）：选词填空 Banked cloze
    // 结构：.question-abs-material-banked-cloze > .question-material-banked-cloze-reply（词库 .option）
    //       + .question-material-banked-cloze-scoop（带空的短文）
    function extractBankedCloze() {
        // 只匹配"题目根容器"，不要把 .xxx-reply / .xxx-scoop 子元素当成独立题目
        const blocks = Array.from(document.querySelectorAll(
            '.question-abs-material-banked-cloze, .question-abs-question[class*="banked-cloze"]'));
        const out = [];
        blocks.forEach((b, i) => {
            // 词库：优先用可见的 .option-placeholder（.option 是 opacity:0 的拖拽源）
            const bank = [];
            b.querySelectorAll('.question-material-banked-cloze-reply .option-placeholder, .question-material-banked-cloze-reply .option').forEach(o => {
                const t = (o.textContent || '').replace(/\s+/g, ' ').trim();
                if (t && bank.indexOf(t) < 0) bank.push(t);
            });

            // 短文：逐个 <p> 处理，把空槽（.fe-scoop）替换成 [n]（n = data-scoop-index + 1）
            const scoop = b.querySelector('.question-material-banked-cloze-scoop') || b;
            const box = scoop.querySelector('.component-htmlview') || scoop;
            let lines = [];
            const ps = Array.from(box.querySelectorAll('p'));
            if (ps.length) {
                lines = ps.map(pEl => {
                    const c = pEl.cloneNode(true);
                    c.querySelectorAll('.fe-scoop, [data-scoop-index]').forEach(scoopEl => {
                        const idx = scoopEl.getAttribute('data-scoop-index');
                        const mark = document.createElement('span');
                        mark.textContent = '[' + (idx !== null && idx !== '' ? (Number(idx) + 1) : '空') + ']';
                        if (scoopEl.parentNode) scoopEl.parentNode.replaceChild(mark, scoopEl);
                    });
                    return (c.textContent || '').replace(/\s+/g, ' ').trim();
                }).filter(Boolean);
            }
            const text = lines.length
                ? lines.join('\n')
                : (box.textContent || '').replace(/\s+/g, ' ').trim();

            // 说明（Directions）
            const dirEl = b.querySelector('.abs-direction .content, .abs-direction');
            const dirLine = dirEl ? (dirEl.textContent || '').replace(/\s+/g, ' ').trim() : '';

            if (!bank.length && !text) return;
            out.push({
                no: i + 1,
                type: 'banked-cloze',
                direction: dirLine,
                stem: text,
                bank: bank,
                opts: [],
            });
        });
        return out;
    }

    // 新答题页的"选择题/材料题"兜底（类名来自 question-pc.css）：
    //   .question-common-abs-choice / .question-common-abs-material
    //   → .ques-title（题干）+ .option-wrap > .option > .caption/.content（选项）
    function extractGenericChoice() {
        const blocks = Array.from(document.querySelectorAll(
            '.question-common-abs-choice, .question-common-abs-material'));
        const out = [];
        blocks.forEach((b) => {
            const stemEl = b.querySelector('.ques-title, .question-title, [class*="ques-title"], [class*="stem"]');
            let stem = stemEl ? (stemEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            stem = stem.replace(/^\d+\s*[.、)．]\s*/, '');
            const opts = [];
            b.querySelectorAll('.option-wrap .option, .option-wrapper .option').forEach(op => {
                const cap = op.querySelector('.caption');
                const content = op.querySelector('.content, .option-content');
                let letter = cap ? (cap.textContent || '').replace(/[^A-Za-z]/g, '').toUpperCase() : '';
                let text = (content ? content.textContent : op.textContent || '').replace(/\s+/g, ' ').trim();
                if (!letter && /^[A-Da-d]$/.test(text.slice(0, 1))) {
                    letter = text.slice(0, 1).toUpperCase();
                    text = text.slice(1).replace(/^[.、)．\s]+/, '').trim();
                }
                if (letter || text) opts.push({ letter: letter || String.fromCharCode(65 + opts.length), text: text, el: op });
            });
            if (!stem && !opts.length) return;
            const numEl = b.querySelector('.question-number');
            const noFromDom = numEl ? parseInt((numEl.textContent || '').replace(/\D/g, ''), 10) : 0;
            out.push({ no: noFromDom || (out.length + 1), stem: stem || '（无题干）', opts: opts });
        });
        return out;
    }

    // 图片匹配题（question-sequence）：.sortable-list-question-no（题号+图片）与
    // .sequence-reply-view-item-text（A. 标题）在 .sortable-list-wrapper 里交替排列
    function extractSequence() {
        const blocks = Array.from(document.querySelectorAll('.question-sequence'));
        const out = [];
        blocks.forEach((b, i) => {
            const dirEl = b.querySelector('.abs-direction .content') || b.querySelector('.abs-direction');
            const dir = dirEl ? (dirEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            const wrap = b.querySelector('[class*="sortable-list-wrapper"]') || b;
            const images = [], titles = [];
            let curNo = '', curImg = '';
            Array.from(wrap.children).forEach(ch => {
                const cls = (ch.className && ch.className.toString ? ch.className.toString() : '');
                if (/sortable-list-question-no/.test(cls)) {
                    curNo = (ch.textContent || '').replace(/\s+/g, ' ').trim().replace(/[^\d]/g, '');
                    const img = ch.querySelector('img');
                    curImg = img ? (img.getAttribute('src') || img.src || '') : '';
                } else if (/sequence-reply-view-item-text/.test(cls)) {
                    const txt = (ch.textContent || '').replace(/\s+/g, ' ').trim();
                    if (curImg) images.push({ no: curNo, src: curImg });
                    if (txt) titles.push(txt);
                    curNo = ''; curImg = '';
                }
            });
            if (!images.length && !titles.length) return;
            out.push({ no: i + 1, type: 'sequence', direction: dir, images: images, titles: titles, opts: [] });
        });
        return out;
    }

    // 词汇跟读题（question-vocabulary）：53 个单词，每个 slide 含单词 + 原声音频 + 释义
    function extractVocabulary() {
        const slides = Array.from(document.querySelectorAll('.swiper-vocabulary-slide'));
        const out = [];
        slides.forEach((sl, i) => {
            const wEl = sl.querySelector('.vocWord') || sl.querySelector('.question-vocabulary-base');
            const word = wEl ? (wEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            const a = sl.querySelector('audio');
            let src = a ? (a.getAttribute('src') || a.src || '') : '';
            src = src.replace(/&amp;/g, '&');
            const introEl = sl.querySelector('.question-vocabulary-intro');
            const intro = introEl ? (introEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            if (word || src) out.push({ i: i + 1, word: word, src: src, intro: intro });
        });
        // 兜底：只露出一个 slide 时，至少把当前词抓出来
        if (!out.length) {
            const wEl = document.querySelector('.vocWord');
            const a = document.querySelector('.question-vocabulary audio');
            if (wEl || a) {
                out.push({
                    i: 1,
                    word: wEl ? (wEl.textContent || '').trim() : '',
                    src: a ? (a.getAttribute('src') || '').replace(/&amp;/g, '&') : '',
                    intro: ''
                });
            }
        }
        return out;
    }

    function formatVocabulary(list) {
        const lines = ['【词汇跟读】共 ' + list.length + ' 个单词'];
        list.forEach(it => {
            lines.push(it.i + '. ' + it.word + (it.src ? '   [音频] ' + it.src : ''));
            if (it.intro) lines.push('     ' + it.intro);
        });
        return lines.join('\n');
    }

    // 依次播放全部单词原声（听音跟读用）
    let playingAll = false;
    async function playAllVocabulary() {
        if (playingAll) { playingAll = false; return; }
        const list = extractVocabulary().filter(x => x.src);
        if (!list.length) { elStatus.textContent = '没找到单词音频'; return; }
        playingAll = true;
        elStatus.textContent = '开始依次播放 ' + list.length + ' 个单词（再点一次停止）';
        for (const it of list) {
            if (!playingAll) break;
            elStatus.textContent = '播放 ' + it.i + '/' + list.length + '：' + it.word;
            await new Promise(res => {
                try {
                    const a = new Audio(it.src);
                    a.onended = res;
                    a.onerror = res;
                    a.play().catch(res);
                    setTimeout(res, 8000);   // 兜底，避免卡住
                } catch (e) { res(); }
            });
            await new Promise(r => setTimeout(r, 500));
        }
        playingAll = false;
        elStatus.textContent = '单词播放结束';
    }

    function extractQuestions() {
        // 新版 U校园：一个 .question-basic 是"整页容器"，里面可能有 10 道题共用；
        // 真正的"每题单元"是 .question-common-abs-reply（含自己的 .ques-title 和 .option-wrap）。
        // 旧版/单题页面则是 .question-basic 本身就是一题，作为回退。
        // 最高优先：词汇跟读题（question-vocabulary，53 词逐个评测）
        const voc = extractVocabulary();
        if (voc.length) return voc.map(v => ({
            no: v.i, type: 'vocab', stem: v.word, word: v.word, src: v.src,
            intro: v.intro, opts: []
        }));

        // 优先：新答题页的选词填空（结构完全不同，没有 A/B/C 选项）
        const bc = extractBankedCloze();
        if (bc.length) return bc;

        // 其次：图片匹配题（question-sequence）
        const seq = extractSequence();
        if (seq.length) return seq;

        let units = Array.from(document.querySelectorAll('.question-common-abs-reply'))
            .filter(u => u.querySelector('.ques-title') || u.querySelector('.option-wrap'));
        if (!units.length) units = Array.from(document.querySelectorAll('.question-basic'));

        const clean = t => (t || '').replace(/\s+/g, ' ').trim();
        const list = [];
        let audioAttached = false;   // 音频/说明只在第一道小题附一次，避免重复
        units.forEach(u => {
            // 题干：优先 <p>，否则整个 .ques-title；去掉开头的题号（"1." "1、"）
            const stemEl = u.querySelector('.ques-title p') || u.querySelector('.ques-title');
            let stem = clean(stemEl && (stemEl.innerText || stemEl.textContent));
            stem = stem.replace(/^\d+\s*[.、)．]\s*/, '');
            // 题干为空（听力题：题目内容在音频里）→ 标注题型，并附上音频地址与 Directions
            if (!stem) {
                const hasMedia = u.querySelector('.ques-title img, .ques-title audio, .ques-title video');
                const root = u.closest('.question-basic, .question-abs-question, .question-wrap') || u;
                if (!audioAttached) {
                    const dirEl = root.querySelector('.abs-direction .content, .abs-direction');
                    const dir = dirEl ? clean(dirEl.textContent) : '';
                    let src = '';
                    const aEl = root.querySelector('audio') || root.querySelector('.question-audio audio');
                    if (aEl) src = aEl.currentSrc || aEl.getAttribute('src') || aEl.src || '';
                    if (!src) {
                        const ms = collectMediaUrls();
                        if (ms.length) src = ms[0];
                    }
                    const parts = ['（听力题：题目内容为音频）'];
                    if (dir) parts.push('[说明] ' + dir);
                    if (src) {
                        const nm = guessMediaName(src, 0, 'mp3');
                        parts.push('[音频] ' + nm);
                        parts.push('[音频地址] ' + src);
                    }
                    stem = parts.join(' ');
                    audioAttached = true;
                } else {
                    stem = hasMedia ? '（图片题干）' : '（听力题·接上题音频）';
                }
            }

            const opts = [];
            u.querySelectorAll('.option-wrap .option').forEach(op => {
                const cap = op.querySelector('.caption');
                const content = op.querySelector('.content');
                let text = clean(content && (content.innerText || content.textContent));
                if (!text && content && content.querySelector('img')) text = '（图片选项）';
                opts.push({
                    letter: (cap ? clean(cap.innerText || cap.textContent) : '').toUpperCase().replace(/[^A-Z]/g, ''),
                    text: text,
                    el: op,
                });
            });

            if (!stem && !opts.length) return;   // 空壳跳过
            // 题号：优先页面上的 .question-number，其次顺序号
            const numEl = u.querySelector('.question-number');
            const noFromDom = numEl ? parseInt(clean(numEl.innerText || numEl.textContent).replace(/\D/g, ''), 10) : 0;
            list.push({ no: noFromDom || (list.length + 1), stem: stem || '（无题干）', opts });
        });
        if (!list.length) {
            const gc = extractGenericChoice();   // 新答题页：选择题/材料题
            if (gc.length) return gc;
        }
        return list;
    }

    function formatQuestions(list) {
        const lines = [];
        list.forEach(q => {
            if (q.type === 'vocab') {
                lines.push(q.no + '. ' + q.word + (q.src ? '   [音频] ' + q.src : ''));
                if (q.intro) lines.push('     ' + q.intro);
            } else if (q.type === 'sequence') {
                lines.push(q.no + '. 【图片匹配题】' + (q.direction || ''));
                (q.images || []).forEach(im => {
                    lines.push('   图片 ' + (im.no || '?') + '：' + im.src);
                });
                if (q.titles && q.titles.length) {
                    lines.push('   标题选项：' + q.titles.join(' / '));
                }
            } else if (q.type === 'banked-cloze') {
                lines.push(q.no + '. 【选词填空】' + (q.direction || ''));
                if (q.bank.length) lines.push('   词库：' + q.bank.join(' / '));
                lines.push('   短文：');
                (q.stem || '').split('\n').forEach(x => { if (x) lines.push('     ' + x); });
            } else {
                lines.push(q.no + '. ' + q.stem);
                q.opts.forEach(o => lines.push('   ' + o.letter + '. ' + o.text));
            }
            lines.push('');
        });
        return lines.join('\n').trim();
    }

    // 识别失败时，输出页面结构诊断（方便定位新题型的选择器）
    function diagnosePage(title) {
        const out = [];
        out.push(title || '页面结构诊断（请把这段发给小布）');
        out.push('URL: ' + location.href);
        const sel = '[class*="question"],[class*="ques"],[class*="stem"],[class*="option"],[class*="answer"],[class*="choice"]';
        let cands = [];
        try { cands = Array.from(document.querySelectorAll(sel)); } catch (e) {}
        out.push('候选元素数: ' + cands.length + '（iframe 数: ' + document.querySelectorAll('iframe').length + '）');
        const seen = new Set();
        let n = 0;
        for (const el of cands) {
            if (n >= 30) break;
            const cls = (el.className && el.className.toString ? el.className.toString() : '').trim();
            if (!cls || seen.has(cls)) continue;
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (!txt) continue;
            seen.add(cls);
            out.push('  <' + el.tagName.toLowerCase() + ' class="' + cls.slice(0, 70) + '"> ' + txt.slice(0, 70));
            n++;
        }
        if (!n) out.push('  （没有候选元素：可能是 iframe 内页面，或题目还没加载）');

        // 追加：题目区域 HTML 片段（去脚本/样式/base64 图片，截断 240KB），便于精确定位新题型结构
        out.push('');
        out.push('--- 页面 HTML 片段（已去 script/style/内联图片，截断 240KB）---');
        try {
            const roots = ['#app', '#root', '.app', 'main', 'body'];
            let root = null;
            for (const sel of roots) { root = document.querySelector(sel); if (root) break; }
            let html = root ? root.outerHTML : '';
            html = html
                .replace(/<script[\s\S]*?<\/script>/gi, '')
                .replace(/<style[\s\S]*?<\/style>/gi, '')
                .replace(/data:image\/[^"')]+/g, 'data:img')
                .replace(/\s{2,}/g, ' ');
            out.push(html.slice(0, 240000));
        } catch (e) {
            out.push('（导出 HTML 失败：' + e.message + '）');
        }
        return out.join('\n');
    }

    // 把诊断内容下载为 txt（该页面会加密剪贴板内容，复制会变成 unipus-content:...，走文件更稳）
    function downloadDiag() {
        try {
            const text = diagnosePage('页面结构诊断（导出按钮生成；请把这段发给小布）');
            const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
            const a = document.createElement('a');
            const d = new Date();
            const p2 = n => String(n).padStart(2, '0');
            a.download = 'unipus-diag-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate())
                + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + '.txt';
            a.href = URL.createObjectURL(blob);
            document.body.appendChild(a);
            a.click();
            setTimeout(() => { try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) {} }, 3000);
            return text;
        } catch (e) {
            return '';
        }
    }

    // ===================== 下一题（按课程结构顺序跳转）=====================
    // 答题页 hash 形如：#/course-v2:xxx+yyy+zzz/courseware/<unit>/<section>/<node>/<group>
    function parseCourseHash() {
        const h = decodeURIComponent(location.hash || '');
        const m = h.match(/^#\/(.+?)\/courseware\/([^\/]+)\/([^\/]+)\/([^\/]+)\/([^\/]+)/);
        if (!m) return null;
        return { courseId: m[1], unit: m[2], section: m[3], node: m[4], group: m[5] };
    }

    async function fetchCourseTree(courseId) {
        const path = 'course/api/course/' + courseId + '/default';
        const candidates = [
            path,
            'https://ucontentapi.unipus.cn/' + path,
            'https://uai.unipus.cn/' + path,
            'https://ucontent.unipus.cn/' + path,
        ];
        for (const u of candidates) {
            try {
                const r = await fetch(u, { credentials: 'include' });
                if (!r.ok) continue;
                const txt = await r.text();
                if (!txt) continue;
                const j = JSON.parse(txt);
                if (j && (j.course || j.code === 0)) {
                    const course = j.course ? JSON.parse(j.course) : j;
                    if (course && course.units) return course;
                }
            } catch (e) {}
        }
        return null;
    }

    // 按"深度优先 + 目录显示顺序"展平出所有 node（含所属 unit/section 和首个 group）
    function flattenNodes(course) {
        const out = [];
        const walk = (nodes, unit, section) => {
            (nodes || []).forEach(n => {
                const role = n.role || '';
                if (role === 'unit') { walk(n.children, n.id, ''); return; }
                if (role === 'section') { walk(n.children, unit, n.id); return; }
                if (role === 'node') {
                    const kids = n.children || [];
                    const g = kids.find(c => c.role === 'group') || kids[0];
                    out.push({
                        node: n.id, name: n.name || '',
                        unit: unit, section: section,
                        group: g ? g.id : ''
                    });
                }
                walk(n.children, unit, section);
            });
        };
        walk(course.units || [], '', '');
        return out;
    }

    let nextPending = false;
    async function gotoNextNode() {
        if (nextPending) return;
        const cur = parseCourseHash();
        if (!cur) {
            elStatus.textContent = '当前不在答题页（URL 里没有课程路由），请先进入一个题目';
            return;
        }
        nextPending = true;
        elStatus.textContent = '正在获取课程目录…';
        try {
            const course = await fetchCourseTree(cur.courseId);
            if (!course) {
                elStatus.textContent = '获取课程目录失败（接口不可达），请手动回目录选择';
                return;
            }
            const list = flattenNodes(course);
            const idx = list.findIndex(x => x.node === cur.node);
            if (idx < 0) {
                elStatus.textContent = '在课程目录里没找到当前题目（' + cur.node + '）';
                return;
            }
            const next = list[idx + 1];
            if (!next) {
                elStatus.textContent = '已经是最后一个题目了';
                return;
            }
            const hash = '#/' + cur.courseId + '/courseware/' + next.unit + '/' +
                next.section + '/' + next.node + '/' + next.group;
            elStatus.textContent = '跳到下一个：' + (next.name || next.node) + '…';
            log('下一题 →', next.name, next.node);
            location.hash = hash;
        } catch (e) {
            elStatus.textContent = '跳转失败：' + e.message;
        } finally {
            nextPending = false;
        }
    }

    // ===== 必修清单缓存：目录页扫描 → 存到 localStorage，答题页据此精确跳"下一个必修" =====
    const REQ_MAP_KEY = 'unipus_required_map';

    function getRidForIndex() {
        const m = location.pathname.match(/resource-detail\/(\d+)/);
        return m ? m[1] : '';
    }
    function getRidForAnswer() {
        const m = location.search.match(/[?&]courseResourceId=(\d+)/);
        return m ? m[1] : '';
    }

    // 扫描目录页的所有任务项（名称 / 是否必修 / 是否已完成）
    function scanIndexItems() {
        const items = [];
        document.querySelectorAll('[class*="courses-unit_taskItemContainer"]').forEach((el, i) => {
            const nameEl = el.querySelector('[class*="taskTypeName"]');
            const name = nameEl ? (nameEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            if (!name) return;
            const reqEl = el.querySelector('[class*="taskRequireIcon"]');
            const required = !!reqEl && /必修/.test(reqEl.textContent || '');
            const stateEl = el.querySelector('[class*="nodePassStateContainer"]');
            const bg = stateEl ? (stateEl.getAttribute('style') || '') : '';
            const tipEl = el.querySelector('[class*="nodePassStateTip"]');
            const tip = tipEl ? (tipEl.textContent || '').trim() : '';
            const done = /已完成|已通过/.test(tip) || /225,\s*250,\s*240/.test(bg);
            const isCurrent = !!el.querySelector('[class*="nextStudy"]');   // "继续学习"标记 = 上次位置
            items.push({ i: i, name: name, required: required, done: done, isCurrent: isCurrent });
        });
        return items;
    }

    function cacheRequiredMap(silent) {
        const rid = getRidForIndex() || getRidForAnswer();
        if (!rid) return false;
        const items = scanIndexItems();
        if (!items.length) return false;
        try {
            const map = JSON.parse(localStorage.getItem(REQ_MAP_KEY) || '{}');
            map[rid] = { items: items, at: Date.now() };
            localStorage.setItem(REQ_MAP_KEY, JSON.stringify(map));
            if (!silent && elStatus) {
                elStatus.textContent = '已缓存必修清单：共 ' + items.length + ' 项，其中必修 ' +
                    items.filter(x => x.required).length + ' 项';
            }
            log('已缓存必修清单', rid, items.length, '项');
            return true;
        } catch (e) { return false; }
    }

    // ===== 跨域传递：uai.unipus.cn（目录）与 ucontent.unipus.cn（答题）是不同源，localStorage 不互通，
    // 所以必修清单 / URL 模板都通过跳转链接的 query 参数传递 =====
    function b64e(str) {
        try { return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
        catch (e) { return ''; }
    }
    function b64d(str) {
        try {
            let x = String(str).replace(/-/g, '+').replace(/_/g, '/');
            while (x.length % 4) x += '=';
            return decodeURIComponent(escape(atob(x)));
        } catch (e) { return ''; }
    }
    // 必修清单 → 紧凑串（name|done 每行一条）
    function encodeReqMap(items) {
        const txt = (items || []).filter(x => x.required)
            .map(x => x.name + '|' + (x.done ? 1 : 0)).join('\n');
        return b64e(txt);
    }
    function decodeReqMap(payload) {
        const txt = b64d(payload);
        if (!txt) return [];
        return txt.split('\n').filter(Boolean).map(line => {
            const idx = line.lastIndexOf('|');
            const name = idx >= 0 ? line.slice(0, idx) : line;
            const done = idx >= 0 ? line.slice(idx + 1) === '1' : false;
            return { name: name, required: true, done: done };
        });
    }

    // 答题页 URL 模板（目录页直接进答题页需要 cid/theme/aitutorialId 等参数，自己拼不出来）
    const PAGE_TPL_KEY = 'unipus_page_tpl';
    function savePageTemplate() {
        try {
            const cur = parseCourseHash();
            if (!cur) return;
            localStorage.setItem(PAGE_TPL_KEY, JSON.stringify({
                base: location.origin + location.pathname + location.search,
                courseId: cur.courseId,
                at: Date.now()
            }));
        } catch (e) {}
    }
    // 答题页：从 URL 里取必修清单（目录页带过来的），存进本域 localStorage
    function loadReqMapFromUrl() {
        const m = location.search.match(/[?&]reqmap=([^&]+)/);
        if (!m) return false;
        const items = decodeReqMap(decodeURIComponent(m[1]));
        if (!items.length) return false;
        const rid = getRidForAnswer() || getRidForIndex();
        if (!rid) return false;
        try {
            const map = JSON.parse(localStorage.getItem(REQ_MAP_KEY) || '{}');
            map[rid] = { items: items, at: Date.now() };
            localStorage.setItem(REQ_MAP_KEY, JSON.stringify(map));
            log('已从 URL 接收必修清单', items.length, '项');
            return true;
        } catch (e) { return false; }
    }

    // 目录页：从 URL 里取答题页模板（答题页「返回课程目录」带过来的）
    function loadTplFromUrl() {
        const m = location.search.match(/[?&]tpl=([^&]+)/);
        if (!m) return false;
        const txt = b64d(decodeURIComponent(m[1]));
        if (!txt) return false;
        try {
            const tpl = JSON.parse(txt);
            if (tpl && tpl.base) {
                localStorage.setItem(PAGE_TPL_KEY, JSON.stringify(tpl));
                log('已从 URL 接收答题页模板');
                return true;
            }
        } catch (e) {}
        return false;
    }

    function readPageTemplate() {
        try { return JSON.parse(localStorage.getItem(PAGE_TPL_KEY) || 'null'); } catch (e) { return null; }
    }

    // 目录页：直接进入「下一个必修且未完成」的题目（不需要先进答题页）
    async function enterNextRequired() {
        if (nextPending) return;
        const items = scanIndexItems();
        if (!items.length) {
            elStatus.textContent = '没扫描到课程目录（请确认已展开 Unit 列表）';
            return;
        }
        // 目标：从"继续学习"那项之后找第一个必修未完成；没有当前项则找第一个必修未完成
        const curIdx = items.findIndex(x => x.isCurrent);
        const tail = items.slice(curIdx >= 0 ? curIdx + 1 : 0);
        const cand = tail.find(x => x.required && !x.done) || items.find(x => x.required && !x.done);
        if (!cand) {
            elStatus.textContent = '没有未完成的必修了 🎉';
            return;
        }
        const tpl = readPageTemplate();
        if (!tpl || !tpl.base || !tpl.courseId) {
            elStatus.textContent = '缺少答题页参数：请先在答题页点「返回课程目录」进来一次（会自动带上参数）';
            return;
        }
        nextPending = true;
        elStatus.textContent = '正在定位「' + cand.name + '」…';
        try {
            const course = await fetchCourseTree(tpl.courseId);
            if (!course) {
                elStatus.textContent = '获取课程结构失败，请刷新目录页重试';
                return;
            }
            const tree = flattenNodes(course);
            let ti = 0, target = null;
            items.forEach(it => {
                for (let j = ti; j < tree.length; j++) {
                    if (tree[j].name === it.name) {
                        if (it === cand) target = tree[j];
                        ti = j + 1;
                        return;
                    }
                }
            });
            if (!target) {
                elStatus.textContent = '在课程结构里没找到「' + cand.name + '」，可手动点该任务';
                return;
            }
            const hash = '#/' + tpl.courseId + '/courseware/' + target.unit + '/' +
                target.section + '/' + target.node + '/' + target.group;
            // 跨域：把必修清单塞进 URL，答题页读取后存进自己的 localStorage
            const payload = encodeReqMap(items);
            const glue = (tpl.base.indexOf('?') >= 0 ? '&' : '?') + 'reqmap=' + encodeURIComponent(payload);
            elStatus.textContent = '进入必修：' + cand.name + '…';
            log('进入必修 →', cand.name, target.node, '清单', payload.length, '字符');
            location.href = tpl.base + glue + hash;
        } catch (e) {
            elStatus.textContent = '跳转失败：' + e.message;
        } finally {
            nextPending = false;
        }
    }

    // 答题页：按"必修 + 未完成"精确跳到下一题
    async function gotoNextRequired() {
        if (nextPending) return;
        const rid = getRidForAnswer() || getRidForIndex();
        let rec = null;
        try {
            const map = JSON.parse(localStorage.getItem(REQ_MAP_KEY) || '{}');
            rec = rid ? map[rid] : (Object.keys(map).length === 1 ? map[Object.keys(map)[0]] : null);
        } catch (e) {}
        if (!rec || !rec.items || !rec.items.length) {
            elStatus.textContent = '还没有必修清单：请在课程目录页点「进入必修题目」进来（会自动带上清单）';
            return;
        }
        const cur = parseCourseHash();
        if (!cur) {
            elStatus.textContent = '当前不在答题页（URL 里没有课程路由），请先进入一个题目';
            return;
        }
        nextPending = true;
        elStatus.textContent = '正在计算下一个必修…';
        try {
            const course = await fetchCourseTree(cur.courseId);
            if (!course) {
                elStatus.textContent = '获取课程结构失败，可改用「下一题 ▶」按顺序跳';
                return;
            }
            // 目录清单（名称+必修+完成）与结构树（名称+node）按顺序贪心配对
            const tree = flattenNodes(course);
            let ti = 0;
            const merged = [];
            rec.items.forEach(it => {
                for (let j = ti; j < tree.length; j++) {
                    if (tree[j].name === it.name) {
                        merged.push({ t: tree[j], required: it.required, done: it.done });
                        ti = j + 1;
                        return;
                    }
                }
            });
            const idx = merged.findIndex(x => x.t.node === cur.node);
            if (idx < 0) {
                elStatus.textContent = '当前题目不在缓存的清单里（可能是非必修节点），可改用「下一题 ▶」';
                return;
            }
            const next = merged.slice(idx + 1).find(x => x.required && !x.done);
            if (!next) {
                elStatus.textContent = '后面已经没有未完成的必修了 🎉';
                return;
            }
            const t = next.t;
            const hash = '#/' + cur.courseId + '/courseware/' + t.unit + '/' + t.section + '/' + t.node + '/' + t.group;
            elStatus.textContent = '下一个必修：' + (t.name || t.node) + '…';
            log('下一个必修 →', t.name, t.node);
            location.hash = hash;
        } catch (e) {
            elStatus.textContent = '跳转失败：' + e.message;
        } finally {
            nextPending = false;
        }
    }

    // 回课程目录页（uai 资源详情）
    function gotoCourseIndex() {
        const cur = parseCourseHash();
        const rm = location.search.match(/[?&]courseResourceId=(\d+)/);
        const courseResourceId = rm ? rm[1] : '';
        if (courseResourceId) {
            // 跨域：把答题页 URL 模板带给目录页（它读不到本域 localStorage）
            const base = location.origin + location.pathname +
                location.search.replace(/[?&]reqmap=[^&]*/g, '');
            const payload = b64e(JSON.stringify({ base: base, courseId: cur ? cur.courseId : '', at: Date.now() }));
            location.href = 'https://uai.unipus.cn/app/cmgt/resource-detail/' + courseResourceId +
                '?tpl=' + encodeURIComponent(payload) +
                (cur ? ('#' + cur.node + '&' + cur.unit) : '');
        } else {
            elStatus.textContent = '取不到 courseResourceId，请手动打开课程目录';
        }
    }

    // ===================== 听力音频提取 =====================
    // 音频 URL 不在课程结构接口里，而是播放器渲染后挂在 <audio>/<video> 的 src 上，
    // 因此直接从 DOM（含同源 iframe）收集，再逐个下载。
    function collectMediaUrls() {
        const urls = [];
        const push = (u) => {
            if (!u) return;
            u = String(u).trim();
            if (!/^https?:|^\/\//.test(u)) return;
            if (urls.indexOf(u) < 0) urls.push(u);
        };
        const scan = (root) => {
            root.querySelectorAll('audio, video').forEach(el => {
                push(el.currentSrc || el.getAttribute('src') || '');
                el.querySelectorAll('source').forEach(sc => push(sc.getAttribute('src') || sc.src || ''));
            });
            root.querySelectorAll('a[href]').forEach(a => {
                if (/\.(mp3|m4a|wav|aac|ogg)(\?|$)/i.test(a.href)) push(a.href);
            });
        };
        try { scan(document); } catch (e) {}
        document.querySelectorAll('iframe').forEach(f => {
            try { if (f.contentDocument) scan(f.contentDocument); } catch (e) {}   // 同源才可读
        });

        // 兜底：从 Performance 资源记录里找音频请求（即使 DOM 上还没有 audio 元素，
        // 只要该题加载过音频/播放过，浏览器就留下了请求记录）
        try {
            performance.getEntriesByType('resource').forEach(e => {
                const n = e.name || '';
                if (/\.(mp3|m4a|wav|aac|ogg)(\?|$)/i.test(n)) push(n);
            });
        } catch (e) {}

        return urls;
    }

    function guessMediaName(u, idx, ext) {
        try {
            const frag = (String(u).split('#')[1] || '');
            if (frag) {
                const q = new URLSearchParams(frag);
                const nm = q.get('name');
                if (nm) {
                    let name = decodeURIComponent(nm).replace(/[\\/:*?"<>|]/g, '_').trim();
                    if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += '.' + ext;
                    return name;
                }
            }
        } catch (e) {}
        return 'unipus-audio-' + (idx + 1) + '.' + ext;
    }

    async function downloadMedia(urls) {
        let ok = 0, fail = [];
        for (let i = 0; i < urls.length; i++) {
            const u = urls[i];
            const ext = (u.match(/\.(mp3|m4a|wav|aac|ogg)(\?|$)/i) || [, 'mp3'])[1].toLowerCase();
            try {
                const resp = await fetch(u, { credentials: 'include' });
                if (!resp.ok) throw new Error('HTTP ' + resp.status);
                const blob = await resp.blob();
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = guessMediaName(u, i, ext);
                document.body.appendChild(a);
                a.click();
                setTimeout(() => { try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) {} }, 3000);
                ok++;
                await new Promise(r => setTimeout(r, 400));   // 间隔，避免一次性触发太多下载
            } catch (e) {
                fail.push(u);
            }
        }
        return { ok: ok, fail: fail };
    }

    // ===================== 答案解析 =====================
    // 支持格式：1B 2B 3A ／ 1.B 2.A ／ 1、B 2、A ／ 1-B ...
    function parseAnswers(text) {
        const pairs = [];
        const re = /(\d+)\s*[.\-:、,，]?\s*([A-Za-z])/g;
        let m;
        while ((m = re.exec(text)) !== null) {
            pairs.push({ num: parseInt(m[1], 10), letter: m[2].toUpperCase() });
        }
        return pairs;
    }

    // 模拟真人点击：滚动到可视区 → 元素内随机取点 → 完整指针事件序列（更真实的鼠标行为）
    function fireClick(el) {
        try {
            if (el.scrollIntoView) {
                try { el.scrollIntoView({ block: 'center', behavior: 'auto' }); }
                catch (e) { el.scrollIntoView(); }
            }
            const r = el.getBoundingClientRect();
            const x = Math.round(r.left + r.width * (0.3 + Math.random() * 0.4));
            const y = Math.round(r.top + r.height * (0.3 + Math.random() * 0.4));
            const base = {
                bubbles: true, cancelable: true, view: window,
                clientX: x, clientY: y, screenX: x, screenY: y,
            };
            const seq = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
            seq.forEach(type => {
                let ev;
                if (type.indexOf('pointer') === 0 && typeof window.PointerEvent === 'function') {
                    ev = new PointerEvent(type, Object.assign({
                        pointerId: 1, pointerType: 'mouse', isPrimary: true,
                    }, base));
                } else {
                    ev = new MouseEvent(type, base);
                }
                el.dispatchEvent(ev);
            });
        } catch (e) {
            try { el.click(); } catch (e2) {}
        }
    }

    // ===================== 随机节奏填写状态机 =====================
    let fillQueue = [];      // 待填写队列 [{num, letter, el}]
    let fillTimer = null;    // 延迟定时器
    let fillDone = 0;        // 已完成数
    let fillTotal = 0;       // 总题数
    let fillMiss = [];       // 未匹配的答案项

    function isFilling() {
        return fillTimer !== null || fillQueue.length > 0;
    }

    function stopFilling(msg) {
        if (fillTimer) { clearTimeout(fillTimer); fillTimer = null; }
        if (submitTimer) { clearTimeout(submitTimer); submitTimer = null; }   // 取消尚未执行的自动提交
        fillQueue = [];
        updateFillButton();
        if (msg && elResult) elResult.textContent = msg;
    }

    function stepFill() {
        fillTimer = null;
        if (!fillQueue.length) {
            let msg = '填写完成：共 ' + fillDone + ' 题';
            if (fillMiss.length) msg += '；未匹配：' + fillMiss.join('、');
            stopFilling(msg);
            updateFillButton();
            if (settings.AUTO_SUBMIT && !fillMiss.length) {
                scheduleAutoSubmit();
            } else if (settings.AUTO_SUBMIT && fillMiss.length) {
                if (elResult) elResult.textContent = msg + '；存在未匹配答案，已跳过自动提交';
            } else if (elResult) {
                elResult.textContent = msg + '（请核对页面后手动提交）';
            }
            return;
        }
        const job = fillQueue.shift();
        fireClick(job.el);
        fillDone++;
        if (elResult) {
            elResult.textContent = '正在按真人节奏填写… 已完成 ' + fillDone + '/' + fillTotal +
                ' 题（第 ' + job.num + ' 题 → ' + job.letter + '）';
        }
        // 下一题：随机延迟
        const delay = randFillDelay();
        fillTimer = setTimeout(stepFill, delay);
    }

    // ===================== 自动提交 =====================
    let submitTimer = null;
    const SUBMIT_TEXTS = /^(提交|交卷|提交试卷|确认提交|提交答案)$/;
    const CONFIRM_TEXTS = /^(确定|确认|提交|是的|好|继续|确定提交)$/;

    function pickBtn(re, excludes) {
        const list = Array.from(document.querySelectorAll('button, a[role="button"], div[role="button"], .unipus-test-btn, .ant-btn'));
        for (const b of list) {
            if (excludes && excludes.indexOf(b) >= 0) continue;
            const t = (b.innerText || b.textContent || '').replace(/\s+/g, '');
            if (!t || !re.test(t)) continue;
            if (!isVisible(b)) continue;
            return b;
        }
        return null;
    }

    function autoSubmit() {
        submitTimer = null;
        const btn = pickBtn(SUBMIT_TEXTS, null);
        if (!btn) {
            if (elResult) elResult.textContent += '；未找到「提交」按钮，请手动提交';
            return;
        }
        fireClick(btn);
        if (elResult) elResult.textContent = '已点击「提交」，正在等待确认弹窗…';
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            const ok = pickBtn(CONFIRM_TEXTS, [btn]);
            if (ok) {
                clearInterval(timer);
                fireClick(ok);
                if (elResult) elResult.textContent = '已自动提交并确认（如页面提示成功即完成）';
                log('已自动提交并确认');
            } else if (tries >= 10) {
                clearInterval(timer);
                if (elResult) elResult.textContent = '已点击「提交」（未检测到确认弹窗，请核对页面）';
                log('已点击提交，未检测到确认弹窗');
            }
        }, 800);
    }

    function scheduleAutoSubmit() {
        const wait = 3000 + Math.round(Math.random() * 4000);   // 3~7 秒
        if (elResult) elResult.textContent = '全部填写完成；' + Math.round(wait / 1000) + ' 秒后自动提交…';
        log('计划自动提交，等待 ' + Math.round(wait / 1000) + ' 秒');
        submitTimer = setTimeout(autoSubmit, wait);
    }

    function startFilling(text) {
        const pairs = parseAnswers(text);
        if (!pairs.length) {
            if (elResult) elResult.textContent = '未解析到答案，请按「题号+选项字母」格式输入，如：1B 2A 3C';
            return;
        }
        const list = extractQuestions();
        const jobs = [];
        fillMiss = [];
        pairs.forEach(p => {
            const q = list[p.num - 1];
            if (!q) { fillMiss.push(p.num + p.letter); return; }
            const opt = q.opts.find(o => o.letter === p.letter);
            if (opt) jobs.push({ num: p.num, letter: p.letter, el: opt.el });
            else fillMiss.push(p.num + p.letter);
        });
        if (!jobs.length) {
            if (elResult) elResult.textContent = '没有可填写的题目（检查题号与选项字母是否匹配）';
            return;
        }
        jobs.sort((a, b) => a.num - b.num);   // 按题号顺序（真人习惯）
        fillQueue = jobs;
        fillTotal = jobs.length;
        fillDone = 0;
        updateFillButton();
        log('开始填写', fillTotal, '题，间隔', settings.FILL_DELAY_MIN, '~', settings.FILL_DELAY_MAX, '秒');
        stepFill();   // 第一题立即开始，后续按随机延迟
    }

    // ===================== 右下角面板 =====================
    let elPanel = null, elPill = null, elStatus = null, elPreview = null, elAnswer = null, elResult = null, elFillBtn = null;
    let elTimeLog = null, elTimeStat = null;
    let panelVisible = false;

    function injectStyle() {
        if (document.getElementById('unipus-helper-style')) return;
        const css = `
#up-pill, #up-panel, #up-panel * {
    box-sizing: border-box;
    font-family: "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
}
#up-pill {
    position: fixed; left: 10px; bottom: 10px; z-index: 2147483647;
    display: flex; align-items: center; gap: 7px;
    background: rgba(22,24,26,0.92); color: #e8eaed;
    font-size: 12px; padding: 8px 13px; border-radius: 999px;
    border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 4px 16px rgba(0,0,0,0.4);
    cursor: grab; user-select: none;
}
#up-pill:active { cursor: grabbing; }
#up-pill:hover { background: rgba(42,46,50,0.95); }
#up-pill .up-dot { width: 7px; height: 7px; border-radius: 50%; background: #4f8ef7; flex: 0 0 auto; }
#up-pill.filling .up-dot { background: #f0b429; }
#up-panel {
    position: fixed; left: 10px; bottom: 10px; z-index: 2147483647;
    width: 320px;
    max-height: calc(100vh - 24px);
    overflow-y: auto; overscroll-behavior: contain;
    background: rgba(22,24,26,0.96); color: #e8eaed; font-size: 12px;
    border-radius: 12px; border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 8px 28px rgba(0,0,0,0.5);
    padding: 10px 12px 11px;
}
#up-panel .up-tabs { display: flex; gap: 4px; margin: 8px 0 7px; }
#up-panel .up-tab {
    flex: 1; padding: 5px 0; font-size: 11.5px; border-radius: 7px;
    border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.05);
    color: #c9d1d9; cursor: pointer; font-family: inherit;
}
#up-panel .up-tab:hover { background: rgba(255,255,255,0.1); }
#up-panel .up-tab.active {
    background: rgba(79,142,247,0.22); border-color: rgba(79,142,247,0.6);
    color: #cfe0ff; font-weight: 600;
}
#up-panel .up-pane { display: none; }
#up-panel .up-pane.active { display: block; }
#up-panel .up-time-log {
    margin: 6px 0 2px; padding: 6px 8px; height: 92px; overflow: auto;
    background: rgba(0,0,0,0.35); border: 1px solid rgba(255,255,255,0.12);
    border-radius: 7px; font: 10.5px/1.45 Consolas, monospace; color: #9da7b3; white-space: pre-wrap;
}
#up-panel::-webkit-scrollbar { width: 6px; }
#up-panel::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.18); border-radius: 3px; }
#up-panel .up-nav-row { display: flex; gap: 6px; }
#up-panel .up-nav-row .up-btn { margin-top: 6px; flex: 1; }
#up-panel .up-more { display: none; }
#up-panel .up-head { display: flex; justify-content: space-between; align-items: center; }
#up-panel .up-title { font-weight: 600; font-size: 12.5px; color: #f1f3f4; }
#up-panel .up-min { cursor: pointer; color: #9aa0a6; padding: 0 5px; font-weight: 700; line-height: 1; }
#up-panel .up-min:hover { color: #ffffff; }
#up-panel .up-status {
    margin: 7px 0 8px; padding: 5px 8px; border-radius: 6px;
    background: rgba(255,255,255,0.07); color: #cfd3d6;
    font-size: 11px; line-height: 1.5; min-height: 17px;
}
#up-panel button.up-btn {
    width: 100%; padding: 7px 0; margin-top: 4px;
    background: rgba(79,142,247,0.16); color: #9cc0ff;
    border: 1px solid rgba(79,142,247,0.42); border-radius: 8px;
    cursor: pointer; font-size: 12px; font-family: inherit;
}
#up-panel button.up-btn:hover { background: rgba(79,142,247,0.3); color: #c3d8ff; }
#up-panel button.up-btn.up-green {
    background: rgba(46,204,113,0.16); color: #7ee2a8;
    border-color: rgba(46,204,113,0.4);
}
#up-panel button.up-btn.up-green:hover { background: rgba(46,204,113,0.3); color: #a5f0c4; }
#up-panel button.up-btn.up-stop {
    background: rgba(224,82,82,0.16); color: #f0a0a0;
    border-color: rgba(224,82,82,0.45);
}
#up-panel button.up-btn.up-stop:hover { background: rgba(224,82,82,0.3); color: #ffc0c0; }
#up-panel textarea {
    width: 100%; margin-top: 6px; resize: vertical;
    background: rgba(255,255,255,0.08); color: #e8eaed;
    border: 1px solid rgba(255,255,255,0.2); border-radius: 7px;
    padding: 6px 8px; font-size: 11px; line-height: 1.5; outline: none;
    font-family: "Consolas", "Microsoft YaHei", monospace;
}
#up-panel textarea:focus { border-color: rgba(79,142,247,0.6); }
#up-panel .up-preview { height: 70px; overflow-y: auto; }
#up-panel .up-answer { height: 52px; }
#up-panel .up-row { display: flex; justify-content: space-between; align-items: center; padding: 4px 0 0; color: #d6d9dc; }
#up-panel .up-range { display: flex; align-items: center; gap: 3px; color: #cfd3d6; font-size: 11px; }
#up-panel .up-num {
    width: 36px; text-align: center;
    background: rgba(255,255,255,0.1); color: #e8eaed;
    border: 1px solid rgba(255,255,255,0.22); border-radius: 6px;
    padding: 2px 2px; font-size: 11px; outline: none;
    -moz-appearance: textfield; appearance: textfield;
}
#up-panel .up-num::-webkit-outer-spin-button,
#up-panel .up-num::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
#up-panel .up-num:focus { border-color: rgba(79,142,247,0.65); }
#up-panel .up-switch { position: relative; display: inline-block; width: 34px; height: 18px; flex: 0 0 auto; cursor: pointer; }
#up-panel .up-switch input { position: absolute; opacity: 0; width: 0; height: 0; }
#up-panel .up-track { position: absolute; inset: 0; border-radius: 999px; background: rgba(255,255,255,0.2); transition: background 0.15s; }
#up-panel .up-track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; transition: left 0.15s; }
#up-panel .up-switch input:checked + .up-track { background: #2ecc71; }
#up-panel .up-switch input:checked + .up-track::after { left: 18px; }
#up-panel .up-result { margin-top: 6px; font-size: 11px; color: #cfd3d6; min-height: 15px; word-break: break-all; }
#up-panel .up-foot { margin-top: 6px; font-size: 10.5px; color: #8a8f98; text-align: center; }
        `;
        const style = document.createElement('style');
        style.id = 'unipus-helper-style';
        style.textContent = css;
        document.head.appendChild(style);
    }

    function setPanelOpen(open) {
        panelVisible = open;
        if (elPanel) elPanel.style.display = open ? 'block' : 'none';
        if (elPill) elPill.style.display = open ? 'none' : 'flex';
    }

    // ===== 悬浮球/面板拖拽 + 位置记忆 =====
    function restorePos(el, key) {
        const pos = settings[key];
        if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
            const left = Math.max(0, Math.min(window.innerWidth - 60, pos.left));
            const top = Math.max(0, Math.min(window.innerHeight - 40, pos.top));
            el.style.left = left + 'px';
            el.style.top = top + 'px';
            el.style.right = 'auto';
            el.style.bottom = 'auto';
        }
    }
    function makeDraggable(el, handle, key, onClick) {
        let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false, moved = false;
        handle.addEventListener('mousedown', (e) => {
            if (e.target && e.target.classList && e.target.classList.contains('up-min')) return;
            dragging = true; moved = false;
            sx = e.clientX; sy = e.clientY;
            const r = el.getBoundingClientRect();
            ox = r.left; oy = r.top;
            el.style.left = ox + 'px'; el.style.top = oy + 'px';
            el.style.right = 'auto'; el.style.bottom = 'auto';
            e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            const dx = e.clientX - sx, dy = e.clientY - sy;
            if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
            const nx = Math.max(0, Math.min(window.innerWidth - 40, ox + dx));
            const ny = Math.max(0, Math.min(window.innerHeight - 30, oy + dy));
            el.style.left = nx + 'px'; el.style.top = ny + 'px';
        });
        window.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            const r = el.getBoundingClientRect();
            settings[key] = { left: Math.round(r.left), top: Math.round(r.top) };
            saveSettings();
            if (!moved && typeof onClick === 'function') onClick();
        });
    }

    // ===== 轻量 toast（复制成功等即时反馈，不受面板是否收起影响）=====
    let toastTimer = null;
    function toast(msg, ms) {
        try {
            let el = document.getElementById('up-toast');
            if (!el) {
                el = document.createElement('div');
                el.id = 'up-toast';
                el.style.cssText = [
                    'position:fixed', 'left:50%', 'top:16%', 'transform:translate(-50%,-10px)',
                    'z-index:2147483647', 'background:rgba(26,28,32,0.96)', 'color:#e8eaed',
                    'font-size:13px', 'padding:10px 18px', 'border-radius:999px',
                    'border:1px solid rgba(46,204,113,0.55)', 'box-shadow:0 10px 28px rgba(0,0,0,0.5)',
                    'font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif',
                    'opacity:0', 'transition:opacity .16s ease, transform .16s ease',
                    'pointer-events:none', 'white-space:nowrap', 'letter-spacing:0.5px'
                ].join(';');
                document.body.appendChild(el);
            }
            el.textContent = msg;
            requestAnimationFrame(() => {
                el.style.opacity = '1';
                el.style.transform = 'translate(-50%,0)';
            });
            if (toastTimer) clearTimeout(toastTimer);
            toastTimer = setTimeout(() => {
                el.style.opacity = '0';
                el.style.transform = 'translate(-50%,-10px)';
            }, ms || 1800);
        } catch (e) {}
    }

    // ===== 必修判定 + 自动复制 ====
    // 页面进题时会弹「本单元学习时间 / 是否必修：必修」的系统提示，直接读它最准
    const reqVerdict = {};   // nodeId -> true/false，避免弹窗被点掉后判断失效
    function currentNodeName() {
        const els = Array.from(document.querySelectorAll('.pc-break-crumb-text, .pc-break-crumb-link'));
        const names = els.map(e => (e.textContent || '').trim()).filter(Boolean);
        return names.length ? names[names.length - 1] : '';
    }
    function detectRequired() {
        const cur = parseCourseHash();
        const key = cur ? cur.node : '';
        if (key && key in reqVerdict) return reqVerdict[key];
        // ① 系统提示弹窗（最准）
        const el = document.querySelector('[class*="system-info-cloud"]');
        if (el) {
            const txt = (el.textContent || '').replace(/\s+/g, ' ');
            if (/是否必修\s*[：:]\s*必修/.test(txt)) { if (key) reqVerdict[key] = true; return true; }
            if (/是否必修\s*[：:]\s*(选修|非必修)/.test(txt)) { if (key) reqVerdict[key] = false; return false; }
        }
        // ② 目录页缓存清单（按面包屑最后一级=当前节点名匹配）
        try {
            const rid = getRidForAnswer();
            const map = JSON.parse(localStorage.getItem(REQ_MAP_KEY) || '{}');
            const rec = rid ? map[rid] : null;
            const nm = currentNodeName();
            if (rec && rec.items && nm) {
                const hit = rec.items.filter(x => x.name === nm)[0];
                if (hit) { if (key) reqVerdict[key] = hit.required; return hit.required; }
            }
        } catch (e) {}
        return null;   // 未知
    }

    let lastAutoCopyKey = '';
    async function autoCopyIfRequired() {
        try {
        if (!settings.AUTO_COPY_REQ) return;
        const cur = parseCourseHash();
        const key = cur ? cur.node : location.href;
        if (key === lastAutoCopyKey) return;
        const required = detectRequired();
        if (required !== true) return;
        const list = extractQuestions();
        if (!list.length) return;              // 题目还没渲染，下次再试
        const text = formatQuestions(list);
        if (!text) return;
        try {
            await navigator.clipboard.writeText(text);
            lastAutoCopyKey = key;
            if (elStatus) elStatus.textContent = '必修题：题目已自动复制到剪贴板（' + list.length + ' 题）';
            toast('复制成功！');
            log('自动复制必修题目', list.length, '题');
        } catch (e) {
            lastAutoCopyKey = key;
            if (elPreview) elPreview.value = text;
            if (elStatus) elStatus.textContent = '自动复制失败（剪贴板权限），题目已填入预览框';
        }
        } catch (e) { log('自动复制异常', e && e.message); }
    }

    function refreshStatus() {
        if (!elStatus || isFilling()) return;
        const n = extractQuestions().length;
        elStatus.textContent = n
            ? '检测到 ' + n + ' 道题'
            : '暂未检测到题目（打开测试答题页后自动识别）';
    }

    function updateFillButton() {
        if (!elFillBtn) return;
        if (isFilling()) {
            elFillBtn.textContent = '停止填写（已完成 ' + fillDone + '/' + fillTotal + '）';
            elFillBtn.className = 'up-btn up-stop';
        } else {
            elFillBtn.textContent = '填入答案（随机节奏，模仿真人）';
            elFillBtn.className = 'up-btn up-green';
        }
        if (elPill) elPill.classList.toggle('filling', isFilling());
    }

    // 延迟区间输入组
    function makeDelayInputs() {
        const wrap = document.createElement('span');
        wrap.className = 'up-range';

        const inpMin = document.createElement('input');
        const inpMax = document.createElement('input');
        [inpMin, inpMax].forEach(i => {
            i.type = 'number';
            i.min = '0';
            i.max = '600';
            i.step = '1';
            i.className = 'up-num';
        });
        inpMin.value = settings.FILL_DELAY_MIN;
        inpMax.value = settings.FILL_DELAY_MAX;
        inpMin.title = '每题间隔下限（秒）';
        inpMax.title = '每题间隔上限（秒）；0~0 表示立即全部填入';

        const sep = document.createElement('span');
        sep.textContent = '~';
        const unit = document.createElement('span');
        unit.textContent = '秒/题';

        inpMin.addEventListener('change', () => {
            const v = clampInt(inpMin.value, 0, 600);
            settings.FILL_DELAY_MIN = v;
            inpMin.value = v;
            if (v > (Number(settings.FILL_DELAY_MAX) || 0)) {
                settings.FILL_DELAY_MAX = v;
                inpMax.value = v;
            }
            saveSettings();
        });
        inpMax.addEventListener('change', () => {
            const v = clampInt(inpMax.value, 0, 600);
            settings.FILL_DELAY_MAX = v;
            inpMax.value = v;
            if (v < (Number(settings.FILL_DELAY_MIN) || 0)) {
                settings.FILL_DELAY_MIN = v;
                inpMin.value = v;
            }
            saveSettings();
        });

        wrap.appendChild(inpMin);
        wrap.appendChild(sep);
        wrap.appendChild(inpMax);
        wrap.appendChild(unit);
        return wrap;
    }

    function buildUI() {
        injectStyle();

        // 折叠胶囊（可拖动，位置记忆；默认左下角，避免挡住右下角平台按钮）
        elPill = document.createElement('div');
        elPill.id = 'up-pill';
        const dot = document.createElement('span');
        dot.className = 'up-dot';
        const pillText = document.createElement('span');
        pillText.textContent = '助手';
        elPill.appendChild(dot);
        elPill.appendChild(pillText);
        elPill.title = '点击打开助手（可拖动到任意位置）';
        document.body.appendChild(elPill);
        restorePos(elPill, 'PILL_POS');
        makeDraggable(elPill, elPill, 'PILL_POS', () => setPanelOpen(true));

        // 展开面板
        elPanel = document.createElement('div');
        elPanel.id = 'up-panel';

        // ===== 标签页：答题 / 口语 / 学习时长 / 工具 =====
        const TAB_DEFS = [
            ['answer', '答题'],
            ['oral', '口语'],
            ['study', '学习时长'],
            ['tools', '工具']
        ];
        const panes = {};
        const tabBar = document.createElement('div');
        tabBar.className = 'up-tabs';
        TAB_DEFS.forEach(([key, label], idx) => {
            const tab = document.createElement('button');
            tab.className = 'up-tab' + (idx === 0 ? ' active' : '');
            tab.setAttribute('data-tab', key);
            tab.textContent = label;
            tab.addEventListener('click', () => switchTab(key));
            tabBar.appendChild(tab);
            const pane = document.createElement('div');
            pane.className = 'up-pane' + (idx === 0 ? ' active' : '');
            pane.setAttribute('data-pane', key);
            pane.style.display = idx === 0 ? 'block' : 'none';
            panes[key] = pane;
        });
        function switchTab(key) {
            Array.from(tabBar.children).forEach(b => b.classList.toggle('active', b.getAttribute('data-tab') === key));
            Object.keys(panes).forEach(k => { panes[k].style.display = (k === key) ? 'block' : 'none'; });
        }
        window.__upSwitchTab = switchTab;

        const head = document.createElement('div');
        head.className = 'up-head';
        const title = document.createElement('span');
        title.className = 'up-title';
        title.textContent = 'U校园答题助手';
        const min = document.createElement('span');
        min.className = 'up-min';
        min.textContent = '—';
        min.title = '收起面板（点页面其他区域也会收起）';
        min.addEventListener('click', () => setPanelOpen(false));
        head.appendChild(title);
        head.appendChild(min);

        elStatus = document.createElement('div');
        elStatus.className = 'up-status';
        elStatus.textContent = '初始化中…';

        // 提取按钮
        const btnExtract = document.createElement('button');
        btnExtract.className = 'up-btn';
        btnExtract.textContent = '提取题目并复制';
        btnExtract.addEventListener('click', () => {
            const list = extractQuestions();
            if (!list.length) {
                const diag = diagnosePage('未识别到题目，以下是页面结构诊断（请把这段发给小布）');
                elPreview.value = diag;
                downloadDiag();   // 同时下载一份文件，双保险
                // 关键：writeText 不触发页面的 copy 监听，粘贴出来是明文（手动 Ctrl+C 会被加密成 unipus-content:）
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(diag).then(
                        () => { elStatus.textContent = '未识别到题目：诊断已【明文】复制到剪贴板（直接粘给小布即可），同时已下载 txt'; },
                        () => { elStatus.textContent = '未识别到题目：诊断已下载 unipus-diag-*.txt，发给我即可'; }
                    );
                } else {
                    elStatus.textContent = '未识别到题目：诊断已下载 unipus-diag-*.txt，发给我即可';
                }
                return;
            }
            const text = formatQuestions(list);
            elPreview.value = text;
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(
                    () => { elStatus.textContent = '已提取 ' + list.length + ' 道题，并复制到剪贴板（可直接发给 AI 求解）'; toast('复制成功！'); },
                    () => { elStatus.textContent = '已提取 ' + list.length + ' 道题（复制失败，请手动从下方文本框复制）'; }
                );
            } else {
                elStatus.textContent = '已提取 ' + list.length + ' 道题（请手动从下方文本框复制）';
            }
        });

        // 题目预览
        elPreview = document.createElement('textarea');
        elPreview.className = 'up-preview';
        elPreview.readOnly = true;
        elPreview.placeholder = '点击上方按钮后，题目文本会显示在这里（可手动复制）';

        // 答案输入
        elAnswer = document.createElement('textarea');
        elAnswer.className = 'up-answer';
        elAnswer.placeholder = '粘贴答案，如：1B 2B 3A 4A 5C 6C 7A 8B 9C 10B';

        // 填写延迟配置
        const delayRow = document.createElement('div');
        delayRow.className = 'up-row';
        const delayLabel = document.createElement('span');
        delayLabel.textContent = '填写间隔';
        delayLabel.title = '每题之间的随机等待时间，模仿真人答题节奏；0~0 表示立即全部填入';
        delayRow.appendChild(delayLabel);
        delayRow.appendChild(makeDelayInputs());

        // 自动提交开关
        const submitRow = document.createElement('div');
        submitRow.className = 'up-row';
        const submitLabel = document.createElement('span');
        submitLabel.textContent = '自动提交';
        submitLabel.title = '全部题目填完后，随机等待 3~7 秒自动点「提交」，并尝试点掉确认弹窗；存在未匹配答案时不会自动提交';
        const submitSwitch = document.createElement('label');
        submitSwitch.className = 'up-switch';
        const submitCb = document.createElement('input');
        submitCb.type = 'checkbox';
        submitCb.checked = !!settings.AUTO_SUBMIT;
        submitCb.addEventListener('change', () => {
            settings.AUTO_SUBMIT = submitCb.checked;
            saveSettings();
        });
        const submitTrack = document.createElement('span');
        submitTrack.className = 'up-track';
        submitSwitch.appendChild(submitCb);
        submitSwitch.appendChild(submitTrack);
        submitRow.appendChild(submitLabel);
        submitRow.appendChild(submitSwitch);

        // 填入按钮
        elFillBtn = document.createElement('button');
        elFillBtn.className = 'up-btn up-green';
        elFillBtn.textContent = '填入答案（随机节奏，模仿真人）';
        elFillBtn.addEventListener('click', () => {
            if (isFilling()) {
                stopFilling('已停止填写（已完成 ' + fillDone + '/' + fillTotal + ' 题，已选的保留）');
                return;
            }
            startFilling(elAnswer.value || '');
        });

        elResult = document.createElement('div');
        elResult.className = 'up-result';

        const foot = document.createElement('div');
        foot.className = 'up-foot';
        foot.textContent = '提取 → 发给 AI 求解 → 粘贴答案 → 随机节奏填写';

        elPanel.appendChild(head);
        elPanel.appendChild(elStatus);
        elPanel.appendChild(tabBar);
        panes.answer.appendChild(btnExtract);

        // 词汇跟读：随机分数自动作答（主）
        const mkNum = (val, min, max, w, title, onChange) => {
            const inp = document.createElement('input');
            inp.type = 'number'; inp.min = String(min); inp.max = String(max);
            inp.value = String(val); inp.title = title;
            inp.style.cssText = 'width:' + w + 'px;flex:0 0 ' + w + 'px;margin-top:4px;background:rgba(255,255,255,.08);color:#e8eaed;border:1px solid rgba(255,255,255,.2);border-radius:7px;padding:3px 5px;font-size:12px;';
            inp.addEventListener('change', () => {
                let v = parseInt(inp.value, 10);
                if (isNaN(v)) v = val;
                v = Math.max(min, Math.min(max, v));
                inp.value = String(v);
                onChange(v);
                saveSettings();
            });
            return inp;
        };
        const scoreRow = document.createElement('div');
        scoreRow.className = 'up-row';
        scoreRow.style.cssText = 'display:flex;align-items:center;gap:4px;font-size:11px;color:#c9d1d9;';
        const l1 = document.createElement('span'); l1.textContent = '分数';
        const inpMin = mkNum(settings.SCORE_MIN, 0, 100, 44, '随机分数下限', v => { settings.SCORE_MIN = v; if (v > settings.SCORE_MAX) { settings.SCORE_MAX = v; inpMax.value = String(v); } });
        const dash = document.createElement('span'); dash.textContent = '-';
        const inpMax = mkNum(settings.SCORE_MAX, 0, 100, 44, '随机分数上限', v => { settings.SCORE_MAX = v; if (v < settings.SCORE_MIN) { settings.SCORE_MIN = v; inpMin.value = String(v); } });
        scoreRow.appendChild(l1); scoreRow.appendChild(inpMin); scoreRow.appendChild(dash); scoreRow.appendChild(inpMax);
        panes.oral.appendChild(scoreRow);

        const delayRow2 = document.createElement('div');
        delayRow2.className = 'up-row';
        delayRow2.style.cssText = 'display:flex;align-items:center;gap:4px;font-size:11px;color:#c9d1d9;';
        const l2 = document.createElement('span'); l2.textContent = '间隔(秒)';
        const inpDMin = mkNum(Math.round(settings.SCORE_DELAY_MIN / 100) / 10, 0, 600, 44, '词间随机延迟下限（秒）', v => { settings.SCORE_DELAY_MIN = Math.round(v * 1000); if (v > settings.SCORE_DELAY_MAX / 1000) { settings.SCORE_DELAY_MAX = Math.round(v * 1000); inpDMax.value = String(v); } });
        const dash2 = document.createElement('span'); dash2.textContent = '-';
        const inpDMax = mkNum(Math.round(settings.SCORE_DELAY_MAX / 100) / 10, 0, 600, 44, '词间随机延迟上限（秒）', v => { settings.SCORE_DELAY_MAX = Math.round(v * 1000); if (v < settings.SCORE_DELAY_MIN / 1000) { settings.SCORE_DELAY_MIN = Math.round(v * 1000); inpDMin.value = String(v); } });
        delayRow2.appendChild(l2); delayRow2.appendChild(inpDMin); delayRow2.appendChild(dash2); delayRow2.appendChild(inpDMax);
        panes.oral.appendChild(delayRow2);

        btnScoreAll = document.createElement('button');
        updateScoreButton();
        btnScoreAll.title = '按分数区间随机给每个单词打分，词间随机等待，模拟真人节奏';
        btnScoreAll.addEventListener('click', () => { runScoreAll(); });
        panes.oral.appendChild(btnScoreAll);

        // 录音题（词汇跟读等）：语音注入自动作答（实验）
        const oralRow = document.createElement('div');
        oralRow.className = 'up-nav-row';
        btnOralAuto = document.createElement('button');
        updateOralButtons();
        btnOralAuto.addEventListener('click', () => {
            if (oralRunning) { oralStop = true; log('已请求停止录音自动作答…'); }
            else { runOralAuto(); }
        });
        const btnOralHelp = document.createElement('button');
        btnOralHelp.className = 'up-btn';
        btnOralHelp.textContent = '录音题诊断';
        btnOralHelp.title = '检查当前词的原音地址、PCM 注入钩子是否就绪';
        btnOralHelp.addEventListener('click', () => {
            const v = getActiveVocab();
            const parts = [];
            parts.push(v ? ('当前词「' + (v.word || '?') + '」') : '当前页面不是词汇跟读题');
            if (v) {
                parts.push('原音' + (v.sound ? '已找到' : '未找到'));
                if (v.total) parts.push('共 ' + v.total + ' 词');
            }
            parts.push('PCM节点 ' + pcmFeed.nodes + '/包装 ' + pcmFeed.wraps + '/回调 ' + pcmFeed.calls);
            parts.push('采样率 ' + pcmFeed.rate + 'Hz');
            const p = getVocabParent();
            if (p) parts.push('词汇组件已识别(' + (p.state.contents || []).length + '词)');
            elStatus.textContent = parts.join('｜');
            log('诊断:', parts.join(' | '));
        });
        oralRow.appendChild(btnOralAuto);
        oralRow.appendChild(btnOralHelp);
        panes.oral.appendChild(oralRow);

        // ===== 学习时长（原「学习时长助手」并入）=====
        const timeSec = document.createElement('div');
        timeSec.className = 'up-sec';
        timeSec.textContent = '学习时长';
        panes.study.appendChild(timeSec);

        const timeStatRow = document.createElement('div');
        timeStatRow.className = 'up-row';
        const timeLabel = document.createElement('span');
        timeLabel.textContent = '本次会话';
        timeLabel.title = '只统计本页面打开后经过的时间；平台按自己的在线时长累计';
        elTimeStat = document.createElement('span');
        elTimeStat.style.cssText = 'font-family:Consolas,monospace;color:#9cc0ff;';
        elTimeStat.textContent = '00:00:00';
        timeStatRow.appendChild(timeLabel);
        timeStatRow.appendChild(elTimeStat);
        panes.study.appendChild(timeStatRow);

        const kaRow = document.createElement('div');
        kaRow.className = 'up-row';
        const kaLabel = document.createElement('span');
        kaLabel.textContent = '保活（防挂起）';
        kaLabel.title = '定时合成鼠标/滚动事件并保持静音音频上下文，避免浏览器节流导致时长不累计';
        const kaSwitch = document.createElement('label');
        kaSwitch.className = 'up-switch';
        const kaCb = document.createElement('input');
        kaCb.type = 'checkbox';
        kaCb.checked = !!settings.KEEPALIVE;
        kaCb.addEventListener('change', () => {
            settings.KEEPALIVE = kaCb.checked;
            saveSettings();
            if (kaCb.checked) { ensureKeepAliveAudio(); pokeAlive(); }
        });
        const kaTrack = document.createElement('span'); kaTrack.className = 'up-track';
        kaSwitch.appendChild(kaCb); kaSwitch.appendChild(kaTrack);
        kaRow.appendChild(kaLabel); kaRow.appendChild(kaSwitch);
        panes.study.appendChild(kaRow);

        const nextRow = document.createElement('div');
        nextRow.className = 'up-row';
        const nextLabel = document.createElement('span');
        nextLabel.textContent = '自动翻节';
        nextLabel.title = '定时点击页面上的「下一节/下一个/下一页/继续学习」';
        const nextSwitch = document.createElement('label');
        nextSwitch.className = 'up-switch';
        const nextCb = document.createElement('input');
        nextCb.type = 'checkbox';
        nextCb.checked = !!settings.AUTO_NEXT;
        nextCb.addEventListener('change', () => { settings.AUTO_NEXT = nextCb.checked; saveSettings(); });
        const nextTrack = document.createElement('span'); nextTrack.className = 'up-track';
        nextSwitch.appendChild(nextCb); nextSwitch.appendChild(nextTrack);
        nextRow.appendChild(nextLabel); nextRow.appendChild(nextSwitch);
        panes.study.appendChild(nextRow);

        const nextIntRow = document.createElement('div');
        nextIntRow.className = 'up-row';
        const nextIntLabel = document.createElement('span');
        nextIntLabel.textContent = '翻节间隔(秒)';
        const nextIntInput = document.createElement('input');
        nextIntInput.type = 'number';
        nextIntInput.value = String(settings.NEXT_INTERVAL);
        nextIntInput.style.cssText = 'width:64px;background:rgba(255,255,255,.08);color:#e8eaed;border:1px solid rgba(255,255,255,.2);border-radius:6px;padding:3px 6px;font-size:12px;';
        nextIntInput.addEventListener('change', () => {
            let v = parseInt(nextIntInput.value, 10);
            if (isNaN(v) || v < 10) v = 90;
            settings.NEXT_INTERVAL = v;
            nextIntInput.value = String(v);
            saveSettings();
        });
        nextIntRow.appendChild(nextIntLabel); nextIntRow.appendChild(nextIntInput);
        panes.study.appendChild(nextIntRow);

        const timeBtnRow = document.createElement('div');
        timeBtnRow.className = 'up-nav-row';
        const btnPoke = document.createElement('button');
        btnPoke.className = 'up-btn';
        btnPoke.textContent = '立即保活 / 解锁音频';
        btnPoke.addEventListener('click', () => { ensureKeepAliveAudio(); pokeAlive(); elStatus.textContent = '已保活一次'; });
        const btnCopyHits = document.createElement('button');
        btnCopyHits.className = 'up-btn';
        btnCopyHits.textContent = '复制计时请求';
        btnCopyHits.title = '把抓到的 study/duration/active/trade/progress 请求复制出来，用于确认计时口径';
        btnCopyHits.addEventListener('click', () => {
            const txt = studyHits.map(h => [h.t, h.method, h.url, h.body || '', h.resp || ''].join('\t')).join('\n');
            if (!txt) { elStatus.textContent = '还没抓到计时相关请求'; return; }
            navigator.clipboard.writeText(txt).then(
                () => { elStatus.textContent = '已复制 ' + studyHits.length + ' 条计时请求'; },
                () => { elStatus.textContent = '复制失败（可用下方日志手动看）'; }
            );
        });
        timeBtnRow.appendChild(btnPoke);
        timeBtnRow.appendChild(btnCopyHits);
        panes.study.appendChild(timeBtnRow);

        elTimeLog = document.createElement('pre');
        elTimeLog.className = 'up-time-log';
        elTimeLog.textContent = '（等待计时相关请求…）';
        panes.study.appendChild(elTimeLog);

        const btnDiag = document.createElement('button');
        btnDiag.className = 'up-btn';
        btnDiag.textContent = '导出页面诊断（.txt）';
        btnDiag.title = '把页面结构导出成文件。该答题页会加密剪贴板内容，复制文本会变成 unipus-content:...，所以推荐用文件';
        btnDiag.addEventListener('click', () => {
            const t = downloadDiag();
            elStatus.textContent = t ? '诊断已下载（unipus-diag-*.txt），发给小布即可' : '诊断生成失败';
        });

        const btnAudio = document.createElement('button');
        btnAudio.className = 'up-btn';
        btnAudio.textContent = '提取并下载听力音频';
        btnAudio.title = '从页面播放器（含同源 iframe）读取音频地址并下载；跨域失败时会逐个打开链接，右键保存';
        btnAudio.addEventListener('click', async () => {
            const urls = collectMediaUrls();
            if (!urls.length) {
                elStatus.textContent = '未找到音频：请在听力题页面停留几秒（或点一下播放），让音频请求发出来后再点';
                return;
            }
            elPreview.value = urls.join('\n');
            elStatus.textContent = '找到 ' + urls.length + ' 个音频，开始下载…';
            const r = await downloadMedia(urls);
            elStatus.textContent = '下载完成 ' + r.ok + ' 个'
                + (r.fail.length ? ('，跨域失败 ' + r.fail.length + ' 个（已尝试新标签打开，可右键保存）') : '');
            r.fail.forEach(u => { try { window.open(u, '_blank'); } catch (e) {} });
        });

        const btnNext = document.createElement('button');
        btnNext.className = 'up-btn up-green';
        btnNext.textContent = '下一题 ▶（按课程目录顺序）';
        btnNext.title = '按课程结构顺序跳到下一题，不用回目录再找；已是最后一题会提示';
        btnNext.addEventListener('click', gotoNextNode);

        const onIndexPage = /resource-detail/i.test(location.pathname);
        const btnReq = document.createElement('button');
        btnReq.className = 'up-btn up-green';
        btnReq.textContent = onIndexPage ? '进入必修题目 ★' : '下一题（必修）★';
        btnReq.title = onIndexPage
            ? '在课程目录里直接进入下一个"必修且未完成"的题目，不用先进答题页'
            : '严格跳到下一个"必修且未完成"的题目；需要先在课程目录页缓存一次必修清单';
        btnReq.addEventListener('click', onIndexPage ? enterNextRequired : gotoNextRequired);

        const btnCache = document.createElement('button');
        btnCache.className = 'up-btn';
        btnCache.textContent = '缓存必修清单（目录页用）';
        btnCache.title = '在课程目录页（资源详情）点一下，把必修项和完成状态记下来，供答题页跳转使用';
        btnCache.addEventListener('click', () => { if (!cacheRequiredMap(false)) elStatus.textContent = '当前页面没有课程目录（请在目录页点）'; });

        const btnIndex = document.createElement('button');
        btnIndex.className = 'up-btn';
        btnIndex.textContent = '返回课程目录';
        btnIndex.title = '回到资源详情页的教程目录，可重新选择必修任务';
        btnIndex.addEventListener('click', gotoCourseIndex);
        // —— 按钮分组：高频在外，其余收进「更多工具」，避免面板过高 ——
        const moreBox = document.createElement('div');
        moreBox.className = 'up-tools-list';
        moreBox.style.display = 'block';
        const btnVocab = document.createElement('button');
        btnVocab.className = 'up-btn';
        btnVocab.textContent = '提取单词+原声（跟读题）';
        btnVocab.title = '把词汇跟读题的全部单词、释义、原声音频地址导出到预览框';
        btnVocab.addEventListener('click', () => {
            const list = extractVocabulary();
            if (!list.length) { elStatus.textContent = '当前不是词汇跟读题（没找到单词列表）'; return; }
            elPreview.value = formatVocabulary(list);
            elStatus.textContent = '已提取 ' + list.length + ' 个单词（见预览框，可手动复制）';
        });

        const btnPlayVocab = document.createElement('button');
        btnPlayVocab.className = 'up-btn';
        btnPlayVocab.textContent = '依次播放全部单词原声';
        btnPlayVocab.title = '按顺序播放每个单词的标准发音，方便跟读；再点一次停止';
        btnPlayVocab.addEventListener('click', playAllVocabulary);

        [btnVocab, btnPlayVocab, btnDiag, btnAudio, btnNext, btnCache, btnIndex].forEach(b => moreBox.appendChild(b));

        const navRow = document.createElement('div');
        navRow.className = 'up-nav-row';
        navRow.appendChild(btnReq);
        panes.answer.appendChild(navRow);
        panes.tools.appendChild(moreBox);

        panes.answer.appendChild(elPreview);
        panes.answer.appendChild(elAnswer);
        // 自动复制（必修题）
        const copyRow = document.createElement('div');
        copyRow.className = 'up-row';
        const copyLabel = document.createElement('span');
        copyLabel.textContent = '自动复制必修题目';
        copyLabel.title = '进到必修题时，自动提取题目并复制到剪贴板（默认关）';
        const copySwitch = document.createElement('label');
        copySwitch.className = 'up-switch';
        const copyCb = document.createElement('input');
        copyCb.type = 'checkbox';
        copyCb.checked = !!settings.AUTO_COPY_REQ;
        copyCb.addEventListener('change', () => {
            settings.AUTO_COPY_REQ = copyCb.checked;
            saveSettings();
            lastAutoCopyKey = '';   // 重新开启时允许对当前题再复制一次
            if (copyCb.checked) autoCopyIfRequired();
        });
        const copyTrack = document.createElement('span');
        copyTrack.className = 'up-track';
        copySwitch.appendChild(copyCb);
        copySwitch.appendChild(copyTrack);
        copyRow.appendChild(copyLabel);
        copyRow.appendChild(copySwitch);

        panes.answer.appendChild(delayRow);
        panes.answer.appendChild(submitRow);
        panes.answer.appendChild(copyRow);
        panes.answer.appendChild(elFillBtn);
        panes.answer.appendChild(elResult);
        ['answer','oral','study','tools'].forEach(function(k){ elPanel.appendChild(panes[k]); });
        elPanel.appendChild(foot);
        document.body.appendChild(elPanel);
        restorePos(elPanel, 'PANEL_POS');
        makeDraggable(elPanel, head, 'PANEL_POS');

        // 点击页面其他区域自动收起
        document.addEventListener('click', (e) => {
            if (!panelVisible) return;
            if (elPanel && elPanel.contains(e.target)) return;
            if (elPill && elPill.contains(e.target)) return;
            setPanelOpen(false);
        }, true);

        setPanelOpen(false);   // 默认收起（只留胶囊），避免每次跳转/刷新都挡住页面
        updateFillButton();

        refreshStatus();
        setInterval(() => { refreshStatus(); autoCopyIfRequired(); }, 2000);
        // 学习时长：会话计时 + 保活 + 自动翻节
        if (elTimeStat) elTimeStat.textContent = fmtSession();
        setInterval(() => { if (elTimeStat) elTimeStat.textContent = fmtSession(); }, 1000);
        setInterval(() => { if (settings.KEEPALIVE) pokeAlive(); }, Math.max(10, Number(settings.KEEPALIVE_INTERVAL) || 30) * 1000);
        setInterval(() => { autoNextTick(); }, Math.max(10, Number(settings.NEXT_INTERVAL) || 90) * 1000);
        document.addEventListener('click', () => { if (settings.KEEPALIVE) ensureKeepAliveAudio(); }, { once: true });

        // 在课程目录页自动缓存必修清单；在答题页记录 URL 模板（供目录页直接进入题目）
        if (onIndexPage) {
            loadTplFromUrl();                       // 接收答题页带过来的 URL 模板
            setTimeout(() => cacheRequiredMap(true), 1500);
        } else {
            savePageTemplate();
            loadReqMapFromUrl();                    // 接收目录页带过来的必修清单
        }
    }

    function start() {
        log('U校园答题助手已启动 v2.5.0');
        try { window.__fifPcm = pcmFeed; } catch (e) {}
        installNetHooks();
        buildUI();
        // 尝试提前建音频上下文；真正的解锁仍依赖一次用户手势（面板按钮点击）
        try { ensureCtx(); } catch (e) {}
    }

    // document-start 先装钩子（采样级注入、音频地址捕获），UI 等 DOM 就绪再挂
    installPcmHook();
    installAudioUrlHook();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();




