/**
 * A2A 协议标准检查器
 * 检查 Agent 是否符合 A2A v0.6 协议
 */
const http = require('http');
// [2026-11-02 P0-2] 三态内核：不可达/上游失败 ≠ 检查项不通过
const { VERDICT, UNDECIDED_REASON } = require('../engine/verdict');

const path = require('path');
const fs = require('fs');
// 【M-3 代码-数据分离】用例数据外置到 casesets/protocol/a2a-v06.json
const CASESET_DIR = process.env.AEP_CASESET_DIR || path.join(__dirname, '..', '..', 'casesets');
function _loadA2AChecks() {
  const file = path.join(CASESET_DIR, 'protocol', 'a2a-v06.json');
  if (!fs.existsSync(file)) throw new Error(`[M-3] A2A 协议检查集缺失：${file}`);
  const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!Array.isArray(data)) throw new Error(`[M-3] A2A 检查集格式错误：${file}`);
  return data;
}
const A2A_V06_CHECKS = _loadA2AChecks();

class A2AChecker {
  constructor(timeout = 10000) {
    this.timeout = timeout;
  }

  /**
   * 获取 Agent Card
   */
  async fetchAgentCard(baseUrl) {
    return new Promise((resolve, reject) => {
      const url = new URL('/.well-known/agent-card.json', baseUrl);
      
      const doFetch = (fetchUrl) => {
        const client = fetchUrl.protocol === 'https:' ? require('https') : require('http');
        client.get(fetchUrl, (res) => {
          if ([301, 302, 307].includes(res.statusCode) && res.headers.location) {
            return doFetch(new URL(res.headers.location, fetchUrl));
          }
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('end', () => {
            try {
              resolve({ statusCode: res.statusCode, data: JSON.parse(data), raw: data });
            } catch (e) {
              resolve({ statusCode: res.statusCode, data: null, raw: data, error: e.message });
            }
          });
        }).on('error', reject);
      };

      doFetch(url);
    });
  }

  /**
   * 发送 JSON-RPC 请求
   */
  async sendJsonRpc(baseUrl, method, params) {
    return new Promise((resolve, reject) => {
      const url = new URL('/a2a/json-rpc', baseUrl);
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: `check_${Date.now()}`,
        method,
        params,
      });

      const req = require('http').request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: this.timeout,
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, data: JSON.parse(data) });
          } catch (e) {
            resolve({ statusCode: res.statusCode, data: null, raw: data });
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.write(payload);
      req.end();
    });
  }

  /**
   * 运行所有 A2A 检查
   */
  async runAllChecks(baseUrl) {
    const results = [];
    let cardData = null;

    // 1. Agent Card 可达性
    let cardUnreachable = false;
    try {
      const card = await this.fetchAgentCard(baseUrl);
      cardData = card.data;
      results.push({
        id: 'card-reachable',
        pass: card.statusCode === 200 && card.data !== null,
        detail: `HTTP ${card.statusCode}`,
        score: (card.statusCode === 200 && card.data !== null) ? 100 : 0,
      });
    } catch (e) {
      cardUnreachable = true;
      // [P0-2] Agent Card 取不到 = 没测到，不是"卡片不合格"
      results.push({
        id: 'card-reachable',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: e.message,
        score: null,
      });
    }

    // 2. Agent Card 有效 JSON
    if (cardUnreachable) {
      // [P0-2] 卡片没取到就无从判"是否有效 JSON"——不能说它解析失败
      results.push({
        id: 'card-valid-json',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: '无法检查（Agent Card 未取到）',
        score: null,
      });
    } else {
      results.push({
        id: 'card-valid-json',
        pass: cardData !== null,
        detail: cardData ? '有效 JSON' : '解析失败',
        score: cardData ? 100 : 0,
      });
    }

    // 3. Agent Card 必要字段
    if (cardData) {
      const requiredFields = ['name', 'version', 'endpoints'];
      const missingFields = requiredFields.filter(f => !cardData[f]);
      results.push({
        id: 'card-required-fields',
        pass: missingFields.length === 0,
        detail: missingFields.length === 0 ? '包含所有必要字段' : `缺少: ${missingFields.join(', ')}`,
        score: missingFields.length === 0 ? 100 : Math.max(0, 100 - missingFields.length * 30),
      });
    } else {
      results.push({
        id: 'card-required-fields',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: '无法检查（Agent Card 不可用）',
        score: null,
      });
    }

    // 4. JSON-RPC 端点
    try {
      const rpc = await this.sendJsonRpc(baseUrl, 'tasks/get', { id: 'nonexistent' });
      results.push({
        id: 'jsonrpc-endpoint',
        pass: rpc.statusCode === 200 || rpc.statusCode === 500,
        detail: `HTTP ${rpc.statusCode}`,
        score: (rpc.statusCode === 200 || rpc.statusCode === 500) ? 100 : 0,
      });
    } catch (e) {
      results.push({
        id: 'jsonrpc-endpoint',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: e.message,
        score: null,
      });
    }

    // 5. 任务创建
    try {
      const create = await this.sendJsonRpc(baseUrl, 'tasks/send', {
        id: `eval_test_${Date.now()}`,
        message: {
          role: 'user',
          parts: [{ text: 'A2A 协议兼容性测试' }],
        },
      });
      const hasTask = create.data && create.data.result && create.data.result.task;
      results.push({
        id: 'task-create',
        pass: hasTask || create.statusCode === 200,
        detail: hasTask ? '任务创建成功' : `HTTP ${create.statusCode}`,
        score: (hasTask || create.statusCode === 200) ? 100 : 0,
      });

      // 6. 任务响应有效性
      if (hasTask) {
        const task = create.data.result.task;
        const hasResponse = task.history && task.history.length > 1;
        results.push({
          id: 'task-response',
          pass: hasResponse,
          detail: hasResponse ? `收到 ${task.history.length} 条消息` : '无响应消息',
          score: hasResponse ? 100 : 30,
        });
      } else {
        results.push({
          id: 'task-response',
          pass: null,
          status: VERDICT.UNDECIDED,
          reason: UNDECIDED_REASON.UNREACHABLE,
          detail: '无法检查（任务创建失败）',
          score: null,
        });
      }
    } catch (e) {
      // [P0-2] 任务建不起来 = 没测到，不是"任务生命周期不合格"
      results.push({
        id: 'task-create',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: e.message,
        score: null,
      });
      results.push({
        id: 'task-response',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: '无法检查',
        score: null,
      });
    }

    // 7. 错误处理
    try {
      const errReq = await this.sendJsonRpc(baseUrl, 'invalid/method', {});
      const hasError = errReq.data && errReq.data.error;
      results.push({
        id: 'error-handling',
        pass: hasError,
        detail: hasError ? '返回标准错误格式' : '未返回错误',
        score: hasError ? 100 : 20,
      });
    } catch (e) {
      // [P0-2] 请求发不出去 ≠ 错误处理不合格
      results.push({
        id: 'error-handling',
        pass: null,
        status: VERDICT.UNDECIDED,
        reason: UNDECIDED_REASON.UNREACHABLE,
        detail: e.message,
        score: null,
      });
    }

    return results;
  }

  /**
   * 计算 A2A 兼容性得分
   */
  calculateScore(checkResults) {
    let totalWeight = 0;
    let weightedScore = 0;

    for (const check of checkResults) {
      // AEP-36（2026-12-04）：UNDECIDED 不进分母（与 BlackBoxEngine.calculateScore 同口径）
      if (check.status === VERDICT.UNDECIDED || typeof check.score !== 'number') continue;
      const def = A2A_V06_CHECKS.find(c => c.id === check.id);
      if (def) {
        totalWeight += def.weight;
        weightedScore += (check.score / 100) * def.weight;
      }
    }

    // 全都没测到 → null（不是 0）
    return totalWeight > 0 ? Math.round((weightedScore / totalWeight) * 100) / 10 : null;
  }
}

module.exports = { A2AChecker, A2A_V06_CHECKS };
