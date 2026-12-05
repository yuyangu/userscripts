// ==UserScript==
// @name         U校园 答题助手
// @namespace    xiaobu.userscripts
// @version      1.9.0
// @description  U校园(unipus.cn)在线测试/作业页：一键提取全部题目并复制（可发给AI求解），粘贴答案后按随机节奏逐题填写、模仿真人答题；新增录音题（词汇跟读等）语音生成自动作答——把每词的标准原音注入麦克风，让驰声/腾讯SOE评测引擎按原生发音打分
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
    };
    const STORAGE_KEY = 'unipus_helper_settings_v2';
    const settings = Object.assign({}, DEFAULTS);
    try { Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')); } catch (e) {}
    function saveSettings() {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) {}
    }

    // ===================== 语音生成·麦克风注入（录音题核心） =====================
    // 逆向自 U校园录音链路（question-a2d58aea.js + ufe/third/recorder/recorder.js）：
    //   navigator.mediaDevices.getUserMedia({audio:true})
    //     -> new AudioContext() -> createMediaStreamSource(stream)
    //     -> Recorder(source)（scriptProcessor 采集 WAV）
    //     -> 驰声(chivox)/腾讯SOE 评测 -> 分数写入 .practice-score
    // 关键：录音通道在第一次录音时建立并被页面复用。所以只要第一次 getUserMedia
    // 被本脚本接管（返回注入流），之后每一题的录音都从注入流取音频——
    // 每题作答前把该题原音解码成 AudioBuffer，在录音真正开始时灌进注入流即可。
    let injCtx = null;
    let injDest = null;        // 常驻注入出口：页面录音通道固定接它
    let armedBuffer = null;    // 待灌入的作答音频
    let injWired = false;      // 页面录音通道是否已接到注入流

    function ensureCtx() {
        if (!injCtx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            injCtx = new AC();
            try {   // 静音振荡器保活，避免上下文被浏览器挂起
                const osc = injCtx.createOscillator();
                const g = injCtx.createGain();
                g.gain.value = 0;
                osc.connect(g); g.connect(injCtx.destination);
                osc.start();
            } catch (e) {}
        }
        if (injCtx.state === 'suspended') { try { injCtx.resume(); } catch (e) {} }
        return injCtx;
    }
    function armAudio(buf) { armedBuffer = buf; }
    function playArmedIntoDest() {
        if (!injDest || !armedBuffer) return 0;
        const ctx = ensureCtx();
        if (!ctx) return 0;
        try { ctx.resume(); } catch (e) {}
        try {
            const src = ctx.createBufferSource();
            src.buffer = armedBuffer;
            src.connect(injDest);
            try {   // 同时静音接扬声器，保证时钟推进
                const g = ctx.createGain(); g.gain.value = 0;
                src.connect(g); g.connect(ctx.destination);
            } catch (e) {}
            src.start(0);
            return armedBuffer.duration;
        } catch (e) { log('注入播放失败:', e && e.message); return 0; }
    }
    function fetchArrayBuffer(url) {
        return fetch(url, { credentials: 'include' }).then(r => {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.arrayBuffer();
        });
    }
    function decodeAudio(ctx, ab) {
        return new Promise((resolve, reject) => {
            const p = ctx.decodeAudioData(ab.slice(0), resolve, reject);
            if (p && typeof p.then === 'function') p.then(resolve, reject);
        });
    }
    function padBuffer(ctx, buf, headMs, tailMs) {
        const sr = buf.sampleRate;
        const head = Math.floor((headMs || 0) / 1000 * sr);
        const tail = Math.floor((tailMs || 0) / 1000 * sr);
        if (head <= 0 && tail <= 0) return buf;
        const out = ctx.createBuffer(buf.numberOfChannels, buf.length + head + tail, sr);
        for (let c = 0; c < buf.numberOfChannels; c++) out.getChannelData(c).set(buf.getChannelData(c), head);
        return out;
    }
    function waitForU(fn, timeout, interval) {
        timeout = timeout || 4000; interval = interval || 120;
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

    const liveAudioUrls = [];
    function noteAudioUrl(u) {
        if (!u || typeof u !== 'string' || /^(data|blob):/i.test(u)) return;
        if (liveAudioUrls[liveAudioUrls.length - 1] === u) return;
        liveAudioUrls.push(u.replace(/&amp;/g, '&'));
        if (liveAudioUrls.length > 100) liveAudioUrls.shift();
    }
    function installMicHook() {
        // 接管 getUserMedia：仅在「已生成作答音频」时接管（保证手动录音不受影响）
        const md = navigator.mediaDevices;
        if (md && typeof md.getUserMedia === 'function') {
            const orig = md.getUserMedia.bind(md);
            md.getUserMedia = function (constraints) {
                if (settings.INJECT_ENABLED && armedBuffer) {
                    try {
                        const ctx = ensureCtx();
                        if (ctx) {
                            try { ctx.resume(); } catch (e) {}
                            if (!injDest) injDest = ctx.createMediaStreamDestination();
                            injWired = true;
                            log('录音通道已接入注入流（麦克风 → 生成语音）');
                            return Promise.resolve(injDest.stream);
                        }
                    } catch (e) { log('注入接管失败，回退真实麦克风:', e && e.message); }
                }
                return orig(constraints);
            };
        }
        // 捕获页面播放的音频地址（找原音兜底）
        try {
            const proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
            if (proto && proto.play) {
                const op = proto.play;
                proto.play = function () {
                    try { noteAudioUrl(this.currentSrc || this.src); } catch (e) {}
                    return op.apply(this, arguments);
                };
            }
        } catch (e) {}
        log('麦克风注入钩子已就绪（仅在生成作答音频后接管）');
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
        const wordEl = slide.querySelector('.vocWord') || slide.querySelector('.question-vocabulary-base');
        const word = wordEl ? (wordEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        let sound = '';
        const a = slide.querySelector('audio');
        if (a) sound = (a.getAttribute('src') || a.src || '').replace(/&amp;/g, '&');
        if (!sound) {
            const holder = slide.querySelector('.question-vocabulary-base') || slide;
            const p = findPropsUp(holder, pr => typeof pr.sound === 'string' && pr.sound.length > 4);
            if (p) sound = String(p.sound).replace(/&amp;/g, '&');
        }
        if (!sound && liveAudioUrls.length) sound = liveAudioUrls[liveAudioUrls.length - 1];
        const rec = slide.querySelector('.practice-recorder .ucomp-recorder') || slide.querySelector('.ucomp-recorder');
        const scoreEl = slide.querySelector('.practice-score .score-wrapper .score')
            || slide.querySelector('.question-vocabulary-practice-score .score-wrapper .score');
        const nextBtn = document.querySelector('.question-vocabulary .action.next');
        const totalEl = document.querySelector('.question-vocabulary .ratio span:nth-child(2)');
        const total = totalEl ? (parseInt((totalEl.textContent || '').replace(/\D/g, ''), 10) || 0) : 0;
        return { slide, word, sound, rec, scoreEl, nextBtn, total };
    }

    function recIsRecording(rec) { return !!(rec && rec.querySelector('.recordCircle')); }
    function recIdleBtn(rec) { return rec ? rec.querySelector('.button-record') : null; }
    function recStopTarget(rec) { const c = rec && rec.querySelector('.recordCircle'); return c || recIdleBtn(rec); }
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
        // 1) 生成作答音频（该词原音）
        let buf = null;
        if (v.sound) {
            try {
                const ab = await fetchArrayBuffer(v.sound);
                const ctx = ensureCtx();
                buf = await decodeAudio(ctx, ab);
                buf = padBuffer(ctx, buf, settings.ORAL_HEAD_PAD_MS, settings.ORAL_TAIL_PAD_MS);
                log(head, '已生成作答音频(原音)', buf.duration.toFixed(2) + 's');
            } catch (e) { log(head, '原音加载失败:', e && e.message); }
        }
        if (!buf) elStatus.textContent = head + '：无原音可用，本次走真实麦克风';
        armAudio(buf);   // 先 arm：第一次录音时 getUserMedia 才会被接管成注入流
        // 2) 点开始录音
        const idle = recIdleBtn(v.rec);
        if (!idle) { log(head, '未找到录音按钮'); return null; }
        idle.click();
        // 3) 等录音真正开始（出现录音中的圆环）
        const started = await waitForU(() => recIsRecording(v.rec), 6000, 100);
        if (!started) { log(head, '录音未能启动（检查是否弹了麦克风授权）'); return null; }
        // 4) 灌入生成语音
        let dur = 9;   // 未注入时按平台 recordTime≈10s 等待
        if (buf) dur = playArmedIntoDest();
        // 5) 播完即停（平台到 recordTime 也会自动停）
        const hardStop = (dur + settings.ORAL_STOP_MARGIN_MS / 1000) * 1000;
        const t0 = Date.now();
        while (Date.now() - t0 < hardStop + 3000) {
            if (!recIsRecording(v.rec)) break;
            if (Date.now() - t0 >= hardStop) break;
            if (oralStop) break;
            await new Promise(r => setTimeout(r, 120));
        }
        if (recIsRecording(v.rec)) { const t = recStopTarget(v.rec); if (t) { try { t.click(); } catch (e) {} } }
        // 6) 等评测分数
        const t1 = Date.now();
        while (Date.now() - t1 < settings.ORAL_MAX_WAIT_SCORE_MS && !oralStop) {
            const cur = getActiveVocab() || v;
            const n = readScoreNum(cur.scoreEl || (v.slide && v.slide.querySelector('.practice-score .score-wrapper .score')));
            if (!isNaN(n)) { log(head, '得分:', n); elStatus.textContent = head + ' 得分 ' + n; return n; }
            if (v.slide.querySelector('.practice-score-done')) { log(head, '已作答（回放可用，分数未渲染）'); return 0; }
            await new Promise(r => setTimeout(r, 300));
        }
        log(head, '未取到分数');
        return null;
    }

    async function runOralAuto() {
        if (oralRunning) { log('录音自动作答已在运行'); return; }
        ensureCtx();   // 借用户点击手势解锁音频上下文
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
                // 答完当前词再前进；没有可点的「下一个」说明已到最后一词
                if (v.nextBtn && !v.nextBtn.classList.contains('disabled')) {
                    v.nextBtn.click();
                    await new Promise(r => setTimeout(r, 900));
                } else break;
            }
            elStatus.textContent = '录音自动作答结束：出分 ' + done + '，未取到分 ' + fail;
            log('录音自动作答结束: 出分', done, '未取到分', fail);
        } catch (e) {
            log('录音自动作答异常:', e && e.message);
        } finally {
            oralRunning = false; oralStop = false;
            updateOralButtons();
        }
    }

    let btnOralAuto = null;
    function updateOralButtons() {
        if (!btnOralAuto) return;
        btnOralAuto.textContent = oralRunning ? '运行中…（点此停止）' : '录音题·语音注入自动作答';
        btnOralAuto.className = 'up-btn ' + (oralRunning ? 'up-stop' : 'up-green');
        btnOralAuto.title = '逐词：生成该词原音 → 注入麦克风 → 平台自动评测打分 → 下一词';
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
    position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
    display: flex; align-items: center; gap: 7px;
    background: rgba(22,24,26,0.92); color: #e8eaed;
    font-size: 12px; padding: 8px 13px; border-radius: 999px;
    border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 4px 16px rgba(0,0,0,0.4);
    cursor: pointer; user-select: none;
}
#up-pill:hover { background: rgba(42,46,50,0.95); }
#up-pill .up-dot { width: 7px; height: 7px; border-radius: 50%; background: #4f8ef7; flex: 0 0 auto; }
#up-pill.filling .up-dot { background: #f0b429; }
#up-panel {
    position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
    width: 300px;
    max-height: calc(100vh - 24px);
    overflow-y: auto; overscroll-behavior: contain;
    background: rgba(22,24,26,0.96); color: #e8eaed; font-size: 12px;
    border-radius: 12px; border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 8px 28px rgba(0,0,0,0.5);
    padding: 10px 12px 11px;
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

        // 折叠胶囊
        elPill = document.createElement('div');
        elPill.id = 'up-pill';
        const dot = document.createElement('span');
        dot.className = 'up-dot';
        const pillText = document.createElement('span');
        pillText.textContent = '答题助手';
        elPill.appendChild(dot);
        elPill.appendChild(pillText);
        elPill.title = '点击打开答题助手';
        elPill.addEventListener('click', () => setPanelOpen(true));
        document.body.appendChild(elPill);

        // 展开面板
        elPanel = document.createElement('div');
        elPanel.id = 'up-panel';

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
        elPanel.appendChild(btnExtract);

        // 录音题（词汇跟读等）：语音注入自动作答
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
        btnOralHelp.textContent = '录音题说明';
        btnOralHelp.title = '进入词汇跟读题后使用；注入仅在生成作答音频后接管麦克风，不影响手动录音';
        btnOralHelp.addEventListener('click', () => {
            const v = getActiveVocab();
            elStatus.textContent = v
                ? ('当前词「' + (v.word || '?') + '」原音' + (v.sound ? '已找到' : '未找到') + (v.total ? ('，共 ' + v.total + ' 词') : '') + '。点「录音题·语音注入自动作答」开始')
                : '当前页面不是词汇跟读题（未找到单词卡片）';
        });
        oralRow.appendChild(btnOralAuto);
        oralRow.appendChild(btnOralHelp);
        elPanel.appendChild(oralRow);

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
        moreBox.className = 'up-more';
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

        const btnMore = document.createElement('button');
        btnMore.className = 'up-btn';
        btnMore.textContent = '更多工具 ▾';
        btnMore.title = '页面诊断 / 下载听力音频 / 下一题(顺序) / 缓存必修清单 / 返回目录';
        btnMore.addEventListener('click', () => {
            const show = moreBox.style.display !== 'block';
            moreBox.style.display = show ? 'block' : 'none';
            btnMore.textContent = show ? '更多工具 ▴' : '更多工具 ▾';
        });

        const navRow = document.createElement('div');
        navRow.className = 'up-nav-row';
        navRow.appendChild(btnReq);
        navRow.appendChild(btnMore);
        elPanel.appendChild(navRow);
        elPanel.appendChild(moreBox);

        elPanel.appendChild(elPreview);
        elPanel.appendChild(elAnswer);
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

        elPanel.appendChild(delayRow);
        elPanel.appendChild(submitRow);
        elPanel.appendChild(copyRow);
        elPanel.appendChild(elFillBtn);
        elPanel.appendChild(elResult);
        elPanel.appendChild(foot);
        document.body.appendChild(elPanel);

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
        log('U校园答题助手已启动 v1.9.0');
        buildUI();
        // 尝试提前建音频上下文；真正的解锁仍依赖一次用户手势（面板按钮点击）
        try { ensureCtx(); } catch (e) {}
    }

    // document-start 先装钩子（录音注入、音频地址捕获），UI 等 DOM 就绪再挂
    installMicHook();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
