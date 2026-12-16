'use strict';
/**
 * CST-01 —— 兼容层（dogfood 期，2026-12-16 起）
 *
 * 实现已收敛到 csb-core/cst（唯一实现）。本文件只做转发，保留原文件名与原导出名，
 * 让本仓 scripts/* 的调用点零改动地走内核。
 *
 * 原实现保留在 lib/cst.js.bak-20261216（回滚：cp 回来即可）。
 * 本仓原副本与 canonical 逐字节一致（cst-drift-gate 18 项），转发后行为不变。
 *
 * 在那之前 —— **别在这里加逻辑**，加就破坏了「唯一实现」。
 */
module.exports = require('../vendor/csb-core/cst');
