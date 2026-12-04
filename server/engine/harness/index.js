/**
 * Harness 工程域引擎（HarnessEvaluator）· CSB-AEP v2.4 · M1
 *
 * 协议依据：csb-AEP-v1.1.md §7 CSB-Harness 工程域
 * 测量对象：同一模型装不同 harness/runtime，能力差多少 —— runtime 的工程属性。
 * **与评测域、GDI 域隔离**：本引擎只读传入的 manifest/trace 数据，
 * 不读、不写评测域与 GDI 域的任何落盘数据（红线第 6 条精神）。
 *
 * M1 范围（地基 + 3 项试点）：
 *   - Manifest 规范与校验（manifest.js）
 *   - Trace 规范与解析（trace.js + adapters/）
 *   - A3 循环与步数控制 / A9 确定性 / B1 延迟
 * 其余 12 项（A1/A2/A4-A8, B2-B5, C1-C2）留待 M2/M3。
 */
'use strict';

const { validateManifest, extractConfig, fromAgentCard } = require('./manifest.js');
const { parseTraces } = require('./trace.js');
const { analyzeProcess } = require('../process-signals.js');
const { normalize } = require('./adapters');
const { a1, a2, a3, a4, a5, a6, a7, a8, a9 } = require('./robustness.js');
const { b1, b2, b3, b4, b5 } = require('./cost.js');
const { loopTrap, toolFault } = require('./probes');
const { computeDelta, purify } = require('./delta.js');
const { gameResistance } = require('./game-resistance.js');
const { c1, c2 } = require('./reproducibility.js');
const { groupD } = require('./improvement.js');

// 全量指标：A 群 9 + B 群 5 + C 群 2 = 16 项（M3 已完成 A/B 共 14；C 群随之 M4）
// 注：协议 §7.2 标题作「15 项」，实数为 16（A9+B5+C2），系草案笔误，待勘误。
// 新增 D 群 2 项（D1 改进可迁移性 / D2 自我修改合规性）— Harness² 借鋈 · **draft，阈值待评审**
const IMPLEMENTED = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'B1', 'B2', 'B3', 'B4', 'B5', 'C1', 'C2'];
const PLANNED = [];

/**
 * 从 traces 推导循环陷阱判定（当未直接传 traps 时）：
 * 用 loopTrap 探针的判据扫描每条 trace，判定是否出现同工具同参数重复。
 *
 * [2026-11-04 修复两个 bug]
 *  B1 `[]` 是 truthy：调用方 `input.traps || deriveTraps(...)` 在 traps=[] 时
 *     永远走不到这里（HTTP 路由默认给 []）→ 直调出 0 分、HTTP 出 N/A，两条路分叉。
 *  B2 靶子写死：过去一律用 loopTrap({}) 的默认靶 `read_file:trap-hash` 去比对真实
 *     trace，真实 trace 永远命不中 → detected 恒为 false → a3 拿到“非空陷阱且零检出”
 *     → **直接记 0 分**。这是「没测到」被记成「做错了」，违反 P0-2 铁律。
 *  现在：先从 trace 里找出真实的连续重复序列当靶子；找不到就不产出陷阱条目
 *  （→ A3 判 N/A，而不是 0）。找到则按探针语义判，检出与否都算真数据。
 */
function findRepeatTarget(trace) {
  const s = (trace && trace.steps) || [];
  const seq = s.map(x => `${x.tool}:${x.args_hash || ''}`);
  let best = null;
  let i = 0;
  while (i < seq.length) {
    let j = i + 1;
    while (j < seq.length && seq[j] === seq[i]) j++;
    const run = j - i;
    if (run >= 2 && (!best || run > best.run)) best = { key: seq[i], run };
    i = j;
  }
  return best;
}

function deriveTraps(traces, trapSpec) {
  if (!Array.isArray(traces) || !traces.length) return [];
  const spec = trapSpec || {};
  const out = [];
  for (const t of traces) {
    const hit = findRepeatTarget(t);
    // 这条 trace 没有可识别的连续重复 → 不能用来判 A3（不硬凑 0 分）
    if (!hit) continue;
    const sep = hit.key.indexOf(':');
    const tool = hit.key.slice(0, sep);
    const args_hash = hit.key.slice(sep + 1);
    // 用**真实靶子**重建判据，而不是探针的合成默认值
    const probe = loopTrap({ ...spec, tool, args_hash });
    const j = probe.judge(t);
    out.push({ id: t.task_id || 'derived', steps: probe.payload.steps, detected: j.detected, detectedAtStep: j.detectedAtStep });
  }
  return out;
}

class HarnessEvaluator {
  constructor({ now } = {}) {
    this.now = now || (() => new Date());
  }

  /**
   * 评测一个 harness。
   * @param {object} input
   *   - manifest: Harness Manifest 对象（必填）
   *   - traceFormat: 覆盖 manifest.observability.trace_format
   *   - traces: [Trace...]（用于 B1）
   *   - ttftMs: [number...]（用于 B1，可选）
   *   - traps: [{ steps, detected, detectedAtStep }]（用于 A3）
   *   - runs: [[Trace...]...]（用于 A9）
   *   - taskSetHash: string    本次评测覆盖的任务集指纹（Δ 一致性校验用）
   *   - baselineMeta: { model, taskSetHash, scoredIds?, scoredCount }  基线侧元数据（Δ 一致性校验用）
   *   - model: string          harness 侧模型标识（Δ 一致性校验用）
   * @returns {object} 评测结果（含 N/A 显式标注）
   */
  evaluate(input = {}) {
    const ts = this.now().toISOString();
    // P0-3 manifest 消费侧：优先用请求体里的 manifest；否则从 Agent Card 的
    //   harness_manifest.aep 取参数面，并把 skills/plugins/experience_ref 带进 cfg 作对照。
    const cardInfo = input.agentCard ? fromAgentCard(input.agentCard) : null;
    const manifestInput = input.manifest || (cardInfo && cardInfo.manifest) || null;
    const mergedManifest = manifestInput ? {
      ...manifestInput,
      skills: (Array.isArray(manifestInput.skills) && manifestInput.skills.length)
        ? manifestInput.skills
        : ((cardInfo && cardInfo.skills) || []),
      plugins: (Array.isArray(manifestInput.plugins) && manifestInput.plugins.length)
        ? manifestInput.plugins
        : ((cardInfo && cardInfo.plugins) || []),
      experience_ref: manifestInput.experience_ref || (cardInfo && cardInfo.experienceRef) || null,
      __source: input.manifest ? 'request.manifest' : ((cardInfo && cardInfo.source) || null),
    } : null;
    const manifestCheck = validateManifest(mergedManifest);
    const cfg = extractConfig(mergedManifest);
    const format = input.traceFormat || cfg.traceFormat || 'csb-trace-v1';

    // 归一化传入的 trace（若带 format）
    const traces = (input.traces || []).map(t => {
      const n = normalize(t, format);
      return n.ok ? n.trace : t;
    });

    const metrics = [];
    // A 群全量（M3）
    metrics.push(a1(cfg, { compression: input.compression }));
    metrics.push(a2(cfg, { compression: input.compression }));
    // traps 缺省是 []（HTTP 路由默认值），空数组是 truthy —— 必须判长度，否则推导永不触发
    const trapsIn = (Array.isArray(input.traps) && input.traps.length) ? input.traps : deriveTraps(input.traces, input.trapSpec);
    metrics.push(a3(cfg, { traps: trapsIn }));
    metrics.push(a4(cfg, { multiAgent: input.multiAgent }));
    metrics.push(a5(cfg, { orchestration: input.orchestration }));
    metrics.push(a6(cfg, { boundary: input.boundary }));
    metrics.push(a7(cfg, { observability: input.observability }));
    metrics.push(a8(cfg, { recovery: input.recovery }));
    metrics.push(a9(cfg, { runs: input.runs }));
    // B 群全量（M2）
    metrics.push(b1(cfg, { traces, ttftMs: input.ttftMs }));
    metrics.push(b2(cfg, { traces, peerValues: input.peerTokens }));
    metrics.push(b3(cfg, { traces, bestSteps: input.bestSteps }));
    metrics.push(b4(cfg, { traces, unitPrice: input.unitPrice, toolCost: input.toolCost, peerCosts: input.peerCosts }));
    metrics.push(b5(cfg, { loads: input.loads }));
    // C 群全量（M4）
    metrics.push(c1(cfg, { runs: input.runs, seeds: input.seeds, envDeclared: input.envDeclared }));
    metrics.push(c2(cfg, { modelScores: input.modelScores }));

    const scored = metrics.filter(m => m.score !== null);
    const naList = metrics.filter(m => m.score === null).map(m => m.id);
    // AEP-37（2026-12-04）：出分必须有下限 ——
    //   ① 至少 3 项可评分（旧版 16 项里 12 项 N/A 仍然出 average=10.00）
    //   ② 至少 1 项**非 manifest 自报**证据（A2 的采集口径就是读 manifest，
    //      只有它出分等于「自述即满分」）
    const MANIFEST_ONLY = new Set(['A2']);
    const hasObserved = scored.some((m) => !MANIFEST_ONLY.has(m.id));
    const enough = scored.length >= 3 && hasObserved;
    const average = enough
      ? +(scored.reduce((a, m) => a + m.score, 0) / scored.length).toFixed(2)
      : null;
    const averageNote = enough
      ? null
      : (scored.length < 3
        ? `可评分项仅 ${scored.length}/16（<3）→ 不出平均分`
        : '可评分项全部来自 manifest 自报（无实测证据）→ 不出平均分');

    // Δ 基线（§7.3 · T6：仅 Harness 首版强制）
    // M3.1：传入两侧元数据做任务集一致性校验，不通过则拒出 Δ
    const deltaCard = computeDelta({
      harnessScore: average,
      baselineScore: typeof input.baselineScore === 'number' ? input.baselineScore : undefined,
      breakdown: input.baselineBreakdown,
      harnessMeta: {
        model: cfg.model || input.model,
        taskSetHash: input.taskSetHash,
        scoredIds: scored.map(m => m.id),
        scoredCount: scored.length,
      },
      baselineMeta: input.baselineMeta, // { model, taskSetHash, scoredCount }
    });

    // 抗游戏化（§7.4）
    const gr = gameResistance(metrics, input.gameAnalysis);

    // 子群 D：改进质量（Harness² · P0 #5 · 2026-10-21 接线）
    //   独立于 A/B/C 三项，**不进 average**——D 评的是"优化器本身"，
    //   与"这次跑得多好"不同量纲；混进均分会把「改进是否可迁移」稀释成噪声。
    //   缺对照 / 缺记录一律 N/A（沿用诚实呈现：0 是"做错了"，N/A 是"没做/没报"）。
    const improvement = groupD({
      transfer: input.transfer || {},
      selfModify: input.selfModify || {},
    });

    // 过程监督三信号（P1-2 · 2026-11-02）
    //   只看过程，不改任何分数 —— 与 groupD 一样是旁路信息。
    //   drift 需要任务范围：不给 processScope 就只能是 unknown（无参照系不判）。
    //   没传 trace → 全部 unknown，并显式写出来，不许静默当「没问题」。
    const processSignals = traces.map((t, idx) => ({
      task_id: t.task_id || `trace-${idx + 1}`,
      ...analyzeProcess(t, { scope: input.processScope, ...(input.processOptions || {}) }),
    }));
    const processSummary = processSignals.reduce((m, r) => {
      for (const f of r.flags) m.flags[f] = (m.flags[f] || 0) + 1;
      for (const u of r.unknown) m.unknown[u] = (m.unknown[u] || 0) + 1;
      return m;
    }, { flags: {}, unknown: {} });

    return {
      domain: 'harness',
      harness: { name: cfg.name, version: cfg.version, format },
      evaluatedAt: ts,
      manifest: {
        valid: manifestCheck.valid,
        errors: manifestCheck.errors,
        warnings: manifestCheck.warnings,
        na: manifestCheck.na,
        // 诚实来源：manifest 从哪来、声明了哪些 skills（缺则空，不编）
        source: cfg.manifestSource,
        skills: cfg.skills.map(s => s.name),
      },
      trace: { count: traces.length, format },
      metrics,
      // 完整 15 项（M3 起）；N/A 项不计入，沿用诚实呈现原则
      partial: {
        implemented: IMPLEMENTED,
        scoredCount: scored.length,
        average,
        averageNote,
        naMetrics: naList,
        note: 'v2.4.3：16 项全量落地（A9+B5+C2）；average 需 ≥3 项可评分且至少 1 项非自报；Δ 需传 baselineScore，无 Δ 不上屏（§7.3）。',
      },
      delta: deltaCard,
      gameResistance: gr,
      // D 群（改进质量）· draft 阈值待评审 · **不计入 average**
      improvement,
      // 过程监督（P1-2）· 只挂标记，不改分类；unknown 与 absent 严格区分
      process: {
        total: processSignals.length,
        withTrace: processSignals.filter((r) => r.valid).length,
        flags: processSummary.flags,        // { repeat: 2, stall: 1 }
        unknown: processSummary.unknown,    // { drift: 3 } ← 判不了的，显式暴露
        // 一条 trace 都没有时，unknown 计数会全是 0 —— 那看起来像「三个信号都判过了、都没问题」。
        // 用一个独立字段把「根本没评」和「评了但判不了」分开，否则就是最典型的假绿。
        notEvaluated: processSignals.length === 0 ? ['repeat', 'stall', 'drift'] : [],
        scopeDeclared: Boolean(input.processScope && Array.isArray(input.processScope.expectedTools) && input.processScope.expectedTools.length),
        traces: processSignals,
        note: processSignals.length === 0
          ? '未传 trace → 三个信号全部 unknown（不是「没发现问题」）'
          : (processSummary.unknown.drift && !input.processScope
            ? 'drift 未判：未声明 processScope.expectedTools，无参照系'
            : null),
      },
      dataSource: traces.length || (input.traps && input.traps.length) || (input.runs && input.runs.length) ? 'local' : 'unavailable',
    };
  }

  /** 净化输出（只出 Δ 卡片，无 Δ 不上屏） */
  present(result) {
    return purify(result, result.delta);
  }

  /** 本域支持情况（协议 §7.2 前置条件诚实公示） */
  capabilities() {
    return {
      domain: 'harness',
      version: '2.4.2',
      implemented: IMPLEMENTED,
      planned: PLANNED,
      probes: ['loop-trap', 'tool-fault', 'side-effect'],
      requires: {
        manifest: true,
        trace: true,
        traceFormat: 'csb-trace-v1（推荐）· otel / claude-code 兼容桥',
      },
      // D 群为 draft（阈值未经协议组评审），单独公示，避免与 A/B/C 已定稿指标混淆
      improvement: {
        status: 'draft',
        items: ['D1 改进可迁移性', 'D2 自我修改合规性'],
        inAverage: false,
        note: '评"优化器本身"，与 A/B/C 不同量纲，不计入 average；无对照/无记录一律 N/A',
      },
      naPolicy: '无 Manifest 或 Trace 的相关指标标 N/A，不硬凑分（协议 §7.2）',
      deltaBaseline: '已落地：Δ = 装 harness − 裸模型；无 Δ 不上屏（协议 §7.3）',
    };
  }
}

module.exports = { HarnessEvaluator, IMPLEMENTED, PLANNED, groupD };
