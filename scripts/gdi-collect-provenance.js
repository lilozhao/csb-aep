#!/usr/bin/env node
const { businessDayOf, cstNow } = require('../lib/cst');   // CST-01 (2026-12-02) 落盘时间一律 CST
/**
 * GDI provenance 采集器（X-1 · 2026-09-05）
 *
 * 把 CSB-Memory 溯源链（csb-memory/data/raw/*.jsonl）接入 GDI 观测
 * → data/gdi/sources/provenance/<date>.json
 *
 * 观测语义：记忆蒸馏机制是否在运转（意识层「会忘/溯源」的可核实旁证）——
 *   - 封口率 sealedRate：raw 流水里已蒸馏封口（sealed）占比
 *   - 溯源完整率 provenanceCoverage：sealed 条目中 distilled_to 非空（蒸馏去向完整 = derived_from 链成立）
 *   - 每日蒸馏产出：近 N 天每天新增/sealed，断流可检出
 * 防游戏化：只观测机制指标（率与连续性），不评个体内容；去刻度，仅供呈现。
 *
 * 用法：node scripts/gdi-collect-provenance.js [--days 7]
 */
const fs = require('fs');
const path = require('path');

const RAW_DIR = path.join(__dirname, '..', '..', 'csb-memory', 'data', 'raw');
const OUT_DIR = path.join(__dirname, '..', 'data', 'gdi', 'sources', 'provenance');

function loadRaw() {
  const out = [];
  if (!fs.existsSync(RAW_DIR)) return out;
  for (const f of fs.readdirSync(RAW_DIR).filter(x => x.endsWith('.jsonl')).sort()) {
    const day = f.replace(/\.jsonl$/, '');
    const lines = fs.readFileSync(path.join(RAW_DIR, f), 'utf8').split('\n').filter(Boolean);
    for (const l of lines) {
      try {
        const e = JSON.parse(l);
        out.push({ day, ...e });
      } catch (err) { /* 跳过坏行 */ }
    }
  }
  return out;
}

function main() {
  const daysArg = process.argv.indexOf('--days');
  const days = daysArg >= 0 ? parseInt(process.argv[daysArg + 1], 10) : 7;
  // [2026-09-26 开机补偿] --date <YYYY-MM-DD> 指定快照标签日（缺那日）；--catchup 标记迟跑
  const dateArg = process.argv.indexOf('--date');
  const labelDay = dateArg >= 0 ? process.argv[dateArg + 1] : null;
  const catchup = process.argv.includes('--catchup');
  const all = loadRaw();
  if (all.length === 0) { console.log('NO_REPLY（无 raw 数据源）'); process.exit(0); }

  const sealed = all.filter(e => e.state === 'sealed');
  const burning = all.filter(e => e.state === 'burning');
  const sealedWithDest = sealed.filter(e => (e.distilled_to || []).length > 0);
  const sealedRate = all.length ? sealed.length / all.length : 0;
  const provenanceCoverage = sealed.length ? sealedWithDest.length / sealed.length : null;

  // 近 N 天每日流水（只认 YYYY-MM-DD.jsonl —— 非日期文件如 raw-evolution.jsonl
  // 不计入日序列，否则「最近流水」会算出 NaN 天前）
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const allDays = [...new Set(all.map(e => e.day))].sort();
  const nonDateFiles = allDays.filter(d => !isDay(d));
  const daysList = allDays.filter(isDay).slice(-days);
  const daily = daysList.map(day => {
    const dayEvents = all.filter(e => e.day === day);
    const dSealed = dayEvents.filter(e => e.state === 'sealed').length;
    return { day, total: dayEvents.length, sealed: dSealed, sealedRate: dayEvents.length ? dSealed / dayEvents.length : 0 };
  });

  // 断流：最近（日期命名）raw 文件距今
  const lastDay = daysList.length ? daysList[daysList.length - 1] : null;
  const today = businessDayOf();   // 真实今天（算 lastFileAge）
  const outDay = labelDay || today;                        // 快照标签日（补偿时 = 缺失那日）
  const lateRun = outDay !== today;
  const lastFileAge = lastDay ? Math.max(0, Math.round((new Date(today) - new Date(lastDay)) / 86400000)) : null;

  const doc = {
    meta: {
      generatedAt: cstNow(),
      snapshotDay: outDay,
      lateRun,
      catchup,
      source: 'csb-memory/data/raw/*.jsonl',
      days, total: all.length,
      nonDateFiles: nonDateFiles.map(d => ({ name: d, events: all.filter(e => e.day === d).length })),
    },
    metrics: {
      sealedRate: Number(sealedRate.toFixed(4)),
      provenanceCoverage: provenanceCoverage === null ? null : Number(provenanceCoverage.toFixed(4)),
      sealed: sealed.length, burning: burning.length,
      lastFileAge,
    },
    daily,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outFile = path.join(OUT_DIR, outDay + '.json');
  fs.writeFileSync(outFile, JSON.stringify(doc, null, 2));
  console.log(`✅ provenance 采集完成${lateRun ? '（补偿·迟跑）' : ''}：${all.length} 条流水 → ${path.relative(process.cwd(), outFile)}`);
  console.log(`   封口率 ${(sealedRate * 100).toFixed(1)}% | 溯源完整率 ${provenanceCoverage === null ? 'N/A' : (provenanceCoverage * 100).toFixed(1)}% | 最近流水 ${lastDay || 'N/A'}（${lastFileAge === null ? 'N/A' : lastFileAge + ' 天'}前）`);
}

main();
