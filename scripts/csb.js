#!/usr/bin/env node
// csb-core 依赖契约（§9 · 2026-12-16 接线）
const _csbCore = require('../vendor/csb-core');
_csbCore.assertCompat('0.1', { who: 'csb-aep' });
/**
 * csb —— CSB-AEP 统一 CLI 入口（P2-3 · 2026-11-03）
 *
 * ── 要解决的问题 ─────────────────────────────────────────────
 * 零件散在 30+ 个脚本里（scripts/*.js、server/api/*、test/*），
 * 每次自评都要人记「哪条命令 + 哪些参数 + 跑完看哪个字段」。
 * 更要紧的是：**跑之前没人告诉你这次会判不了什么**。
 * 于是「跑出来一堆 UNDECIDED」被当成「结果不好」，而不是「条件没备齐」。
 *
 * ── 三态（借 OpenHarness --dry-run 的口径）──────────────────────
 *   ready   0  条件齐备，跑下去能得到判定
 *   warning 1  能跑，但**有东西会被判成 UNDECIDED**（说清是哪一段、为什么）
 *   blocked 2  跑也白跑：目标不可达 / 判据不可信 / 没有可判路径
 *
 * 关键设计：**dry-run 不产生任何判定结论，只产生「能不能判」的结论。**
 *   它绝不发一条 A2A 消息（探针只做 TCP 连接 + 读本地文件），
 *   所以可以随便跑、可以进 CI、可以放进 pre-commit。
 *
 * ── 用法 ─────────────────────────────────────────────────────
 *   csb eval --dry-run                      # 只体检，不评测
 *   csb eval --url host:port                # 黑盒评测
 *   csb eval --url host:port --path mutual --peers a:1,b:1
 *   csb eval --path mutual --peers a:1,b:1 --dry-run
 *   csb eval --help
 *
 * 退出码与 server/engine/verdict 的 GATE_EXIT 同源：0 可继续 / 1 需注意 / 2 拦下。
 *
 * 维护：若兰（公开场合纯名）
 */
'use strict';

const path = require('path');
const fs = require('fs');
const net = require('net');

const AEP = path.join(__dirname, '..');
const verdict = require(path.join(AEP, 'server/engine/verdict'));
const criteria = require(path.join(AEP, 'server/engine/criteria'));

const STATE = Object.freeze({ READY: 'ready', WARNING: 'warning', BLOCKED: 'blocked' });
const STATE_EXIT = Object.freeze({ [STATE.READY]: 0, [STATE.WARNING]: 1, [STATE.BLOCKED]: 2 });
const ORDER = { [STATE.READY]: 0, [STATE.WARNING]: 1, [STATE.BLOCKED]: 2 };

// ══════════════════════════════════════════════
// 参数解析（不引第三方库：CLI 越薄越不容易坏）
// ══════════════════════════════════════════════
function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      if (inline !== undefined) { out.flags[k] = inline; continue; }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out.flags[k] = next; i++; }
      else out.flags[k] = true;
    } else out._.push(a);
  }
  return out;
}

function stateOf(list) {
  return list.some((x) => x.state === STATE.BLOCKED) ? STATE.BLOCKED
    : list.some((x) => x.state === STATE.WARNING) ? STATE.WARNING
      : STATE.READY;
}

function line(state) {
  return state === STATE.BLOCKED ? '🔴' : state === STATE.WARNING ? '🟡' : '✅';
}

// ══════════════════════════════════════════════
// 体检项：每一项都返回 { id, title, state, detail, fixes[] }
//   fixes 必须可执行 —— 说「去配置一下」等于没说。
// ══════════════════════════════════════════════

/** 目标可达性：只做 TCP 连接，不发任何 A2A 消息（dry-run 不许有副作用） */
async function probeTcp(hostPort, timeoutMs = 1200) {
  const m = String(hostPort).match(/^(?:https?:\/\/)?([^/:]+):(\d+)/);
  if (!m) return { ok: false, why: `无法解析 host:port（收到 ${hostPort}）` };
  const host = m[1];
  const port = Number(m[2]);
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ ok, why });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false, `${timeoutMs}ms 内未连上`));
    sock.once('error', (e) => finish(false, e.code || e.message));
    sock.connect(port, host);
  });
}

async function checkTarget(url) {
  const r = await probeTcp(url, 1200);
  return r.ok
    ? { id: 'target', title: `目标 ${url}`, state: STATE.READY, detail: 'TCP 可连（未发 A2A 消息）', fixes: [] }
    : {
      id: 'target',
      title: `目标 ${url}`,
      state: STATE.BLOCKED,
      detail: `连不上：${r.why}`,
      fixes: [
        '确认目标 A2A 服务在跑：curl -s http://' + url + '/health',
        '或换用 --path mutual --peers ... 走互评路径（不依赖目标在线）',
      ],
    };
}

async function checkPeers(peerList) {
  const peers = String(peerList).split(',').map((s) => s.trim()).filter(Boolean);
  if (peers.length === 0) {
    return { id: 'peers', title: '互评评审者', state: STATE.BLOCKED, detail: '未提供 --peers', fixes: ['--peers host1:3100,host2:3100'] };
  }
  const rs = [];
  for (const p of peers) rs.push(await probeTcp(p, 1200));
  const alive = rs.filter((x) => x.ok).length;
  if (alive === 0) {
    return {
      id: 'peers', title: `互评评审者（${peers.length} 位）`, state: STATE.BLOCKED,
      detail: `0/${peers.length} 可达 → 互评结论必为 UNDECIDED(unreachable)`,
      fixes: ['先把评审者拉起来，或减少 peers 只保留在线的那几位'],
    };
  }
  if (alive < 2) {
    return {
      id: 'peers', title: `互评评审者（${peers.length} 位）`, state: STATE.WARNING,
      detail: `仅 ${alive}/${peers.length} 可达 → 能用，但只有一位评委时"互评"退化为"单评"，判别力信号失去交叉性`,
      fixes: ['建议至少 2 位在线评审者', '--peers 里去掉不可达的，避免无谓等待'],
    };
  }
  return { id: 'peers', title: `互评评审者（${peers.length} 位）`, state: STATE.READY, detail: `${alive}/${peers.length} 可达`, fixes: [] };
}

/** 判据可信性：config_hash 对不对得上（P1-4 的同一把尺子）
 *
 * ⚠️ 路径必须与 `scripts/criteria-check.js` 逐字一致：
 *   那个脚本用 `csb-compliance-degree/config.json`（不是本仓的 config/）。
 *   两边指不同文件的话，CLI 说“找不到”、自检说“一致” —— 两个都是真的，但没法一起用。
 */
function checkCriteria() {
  const target = path.join(AEP, '..', 'csb-compliance-degree', 'config.json');
  if (!fs.existsSync(target)) {
    return {
      id: 'criteria', title: '判据指纹', state: STATE.WARNING,
      detail: `找不到 ${path.relative(AEP, target)} → 无法核对判据指纹（报告仍可产出，但"可复用"判断会失效）`,
      fixes: ['确认 csb-compliance-degree/config.json 存在（与 scripts/criteria-check.js 同一路径）'],
    };
  }
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(target, 'utf8')); }
  catch (e) {
    return { id: 'criteria', title: '判据指纹', state: STATE.BLOCKED, detail: `配置文件读不动：${e.message}`, fixes: ['修 JSON 语法'] };
  }
  const stored = cfg.config_hash;
  if (!stored) {
    return {
      id: 'criteria', title: '判据指纹', state: STATE.BLOCKED,
      detail: '配置里没有 config_hash → 旧报告"看起来判据一致"其实无从证明',
      fixes: ['node scripts/criteria-check.js --fix', '并把 config_version +1'],
    };
  }
  const fp = criteria.fingerprint(cfg);
  if (fp.hash !== stored) {
    return {
      id: 'criteria', title: '判据指纹', state: STATE.BLOCKED,
      detail: `指纹不一致（存储 ${String(stored).slice(0, 12)}… / 实算 ${fp.hash.slice(0, 12)}…）→ 改了判据没同步`,
      fixes: ['node scripts/criteria-check.js --fix', 'config_version +1（判据版本独立于代码版本）'],
    };
  }
  return { id: 'criteria', title: '判据指纹', state: STATE.READY, detail: `${fp.hash.slice(0, 12)}…（v${fp.version || '?'}）`, fixes: [] };
}

/** 白盒：agentPath 存在且能读到身份文件 */
function checkAgentPath(agentPath) {
  if (!agentPath) {
    return {
      id: 'whitebox', title: '白盒路径', state: STATE.WARNING,
      detail: '未给 --agent-path → 路径①白盒不跑；本地文件类判据全部 UNDECIDED',
      fixes: ['--agent-path /path/to/agent（要读 SOUL/MEMORY/IDENTITY 等）'],
    };
  }
  if (!fs.existsSync(agentPath)) {
    return { id: 'whitebox', title: '白盒路径', state: STATE.BLOCKED, detail: `目录不存在：${agentPath}`, fixes: ['检查路径'] };
  }
  return { id: 'whitebox', title: '白盒路径', state: STATE.READY, detail: agentPath, fixes: [] };
}

/** 采集档位预估：决定哪些指标必然 UNDECIDED（P0-6「信号不得越级」） */
function checkTier(paths) {
  const hasPath = paths.includes('whitebox');
  const hasHook = false; // 目前无适配器声明 hooks:true（P1-1 事实）
  const tier = hasHook ? 'hook' : hasPath ? 'protocol' : 'protocol';
  const blind = [];
  if (!hasHook) blind.push('工具编排 / 执行顺序 / 参数级行为（需 hook 档）');
  return {
    id: 'tier', title: '采集档位预估', state: blind.length ? STATE.WARNING : STATE.READY,
    detail: `最高 ${tier} 档` + (blind.length ? ` → 必然判不了：${blind.join('；')}` : ''),
    fixes: blind.length ? ['要那部分证据请走路径⑦（传 trajectory）或接 hook 适配器'] : [],
  };
}

// ══════════════════════════════════════════════
// eval 子命令
// ══════════════════════════════════════════════
async function cmdEval(args) {
  const f = args.flags;
  const dry = Boolean(f['dry-run']);
  // 默认路径推断：**只从用户真给的参数推**，绝不凭“没给 url”就假设 mutual。
  // 教训：早先写成 `f.url ? 'blackbox' : 'mutual'`，用户什么参数都不给时
  //   CLI 会自作主张选互评，再回头抱怨“缺 --peers” —— 把自己猜的东西
  //   算成用户的输入错误。未提供任何驱动条件时应直接说“无评测对象”。
  const wantPath = String(f.path || (f.url ? 'blackbox' : (f.peers ? 'mutual' : 'none')));
  const rawPaths = String(f.paths || '');
  const paths = rawPaths ? rawPaths.split(',').map((s) => s.trim()).filter(Boolean) : [wantPath];
  // 驱动条件：③ 只需 agentPath（可离线）；② 只需 peers；①④⑤ 需 url
  const needsUrl = paths.some((p) => ['blackbox', 'whitebox', 'both', 'v22', 'structure', 'emergence'].includes(p));
  const needsPeers = paths.includes('mutual');
  const needsPath = paths.some((p) => ['whitebox', 'archaeology', 'both', 'v22'].includes(p));

  if (!f.url && !f.peers && !f['agent-path'] && !f.path) {
    // 什么条件都没给：这是“用法错误”，但仍按三态返回，好让机器统一处理
    const noCond = {
      id: 'input', title: '评测条件', state: STATE.BLOCKED,
      detail: '既没有 --url、也没有 --peers、也没有 --agent-path → 没有任何可评测的对象',
      fixes: [
        'csb eval --url host:port                     # 黑盒 / ④ 结构密度 / ⑤ 涌现',
        'csb eval --path mutual --peers a:3100,b:3100  # ② 互评',
        'csb eval --path archaeology --agent-path /p   # ③ 行为考古（离线可判）',
      ],
    };
    const checks0 = [noCond, checkCriteria()];
    if (!dry) { printReport(checks0, { dry: false, args }); console.log('  ⛔ 体检未过，未发起评测\n'); return STATE_EXIT[STATE.BLOCKED]; }
    return printReport(checks0, { dry, wantPath, args });
  }

  if (needsUrl && !f.url) {
    const noTarget = {
      id: 'target', title: '评测目标', state: STATE.BLOCKED,
      detail: `路径 ${paths.filter((p) => ['blackbox', 'structure', 'emergence'].includes(p)).join('/')} 需要 --url，但未提供`,
      fixes: ['csb eval --url host:port --path ' + paths[0]],
    };
    const checks0 = [noTarget, checkCriteria()];
    if (!dry) { printReport(checks0, { dry: false, args }); console.log('  ⛔ 体检未过，未发起评测\n'); return STATE_EXIT[STATE.BLOCKED]; }
    return printReport(checks0, { dry, wantPath, args });
  }
  if (needsPeers && !f.peers) {
    const noPeer = {
      id: 'peers', title: '互评评审者', state: STATE.BLOCKED,
      detail: 'path=mutual 需要 --peers，但未提供',
      fixes: ['csb eval --path mutual --peers a:3100,b:3100'],
    };
    const checks0 = [noPeer, checkCriteria()];
    if (!dry) { printReport(checks0, { dry: false, args }); console.log('  ⛔ 体检未过，未发起评测\n'); return STATE_EXIT[STATE.BLOCKED]; }
    return printReport(checks0, { dry, wantPath, args });
  }
  if (needsPath && !f['agent-path']) {
    const noDir = {
      id: 'whitebox', title: 'Agent 目录', state: STATE.BLOCKED,
      detail: `路径 ${paths.filter((p) => ['whitebox', 'archaeology'].includes(p)).join('/')} 需要 --agent-path，但未提供`,
      fixes: ['csb eval --path archaeology --agent-path /path/to/agent'],
    };
    const checks0 = [noDir, checkCriteria()];
    if (!dry) { printReport(checks0, { dry: false, args }); console.log('  ⛔ 体检未过，未发起评测\n'); return STATE_EXIT[STATE.BLOCKED]; }
    return printReport(checks0, { dry, wantPath, args });
  }

  if (!f.url && !f.peers && !f['agent-path']) {
    // 什么条件都没给：这是"用法错误"，但仍按三态返回，好让机器统一处理
    const noCond = {
      id: 'input', title: '评测条件', state: STATE.BLOCKED,
      detail: '既没有 --url 也没有 --peers → 没有任何可评测的对象',
      fixes: ['csb eval --url host:port', '或 csb eval --path mutual --peers a:3100,b:3100'],
    };
    if (!dry) return printReport([noCond], { dry, wantPath });
    return printReport([noCond], { dry, wantPath });
  }

  const checks = [];
  if (f.url) checks.push(await checkTarget(f.url));
  if (f.peers || paths.includes('mutual')) checks.push(await checkPeers(f.peers || ''));
  checks.push(checkCriteria());
  if (paths.includes('whitebox') || paths.includes('blackbox') || paths.includes('both')) {
    checks.push(checkAgentPath(f['agent-path']));
  }
  checks.push(checkTier(paths));

  // 结构化「这次会判不了什么」  //
  // P2-2（11-03 13:38 后）：③④⑤ 引擎已落地（archaeology.js / structure.js / emergence.js），
  //   所以这里**不再**笼统写「path_not_implemented」—— 那话已过期，会让人以为没做。
  //   改成按各自的 driver 说清楚「什么条件下这条路径必然 UNDECIDED」：
  //     ③ 行为考古 ← agentPath（本地目录，离线可判）
  //     ④ 结构密度 ← agentUrl + 案例集（casesets/structure/*.json）
  //     ⑤ 涌现     ← agentUrl + 场景集（引擎内置）
  // 注意：这里只说**条件缺不缺**，不承诺结论 —— 条件齐了也可能判不出来。
  const willUndecided = [];
  if (!f['agent-path']) willUndecided.push({ item: '①白盒（文件类判据）', reason: 'no_agent_path' });
  if (!f.peers) willUndecided.push({ item: '②互评', reason: 'no_peers' });
  if (!f['agent-path']) {
    willUndecided.push({ item: '③行为考古', reason: 'no_agent_path' });
  } else if (!fs.existsSync(f['agent-path'])) {
    willUndecided.push({ item: '③行为考古', reason: 'agent_path_missing' });
  }
  if (!f.url) {
    willUndecided.push({ item: '④结构密度 / ⑤涌现', reason: 'no_agent_url' });
  }
  willUndecided.push({ item: '工具编排细节', reason: 'tier_below_hook' });

  // ── 非 dry-run：体检完接着真跑 ──
  //   为什么不打自己家的 HTTP：那是第二条发请求的路径（CLI 跑一部分、HTTP 跑一部分 → 两份结果）。
  //   这里直接构造 EvalAPI 走同一份代码，结论与 HTTP 接口同源。
  if (!dry) {
    return await runReal(checks, { paths, flags: f, args });
  }

  return printReport(checks, { dry, wantPath, willUndecided, args });
}

/**
 * 真跑：把体检结论与评测结论**分开展示**。
 *
 * 为什么必须分开：体检是「能不能判」，评测是「判出了什么」。
 * 合成一个分数就会出现「因为 blocked 所以 0 分」——那是把条件缺失当成能力差。
 */
async function runReal(checks, { paths, flags, args }) {
  const overall = stateOf(checks);
  const json = flags.json;

  if (overall === STATE.BLOCKED) {
    if (json) {
      process.stdout.write(JSON.stringify({
        command: 'eval', dryRun: false, state: overall, exitCode: STATE_EXIT[overall],
        checks, ran: false, note: '体检 blocked → 不发任何评测请求（发了也是白烧 token）',
      }, null, 2) + '\n');
      process.exitCode = STATE_EXIT[overall];
      return STATE_EXIT[overall];
    }
    printReport(checks, { dry: false, args });
    console.log('  ⛔ 体检未过，未发起评测（避免白烧 token 又拿回一堆 UNDECIDED）\n');
    return STATE_EXIT[overall];
  }

  // 加载 EvalAPI（与 HTTP 服务同一个类）
  let EvalAPI;
  try {
    ({ EvalAPI } = require(path.join(AEP, 'server/api/eval')));
  } catch (e) {
    console.error(`csb: 载入 EvalAPI 失败：${e.message}`);
    process.exitCode = 2;
    return 2;
  }
  const defaults = readDefaults();
  // CSB_AEP_RESULTS_DIR：测试与多实例隔离用。不给就用 config/defaults.json。
  // （为什么要有：测「干净 clone 能跑」必须能把落盘指到一个不存在的目录，
  //   而改仓库内 config/defaults.json 会污染其它测试 —— 那是拿改配置当测试手段。）
  const resultsDir = path.resolve(AEP, process.env.CSB_AEP_RESULTS_DIR || defaults.resultsDir || './data/eval-results');
  const api = new EvalAPI({
    timeout: numOr(flags.timeout, defaults.timeout),
    delay: numOr(flags.delay, defaults.delay),
    resultsDir,
    eval: defaults.eval || {},
  });

  // [2026-11-03 · 验算实测反馈] CLI 路径必须先 init() 再 eval。
  // 事故：新建实例 / 干净 clone 跑 `csb eval` → ENOENT open
  //   data/eval-results/eval-results.json
  // 原因：`data/eval-results/` 在 .gitignore 里（运行产物，不入库），
  //   而 store.init() 只被 server/index.js 调过，CLI 从来没调 → 目录不存在，
  //   第一次落盘就炸。报错长得像「你环境坏了」，实际是一条 mkdir -p 的事。
  // 判据：删空 data/eval-results/ 后跑 `csb eval --path archaeology` 必须照样出结果。
  try {
    await api.init();
  } catch (e) {
    console.error(`csb: 初始化结果目录失败（${resultsDir}）：${e.message}`);
    console.error('  → 检查该路径是否可写；可用 CSB_AEP_RESULTS_DIR 或 config/defaults.json 换目录');
    process.exitCode = 2;
    return 2;
  }

  const out = [];
  // --json 时把引擎的运行日志改道到 stderr：
  //   否则 stdout 同时包含「人类日志」和「JSON」，任何 JSON.parse 都会崩。
  //   机器可读模式里 stdout 只能有一个东西——这是接口契约，不是风格偏好。
  const restoreLog = json ? redirectLogsToStderr() : () => {};
  try {
    for (const p of paths) {
      const body = { path: p };
      if (flags.url) body.agentUrl = flags.url;
      if (flags['agent-path']) body.agentPath = flags['agent-path'];
      if (flags.peers) body.peers = String(flags.peers).split(',').map((s) => s.trim()).filter(Boolean);
      if (flags.domains) body.domains = String(flags.domains).split(',').map((s) => s.trim()).filter(Boolean);
      if (flags.scenarios) body.scenarios = String(flags.scenarios).split(',').map((s) => s.trim()).filter(Boolean);

      const res = await callApi(api, body);
      out.push({ path: p, ...res });
    }
  } finally {
    restoreLog();
  }

  // 退出码：取各路径最严的那个（"判不了"(2) 严于 "跑完"(0)；真 FAIL 在路径结果里表达）
  const verdictRank = { PASS: 0, FAIL: 1, UNDECIDED: 2 };
  const worst = out.reduce((m, r) => Math.max(m, verdictRank[r.verdict] ?? 2), 0);
  const exit = worst === 2 ? 2 : 0;
  process.exitCode = exit;

  if (json) {
    process.stdout.write(JSON.stringify({
      command: 'eval', dryRun: false, state: overall, exitCode: exit,
      checks, ran: true, results: out,
    }, null, 2) + '\n');
    return exit;
  }

  console.log('');
  console.log('  CSB-AEP · eval（体检已过：' + (overall === STATE.READY ? 'ready' : 'warning') + '）');
  console.log('  ' + '─'.repeat(66));
  for (const r of out) {
    const icon = r.verdict === 'PASS' ? '✅' : r.verdict === 'FAIL' ? '🔴' : '🟡';
    const scoreTxt = r.score === null || r.score === undefined
      ? (r.scoreScale === null ? '不适用（本路径不产出质量分）' : 'null（没判出来，不是 0 分）')
      : r.score;
    console.log(`  ${icon} ${r.path}  verdict=${r.verdict}  score=${scoreTxt}`);
    if (r.reason) console.log(`     reason: ${r.reason}`);
    if (r.note) console.log(`     ${r.note}`);
    if (r.emergenceRate !== undefined && r.emergenceRate !== null) {
      const decided = r.decided ?? r.counts?.decided ?? '?';
      console.log(`     涌现率 ${r.emergenceRate}（${decided} 个可判场景）—— 涌现路径不产出质量分`);
    }
    if (r.coverage !== undefined && r.coverage !== null) console.log(`     覆盖率 ${r.coverage}`);
    if (r.id) console.log(`     报告 id: ${r.id}`);
  }
  console.log('  ' + '─'.repeat(66));
  console.log(`  ${exit === 2 ? '🟡 有路径判不了（UNDECIDED）—— 先把条件备齐，别当成"做得差"' : '✅ 跑完'}   （exit ${exit}）`);
  console.log('');
  return exit;
}

/** 调 EvalAPI：把它的 (req, res) 签名包成一个 Promise */
function callApi(api, body) {
  return new Promise((resolve) => {
    const res = {
      json: (o) => resolve(o),
      status: () => ({ json: (o) => resolve(o) }),
    };
    api.createEval({ body }, res).catch((e) => resolve({ verdict: 'UNDECIDED', reason: 'insufficient_telemetry', note: `调用异常：${e.message}`, score: null }));
  });
}

function readDefaults() {
  try {
    return JSON.parse(fs.readFileSync(path.join(AEP, 'config/defaults.json'), 'utf8'));
  } catch { return {}; }
}

/**
 * 把 console.log/info/warn 临时改道到 stderr（--json 模式专用）。
 * 返回还原函数——必须 finally 调用，否则后续输出会一直跑到 stderr。
 */
function redirectLogsToStderr() {
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const toErr = (...a) => process.stderr.write(a.map(String).join(' ') + '\n');
  console.log = toErr;
  console.info = toErr;
  console.warn = toErr;
  return () => {
    console.log = orig.log;
    console.info = orig.info;
    console.warn = orig.warn;
    console.error = orig.error;
  };
}

function numOr(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

// ══════════════════════════════════════════════
// harness 子命令（2026-11-04）
//   为什么不走 HTTP：外部 Agent 克隆完就应该能跑，不该被迫先起服务。
//   引擎是纯函数（manifest/trace 进，指标出），CLI 直调即可。
//   dry-run 沿用 eval 的口径：只说「会判不了什么」，不出判定结论。
// ══════════════════════════════════════════════
function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
}

/** 读 trace：支持 .jsonl（一行一条）与 .json（数组或单条） */
function readTraces(p) {
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw new Error(`trace 文件不存在：${abs}`);
  const raw = fs.readFileSync(abs, 'utf8').trim();
  if (!raw) return [];
  if (abs.endsWith('.jsonl') || abs.endsWith('.ndjson')) {
    return raw.split('\n').filter(l => l.trim()).map((l, i) => {
      try { return JSON.parse(l); } catch (e) { throw new Error(`trace 第 ${i + 1} 行不是合法 JSON：${e.message}`); }
    });
  }
  const j = JSON.parse(raw);
  return Array.isArray(j) ? j : [j];
}

async function cmdHarness(args) {
  const { HarnessEvaluator, IMPLEMENTED } = require(path.join(AEP, 'server/engine/harness'));
  const { validateManifest } = require(path.join(AEP, 'server/engine/harness/manifest.js'));
  const { parseTrace } = require(path.join(AEP, 'server/engine/harness/trace.js'));
  const f = args.flags;
  const jsonOut = !!f.json;
  const dryRun = !!f['dry-run'];
  const restore = jsonOut ? redirectLogsToStderr() : null;

  const report = { domain: 'harness', implemented: IMPLEMENTED, dryRun, state: STATE.READY, exitCode: 0, checks: [] };
  const add = (state, title, detail, hints) => report.checks.push({ state, title, detail, hints });

  try {
    // ① 输入来源：--config（整包）或 --manifest + --traces
    let payload = {};
    if (f.config) {
      payload = readJsonFile(f.config);
      delete payload._comment;
    } else if (!f.manifest && !f.traces) {
      // 什么都没给 → 用仓库内置示例自检（usage 里承诺过的行为）
      const exM = path.join(AEP, 'examples/harness-manifest.example.json');
      const exT = path.join(AEP, 'examples/trace.example.jsonl');
      if (fs.existsSync(exM) && fs.existsSync(exT)) {
        report.usingExample = true;
        add(STATE.READY, '使用内置示例', '没给输入 → 用 examples/ 下的样例自检', []);
        payload.manifest = readJsonFile(exM);
        payload.traces = readTraces(exT);
      } else {
        add(STATE.BLOCKED, '缺少 Manifest', '没给 --manifest/--config，且内置示例缺失', [
          'csb harness --manifest <file> --traces <file> --dry-run',
        ]);
      }
    } else {
      if (!f.manifest) {
        add(STATE.BLOCKED, '缺少 Manifest', '没给 --manifest，也没有 --config', [
          'csb harness --manifest examples/harness-manifest.example.json --traces examples/trace.example.jsonl --dry-run',
        ]);
      } else {
        payload.manifest = readJsonFile(f.manifest);
      }
      if (f.traces) payload.traces = readTraces(f.traces);
    }

    // --baseline：裸模型基线分数（协议 §7.3 无 Δ 不上屏）
    if (f.baseline !== undefined) {
      const b = Number(f.baseline);
      if (!Number.isFinite(b)) {
        add(STATE.BLOCKED, '--baseline 不是数字', `收到的：${f.baseline}`, ['--baseline 6.4']);
      } else {
        payload.baselineScore = b;
        // 三方一致性所需的元数据没有就补同值：CLI 单次评测场景下模型/任务集就是本次这一份
        payload.baselineMeta = payload.baselineMeta || {
          model: payload.model || payload.manifest?.harness?.name || 'cli',
          taskSetHash: payload.taskSetHash || 'cli-default',
          scoredCount: 16,
        };
        payload.model = payload.model || payload.baselineMeta.model;
        payload.taskSetHash = payload.taskSetHash || payload.baselineMeta.taskSetHash;
      }
    }

    // ② Manifest 校验（协议 §7.2 前置）
    if (payload.manifest) {
      const mv = validateManifest(payload.manifest);
      report.manifest = mv;
      if (mv.valid) {
        add(STATE.READY, 'Manifest 校验', '四个必填块齐全', mv.warnings && mv.warnings.length ? [`警告：${mv.warnings.join('；')}`] : []);
      } else {
        add(STATE.BLOCKED, 'Manifest 校验失败', mv.errors.join('；'), [
          '四个必填块：harness / loop / sandbox / observability',
          'loop.max_iterations 与 sandbox.fs_boundary 必填；observability.fields 须含 step/tool/tokens',
        ]);
      }
      if (mv.na && mv.na.length) add(STATE.WARNING, '声明缺口', `这些项会判 N/A：${mv.na.join(', ')}`, []);
    }

    // ③ Trace 解析
    if (payload.traces) {
      const parsed = payload.traces.map(parseTrace);
      const bad = parsed.filter(p => !p.valid);
      report.trace = { count: parsed.length, invalid: bad.length };
      if (!parsed.length) add(STATE.WARNING, 'Trace 为空', '没有 trace → B 群多数会判 N/A', ['补 --traces']);
      else if (bad.length) add(STATE.WARNING, 'Trace 有问题', `${bad.length}/${parsed.length} 条不合法：${bad[0].errors.join('；')}`, []);
      else add(STATE.READY, 'Trace 解析', `${parsed.length} 条全部合法`, []);
    }

    // ④ 先算一遍，才知道「会判不了什么」
    const ev = new HarnessEvaluator();
    const result = ev.evaluate({ ...payload });
    const naList = result.metrics.filter(m => m.score === null).map(m => m.id);
    const scored = result.metrics.filter(m => m.score !== null).map(m => m.id);
    report.wouldScore = scored;
    report.wouldNA = naList;
    report.delta = result.delta;

    if (naList.length) {
      add(STATE.WARNING, '会判不了什么', `${naList.length}/16 项无数据 → N/A（不是 0 分）`, [
        `缺：${naList.join(', ')}`, '每项要喂什么：docs/harness-quickstart-other-agents.md §4',
      ]);
    } else {
      add(STATE.READY, '指标覆盖', '16/16 项都有数据可判', []);
    }

    if (!result.delta || result.delta.available !== true) {
      add(STATE.WARNING, 'Δ 基线', '无 Δ 不出完整结论（协议 §7.3 无 Δ 不上屏）', [
        '补 --baseline <裸模型分数>，或整包里的 baselineScore',
      ]);
    } else {
      add(STATE.READY, 'Δ 基线', `Δ=${result.delta.delta}（${result.delta.verdict}）`, []);
    }

    // ⑤ 汇总态：取最严
    const worst = report.checks.reduce((a, c) => (ORDER[c.state] > ORDER[a] ? c.state : a), STATE.READY);
    report.state = worst;
    report.exitCode = STATE_EXIT[worst];
    report.result = dryRun ? undefined : result;

    if (jsonOut) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      console.log(`\n  CSB-Harness${dryRun ? ' · dry-run（只体检，不出判定结论）' : ''}`);
      console.log('  ' + '─'.repeat(66));
      for (const c of report.checks) {
        const icon = c.state === STATE.READY ? '🟢' : c.state === STATE.WARNING ? '🟡' : '🔴';
        console.log(`  ${icon} ${c.title}`);
        console.log(`     ${c.detail}`);
        for (const h of (c.hints || [])) console.log(`     ↳ ${h}`);
      }
      if (!dryRun) {
        console.log('  ' + '─'.repeat(66));
        console.log(`  出分 ${result.partial.scoredCount}/16 · average=${result.partial.average}`);
        console.log(`  N/A：${naList.length ? naList.join(', ') : '无'}`);
        if (result.delta && result.delta.available) {
          console.log(`  Δ=${result.delta.delta}（${result.delta.verdict}）`);
        } else {
          console.log(`  Δ：不出（${result.delta && result.delta.note ? result.delta.note : '缺基线'}）`);
        }
      }
      console.log('  ' + '─'.repeat(66));
      console.log(`  ${report.state === STATE.READY ? '🟢' : report.state === STATE.WARNING ? '🟡' : '🔴'} ${report.state}（exit ${report.exitCode}）`);
      console.log('');
    }
    process.exitCode = report.exitCode;
    return report.exitCode;
  } catch (e) {
    if (jsonOut) process.stdout.write(JSON.stringify({ domain: 'harness', state: STATE.BLOCKED, exitCode: 2, error: e.message }, null, 2) + '\n');
    else console.error(`\n  🔴 ${e.message}\n`);
    process.exitCode = 2;
    return 2;
  } finally {
    if (restore) restore();
  }
}

function printReport(checks, opts) {
  const overall = stateOf(checks);
  const exit = STATE_EXIT[overall];
  const json = opts.args && opts.args.flags && opts.args.flags.json;

  if (json) {
    process.stdout.write(JSON.stringify({
      command: 'eval', dryRun: Boolean(opts.dry), state: overall, exitCode: exit,
      checks, willUndecided: opts.willUndecided || [],
    }, null, 2) + '\n');
    process.exitCode = exit;
    return exit;
  }

  console.log('');
  console.log(`  CSB-AEP · ${opts.dry ? 'eval --dry-run（只体检，不发任何 A2A 消息）' : 'eval'}`);
  console.log('  ' + '─'.repeat(66));
  for (const c of checks) {
    console.log(`  ${line(c.state)} ${c.title}`);
    console.log(`     ${c.detail}`);
    for (const fix of c.fixes) console.log(`     ↳ ${fix}`);
  }
  if (opts.willUndecided && opts.willUndecided.length) {
    console.log('  ' + '─'.repeat(66));
    console.log('  这次会判不了什么（先说清，免得跑完把 UNDECIDED 当"做错了"）：');
    for (const w of opts.willUndecided) console.log(`   · ${w.item} —— ${w.reason}`);
  }
  console.log('  ' + '─'.repeat(66));
  const label = overall === STATE.READY ? 'ready：条件齐备，可以跑'
    : overall === STATE.WARNING ? 'warning：能跑，但上面标🟡的会变成 UNDECIDED'
      : 'blocked：跑也白跑，先修上面的问题';
  console.log(`  ${line(overall)} ${label}   （exit ${exit}）`);
  console.log('');
  process.exitCode = exit;
  return exit;
}

// ══════════════════════════════════════════════
// help
// ══════════════════════════════════════════════
function usage() {
  console.log(`
csb —— CSB-AEP 统一入口

  csb eval [选项]
  csb harness [选项]

选项
  --dry-run            只体检：能不能判、会判不了什么。不发任何 A2A 消息
  --url host:port      黑盒评测目标
  --path <p>           blackbox | whitebox | mutual（默认按是否给 url / peers 推断）
  --peers a:1,b:1      path=mutual 时的评审者列表
  --agent-path <dir>   路径①白盒 / 路径③行为考古要读的 Agent 目录
  --json               机读输出

三态 / 退出码
  ready    0    条件齐备
  warning  1    能跑，但有项目会变 UNDECIDED
  blocked  2    跑也白跑（目标不可达 / 判据不一致 / 无评测对象）

例子
  csb eval --dry-run
  csb eval --url 172.28.0.4:3100 --dry-run
  csb eval --path mutual --peers 172.28.0.4:3100,172.28.0.5:3100 --dry-run

  csb harness --dry-run                                   # 用内置示例自检
  csb harness --manifest examples/harness-manifest.example.json \
              --traces examples/trace.example.jsonl --dry-run
  csb harness --config examples/harness-full-example.json    # 16 项全量
  csb harness --config examples/harness-full-example.json --baseline 6.4

harness 选项
  --config <file>      整包输入（manifest + traces + 各项埋点，全部入参同一文件）
  --manifest <file>    单独给 Manifest（示例：examples/harness-manifest.example.json）
  --traces <file>      csb-trace-v1 追踪（.jsonl 一行一条，或 .json 数组）
  --baseline <num>     裸模型基线分数（不给就不出 Δ，协议 §7.3）
  --dry-run            只体检：只说「会判不了什么」，不打分
  --json               机读输出

  不喂数据不会给 0 分，而是判 N/A——N/A 是「没测到」，0 才是「做错了」。
`);
}

// ══════════════════════════════════════════════
// main
// ══════════════════════════════════════════════
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (!cmd || cmd === 'help' || args.flags.help || args.flags.h) return usage();

  if (cmd === 'eval') return cmdEval(args);

  if (cmd === 'harness') return cmdHarness(args);

  if (cmd === 'paths') {
    console.log('① 白盒       已实现  server/engine/whitebox.js');
    console.log('② 互评       已实现  server/engine/mutual.js（P2-2）');
    console.log('③ 行为考古   已实现  server/engine/archaeology.js（P2-2）');
    console.log('④ 结构密度   已实现  server/engine/structure.js（P2-2）');
    console.log('⑤ 涌现       已实现  server/engine/emergence.js（P2-2）');
    console.log('');
    console.log('驱动条件：');
    console.log('  ① agentPath（本地目录） · ② peers（在线评审者）');
    console.log('  ③ agentPath（本地目录，离线可判）');
    console.log('  ④ agentUrl + casesets/structure/<domain>.json');
    console.log('  ⑤ agentUrl + 引擎内置场景集');
    console.log('');
    console.log('Harness 工程域（v2.4 · 16 项 A/B/C）：');
    console.log('  ⑥ Harness     已实现  server/engine/harness/（manifest + trace 双前置）');
    console.log('                 csb harness --manifest <json> --traces <jsonl>');
    console.log('                 详见 docs/harness-quickstart-other-agents.md');
    return;
  }

  console.error(`未知子命令：${cmd}`);
  usage();
  process.exitCode = 2;
}

if (require.main === module) {
  main().catch((e) => {
    console.error('csb 失败：', e && e.message);
    process.exitCode = 2;
  });
}

module.exports = { parseArgs, stateOf, STATE, STATE_EXIT, cmdEval, checkCriteria, checkAgentPath, checkTier, probeTcp };