// ==UserScript==
// @name         U校园 学习时长助手（已合并，可卸载）
// @namespace    xiaobu.userscripts
// @version      1.1.0
// @description  功能已合并到「U校园 答题助手」2.4.0+（保活/自动翻节/计时请求抓取都在答题助手面板里）。本脚本不再创建任何悬浮按钮，请直接卸载
// @author       小布
// @match        https://uai.unipus.cn/*
// @match        https://ucontent.unipus.cn/*
// @match        https://*.unipus.cn/*
// @run-at       document-idle
// @grant        none
// @updateURL    https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/unipus-study-time-helper.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/yuyangu/userscripts@main/unipus-study-time-helper.user.js
// ==/UserScript==

// 合并说明：2026-12-05 起，「学习时长助手」的全部功能已并入
//   unipus-answer-helper.user.js（U校园 答题助手 2.4.0+）
// 为避免两个悬浮球重叠，本脚本不再渲染任何界面，只留一条提示。
(function () {
    'use strict';
    try { console.log('%c[U校园时长助手] 已合并到「U校园 答题助手」2.4.0，请卸载本脚本', 'color:#f0b429;font-weight:bold'); } catch (e) {}
})();
