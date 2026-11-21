// Agents Chat Portable - 零依赖 HTTP 服务
// 启动：node app/server.js [--port 3456]
const APP_VERSION = require('../package.json').version; // 单源版本：与 package.json 始终一致（页面互检/更新检查共用）
const { checkLatest, UPDATE_COMMAND } = require('./lib/updatecheck');
const { notifyDone } = require('./lib/notify');
const auth = require('./lib/auth');
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { spawn } = require('child_process');
const attachment = require('./lib/attachment');
const attachmentConfig = require('./lib/attachment-config');

// 从本地持久化配置构建附件解析 opts（前端配置面板写入 .data/attachment-config.json）
function buildAttOpts() {
  const o = attachmentConfig.toOpts(attachmentConfig.loadConfig());
  o.maxFiles = Number(process.env.AGENTS_CHAT_ATT_MAX_FILES) || 5;
  o.maxBytes = (Number(process.env.AGENTS_CHAT_ATT_MAX_BYTES) || 10) * 1024 * 1024;
  o.timeoutMs = Number(process.env.AGENTS_CHAT_ATT_TIMEOUT_MS) || 120000;
  return o;
}

// 单聊附件分类：opencode 原生可经 -f 直读的扩展名（文本/代码/标记/图片）；
// 其余（PDF/Word/Excel/PPT 等二进制）需走解析模块转文本注入 prompt
const NATIVE_ATT_EXT = new Set([
  'txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'log', 'yaml', 'yml',
  'html', 'htm', 'css', 'scss', 'less', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'java',
  'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'kt', 'kts',
  'sh', 'bash', 'zsh', 'ps1', 'sql', 'r', 'lua', 'pl', 'pm', 'scala', 'dart', 'vue', 'svelte',
  'toml', 'ini', 'cfg', 'conf', 'env', 'gitignore', 'dockerfile', 'makefile', 'cmake',
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'tiff', 'tif', 'svg'
]);
// 需要视觉模型识图的原生扩展（与 attachment.js 的 IMAGE_EXT 保持一致的判定口径）
const IMAGE_EXT_FOR_ATT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
function isNativeExt(ext) { return NATIVE_ATT_EXT.has(String(ext || '').toLowerCase()); }

// 单文件 exe 无控制台（--windows-hide-console）时 stdout 可能不可写：
// 把 console.* 重定向到数据目录 agents-chat.log（>2MB 滚动到 .1），出错有迹可循。
// 必须在任何 console 调用前执行；仅 standalone 形态且写入探测失败时启用。
(function setupHeadlessLogging() {
  if (process.env.AGENTS_CHAT_STANDALONE !== '1') return;
  let writable = true;
  try { if (!process.stdout || typeof process.stdout.write !== 'function') writable = false; else process.stdout.write(''); }
  catch { writable = false; }
  if (writable) return;
  try {
    const dir = process.env.AGENTS_CHAT_DATA || path.join(path.dirname(process.execPath), '.data');
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'agents-chat.log');
    try { if (fs.statSync(logPath).size > 2 * 1024 * 1024) fs.renameSync(logPath, logPath + '.1'); } catch { /* 新文件 */ }
    const stream = fs.createWriteStream(logPath, { flags: 'a' });
    const fmt = (args) => args.map(a => typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()).join(' ') + '\n';
    console.log = (...a) => { try { stream.write(fmt(a)); } catch { /* ignore */ } };
    console.warn = console.error = console.log;
  } catch { /* 日志系统自身失败：静默，服务照常 */ }
})();

// 首先加载 .env（行为开关配置）：
// 1) 数据目录 .env（npm/exe 形态用户配置处：~/.agents-chat/.env 或 exe 旁 .data/.env，优先）
// 2) 程序根目录 .env（源码开发形态）
const { loadEnv } = require('./lib/env');
const ROOT_DIR = path.join(__dirname, '..');
const ENV_DATA_DIR = process.env.AGENTS_CHAT_DATA
  || (process.env.AGENTS_CHAT_STANDALONE === '1' && process.execPath ? path.join(path.dirname(process.execPath), '.data') : '');
loadEnv(path.join(ENV_DATA_DIR || path.join(ROOT_DIR, '.data'), '.env'));
loadEnv(path.join(ROOT_DIR, '.env'));

// ---------- 日志 tee：控制台输出同时写入 .data/server.log ----------
const LOG_DIR = process.env.AGENTS_CHAT_DATA || path.join(ROOT_DIR, '.data');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch { /* ignore */ }
const LOG_PATH = path.join(LOG_DIR, 'server.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024; // 单文件 5MB 滚动：常驻/定时任务长跑不无限增长
function logRotateIfNeeded() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > LOG_MAX_BYTES) fs.renameSync(LOG_PATH, LOG_PATH + '.1'); // 保留一代，旧的 .1 被覆盖
  } catch { /* 无文件 */ }
}
try { logRotateIfNeeded(); fs.writeFileSync(LOG_PATH, `=== Agents Chat started ${new Date().toISOString()} ===\n`); } catch { /* ignore */ }
function teeWrite(args) {
  try {
    const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n';
    const tmp = LOG_PATH + '.tmp';
    fs.writeFileSync(tmp, line, 'utf8');
    fs.renameSync(tmp, LOG_PATH); // 同一文件系统 rename 是原子的，进程中断不会留下半截日志
  } catch { /* 日志写入失败不影响服务 */ }
}
const origLog = console.log.bind(console);
const origErr = console.error.bind(console);
console.log = (...args) => { origLog(...args); teeWrite(args); };
console.error = (...args) => { origErr(...args); teeWrite(args); };
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.stack || err);
});

const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : (process.env.PORT || 3456));
const PUBLIC_DIR = path.join(__dirname, 'public');
const store = require('./lib/store');
const { runAgent, resolveRunner, missingHint, stopScope, stopAllChildren } = require('./lib/agent');
const teamgen = require('./lib/teamgen');
const planner = require('./lib/planner');
let suggestInFlight = false; // AI 组队生成互斥：同刻仅一个（内核单次调用，防并发浪费）
const plannerLocks = new Set(); // AI 编排按会话互斥（每会话同时一个内核调用）
const { runButler, runMentioned, runRoundtable, runDivide, runTasks, runSingleTask, prepareRerun, buildDivideHistory } = require('./lib/orchestrator');
const feishu = require('./lib/bridge-feishu'); // 飞书 IM 桥接（WS 长连接，可选启用）
const mcpCfg = require('./lib/mcp'); // MCP 工具服务器配置（读写内核配置 mcp 字段）
const refs = require('./lib/refs'); // 参考资料（任务/会话知识库轻量注入）
const dag = require('./lib/dag'); // 任务依赖 DAG 调度器
const oc = require('./lib/oc');
const memoryMod = require('./lib/memory');
const { CardStore, runner: cardRunner, sseSubscribe, MAX_PARALLEL, wouldCycle } = require('./lib/cards');

// ---------- 人工审批关卡：orchestrator 暂停等待用户放行（方案/交付），SSE 断线后可经 /api/approvals 恢复 ----------
// 落盘持久化（.data/pending-approvals.json）：进程重启后未决审批标记中断，前端引导断点重跑（借鉴 tutti ADR 0006）
const pendingApprovals = new Map(); // approvalId -> {kind,label,taskId,runId,resolve,timer,createdAt,seq}
const interruptedApprovals = new Map(); // approvalId -> 落盘记录（上次进程中断遗留，仅展示与引导，不阻塞自动退出）
const APPROVAL_TIMEOUT_MS = Number(process.env.AGENTS_CHAT_APPROVAL_TIMEOUT_MS) > 0
  ? Number(process.env.AGENTS_CHAT_APPROVAL_TIMEOUT_MS) : 600000; // 默认 10 分钟未审批视为拒绝
let approvalSeqCounter = 0; // 审批短编号（飞书桥接用：/approve 3 比完整 id 好记）

function nextApprovalSeq() { approvalSeqCounter += 1; return approvalSeqCounter; }
// 短编号 → 审批记录（飞书 /approve N /reject N）
function findApprovalBySeq(num) {
  for (const [id, a] of pendingApprovals) { if (a.seq === num) return [id, a]; }
  return [null, null];
}

// emitFn：延迟取当前 SSE 发射器（审批触发时流已建立）；requestApproval(kind,label,taskId,runId)
// 返回的 promise 附带 approvalId（approvalGate 编排停止时据此取消未决记录，防残留）
function makeRequestApproval(emitFn) {
  return (kind, label, taskId, runId) => {
    const id = 'apr-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    const createdAt = new Date().toISOString();
    const seq = nextApprovalSeq();
    const p = new Promise((resolve) => {
      const timer = setTimeout(() => finishApproval(id, false, true), APPROVAL_TIMEOUT_MS);
      pendingApprovals.set(id, { kind, label, taskId: taskId || '', runId: runId || '', resolve, timer, createdAt, seq });
      try {
        store.savePendingApproval(id, { kind, label, taskId: taskId || '', runId: runId || '', createdAt, deadline: new Date(Date.now() + APPROVAL_TIMEOUT_MS).toISOString(), status: 'pending' });
      } catch (e) { console.error('[approval] 落盘失败:', e && e.message); }
      try { if (typeof emitFn === 'function') emitFn()({ type: 'approval_required', approvalId: id, kind, label, taskId: taskId || '', runId: runId || '' }); } catch { /* SSE 已断开：刷新后经 /api/approvals 恢复 */ }
      try {
        if (feishu.isRunning()) {
          const card = feishu.buildApprovalCard({ seq, kind, label, timeoutMin: Math.round(APPROVAL_TIMEOUT_MS / 60000) });
          (async () => {
            const sent = await feishu.notifyCard(card);
            if (!sent) await feishu.notify(`⏸ 待审批 #${seq}\n${label || kind}\n回复 /approve ${seq} 通过，/reject ${seq} 驳回`);
          })().catch(() => { /* 卡片与文本兜底均失败：忽略 */ });
        }
      } catch { /* 桥接未启用或构建失败均忽略 */ }
    });
    return Object.assign(p, { approvalId: id });
  };
}
// 取消未决审批（编排被手动停止时调用；记录已处理则无副作用）
function cancelApproval(id) { return finishApproval(String(id || ''), false, false); }
function finishApproval(id, approved, timedOut) {
  const a = pendingApprovals.get(id);
  if (!a) return null;
  clearTimeout(a.timer);
  pendingApprovals.delete(id);
  try { store.removePendingApproval(id); } catch { /* ignore */ }
  a.resolve(approved === true ? true : (typeof approved === 'string' && approved ? approved : false)); // 三态：true/false/'retry'|'single'|'abort'
  return { ...a, timedOut: !!timedOut };
}
// 启动恢复：上次进程未决审批 → 标记中断（编排已随进程终止无法续接，引导断点重跑）；超时项直接清除
(function restoreApprovalsOnBoot() {
  try {
    const saved = store.getPendingApprovals();
    const now = Date.now();
    let n = 0;
    for (const [id, rec] of Object.entries(saved)) {
      if (rec && rec.status === 'interrupted') { interruptedApprovals.set(id, rec); continue; }
      if (rec && rec.deadline && Date.parse(rec.deadline) <= now) {
        try { store.removePendingApproval(id); } catch { /* ignore */ }
        continue;
      }
      const interruptedAt = new Date().toISOString();
      const rec2 = { ...(rec || {}), status: 'interrupted', interruptedAt };
      interruptedApprovals.set(id, rec2);
      try { store.markApprovalInterrupted(id, interruptedAt); } catch { /* ignore */ }
      n++;
    }
    if (n) console.log(`[approval] ${n} 条上次未决审批已标记中断（审批面板可断点重跑或忽略）`);
  } catch (e) { console.error('[approval] 启动恢复失败:', e && (e.message || e)); }
})();
// 启动恢复：上次进程在途 claim → 标记 interrupted（编排已随进程终止；同 clientSubmitId 重试时
// claimIdempotency 会清除该记录并放行重新发起，避免「崩溃后同 ID 永远 409」）
(function restoreClaimsOnBoot() {
  try {
    let n = 0;
    for (const [cid, c] of Object.entries(store.getClaims())) {
      if (c && c.status === 'pending') {
        store.upsertClaim(cid, { status: 'interrupted' });
        n++;
      }
    }
    if (n) console.log(`[idempotency] ${n} 条上次在途提交已标记中断（同 ID 重试将重新发起）`);
  } catch (e) { console.error('[idempotency] 启动恢复失败:', e && (e.message || e)); }
})();

// ---------- 幂等提交：执行类 API 带 clientSubmitId 时先落 claim，响应丢失后重试不重复派发（借鉴 tutti SubmitClaim） ----------
// pending → 409（在途不二派）；done/failed → 返回原结果（replayed，不重复执行）；interrupted（上次进程重启遗留）→ 清除后放行重发
function claimIdempotency(body, scope) {
  const cid = String((body && body.clientSubmitId) || '').slice(0, 80);
  if (!cid) return { cid: '', ok: true };
  const existing = store.getClaims()[cid];
  if (existing) {
    if (existing.status === 'pending') {
      return { cid, ok: false, resp: { code: 409, data: { success: false, error: '该提交正在执行中（幂等去重，未重复派发）', claimStatus: 'pending' } } };
    }
    if (existing.status === 'done' || existing.status === 'failed') {
      const result = existing.result || {};
      return { cid, ok: false, resp: { code: 200, data: { success: existing.status === 'done', replayed: true, result, ...(existing.status === 'failed' ? { error: String(result.error || '上次执行失败') } : {}) } } };
    }
    store.deleteClaim(cid); // interrupted：上次进程重启遗留，允许重新发起
  }
  store.upsertClaim(cid, { scope, status: 'pending', createdAt: new Date().toISOString() });
  return { cid, ok: true };
}
function settleClaim(cid, ok, result) {
  if (!cid) return;
  store.upsertClaim(cid, { status: ok ? 'done' : 'failed', result: result || {} });
}
function settleClaimFail(cid, error) { settleClaim(cid, false, { error: String(error || '执行失败') }); }

// 审批模式：'off' | 'plan'（方案后）| 'verify'（交付前）| 'all'；config.approval 优先，其次 env 默认
function approvalSetting() {
  const v = String(store.getConfig().approval || process.env.AGENTS_CHAT_APPROVAL || 'off').toLowerCase();
  return ['off', 'plan', 'verify', 'all'].includes(v) ? v : 'off';
}

// ---------- 执行互斥与停止控制 ----------
// chat / tasks / solo 三个作用域各自单飞（防止双击或 API 直调并发执行）；
// 任务执行中仍可正常聊天，互不阻塞
const runLocks = { chat: false, tasks: false, solo: false };
// 停止令牌：每次停止递增，编排循环通过对比快照感知「执行期间被要求停止」
const stopTokens = { chat: 0, tasks: 0 };
// ---------- 插话（Steering）----------
// 执行期间用户消息入队，本轮结束后主循环 drain 续轮；solo 按会话隔离，chat/divide 共用主队列
const { SteerQueue } = require('./lib/steer');
const steerQueues = { solo: new Map(), chat: new SteerQueue() };
const getSoloSteerQueue = (sessionId) => {
  if (!steerQueues.solo.has(sessionId)) steerQueues.solo.set(sessionId, new SteerQueue());
  return steerQueues.solo.get(sessionId);
};
// 执行中的 SSE sendFn 注册表：插话端点借它向前端广播「已插话」提示（SSE 连接归属发起消息的那个请求）
const activeStreams = { solo: new Map(), chat: null }; // solo: sessionId -> sendFn; chat: sendFn | null
// 手动停止后由停止端点置位，主循环据此清空队列并退出续轮
const steerStopped = { solo: new Set(), chat: false };

// ---------- 飞书桥接 hooks：命令查询 + 派活（复用 runButler 编排，落独立分片 __feishu__） ----------
const FEISHU_TASK_ID = '__feishu__'; // 飞书派活落库独立分片，与网页群聊会话互相隔离
const feishuHooks = {
  runGroupChat: async (text, reply) => {
    if (runLocks.chat) { reply('⏳ 当前有编排任务在执行中，请稍后再试（可发 /status 查看状态）'); return; }
    const agents = store.getAgents();
    const butler = agents.find((a) => a.id === 'butler');
    const subAgents = agents.filter((a) => a.id !== 'butler');
    if (!butler) { reply('配置异常：管家智能体缺失，请在网页端检查配置'); return; }
    runLocks.chat = true;
    const myToken = ++stopTokens.chat;
    const persist = (m) => store.addMessage({ ...m, taskId: FEISHU_TASK_ID, timestamp: new Date().toISOString() });
    try {
      persist({ role: 'user', content: `【飞书】${text}` });
      const parts = [];
      const collector = (ev) => {
        try {
          if (ev.type === 'text' && ev.text) parts.push(ev.text);
          else if (ev.type === 'notice' && ev.content) parts.push(ev.content);
          else if (ev.type === 'error' && ev.content) parts.push('⚠ ' + ev.content);
        } catch { /* ignore */ }
      };
      await runButler(butler, subAgents, `【来自飞书的消息】${text}`, {
        taskId: FEISHU_TASK_ID, history: buildHistoryText(FEISHU_TASK_ID), scope: 'chat',
        isStopped: () => stopTokens.chat !== myToken,
        approval: approvalSetting(), requestApproval: makeRequestApproval(() => collector), cancelApproval
      }, collector, persist);
      const summary = parts.join('\n\n').trim();
      reply(summary ? `✅ 编排完成：\n${summary}` : '✅ 编排完成（无文本产出，详情见网页端）');
    } catch (e) {
      console.error('[feishu] 编排异常:', e && (e.stack || e));
      reply('任务执行异常：' + (e && e.message || e));
    } finally {
      runLocks.chat = false;
    }
  },
  listTasks: async () => {
    const tasks = store.getTasks();
    if (!tasks.length) return '当前没有任务';
    return ['📋 任务列表（前 10 条）：', ...tasks.slice(0, 10).map((t, i) => `${i + 1}. [${t.status || 'pending'}] ${t.title}`)].join('\n');
  },
  status: async () => {
    const lines = [
      `群聊编排：${runLocks.chat ? '🔄 执行中' : '空闲'}`,
      `单聊：${runLocks.solo ? '🔄 执行中' : '空闲'}`,
      `任务队列：${runLocks.tasks ? '🔄 执行中' : '空闲'}`
    ];
    if (pendingApprovals.size) lines.push(`待审批：${pendingApprovals.size} 项（/approvals 查看）`);
    return lines.join('\n');
  },
  stop: async () => {
    if (!runLocks.chat && !runLocks.solo && !runLocks.tasks) return '当前没有执行中的任务';
    const n = stopScope('chat') + stopScope('tasks') + stopScope('solo');
    stopTokens.chat += 1; stopTokens.tasks += 1;
    steerQueues.chat.clear();
    for (const id of [...pendingApprovals.keys()]) finishApproval(id, false, false);
    return `已请求停止（终止 ${n} 个子进程），稍后自动收尾`;
  },
  approvals: async () => {
    if (!pendingApprovals.size) return '当前没有待审批事项';
    return ['⏸ 待审批列表：', ...[...pendingApprovals.entries()].map(([, a]) => `#${a.seq} [${a.kind}] ${(a.label || '').slice(0, 60)}\n  通过：/approve ${a.seq}｜驳回：/reject ${a.seq}`)].join('\n');
  },
  resolveApproval: async (num, ok) => {
    const [id] = findApprovalBySeq(Number(num));
    if (!id) return `未找到编号 #${num} 的待审批（可能已处理或超时），用 /approvals 查看当前列表`;
    finishApproval(id, ok, false);
    return (ok ? '✅ 已通过审批 #' : '🚫 已驳回审批 #') + num;
  },
  // 交互卡片按钮回调分发（value={act,...}，见 bridge-feishu dispatchCardAction）
  cardAction: async (val) => {
    const act = val && val.act;
    if (act === 'approve' || act === 'reject') return feishuHooks.resolveApproval(val.n, act === 'approve');
    if (act === 'status') return feishuHooks.status();
    if (act === 'stop') return feishuHooks.stop();
    return '未知操作：' + String(act);
  }
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on('data', (c) => { buf += c; if (buf.length > 5 * 1024 * 1024) { req.destroy(); finish({}); } });
    req.on('end', () => {
      try { finish(JSON.parse(buf || '{}')); } catch { finish({}); }
    });
    // 客户端异常断开（超时/网络中断）：必须放行，否则运行锁永久卡死
    req.on('close', () => finish({}));
    req.on('error', () => finish({}));
  });
}

// 单文件 exe（bun compile）构建时由 scripts/build-exe.js 生成，内嵌全部页面资源；
// npm/源码运行时该文件不存在 → 走磁盘，开发模式改页面即时生效
let EMBEDDED_ASSETS = null;
try { EMBEDDED_ASSETS = require('./lib/embedded-assets'); } catch { /* 开发模式 */ }
const IS_STANDALONE = process.env.AGENTS_CHAT_STANDALONE === '1' || !!process.versions.bun; // 单文件 exe 形态（构建期注入标识）
const IS_DESKTOP = process.env.AGENTS_CHAT_DESKTOP === '1'; // Electron 桌面形态：内嵌窗口而非系统浏览器
const RELEASES_URL = 'https://github.com/iamsamyiok/agents-chat/releases/latest';

function serveStatic(res, filePath) {
  const base = path.basename(filePath);
  if (EMBEDDED_ASSETS && EMBEDDED_ASSETS[base] !== undefined) {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'text/html; charset=utf-8' });
    res.end(EMBEDDED_ASSETS[base]);
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

// SSE helper
// sseConns：活跃 SSE 连接计数（聊天/任务/终端），页面关闭后归零，供自动退出判断
// 注意：body 被 readBody 消费后 req 的 'close' 在部分 Node 版本不再触发，
// 因此以 res 的 'close'（响应结束或连接断开都触发）为准，双保险 + 幂等
let sseConns = 0;
function sse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  sseConns++;
  // 背压保护：慢客户端的写缓冲积压超 1MB 时主动断开（防内存无限堆积），客户端重连后经 init 补拉状态
  const send = (obj) => {
    try {
      if (res.writableLength > 1024 * 1024) { try { res.destroy(); } catch { /* ignore */ } return; }
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    } catch { /* closed */ }
  };
  // 心跳防止代理断开
  const hb = setInterval(() => {
    try {
      if (res.writableLength > 1024 * 1024) { res.destroy(); clearInterval(hb); return; }
      res.write(': hb\n\n');
    } catch { clearInterval(hb); }
  }, 15000);
  let closed = false;
  const onClose = () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    sseConns--;
  };
  req.on('close', onClose);
  res.on('close', onClose);
  return send;
}

// ---------- 页面全关自动退出（便携免维护体验） ----------
// 前端页面每 25s 心跳一次；所有页面关闭且无 SSE 连接、无审批等待、无编排执行后，
// 空闲约 1 分钟自动退出。例外：存在待触发的定时任务时保持存活（睡到任务触发后
// 再给 10 分钟执行宽限，全部触发完才允许退出），保证无人值守定时任务可靠执行。
// .env AGENTS_CHAT_AUTOSTOP=0 可完全关闭；桌面形态由窗口生命周期管理退出，恒关
const AUTOSTOP = IS_DESKTOP ? false : process.env.AGENTS_CHAT_AUTOSTOP !== '0';
const AUTOSTOP_IDLE_MS = Number(process.env.AGENTS_CHAT_AUTOSTOP_IDLE_MS) > 0
  ? Number(process.env.AGENTS_CHAT_AUTOSTOP_IDLE_MS)
  : 50 * 1000;
const SCHED_KEEPALIVE_GRACE_MS = 10 * 60 * 1000; // 定时任务触发后的执行宽限
let lastClientSeen = 0;
let everSeenClient = false;
function touchClient() {
  lastClientSeen = Date.now();
  everSeenClient = true;
}
function startAutoStop() {
  if (!AUTOSTOP) return;
  const timer = setInterval(() => {
    if (!everSeenClient) return;
    if (sseConns > 0 || pendingApprovals.size > 0 || runLocks.chat || runLocks.tasks || runLocks.solo) return;
    if (Date.now() - lastClientSeen < AUTOSTOP_IDLE_MS) return;
    if (store.getSchedEnabled()) {
      // 最近的待触发定时任务：未触发 → 推迟退出到触发点；已触发 → 推迟到执行宽限后
      const pendingSched = store.getTasks()
        .filter(t => t.kind === 'scheduled' && t.status === 'pending' && t.scheduledAt)
        .map(t => t.scheduledAt)
        .sort((a, b) => a - b)[0];
      if (pendingSched !== undefined) {
        // 未触发：睡到触发点；已到点（等待扫描/刚触发）：从现在起给执行宽限
        const deadline = Math.max(pendingSched, Date.now()) + SCHED_KEEPALIVE_GRACE_MS;
        if (Date.now() < deadline) return; // 保活：等定时任务触发/执行完成
      }
    }
    console.log('所有页面已关闭且空闲约 1 分钟，服务自动退出（重开 start 即可）');
    shutdown(0);
  }, 10000);
  timer.unref();
}

// ---------- 单聊模式：Web 终端（对接 OpenCode 等内核 CLI） ----------
// 零依赖实现：常驻 shell 进程 + SSE 下行输出 + POST 上行输入；
// 交互式 TUI（如直接运行 opencode）需要伪终端，本版先支持命令式使用（opencode run 等）
const termClients = new Set(); // 活跃终端 SSE 的 send 函数
let termProc = null;
let termBuf = [];              // 输出回放缓冲（重连/刷新后补回）
const TERM_BUF_MAX = 600;
function termCwd() {
  const gc = String(store.getConfig().globalCwd || '').trim();
  if (gc) { try { if (fs.existsSync(gc)) return gc; } catch { /* ignore */ } }
  return store.DATA_DIR;
}
// 终端输出清洗：去掉 ANSI 控制序列，避免网页端乱码
function termClean(s) {
  return String(s)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}
function termPush(raw) {
  const data = termClean(raw);
  if (!data) return;
  termBuf.push(data);
  if (termBuf.length > TERM_BUF_MAX) termBuf = termBuf.slice(termBuf.length - TERM_BUF_MAX);
  for (const send of termClients) send({ type: 'data', data });
}
function termShell() {
  if (termProc) return termProc;
  const isWin = process.platform === 'win32';
  const cmd = isWin ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/bash');
  try {
    termProc = spawn(cmd, isWin ? ['/Q'] : [], { cwd: termCwd(), env: process.env });
  } catch (err) {
    termPush(`\n[无法启动 shell：${err && err.message || err}]\n`);
    return null;
  }
  termProc.stdout.on('data', b => termPush(b.toString('utf8')));
  termProc.stderr.on('data', b => termPush(b.toString('utf8')));
  termProc.on('exit', (code) => {
    termPush(`\n[shell 已退出（code=${code}），下次输入时自动重启]\n`);
    termProc = null;
  });
  return termProc;
}

// ---------- @ 点名解析（支持中文名称） ----------
const MENTION_RE = /@([^\s@，。,.；;！!？?、()（）【】[\]"'「」]+)/g;

function resolveMentions(message, agents) {
  const out = [];
  const seen = new Set();
  let m;
  while ((m = MENTION_RE.exec(message)) !== null) {
    const tok = m[1];
    const ag = agents.find(a => a.id === tok) || agents.find(a => a.name === tok);
    if (ag && !seen.has(ag.id)) { seen.add(ag.id); out.push(ag); }
  }
  return out;
}

function stripMentions(message) {
  return message.replace(MENTION_RE, '').replace(/\s+/g, ' ').trim();
}

// 会话历史背景（仅保留用户消息与智能体正式产出；规划卡片、验收意见等调度过程不进入上下文）
// 主会话：只取当前 epoch（新会话开启后旧消息不再传入）
function buildHistoryText(taskId) {
  let list = store.getMessages(taskId).filter(m =>
    m.role === 'user' || (m.role === 'assistant' && (m.phase === 'work' || m.phase === 'report'))
  );
  if (!taskId) {
    const epoch = Number(store.getConfig().mainEpoch) || 0;
    list = list.filter(m => (Number(m.epoch) || 0) === epoch);
  }
  const recent = list.slice(-14);
  if (!recent.length) return '';
  return recent.map(m => `${m.role === 'user' ? '用户' : (m.agentName || '智能体')}：${String(m.content).slice(0, 1000)}`).join('\n');
}

// 诊断错误环形缓冲：最近 20 条路由/运行错误，供 /api/diagnostics 展示（用户报障一键复制）
const diagErrors = [];
function recordDiagError(scope, err) {
  diagErrors.push({ t: new Date().toISOString(), scope, msg: String((err && err.message) || err || '').slice(0, 300) });
  if (diagErrors.length > 20) diagErrors.shift();
}

const server = http.createServer(async (req, res) => {
  try {
  const parsed = url.parse(req.url, true);
  const p = parsed.pathname;
  // 页面存活感知：任何请求都视为「有客户端在看」，供自动退出判断
  touchClient();

  // ---------- 访问鉴权（AGENTS_CHAT_PASSWORD 配置后生效） ----------
  if (!auth.isPublicPath(p)) {
    if (!auth.hasAccess(req, process.env)) {
      if (p.startsWith('/api/')) {
        json(res, 401, { success: false, error: '未登录或密码已变更', authRequired: true });
      } else {
        res.writeHead(302, { Location: '/login' });
        res.end();
      }
      return;
    }
  } else if (p === '/api/auth/login' && req.method === 'POST') {
    const body = await readBody(req);
    const pw = String(body.password || '');
    if (!auth.isAuthEnabled(process.env)) { json(res, 400, { success: false, error: '服务端未配置 AGENTS_CHAT_PASSWORD，无需登录' }); return; }
    // 暴力破解限速（2026-11-21 审查加固）：按来源 IP 滑动窗口，60 秒内 8 次失败即锁 60 秒
    const rip = (req.socket && req.socket.remoteAddress) || 'unknown';
    const now = Date.now();
    if (!global.__acLoginFails) global.__acLoginFails = new Map();
    const rec = global.__acLoginFails.get(rip) || { n: 0, ts: 0, until: 0 };
    if (rec.until > now) {
      json(res, 429, { success: false, error: '尝试过于频繁，请 1 分钟后再试' });
      return;
    }
    if (pw && pw === String(process.env.AGENTS_CHAT_PASSWORD).trim()) {
      global.__acLoginFails.delete(rip);   // 成功即清零
      const token = auth.expectedToken(process.env);
      res.setHeader('Set-Cookie', `ac_auth=${token}; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}; Path=/`);
      json(res, 200, { success: true });
    } else {
      if (now - rec.ts > 60000) { rec.n = 0; }
      rec.ts = now;
      rec.n += 1;
      if (rec.n >= 8) { rec.until = now + 60000; rec.n = 0; }
      global.__acLoginFails.set(rip, rec);
      json(res, 401, { success: false, error: '密码错误' });
    }
    return;
  }

  // ---------- 静态 ----------
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    return;
  }

  if (req.method === 'GET' && (p === '/cards' || p === '/cards.html')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'cards.html'));
    return;
  }
  if (req.method === 'GET' && (p === '/login' || p === '/login.html')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'login.html'));
    return;
  }
  if (req.method === 'GET' && p === '/api/diagnostics') {
    // 诊断信息：用户报障时在「帮助」一键复制（含版本/形态/内核/监听/最近错误，不含会话内容与密钥）
    const detected = require('./lib/agent').detectKernels();
    json(res, 200, {
      success: true,
      diag: {
        version: APP_VERSION,
        node: process.version,
        platform: `${process.platform} ${process.arch}`,
        form: IS_DESKTOP ? 'desktop' : (process.env.AGENTS_CHAT_STANDALONE === '1' || process.versions.bun) ? 'standalone' : 'npm',
        listen: LISTEN_HOST === '127.0.0.1' ? '127.0.0.1（仅本机）' : '全部接口',
        authEnabled: auth.isAuthEnabled(process.env),
        mock: process.env.AGENTS_CHAT_MOCK === '1',
        uptimeSec: Math.round(process.uptime()),
        dataDir: store.DATA_DIR,
        kernels: Object.entries(detected).map(([id, k]) => ({ id, ok: k.ok, cmd: k.cmd || '' })),
        recentErrors: diagErrors,
      },
    });
    return;
  }

  if (req.method === 'GET' && p === '/api/auth/check') {
    json(res, 200, { success: true, enabled: auth.isAuthEnabled(process.env), ok: auth.hasAccess(req, process.env) });
    return;
  }
  if (req.method === 'POST' && p === '/api/kernel/install') {
    // 自检面板「一键安装」：耗时 1-2 分钟，全局锁防并发重复安装
    if (server._kernelInstalling) { json(res, 409, { success: false, error: '已有安装任务进行中，请稍候' }); return; }
    const body = await readBody(req);
    const id = String(body.id || '');
    server._kernelInstalling = true;
    try {
      const { installKernel } = require('./lib/kernel-setup');
      const r = installKernel(id);
      json(res, r.installed ? 200 : 500, { success: r.installed, error: r.error || '' });
    } finally {
      server._kernelInstalling = false;
    }
    return;
  }
  if (req.method === 'GET' && p === '/manifest.json') {
    // PWA 清单（添加到主屏幕/手机访问）
    serveStatic(res, path.join(PUBLIC_DIR, 'manifest.json'));
    return;
  }
  if (req.method === 'GET' && p.startsWith('/static/')) {
    const safe = path.normalize(p.slice('/static/'.length)).replace(/^(\.\.[/\\])+/, '');
    // 防穿越加固（2026-11-21 审查）：resolve 后校验仍落在 PUBLIC_DIR 内（防御纵深）
    const full = path.resolve(PUBLIC_DIR, safe);
    if (full !== path.resolve(PUBLIC_DIR) && !full.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveStatic(res, full);
    return;
  }

  // ---------- API ----------
  if (p === '/api/health' && req.method === 'GET') {
    const { resolveRunner, detectKernels } = require('./lib/agent');
    const runner = resolveRunner();
    const kernels = detectKernels();
    // 更新检查（1 小时缓存，失败静默返回 null 字段）
    const upd = await checkLatest().catch(() => null);
    json(res, 200, {
      success: true,
      version: APP_VERSION,
      latestVersion: upd ? upd.latest : '',
      updateAvailable: upd ? upd.updateAvailable : false,
      updateCommand: upd && upd.updateAvailable && !IS_STANDALONE ? UPDATE_COMMAND : '',
      standalone: IS_STANDALONE,
      runner: runner.kind,
      kernelLabel: runner.kernel ? runner.kernel.label : '',
      kernelCmd: runner.cmd || '',
      kernels: Object.values(kernels).map(k => ({ id: k.id, label: k.label, ok: k.ok, cmd: k.cmd, install: k.install || '', auth: k.auth || '' })),
      configKernel: String(store.getConfig().kernel || 'auto'),
      model: process.env.AGENTS_CHAT_MODEL || '',
      autoApprove: process.env.AGENTS_CHAT_AUTO_APPROVE !== '0',
      port: PORT,
      // 数据损坏保护：损坏数据文件清单（已备份 .corrupt-*，写入已冻结，需人工处理）
      corruptedDataFiles: store.getCorruptedFiles()
    });
    return;
  }

  // ---------- 历史检索 / 用量 / 空间 ----------
  if (p === '/api/search' && req.method === 'GET') {
    const q = String(parsed.query.q || '');
    const limit = Math.min(200, Math.max(1, Number(parsed.query.limit) || 50));
    json(res, 200, { success: true, results: store.searchMessages(q, { limit }), tasks: store.searchTasks(q, { limit: 10 }) });
    return;
  }
  if (p === '/api/usage' && req.method === 'GET') {
    json(res, 200, { success: true, usage: store.getUsageStats() });
    return;
  }
  if (p === '/api/data/stats' && req.method === 'GET') {
    json(res, 200, { success: true, stats: store.dataStats(), dataDir: store.DATA_DIR });
    return;
  }
  if (p === '/api/data/prune' && req.method === 'POST') {
    // 手动清理：与每日自动清理同一套逻辑（已完结任务/过期会话/产出存档等），返回各项清理量
    const body = await readBody(req);
    const days = Math.max(1, Number(body.days) || PRUNE_DAYS);
    const stat = store.pruneOldData(days);
    json(res, 200, { success: true, days, stat });
    return;
  }

  if (p === '/api/stop' && req.method === 'POST') {
    // 手动停止：kill 对应作用域的全部子进程；编排循环检测令牌后跳过剩余工作
    const body = await readBody(req);
    const scope = ['tasks', 'solo', 'chat', 'card'].includes(body.scope) ? body.scope : 'chat';
    if (scope === 'tasks') stopTokens.tasks++;
    if (scope === 'chat') { stopTokens.chat++; steerQueues.chat.clear(); steerStopped.chat = true; } // 聊天/分工/圆桌编排靠令牌跳过剩余阶段，必须递增；插话队列一并清空
    if (scope === 'solo' && body.sessionId) steerStopped.solo.add(String(body.sessionId));
    const n = stopScope(scope);
    json(res, 200, { success: true, scope, stopped: n });
    return;
  }

  // ---------- 插话（Steering）：执行中消息入队，本轮结束后自动续轮 ----------
  if (p === '/api/oc/steer' && req.method === 'POST') {
    const body = await readBody(req);
    const sessionId = String(body.sessionId || '');
    const message = String(body.message || '').trim();
    if (!message) { json(res, 400, { success: false, error: 'message 不能为空' }); return; }
    if (!runLocks.solo || !activeStreams.solo.has(sessionId)) {
      json(res, 409, { success: false, error: '当前没有正在执行的单聊任务' });
      return;
    }
    const q = getSoloSteerQueue(sessionId);
    if (!q.push(message)) { json(res, 429, { success: false, error: `插话已达上限（${q.max} 条），请等待本轮完成` }); return; }
    activeStreams.solo.get(sessionId)({ type: 'notice', content: `⏩ 已插话（第 ${q.size} 条），本轮结束后自动生效` });
    json(res, 200, { success: true, queued: q.size });
    return;
  }

  if (p === '/api/chat/steer' && req.method === 'POST') {
    const body = await readBody(req);
    const message = String(body.message || '').trim();
    if (!message) { json(res, 400, { success: false, error: 'message 不能为空' }); return; }
    if (!runLocks.chat || !activeStreams.chat) {
      json(res, 409, { success: false, error: '当前没有正在执行的编排任务' });
      return;
    }
    if (!steerQueues.chat.push(message)) { json(res, 429, { success: false, error: `插话已达上限（${steerQueues.chat.max} 条），请等待本轮完成` }); return; }
    activeStreams.chat({ type: 'notice', content: `⏩ 已插话（第 ${steerQueues.chat.size} 条），编排结束后自动生效` });
    json(res, 200, { success: true, queued: steerQueues.chat.size });
    return;
  }

  // ---------- 飞书桥接：配置读写 + hooks（复用群聊编排与审批，零新执行通道） ----------
  if (p === '/api/bridge/config' && req.method === 'GET') {
    const cfg = store.getConfig().feishu || {};
    json(res, 200, {
      success: true,
      config: {
        enabled: !!cfg.enabled,
        appId: cfg.appId || '',
        appSecret: cfg.appSecret ? '••••••••' + String(cfg.appSecret).slice(-4) : '',
        allowedChats: Array.isArray(cfg.allowedChats) ? cfg.allowedChats : [],
        pushEnabled: cfg.pushEnabled !== false,
        domain: cfg.domain === 'lark' ? 'lark' : 'feishu',
        running: feishu.isRunning()
      }
    });
    return;
  }
  if (p === '/api/bridge/config' && req.method === 'POST') {
    const body = await readBody(req);
    const cfg = store.getConfig();
    const prev = cfg.feishu || {};
    const nextFeishu = {
      enabled: !!body.enabled,
      appId: String(body.appId || '').trim(),
      appSecret: String(body.appSecret || '').trim() || prev.appSecret || '', // 留空=沿用原值（打码回显场景）
      allowedChats: Array.isArray(body.allowedChats)
        ? body.allowedChats.map((s) => String(s).trim()).filter(Boolean)
        : String(body.allowedChatsRaw || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
      pushEnabled: body.pushEnabled !== false,
      domain: body.domain === 'lark' ? 'lark' : 'feishu'
    };
    if (nextFeishu.enabled && (!nextFeishu.appId || !nextFeishu.appSecret)) {
      json(res, 400, { success: false, error: '启用桥接需要填写 App ID 与 App Secret' });
      return;
    }
    // 白名单允许为空：首条消息会自动回复 chatId 引导回填（解决首次配置的鸡生蛋问题）
    try {
      store.saveConfig({ ...cfg, feishu: nextFeishu });
    } catch (e) {
      json(res, 500, { success: false, error: '配置保存失败：' + (e && e.message || e) });
      return;
    }
    const started = nextFeishu.enabled ? feishu.start(nextFeishu, feishuHooks) : (feishu.stop(), false);
    json(res, 200, { success: true, running: !!started });
    return;
  }

  // ---------- MCP 工具服务器配置（内核配置 mcp 字段；保存后下次任务执行生效） ----------
  if (p === '/api/mcp' && req.method === 'GET') {
    const listed = mcpCfg.listMcpServers();
    if (listed.error) { json(res, 409, { success: false, error: listed.error }); return; }
    json(res, 200, { success: true, servers: listed.servers });
    return;
  }
  if (p === '/api/mcp' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const r = mcpCfg.saveMcpServers(body.servers);
      json(res, 200, { success: true, count: r.count, note: '已保存，下一次任务执行自动生效' });
    } catch (e) {
      const msg = String((e && e.message) || '保存失败');
      json(res, msg.includes('损坏') ? 409 : 400, { success: false, error: msg });
    }
    return;
  }

  if (p === '/api/approvals' && req.method === 'GET') {
    // 当前等待中的审批（前端刷新/断线重连后恢复审批卡片）+ 上次进程中断的审批（引导断点重跑）
    json(res, 200, {
      success: true,
      approvals: [
        ...[...pendingApprovals.entries()].map(([id, a]) => ({ id, kind: a.kind, label: a.label, taskId: a.taskId, runId: a.runId || '', createdAt: a.createdAt, status: 'pending' })),
        ...[...interruptedApprovals.entries()].map(([id, a]) => ({ id, kind: a.kind || 'plan', label: a.label || '', taskId: a.taskId || '', runId: a.runId || '', createdAt: a.createdAt || '', interruptedAt: a.interruptedAt || '', status: 'interrupted' }))
      ]
    });
    return;
  }

  if (p === '/api/approval' && req.method === 'POST') {
    // 审批裁决：approved=true 放行继续编排；false 终止编排；discard=true 忽略中断审批记录（仅清除展示）
    const body = await readBody(req);
    const id = String(body.id || '');
    if (body.discard) {
      if (!interruptedApprovals.has(id)) { json(res, 404, { success: false, error: '中断审批不存在' }); return; }
      interruptedApprovals.delete(id);
      try { store.removePendingApproval(id); } catch { /* ignore */ }
      json(res, 200, { success: true, id, discarded: true });
      return;
    }
    const a = pendingApprovals.get(id);
    if (!a) { json(res, 404, { success: false, error: '审批不存在或已处理' }); return; }
    const decision = typeof body.decision === 'string' && body.decision ? body.decision : !!body.approved;
    finishApproval(id, decision, false);
    json(res, 200, { success: true, id, decision });
    return;
  }

  if (p === '/api/flow/runs' && req.method === 'GET') {
    // 最近编排列表（流转视图的 run 选择器）
    json(res, 200, { success: true, runs: store.listFlowRuns(40) });
    return;
  }

  if (p === '/api/flow' && req.method === 'GET') {
    const runId = String(parsed.query.run || '').slice(0, 60);
    if (!runId) { json(res, 400, { success: false, error: '缺少 run 参数' }); return; }
    json(res, 200, { success: true, run: runId, events: store.getFlow(runId) });
    return;
  }

  if (p === '/api/flow/rerun' && req.method === 'POST') {
    // 断点重跑：从历史编排的某个阶段重新执行（前置阶段产出复用）
    // 走 chat 作用域锁（与聊天互斥）；消息写回原会话；SSE 实时回传全过程
    const body = await readBody(req);
    const idem = claimIdempotency(body, 'rerun');
    if (!idem.ok) { json(res, idem.resp.code, idem.resp.data); return; }
    const runId = String(body.run || '').slice(0, 60);
    const fromStage = Number(body.fromStage) || 1;
    const events = runId ? store.getFlow(runId) : [];
    if (!events.length) { settleClaimFail(idem.cid, '编排记录不存在'); json(res, 404, { success: false, error: '编排记录不存在' }); return; }
    let prepared;
    try {
      const agentsAll = store.getAgents();
      prepared = prepareRerun(events, fromStage, agentsAll.filter(a => a.id !== 'butler'));
    } catch (err) {
      settleClaimFail(idem.cid, err && err.message || String(err));
      json(res, 400, { success: false, error: err && err.message || String(err) });
      return;
    }
    if (runLocks.chat) {
      settleClaimFail(idem.cid, '当前有编排进行中');
      json(res, 409, { success: false, error: '当前有编排进行中，请等待完成或先停止' });
      return;
    }
    runLocks.chat = true;
    const myToken = stopTokens.chat;
    const agentsAll = store.getAgents();
    const butler = agentsAll.find(a => a.id === 'butler');
    const subAgents = agentsAll.filter(a => a.id !== 'butler');
    const taskId = prepared.taskId || '';
    const opts = {
      taskId, history: buildHistoryText(taskId), scope: 'chat',
      isStopped: () => stopTokens.chat !== myToken,
      approval: approvalSetting(), requestApproval: makeRequestApproval(() => send), cancelApproval,
      resume: { phases: prepared.phases, priorResults: prepared.priorResults, fromStage: prepared.fromStage, baseRun: runId }
    };
    const send = sse(req, res);
    const persist = (m) => store.addMessage({ ...m, taskId, timestamp: new Date().toISOString() });
    try {
      send({ type: 'notice', content: `↻ 断点重跑：从第 ${prepared.fromStage} 阶段开始（前序 ${prepared.priorResults.length} 份产出复用）${prepared.dropped.length ? `；注意：智能体 ${prepared.dropped.join('、')} 已不存在，相关步骤被跳过` : ''}`, taskId });
      await runButler(butler, subAgents, prepared.message, opts, send, persist);
      settleClaim(idem.cid, true, { run: runId, fromStage: prepared.fromStage });
    } catch (err) {
      console.error('[flow/rerun] 编排异常:', err && (err.stack || err));
      send({ type: 'error', content: `重跑异常：${err && err.message || err}` });
      settleClaimFail(idem.cid, err && err.message || String(err));
    } finally {
      runLocks.chat = false;
      try { res.end(); } catch { /* closed */ }
    }
    return;
  }

  if (p === '/api/agents' && req.method === 'GET') {
    json(res, 200, { success: true, agents: store.getAgents(), butlerId: store.BUTLER.id, globalCwd: store.getConfig().globalCwd || '', kernel: String(store.getConfig().kernel || 'auto'), approval: approvalSetting(), execTimeoutSec: store.getConfig().execTimeoutSec ?? null });
    return;
  }

  if (p === '/api/teams' && req.method === 'GET') {
    // 团队仓库：经典智能体团队预设（前端展示与应用）
    json(res, 200, { success: true, teams: store.getTeamPresets() });
    return;
  }

  // ---------- 分工职工：独立角色库（与群聊智能体不通用） ----------
  if (p === '/api/divide/staff/presets' && req.method === 'GET') {
    json(res, 200, { success: true, presets: store.getStaffPresets() });
    return;
  }
  if (p === '/api/divide/staff' && req.method === 'GET') {
    json(res, 200, { success: true, staff: store.getStaff() });
    return;
  }
  if (p === '/api/divide/staff' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.action === 'delete') {
      store.deleteStaff(String(body.id || ''));
      json(res, 200, { success: true, staff: store.getStaff() });
      return;
    }
    const entry = store.upsertStaff(body);
    if (!entry) { json(res, 400, { success: false, error: '职工名称不能为空' }); return; }
    json(res, 200, { success: true, staff: store.getStaff(), entry });
    return;
  }
  if (p === '/api/divide/staff/generate' && req.method === 'POST') {
    // AI 生成职工：按需求描述生成专职角色定义（财务/销售/研发/文案等），返回候选供确认入库
    const body = await readBody(req);
    const need = String(body.need || '').trim().slice(0, 2000);
    if (!need) { json(res, 400, { success: false, error: '请描述需要的职工角色' }); return; }
    const count = Math.min(Math.max(Number(body.count) || 3, 1), 8);
    const prompt = `你是团队组建顾问。根据用户需求，为分工协作生成 ${count} 名专职职工的角色定义。

【用户需求】
${need}

【参考角色类型】财务、销售、研发、文案、调研员、程序员、架构师、产品经理、运营、法务、设计等专门职业（按需求自由组合，也可创造更细分的职业）

要求：
1. 每名职工职责单一明确，互补不重叠，组合起来能覆盖用户需求
2. desc 写清该职工负责什么、擅长什么、产出什么（100 字内，具体可直接开工）
3. icon 用一个贴切的 emoji
4. 只输出 JSON 数组，禁止任何其他文字：[{"name":"职工名","icon":"emoji","role":"角色类别","desc":"职责描述"}]
职工名用 2-6 字中文（如：财务专员、前端程序员、市场调研员）。`;
    try {
      if (process.env.AGENTS_CHAT_MOCK === '1') {
        // 演示模式：返回固定示例（不落库，用户确认后入库）
        const demo = [
          { name: '市场调研员', icon: '🔍', role: '调研', desc: '【演示生成】检索行业与竞品信息，输出结构化调研报告供团队决策' },
          { name: '内容文案', icon: '✍️', role: '文案', desc: '【演示生成】把调研与研发成果改写为面向目标平台的内容，风格适配渠道' },
          { name: '项目协调员', icon: '🗂️', role: '协调', desc: '【演示生成】跟进各职工进度，汇总产出并向用户汇报' }
        ].slice(0, count);
        json(res, 200, { success: true, candidates: demo });
        return;
      }
      const { content, error } = await planner.runOnce(prompt, 90000, `staff-gen-${Date.now()}`);
      if (error && !content) throw new Error(error);
      if (!content) throw new Error('生成无输出');
      const { extractJSONArray } = require('./lib/teamgen');
      const arr = extractJSONArray(content);
      if (!Array.isArray(arr)) throw new Error('生成结果解析失败');
      const candidates = arr.slice(0, count).map((x, i) => ({
        name: String(x && x.name || `职工${i + 1}`).slice(0, 40),
        icon: String(x && x.icon || '🧑‍💼').slice(0, 8),
        role: String(x && x.role || '职工').slice(0, 20),
        desc: String(x && x.desc || '').slice(0, 500)
      })).filter(x => x.name);
      json(res, 200, { success: true, candidates });
    } catch (e) {
      json(res, 500, { success: false, error: '生成失败：' + (e && e.message || e) });
    }
    return;
  }

  if (p === '/api/sched' && req.method === 'GET') {
    // 定时任务调度总开关状态（侧栏「启动/关闭定时任务」按钮）
    json(res, 200, { success: true, enabled: store.getSchedEnabled() });
    return;
  }
  if (p === '/api/sched/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    const enabled = !!body.enabled;
    store.setSchedEnabled(enabled);
    json(res, 200, { success: true, enabled });
    return;
  }

  if (p === '/api/memory' && req.method === 'GET') {
    // 管家长期记忆查看（含各仓字符用量）
    const data = store.getMemoryData();
    json(res, 200, {
      success: true,
      enabled: memoryMod.memoryEnabled(),
      memory: data.memory,
      user: data.user,
      usage: { memory: memoryMod.usage('memory'), user: memoryMod.usage('user') }
    });
    return;
  }
  if (p === '/api/memory' && req.method === 'POST') {
    // 手动编辑管家记忆（配置页；整体覆盖，逐条字符串）
    const body = await readBody(req);
    const data = {
      memory: (Array.isArray(body.memory) ? body.memory : []).map(s => String(s).trim()).filter(Boolean).slice(0, 50),
      user: (Array.isArray(body.user) ? body.user : []).map(s => String(s).trim()).filter(Boolean).slice(0, 50)
    };
    store.saveMemoryData(data);
    json(res, 200, { success: true, usage: { memory: memoryMod.usage('memory'), user: memoryMod.usage('user') } });
    return;
  }

  if (p === '/api/session/new' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    if (body.mode === 'divide') {
      // 分工模式独立分片：清空即可（不影响群聊主会话 epoch）
      try { fs.writeFileSync(store.msgShardPathPublic('__divide__'), JSON.stringify([])); } catch { /* ignore */ }
      store.addMessage({ role: 'sys', content: '── 已开启新分工会话：此前内容不再纳入上下文 ──', taskId: '__divide__', timestamp: new Date().toISOString() });
      json(res, 200, { success: true });
      return;
    }
    // 开启新会话：主会话历史不再纳入上下文（聊天记录仍保留显示）
    const cfg = store.getConfig();
    cfg.mainEpoch = (Number(cfg.mainEpoch) || 0) + 1;
    store.saveConfig(cfg);
    store.addMessage({
      role: 'sys',
      content: '── 已开启新会话：此前内容不再纳入上下文 ──',
      timestamp: new Date().toISOString()
    });
    json(res, 200, { success: true, epoch: cfg.mainEpoch });
    return;
  }

  if (p === '/api/agents' && req.method === 'POST') {
    // 保存用户自定义子智能体（管家内置，不接受修改）+ 全局统一工作目录
    const body = await readBody(req);
    if (!Array.isArray(body.agents)) {
      json(res, 400, { success: false, error: 'agents 必须是数组' });
      return;
    }
    const clean = [];
    const names = new Set(['管家', 'butler']); // 保留管家名称，避免 @ 点名歧义
    const dirWarn = [];
    const isDir = (d) => { try { return fs.existsSync(d) && fs.statSync(d).isDirectory(); } catch { return false; } };
    for (const a of body.agents) {
      if (!a || typeof a !== 'object' || String(a.id || '').trim() === 'butler') continue;
      let name = String(a.name || '').replace(/\s+/g, '').slice(0, 20);
      if (!name) name = `智能体${clean.length + 1}`;
      let final = name;
      let i = 2;
      while (names.has(final)) final = `${name}${i++}`; // 名称唯一，保证 @ 点名无歧义
      names.add(final);
      clean.push({
        id: String(a.id || '').replace(/[^\w-]/g, '') || `ag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name: final,
        icon: String(a.icon || '').trim().slice(0, 8) || '',
        desc: String(a.desc || '').slice(0, 100),
        model: '', // 统一使用 OpenCode 默认模型配置，不接受自定义
        systemPrompt: String(a.systemPrompt || '').slice(0, 8000), // 下发任务时附加在用户提示词前
        behavior: String(a.behavior || 'echo')
      });
    }
    // 全局统一工作目录：所有智能体共用一处读写文件
    let globalCwd = String(body.globalCwd || '').trim().replace(/["']/g, '');
    if (globalCwd && !isDir(globalCwd)) {
      dirWarn.push(`统一工作目录不存在或不是文件夹：${globalCwd}，已忽略（将使用默认目录）`);
      globalCwd = '';
    }
    // 执行内核：'auto' 或注册表内的内核 id；选中未安装的内核给出警告（仍保存，运行时报错兜底）
    const { KERNEL_DEFS, detectKernels } = require('./lib/agent');
    let kernel = String(body.kernel || 'auto').trim() || 'auto';
    const kernelDef = KERNEL_DEFS.find(k => k.id === kernel);
    if (kernel !== 'auto' && !kernelDef) kernel = 'auto';
    if (kernel !== 'auto' && !detectKernels()[kernel].ok) {
      dirWarn.push(`已选择内核 ${kernelDef.label}，但本机未检测到（${kernelDef.install}），保存后任务将无法执行`);
    }
    // 审批模式（协作关卡）：off=关闭 / plan=方案后 / verify=交付前 / all=两者
    const approvalIn = String(body.approval || '').toLowerCase();
    const approval = ['off', 'plan', 'verify', 'all'].includes(approvalIn) ? approvalIn : undefined;
    // 执行等待（秒）：0=不限时（默认）；空值/未传=保持原值
    let execTimeoutSec;
    if (body.execTimeoutSec !== undefined && body.execTimeoutSec !== null && body.execTimeoutSec !== '') {
      execTimeoutSec = Math.max(0, Math.min(604800, Math.round(Number(body.execTimeoutSec) || 0)));
    }
    store.saveAgents(clean, globalCwd, kernel, approval, execTimeoutSec);
    json(res, 200, { success: true, agents: store.getAgents(), butlerId: store.BUTLER.id, globalCwd: store.getConfig().globalCwd || '', kernel: String(store.getConfig().kernel || 'auto'), approval: approvalSetting(), warnings: dirWarn, execTimeoutSec: store.getConfig().execTimeoutSec ?? null });
    return;
  }

  if (p === '/api/agents/suggest' && req.method === 'POST') {
    // AI 智能组队：需求文本 → 执行内核生成团队配置（预览态，不落盘；应用走 /api/agents 保存链路）
    const body = await readBody(req);
    const requirements = String(body.requirements || '').trim();
    if (!requirements || requirements.length > teamgen.REQ_MAX) {
      json(res, 400, { success: false, error: `需求描述不能为空且不超过 ${teamgen.REQ_MAX} 字` });
      return;
    }
    if (suggestInFlight) {
      json(res, 409, { success: false, error: '上一次生成还在进行中，请稍候' });
      return;
    }
    const runner = resolveRunner();
    if (runner.kind === 'demo' || runner.kind === 'missing') {
      const why = runner.kind === 'demo'
        ? '当前为演示模式（AGENTS_CHAT_MOCK=1），删除 .env 中该配置并重启本程序后即可使用真实生成'
        : missingHint(runner);
      json(res, 200, { success: false, error: `AI 组队需要真实执行内核：${why}` });
      return;
    }
    suggestInFlight = true;
    try {
      const r = await teamgen.suggestTeam({
        requirements,
        existingNames: store.getAgents().map(a => a.name)
      });
      json(res, 200, r);
    } finally {
      suggestInFlight = false;
    }
    return;
  }

  // ---------- AI 智能编排（卡牌控制台聊天式编排） ----------
  if (p === '/api/planner/chat' && req.method === 'POST') {
    const body = await readBody(req);
    const message = String(body.message || '').trim();
    if (!message || message.length > planner.MSG_MAX) {
      json(res, 400, { success: false, error: `消息不能为空且不超过 ${planner.MSG_MAX} 字` });
      return;
    }
    const runner = resolveRunner();
    if (runner.kind === 'demo' || runner.kind === 'missing') {
      const why = runner.kind === 'demo'
        ? '当前为演示模式（AGENTS_CHAT_MOCK=1），删除 .env 中该配置并重启本程序后即可使用'
        : missingHint(runner);
      json(res, 200, { success: false, error: `AI 编排需要真实执行内核：${why}` });
      return;
    }
    const sid = body.sid ? String(body.sid) : '';
    if (plannerLocks.has(sid)) { json(res, 409, { success: false, error: '上一条还在处理中，请稍候' }); return; }
    plannerLocks.add(sid);
    try {
      const r = await planner.chat({ sid, message });
      if (r.error) json(res, 200, { success: false, error: r.error });
      else json(res, 200, { success: true, sid: r.sid, reply: r.reply });
    } finally {
      plannerLocks.delete(sid);
    }
    return;
  }

  if (p === '/api/planner/plan' && req.method === 'POST') {
    const body = await readBody(req);
    const sid = String(body.sid || '');
    const runner = resolveRunner();
    if (runner.kind === 'demo' || runner.kind === 'missing') {
      const why = runner.kind === 'demo'
        ? '当前为演示模式（AGENTS_CHAT_MOCK=1），删除 .env 中该配置并重启本程序后即可使用'
        : missingHint(runner);
      json(res, 200, { success: false, error: `AI 编排需要真实执行内核：${why}` });
      return;
    }
    if (plannerLocks.has(sid)) { json(res, 409, { success: false, error: '上一条还在处理中，请稍候' }); return; }
    plannerLocks.add(sid);
    try {
      const r = await planner.plan({ sid });
      if (r.error) json(res, 200, { success: false, error: r.error });
      else json(res, 200, { success: true, plan: r.plan });
    } finally {
      plannerLocks.delete(sid);
    }
    return;
  }

  if (p === '/api/planner/session' && req.method === 'GET') {
    const sid = String(parsed.query.sid || '');
    const s = sid ? planner.readSession(sid) : planner.latestSession();
    json(res, 200, { success: true, found: !!s, sid: s ? s.sid : '', messages: s ? s.messages : [] });
    return;
  }
  if (p === '/api/planner/session/delete' && req.method === 'POST') {
    const body = await readBody(req);
    const ok = planner.deleteSession(String(body.sid || ''));
    json(res, 200, { success: ok });
    return;
  }

  if (p === '/api/tasks' && req.method === 'GET') {
    // 按 seq（拖拽可调）排序返回
    json(res, 200, { success: true, tasks: store.getTasks() });
    return;
  }

  if (p === '/api/tasks/clear' && req.method === 'POST') {
    store.saveTasks([]);
    json(res, 200, { success: true });
    return;
  }

  if (p === '/api/maintenance/prune' && req.method === 'POST') {
    // 一键清理超期历史数据（智能体配置页「数据维护」调用）；days 默认 15
    const body = await readBody(req).catch(() => ({}));
    const days = Math.max(1, Number(body.days) || PRUNE_DAYS);
    try {
      const stat = store.pruneOldData(days);
      console.log(`[maintenance] 手动清理完成（>${days} 天）：`, JSON.stringify(stat));
      json(res, 200, { success: true, days, stat });
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  if (p === '/api/tasks/import' && req.method === 'POST') {
    // 从文本自动提取任务；mode: sequential=顺序任务（1. 编号）| scheduled=定时任务（行首定时时间）
    // runner='solo' 时任务由单聊 OpenCode 直接执行（不经管家编排），侧栏在单聊模式展示
    const body = await readBody(req);
    if (!body.text || !String(body.text).trim()) {
      json(res, 400, { success: false, error: 'text 不能为空' });
      return;
    }
    const mode = body.mode === 'scheduled' ? 'scheduled' : 'sequential';
    const runner = body.runner === 'solo' ? 'solo' : '';
    const { normalizeRefs } = require('./lib/refs');
    const imported = store.importTasks(body.text, mode, runner, body.model, normalizeRefs(body.refs));
    const { added, warnings, addedTasks } = imported;
    if (Array.isArray(imported.errors) && imported.errors.length) {
      // DAG 校验失败（缺失编号/依赖环）：整批不入库，返回逐行错误
      json(res, 400, { success: false, error: '任务依赖校验失败', errors: imported.errors, warnings });
      return;
    }
    // Git 隔离执行：为每个新任务创建独立 worktree（工作目录是 git 仓库时生效）
    let isolated = 0;
    if (body.isolated && Array.isArray(addedTasks)) {
      const worktree = require('./lib/worktree');
      for (const t of addedTasks) {
        const wt = await worktree.createForTask(t.id);
        if (wt) { store.updateTask(t.id, { worktree: wt }); isolated++; }
      }
      if (!isolated) warnings.push('统一工作目录不是 Git 仓库（或没有任何提交），任务将按共享目录执行');
    }
    json(res, 200, { success: true, added, warnings, mode, runner, isolated, tasks: store.getTasks() });
    return;
  }

  if (p === '/api/tasks/import-canvas' && req.method === 'POST') {
    // 可视化画布导入：nodes=[{title, deps:[画布序号(1-based)]}]，结构化直建（不走 ← 文本解析）；
    // 依赖/环校验与文本导入同一套内核（findDepCycle），校验失败整批不入库
    const body = await readBody(req);
    const mode = body.mode === 'scheduled' ? 'scheduled' : 'sequential';
    const runner = body.runner === 'solo' ? 'solo' : '';
    const { normalizeRefs } = require('./lib/refs');
    const imported = store.importTasksCanvas(body.nodes, mode, runner, body.model, normalizeRefs(body.refs));
    const { added, warnings, addedTasks } = imported;
    if (Array.isArray(imported.errors) && imported.errors.length) {
      json(res, 400, { success: false, error: '任务依赖校验失败', errors: imported.errors, warnings });
      return;
    }
    let isolated = 0;
    if (body.isolated && Array.isArray(addedTasks)) {
      const worktree = require('./lib/worktree');
      for (const t of addedTasks) {
        const wt = await worktree.createForTask(t.id);
        if (wt) { store.updateTask(t.id, { worktree: wt }); isolated++; }
      }
      if (!isolated) warnings.push('统一工作目录不是 Git 仓库（或没有任何提交），任务将按共享目录执行');
    }
    json(res, 200, { success: true, added, warnings, mode, runner, isolated, tasks: store.getTasks() });
    return;
  }

  if (p === '/api/tasks/deps' && req.method === 'POST') {
    // 画布编辑已有任务依赖：updates=[{id, deps:[任务id]}]，仅 pending/blocked 可改；
    // 在应用改动后的全图上做环检测，任一失败整体不入库
    const body = await readBody(req);
    const r = store.updateTaskDeps(body.updates);
    if (r.errors.length) {
      json(res, 400, { success: false, error: '任务依赖校验失败', errors: r.errors });
      return;
    }
    json(res, 200, { success: true, updated: r.updated, tasks: store.getTasks() });
    return;
  }

  if (p === '/api/tasks/reorder' && req.method === 'POST') {
    // 拖拽排序：按给定 id 顺序重编执行顺序
    const body = await readBody(req);
    if (!Array.isArray(body.ids)) {
      json(res, 400, { success: false, error: 'ids 必须是数组' });
      return;
    }
    store.reorderTasks(body.ids.map(String));
    json(res, 200, { success: true, tasks: store.getTasks() });
    return;
  }

  if (p === '/api/tasks/delete' && req.method === 'POST') {
    // 删除任务及其会话消息；Git 隔离区一并清理
    const body = await readBody(req);
    if (!body.id) { json(res, 400, { success: false, error: 'id 不能为空' }); return; }
    const t = store.getTasks().find(x => x.id === String(body.id));
    if (t && t.worktree) {
      require('./lib/worktree').removeForTask(t.worktree).catch(() => {});
    }
    store.deleteTask(String(body.id));
    json(res, 200, { success: true, tasks: store.getTasks() });
    return;
  }

  // ---------- Git 隔离区：改动查看 / 合并 / 丢弃 ----------
  if (p === '/api/tasks/diff' && req.method === 'GET') {
    const t = store.getTasks().find(x => x.id === String(parsed.query.id || ''));
    if (!t || !t.worktree) { json(res, 404, { success: false, error: '任务不存在或无隔离区' }); return; }
    try {
      const d = await require('./lib/worktree').diff(t.worktree, { withPatch: true });
      json(res, 200, { success: true, task: { id: t.id, title: t.title, status: t.status }, diff: d });
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  if (p === '/api/tasks/merge' && req.method === 'POST') {
    const body = await readBody(req);
    const t = store.getTasks().find(x => x.id === String(body.id || ''));
    if (!t || !t.worktree) { json(res, 404, { success: false, error: '任务不存在或无隔离区' }); return; }
    if (runLocks.tasks) { json(res, 409, { success: false, error: '任务批次执行中，暂不能合并' }); return; }
    try {
      const r = await require('./lib/worktree').mergeToMain(t.worktree, t.title);
      if (r.ok) store.updateTask(t.id, { mergedAt: Date.now() });
      json(res, 200, { success: r.ok, already: !!r.already, error: r.error || '' });
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  if (p === '/api/tasks/discard' && req.method === 'POST') {
    // 丢弃隔离区：删除 worktree 与分支，任务保留（可重跑重建）
    const body = await readBody(req);
    const t = store.getTasks().find(x => x.id === String(body.id || ''));
    if (!t || !t.worktree) { json(res, 404, { success: false, error: '任务不存在或无隔离区' }); return; }
    if (runLocks.tasks) { json(res, 409, { success: false, error: '任务批次执行中，暂不能丢弃' }); return; }
    try {
      const r = await require('./lib/worktree').removeForTask(t.worktree);
      if (r.ok) store.updateTask(t.id, { worktree: null });
      json(res, 200, { success: r.ok, error: r.error || '' });
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  if (p === '/api/tasks/run' && req.method === 'POST') {
    // 顺序执行任务：scope='solo' 时由 OpenCode 单体逐个执行（每个任务独立一次性对话）；
    // 默认（群聊）每个任务 = 独立会话 + 一次完整管家调度
    // 未指定 ids 时仅执行顺序待办（未到点的定时任务不在此列，由定时调度器负责）
    const body = await readBody(req); // 先读完请求体（异常连接不占用任何状态）
    const idem = claimIdempotency(body, 'tasks');
    if (!idem.ok) { json(res, idem.resp.code, idem.resp.data); return; }
    if (runLocks.tasks) {
      settleClaimFail(idem.cid, '已有一批任务正在执行');
      json(res, 409, { success: false, error: '已有一批任务正在执行，请等待完成或先停止' });
      return;
    }
    runLocks.tasks = true;
    const myToken = stopTokens.tasks; // 执行期间令牌变化 = 用户请求了停止
    const soloScope = body.scope === 'solo';
    const all = store.getTasks().slice().sort((a, b) => a.createdAt - b.createdAt);
    // 显式指定 ids 的重跑：blocked 任务清除阻塞标记（恢复 pending）后再进入执行筛选；后继任务不自动恢复
    if (Array.isArray(body.taskIds) && body.taskIds.length > 0) {
      for (const id of body.taskIds) {
        const t = all.find(x => x.id === id);
        if (t && t.status === 'blocked') store.updateTask(id, { status: 'pending', result: '' });
      }
    }
    const selected = Array.isArray(body.taskIds) && body.taskIds.length > 0
      ? all.filter(t => body.taskIds.includes(t.id))
      : all.filter(t => (t.status === 'pending' || t.status === 'failed')
        && !(t.kind === 'scheduled' && t.status === 'pending')
        && (soloScope ? t.runner === 'solo' : t.runner !== 'solo'));
    if (selected.length === 0) {
      runLocks.tasks = false;
      settleClaimFail(idem.cid, '没有可执行的任务');
      json(res, 400, { success: false, error: '没有可执行的任务' });
      return;
    }

    const send = sse(req, res);
    try {
      if (soloScope) {
        await executeSoloTaskBatch(selected, send, myToken);
      } else {
        await executeTaskBatch(selected, send, myToken);
      }
      settleClaim(idem.cid, true, { count: selected.length, scope: soloScope ? 'solo' : 'chat', titles: selected.map(t => t.title).join('、').slice(0, 2000) });
      // 群聊批次整体完成通知（单任务通知由 orchestrator 消息流承担，批次级聚合在此）
      notifyDone({ kind: 'batch', title: `${soloScope ? '单聊' : '群聊'}任务批次（${selected.length} 个）`, status: 'done', snippet: selected.map(t => t.title).join('、') });
      try {
        if (feishu.isRunning()) {
          // 批次后置状态统计（executeTaskBatch 完成后已落库）
          const after = new Map(store.getTasks().map((t) => [t.id, t.status || 'pending']));
          const stat = { scope: soloScope ? '单聊' : '群聊', total: selected.length, done: 0, failed: 0, blocked: 0, titles: [] };
          for (const t of selected) {
            const s = after.get(t.id) || 'pending';
            if (s === 'done') stat.done++;
            else if (s === 'failed') stat.failed++;
            else if (s === 'blocked') stat.blocked++;
            stat.titles.push((s === 'done' ? '✅ ' : s === 'failed' ? '❌ ' : s === 'blocked' ? '⛔ ' : '· ') + t.title);
          }
          const sent = await feishu.notifyCard(feishu.buildBatchDoneCard(stat));
          if (!sent) feishu.notify(`✅ 任务批次完成（${selected.length} 个）：\n${selected.map(t => '· ' + t.title).join('\n').slice(0, 800)}`);
        }
      } catch { /* 推送失败忽略 */ }
    } catch (err) {
      console.error('[tasks/run] 编排异常:', err && (err.stack || err));
      send({ type: 'error', content: `任务编排异常：${err && err.message || err}` });
      settleClaimFail(idem.cid, err && err.message || String(err));
    } finally {
      runLocks.tasks = false;
      try { res.end(); } catch { /* closed */ }
    }
    return;
  }

  // 附件模块配置：GET 返回当前配置，POST 保存（持久化到 .data/attachment-config.json，重启不丢）
  if (p === '/api/attachment/config' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      if (req.method === 'POST') {
        const body = await readBody(req);
        const patch = {};
        for (const k of ['mineruBase', 'mineruLang', 'llmBase', 'llmModel', 'llmApiKey']) {
          if (typeof body[k] === 'string') patch[k] = body[k].trim();
        }
        if (typeof body.llmCompress === 'boolean') patch.llmCompress = body.llmCompress;
        for (const k of ['compressThreshold', 'compressMax', 'compressTimeoutMs']) {
          if (body[k] !== undefined && body[k] !== null && String(body[k]) !== '' && !Number.isNaN(Number(body[k]))) patch[k] = Number(body[k]);
        }
        const saved = attachmentConfig.saveConfig(patch);
        json(res, 200, { success: true, config: saved });
      } else {
        json(res, 200, { success: true, config: attachmentConfig.loadConfig(), accept: attachment.ACCEPT_STR });
      }
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  // 一键升级（前端版本面板触发）：npm 形态后台执行全局安装最新版；exe 形态提示走 GitHub Releases
  if (p === '/api/update' && req.method === 'POST') {
    if (IS_STANDALONE) {
      json(res, 200, { success: true, standalone: true, message: '单文件版请到 GitHub Releases 下载最新版' });
      return;
    }
    try {
      const child = spawn('npm', ['install', '-g', 'agents-chat-cli@latest'], {
        detached: true, stdio: 'ignore',
        shell: process.platform === 'win32', // Windows 下 npm 为 npm.cmd，需经 shell 解析
        env: process.env
      });
      child.on('error', (e) => console.error('[update] 升级进程启动失败:', e.message));
      child.unref();
      json(res, 200, { success: true, standalone: false });
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  // 附件解析（独立端点，便于前端预览或第三方复用）：接收 { attachments:[{name,mime,data(base64)}] }
  if (p === '/api/attachment' && req.method === 'POST') {
    const body = await readBody(req);
    const items = Array.isArray(body.attachments) ? body.attachments : [];
    if (!items.length) { json(res, 400, { success: false, error: '无附件' }); return; }
    try {
      const att = await attachment.parseAttachments(items, buildAttOpts());
      json(res, 200, { success: true, text: att.text, items: att.items, skipped: att.skipped });
    } catch (e) {
      json(res, 500, { success: false, error: String((e && e.message) || e) });
    }
    return;
  }

  if (p === '/api/chat' && req.method === 'POST') {
    // 聊天：@点名 → 点名智能体串行流水线；未点名 → 管家调度
    // taskId 非空时为任务会话内聊天（携带该会话历史背景）
    // 任务批量执行中仍可聊天（互不阻塞），但同时只允许一个聊天编排
    const body = await readBody(req); // 先读完请求体（异常连接不占用任何状态）
    const idem = claimIdempotency(body, 'chat');
    if (!idem.ok) { json(res, idem.resp.code, idem.resp.data); return; }
    if (runLocks.chat) {
      settleClaimFail(idem.cid, '上一条消息还在处理中');
      json(res, 409, { success: false, error: '上一条消息还在处理中，请等待完成或点「停止」' });
      return;
    }
    runLocks.chat = true;
    const myToken = stopTokens.chat;
    const message = String(body.message || '').trim();
    const taskId = String(body.taskId || '');
    const hasAttach = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!message && !hasAttach) {
      runLocks.chat = false;
      settleClaimFail(idem.cid, 'message 不能为空');
      json(res, 400, { success: false, error: 'message 不能为空' });
      return;
    }
    const agents = store.getAgents();
    if (agents.length === 0) {
      runLocks.chat = false;
      settleClaimFail(idem.cid, '没有可用的 Agent');
      json(res, 400, { success: false, error: '没有可用的 Agent，请先配置' });
      return;
    }
    const butler = agents.find(a => a.id === 'butler');
    const subAgents = agents.filter(a => a.id !== 'butler');
    if (!butler) {
      runLocks.chat = false;
      settleClaimFail(idem.cid, '管家智能体缺失');
      json(res, 400, { success: false, error: '管家智能体缺失，配置异常' });
      return;
    }

    const mentionAgents = resolveMentions(message, agents);
    let clean = stripMentions(message) || message || '（见附件）';

    // 附件解析：在送入内核前把上传文件变为文本（MinerU Flash / Agnes 视觉 / 原生文本 / 表格 / LLM 提炼）
    if (hasAttach) {
      try {
        const att = await attachment.parseAttachments(body.attachments, buildAttOpts());
        if (att.text) clean = att.text + '\n\n' + clean;
        const fails = att.items.filter((it) => it.error).map((it) => `⚠ 附件 ${it.name} 处理失败：${it.error}`);
        if (fails.length) clean = fails.join('\n') + '\n\n' + clean;
        if (att.skipped) console.warn(`[chat] 忽略 ${att.skipped} 个超限附件`);
        for (const it of att.items) if (it.error) console.warn(`[chat] 附件解析失败 ${it.name}: ${it.error}`);
      } catch (e) {
        console.error('[chat] 附件解析异常:', e && (e.stack || e));
      }
    }

    // 分工模式名单先行计算：空名单需在 SSE 响应头发出前返回 400
    let divideParticipants = null;
    if (body.mode === 'divide') {
      // 分工职工独立成库（与群聊智能体不通用）：名单传职工 id
      const staff = store.getStaff();
      const listIds = Array.isArray(body.participants) ? body.participants.map(String) : [];
      divideParticipants = staff.filter(s => listIds.includes(s.id));
      // 消息中 @ 命中职工自动并入本轮名单（显式意愿优先）
      const mentionStaff = resolveMentions(message, staff);
      for (const st of mentionStaff) {
        if (!divideParticipants.find(p => p.id === st.id)) divideParticipants.push(st);
      }
      if (!divideParticipants.length) {
        runLocks.chat = false;
        settleClaimFail(idem.cid, '分工模式缺少参与者');
        json(res, 400, { success: false, error: '分工模式需要至少一名参与者，请先在职工名单中添加职工' });
        return;
      }
    }

    // 分工模式是独立会话空间：消息落独立分片 __divide__，与群聊主会话互相隔离
    // （上下文构建 / AI 消息落库 / SSE 事件 taskId 均随之分流）
    const storeTaskId = body.mode === 'divide' ? '__divide__' : taskId;

    // 先构建历史背景（此时还不含当前消息），再落库当前用户消息
    // 分工背景：完整正式对话（超长自动压缩，保障群聊式连续性且不超内核输入限制）；其余模式取近期摘要
    const historyText = body.mode === 'divide'
      ? await buildDivideHistory(storeTaskId)
      : buildHistoryText(taskId);
    const opts = { taskId: storeTaskId, history: historyText, scope: 'chat', isStopped: () => stopTokens.chat !== myToken, approval: approvalSetting(), requestApproval: makeRequestApproval(() => send), cancelApproval };
    store.addMessage({ role: 'user', content: message || '（见附件）', taskId: storeTaskId, timestamp: new Date().toISOString() });

    const send = sse(req, res);
    activeStreams.chat = send; // 注册给 /api/chat/steer 广播「已插话」回执
    const persist = (m) => store.addMessage({ ...m, taskId: storeTaskId, timestamp: new Date().toISOString() });
    steerStopped.chat = false; // 新编排重置插话停止标记
    try {
      let run;
      if (body.mode === 'divide') {
        // 分工模式：参与名单内成员并行执行 + @ 传导接力（无管家调度，统一默认模型）
        run = runDivide(divideParticipants, clean, opts, send, persist);
      } else if (body.mode === 'roundtable') {
        // 圆桌讨论：@点名者参与（管家作为主持人不算发言席），未点名则全体子智能体参与
        const speakers = mentionAgents.filter(a => a.id !== butler.id);
        const participants = speakers.length ? speakers : subAgents;
        run = runRoundtable(butler, participants, clean, opts, send, persist);
      } else {
        run = mentionAgents.length > 0
          ? runMentioned(mentionAgents, clean, opts, send, persist)
          : runButler(butler, subAgents, clean, opts, send, persist);
      }
      await run;
      settleClaim(idem.cid, true, { taskId: storeTaskId, mode: body.mode || 'chat', summary: String((run && run.finalText) || '').slice(0, 2000) });
      // 插话续轮：编排完成后若队列有插话，逐条作为新一轮消息重新调度（@点名/模式语义由各轮消息自带）
      while (steerQueues.chat.size > 0 && !steerStopped.chat) {
        const steerText = steerQueues.chat.drain();
        if (!steerText) break;
        send({ type: 'notice', content: '↻ 携带插话发起新一轮' });
        store.addMessage({ role: 'user', content: steerText, taskId: storeTaskId, timestamp: new Date().toISOString() });
        const steerMentions = resolveMentions(steerText, agents);
        const steerClean = stripMentions(steerText) || steerText;
        const steerOpts = { ...opts, history: body.mode === 'divide' ? await buildDivideHistory(storeTaskId) : buildHistoryText(storeTaskId) };
        let steerRun;
        if (body.mode === 'divide') {
          steerRun = runDivide(divideParticipants, steerClean, steerOpts, send, persist);
        } else if (body.mode === 'roundtable') {
          const speakers = steerMentions.filter(a => a.id !== butler.id);
          steerRun = runRoundtable(butler, speakers.length ? speakers : subAgents, steerClean, steerOpts, send, persist);
        } else {
          steerRun = steerMentions.length > 0
            ? runMentioned(steerMentions, steerClean, steerOpts, send, persist)
            : runButler(butler, subAgents, steerClean, steerOpts, send, persist);
        }
        await steerRun;
      }
    } catch (err) {
      console.error('[chat] 编排异常:', err && (err.stack || err));
      send({ type: 'error', content: `编排异常：${err && err.message || err}` });
      settleClaimFail(idem.cid, err && err.message || String(err));
    } finally {
      steerQueues.chat.clear();
      activeStreams.chat = null;
      runLocks.chat = false;
      try { if (feishu.isRunning()) feishu.notify(`✅ 网页编排已完成（${message ? String(message).slice(0, 60) : '见网页'}）\n回复 /status 可查看运行状态`); } catch { /* 推送失败不影响编排 */ }
      try { res.end(); } catch { /* closed */ }
    }
    return;
  }

  if (p === '/api/messages' && req.method === 'GET') {
    // 不带参数返回全部（前端按 taskId 分组成会话）；?taskId=xxx 仅返回该任务会话
    const q = parsed.query || {};
    const msgs = q.taskId !== undefined ? store.getMessages(String(q.taskId || '')) : store.getMessages();
    json(res, 200, { success: true, messages: msgs });
    return;
  }

  if (p === '/api/messages/clear' && req.method === 'POST') {
    store.clearMessages();
    json(res, 200, { success: true });
    return;
  }

  // ---------- 单聊模式：终端 API ----------
  if (p === '/api/term/stream' && req.method === 'GET') {
    const send = sse(req, res);
    termClients.add(send);
    res.on('close', () => termClients.delete(send));
    send({ type: 'init', cwd: termCwd(), platform: process.platform });
    termPush(''); // no-op 占位，确保连接建立
    if (termBuf.length) send({ type: 'data', data: termBuf.join('') });
    return;
  }

  if (p === '/api/term/input' && req.method === 'POST') {
    const body = await readBody(req);
    const data = String(body.data || '');
    if (!data.trim()) { json(res, 200, { success: true }); return; }
    // 幂等提交：响应丢失后重试不会把命令重复写进 stdin（命令重复执行有副作用）
    const idem = claimIdempotency(body, 'term');
    if (!idem.ok) {
      if (idem.resp.code === 409) { json(res, 409, idem.resp.data); return; }
      json(res, 200, { ...idem.resp.data }); // replayed：命令已写入过，不重复执行
      return;
    }
    const proc = termShell();
    if (proc) {
      // 输入回显由前端负责（提示符 + 命令），这里只写 stdin
      try { proc.stdin.write(data + '\n'); } catch { termShell() && termProc.stdin.write(data + '\n'); }
    }
    settleClaim(idem.cid, true, { bytes: data.length });
    json(res, 200, { success: true });
    return;
  }

  if (p === '/api/term/signal' && req.method === 'POST') {
    const body = await readBody(req);
    if (termProc) {
      try { termProc.kill(body.signal === 'kill' ? 'SIGKILL' : 'SIGINT'); } catch { /* ignore */ }
    }
    json(res, 200, { success: true });
    return;
  }

  if (p === '/api/term/clear' && req.method === 'POST') {
    termBuf = [];
    for (const send of termClients) send({ type: 'clear' });
    json(res, 200, { success: true });
    return;
  }

  // ---------- 单聊工作台（OpenCode）：模型与会话管理 ----------
  if (p === '/api/oc/models' && req.method === 'GET') {
    const { resolveRunner } = require('./lib/agent');
    const runner = resolveRunner();
    if (runner.kind === 'demo') {
      json(res, 200, { success: true, demo: true, models: oc.demoModels() });
      return;
    }
    if (runner.kind !== 'opencode') {
      // 其他内核无模型列表命令：返回空 + 内核标注（前端提示手动填写或用默认）
      json(res, 200, { success: true, models: [], kernel: runner.kernel ? runner.kernel.label : '', noResume: true });
      return;
    }
    const models = oc.listOcModels(runner, parsed.query.refresh === '1');
    json(res, 200, { success: true, models });
    return;
  }

  // ---------- LLM 默认模型：AI 组队 / AI 编排 / 未指定模型任务共用的全局默认 ----------
  if (p === '/api/llm/config') {
    const { resolveRunner } = require('./lib/agent');
    const runner = resolveRunner();
    if (req.method === 'GET') {
      if (runner.kind !== 'opencode') {
        json(res, 200, { success: true, supported: false, kernel: runner.kernel ? runner.kernel.label : '', model: '', custom: null });
        return;
      }
      let custom = null;
      try { custom = oc.readCustomProvider(); } catch { custom = null; }
      json(res, 200, {
        success: true, supported: true,
        model: oc.readDefaultModel(),
        auth: oc.authProviders(runner.cmd),
        custom
      });
      return;
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      // 自定义接入清除：恢复内核默认（provider.custom 与联动默认模型一并移除）
      if (body.action === 'clearCustom') {
        if (runner.kind !== 'opencode') {
          json(res, 400, { success: false, error: '当前内核不支持网页端 LLM 配置' });
          return;
        }
        try {
          oc.clearCustomProvider();
          json(res, 200, { success: true, custom: null, model: oc.readDefaultModel() });
        } catch (e) {
          json(res, 500, { success: false, error: e && e.message ? e.message : '写入 OpenCode 配置失败' });
        }
        return;
      }
      // 自定义接入：baseURL + apiKey + 模型名 → provider.custom（OpenAI 兼容端点），联动全局默认
      if (body.custom) {
        if (runner.kind !== 'opencode') {
          json(res, 400, { success: false, error: '当前内核不支持网页端 LLM 配置，请在对应内核自身配置中设置' });
          return;
        }
        try {
          const r = oc.writeCustomProvider({
            baseURL: body.custom.baseURL,
            apiKey: body.custom.apiKey,
            model: body.custom.model
          });
          json(res, 200, { success: true, model: r.model, custom: oc.readCustomProvider() });
        } catch (e) {
          json(res, 400, { success: false, error: e && e.message ? e.message : '保存自定义 LLM 配置失败' });
        }
        return;
      }
      if (runner.kind !== 'opencode') {
        json(res, 400, { success: false, error: '当前内核不支持网页端默认模型配置，请在对应内核自身配置中设置' });
        return;
      }
      const model = String(body.model || '').trim();
      if (model && !oc.MODEL_RE.test(model)) {
        json(res, 400, { success: false, error: '模型需形如 provider/model（例：monkeycode-ai/glm-5.3，支持多级路径与 @cf 前缀），或留空恢复内核默认' });
        return;
      }
      try {
        oc.writeDefaultModel(model);
        json(res, 200, { success: true, model: oc.readDefaultModel() });
      } catch (e) {
        json(res, 500, { success: false, error: e && e.message ? e.message : '写入 OpenCode 配置失败' });
      }
      return;
    }
  }

  if (p === '/api/oc/sessions' && req.method === 'GET') {
    json(res, 200, { success: true, sessions: store.getOcSessions() });
    return;
  }

  if (p === '/api/oc/sessions' && req.method === 'POST') {
    // 新建单聊会话
    const body = await readBody(req);
    const id = `oc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const rec = store.upsertOcSession(id, { title: String(body.title || '').slice(0, 60) });
    json(res, 200, { success: true, session: rec });
    return;
  }

  if (p === '/api/oc/sessions/rename' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '');
    if (!store.getOcSession(id)) { json(res, 404, { success: false, error: '会话不存在' }); return; }
    const rec = store.upsertOcSession(id, { title: String(body.title || '').trim().slice(0, 60) });
    json(res, 200, { success: true, session: rec });
    return;
  }

  if (p === '/api/oc/sessions/delete' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '');
    if (!store.getOcSession(id)) { json(res, 404, { success: false, error: '会话不存在' }); return; }
    store.deleteOcSession(id);
    json(res, 200, { success: true, sessions: store.getOcSessions() });
    return;
  }

  if (p === '/api/oc/chat' && req.method === 'POST') {
    // 单聊对话：opencode run（-s 续聊），SSE 转发快照事件
    const body = await readBody(req); // 先读完请求体（异常连接不占用任何状态）
    const idem = claimIdempotency(body, 'oc-chat');
    if (!idem.ok) { json(res, idem.resp.code, idem.resp.data); return; }
    if (runLocks.solo) {
      settleClaimFail(idem.cid, '上一条消息还在处理中');
      json(res, 409, { success: false, error: '上一条消息还在处理中，请等待完成或点「停止」' });
      return;
    }
    const sessionId = String(body.sessionId || '');
    const message = String(body.message || '').trim();
    const model = String(body.model || '');
    const rec = store.getOcSession(sessionId);
    if (!rec) { settleClaimFail(idem.cid, '会话不存在'); json(res, 404, { success: false, error: '会话不存在，请先新建' }); return; }

    const { resolveRunner, missingHint } = require('./lib/agent');
    const runner = resolveRunner();
    if (runner.kind === 'missing') {
      settleClaimFail(idem.cid, '内核不可用');
      json(res, 400, { success: false, error: missingHint(runner) });
      return;
    }

    // 附件处理：单聊上传文件（opencode 官方 -f 直传 + 解析兜底）
    const attItems = Array.isArray(body.attachments) ? body.attachments : [];
    const ocFiles = [];
    let attSuffix = '';
    if (attItems.length) {
      const attOpts = buildAttOpts();
      const isOc = runner.kind === 'opencode';
      const chunks = [];
      const UP = path.join(store.DATA_DIR, 'uploads');
      try { fs.mkdirSync(UP, { recursive: true }); } catch { /* 忽略 */ }
      for (const it of attItems.slice(0, attOpts.maxFiles || 5)) {
        try {
          const buf = Buffer.from(String(it.data || ''), 'base64');
          if (!buf.length || buf.length > (attOpts.maxBytes || 10 * 1024 * 1024)) continue;
          const safe = String(it.name || 'file').replace(/[^\w.\-]+/g, '_').slice(0, 80);
          const fp = path.join(UP, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`);
          fs.writeFileSync(fp, buf);
          const ext = (String(it.name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
          if (isNativeExt(ext)) {
            ocFiles.push(fp); // opencode 可直接读取（文本/代码/图片）
            // 图片：内核模型可能不支持视觉输入，统一追加识图解析兜底
            // 成功 → 注入图片描述；失败 → 注入失败原因（让用户能看到 Key 配置问题，而非静默瞎猜）
            if (IMAGE_EXT_FOR_ATT.has(ext)) {
              const r = await attachment.parseAttachment({ name: it.name, mime: it.mime, data: it.data }, attOpts);
              if (r.text) chunks.push(`【附件：${it.name}（图片内容描述）】\n${r.text}`);
              else if (r.error) chunks.push(`【附件：${it.name}】⚠ 图片识图失败：${r.error}（请在「配置 → 附件解析」检查 API Key）`);
            }
          } else { // 非原生（PDF/Word/Excel/PPT 等）：解析为文本注入 prompt
            const r = await attachment.parseAttachment({ name: it.name, mime: it.mime, data: it.data }, attOpts);
            if (r.text) chunks.push(`【附件：${it.name}】\n${r.text}`);
            else if (r.error) chunks.push(`【附件：${it.name}】⚠ 解析失败：${r.error}`);
          }
        } catch (e) { chunks.push(`【附件：${it.name || '?'}】⚠ 处理出错：${e.message}`); }
      }
      if (chunks.length) attSuffix = '\n\n【用户附件解析内容】\n' + chunks.join('\n\n');
    }

    if (!message && ocFiles.length === 0 && !attSuffix) {
      json(res, 400, { success: false, error: 'message 不能为空' });
      return;
    }
    const finalMessage = message + attSuffix;

    runLocks.solo = true;
    steerStopped.solo.delete(sessionId); // 清残留停止标记（上次停止遗留）
    store.addMessage({ role: 'user', content: message, taskId: sessionId, timestamp: new Date().toISOString() });
    // 标题留空时取首条消息；模型选择随会话记忆
    const patch = {};
    if (!rec.title) patch.title = message.slice(0, 24);
    if (model) patch.model = model;
    store.upsertOcSession(sessionId, patch);

    const send = sse(req, res);
    const steerQ = getSoloSteerQueue(sessionId);
    const texts = new Map();  // partId -> 最新快照
    const order = [];         // 正文 part 出现顺序（多段拼接用）
    send({ type: 'start', sessionId, model });
    try {
      // 插话主循环：本轮 done 后若队列有插话则自动续轮（opencode -s 续聊携带上文），直至队列空或被停止
      let prompt = finalMessage;
      let files = runner.kind === 'opencode' ? ocFiles : [];
      let firstTurn = true;
      while (true) {
        if (steerStopped.solo.has(sessionId)) { steerQ.clear(); break; }
        texts.clear(); order.length = 0;
        const kind = runner.kind === 'demo' ? 'demo' : (runner.kind === 'opencode' ? 'opencode' : 'fallback');
        activeStreams.solo.set(sessionId, send);
        const errFromRun = await new Promise((resolve) => {
          oc.chatSolo(kind, runner, { prompt, model, ocSessionId: rec.ocSessionId || '', files }, (ev) => {
            if (ev.type === 'session') {
              // 首个 sessionID 回填：后续轮次经 -s 在同一 opencode 会话续聊
              rec.ocSessionId = ev.ocSessionId; // 同步内存快照，供后续轮/插话轮取用
              store.upsertOcSession(sessionId, { ocSessionId: ev.ocSessionId });
              send({ type: 'session', sessionId, ocSessionId: ev.ocSessionId });
            } else if (ev.type === 'text') {
              if (!texts.has(ev.partId)) order.push(ev.partId);
              texts.set(ev.partId, ev.text);
              send({ type: 'text', sessionId, partId: ev.partId, text: ev.text });
            } else if (ev.type === 'reasoning') {
              send({ type: 'reasoning', sessionId, partId: ev.partId, text: ev.text });
            } else if (ev.type === 'tool') {
              send({ type: 'tool', sessionId, name: ev.name, summary: ev.summary });
            } else if (ev.type === 'done') {
              // done 事件由主循环在最后一轮统一发送（中间轮还有插话续流，提前发会令前端封流）
              resolve(ev.error || '');
            }
          });
        });
        activeStreams.solo.delete(sessionId);
        const lastErr = errFromRun;
        // 最终正文快照落库（reasoning/tool 过程信息不持久化）
        const finalText = order.map(id => texts.get(id)).join('\n\n').trim();
        if (finalText) {
          store.addMessage({ role: 'assistant', agentId: 'solo', agentName: 'OpenCode', phase: 'work', taskId: sessionId, content: finalText, timestamp: new Date().toISOString() });
        }
        store.upsertOcSession(sessionId, {}); // 刷新 updatedAt（侧栏排序）
        if (firstTurn) {
          settleClaim(idem.cid, true, { sessionId, summary: finalText.slice(0, 2000) });
          firstTurn = false;
        }
        // 停止/无插话/内核不支持续聊 → 结束；否则取插话续轮
        if (steerStopped.solo.has(sessionId)) { steerQ.clear(); break; }
        const steerText = steerQ.drain();
        if (!steerText) {
          const noResume = !rec.ocSessionId;
          send({ type: 'done', sessionId, noResume, ...(lastErr ? { error: lastErr } : {}) });
          break;
        }
        if (!rec.ocSessionId) {
          send({ type: 'notice', content: 'ℹ 当前内核不支持会话续聊，插话将作为独立对话执行' });
        }
        send({ type: 'steer', sessionId, content: steerText });
        store.addMessage({ role: 'user', content: steerText, taskId: sessionId, timestamp: new Date().toISOString() });
        prompt = `【用户插话（在刚才任务基础上的补充或修正，请结合上文继续）】\n${steerText}`;
        files = [];
      }
    } catch (err) {
      console.error('[oc/chat] 单聊异常:', err && (err.stack || err));
      send({ type: 'error', content: `单聊异常：${err && err.message || err}` });
      send({ type: 'done', sessionId, error: '内部异常' });
      settleClaimFail(idem.cid, err && err.message || String(err));
    } finally {
      activeStreams.solo.delete(sessionId);
      steerQ.clear();
      runLocks.solo = false;
      try { res.end(); } catch { /* closed */ }
    }
    return;
  }

  // ---------- Markdown 文件预览（只读，限文本扩展名与大小；本机任意路径均可） ----------
  if (p === '/api/file' && req.method === 'GET') {
    const fp = path.resolve(String(parsed.query.path || ''));
    if (!/\.(md|markdown|txt|json|log|csv|js|mjs|ts|html|htm|css|py|sh|yml|yaml|xml)$/i.test(fp)) {
      json(res, 403, { success: false, error: '仅支持文本类文件预览' });
      return;
    }
    fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) { json(res, 404, { success: false, error: '文件不存在' }); return; }
      if (st.size > 2 * 1024 * 1024) { json(res, 413, { success: false, error: '文件超过 2MB，不支持网页预览' }); return; }
      fs.readFile(fp, 'utf8', (err2, data) => {
        if (err2) { json(res, 500, { success: false, error: '读取失败' }); return; }
        json(res, 200, { success: true, path: fp, name: path.basename(fp), size: st.size, content: data });
      });
    });
    return;
  }

  // ---------- 历史管理：一键清空全部会话 / 导出 sessions.md ----------
  if (p === '/api/history/clear' && req.method === 'POST') {
    const msgStat = store.countMessagesByTask();
    const msgCount = msgStat.main + Object.values(msgStat.counts).reduce((a, b) => a + b, 0);
    let outDirs = 0;
    store.clearMessages();
    // 单聊会话记录一并清空（消息已清，保留空会话列表无意义）
    store.saveOcSessions([]);
    // 会话产出目录（BOARD.md、过程存档等）一并清理
    const outRoot = path.join(store.DATA_DIR, 'outputs');
    try {
      for (const d of fs.readdirSync(outRoot)) {
        const full = path.join(outRoot, d);
        try { if (fs.statSync(full).isDirectory()) { fs.rmSync(full, { recursive: true, force: true }); outDirs++; } } catch { /* ignore */ }
      }
    } catch { /* 目录不存在 */ }
    // 流转日志（历史编排记录）同步清空
    try { fs.writeFileSync(path.join(store.DATA_DIR, 'flow.jsonl'), ''); } catch { /* ignore */ }
    json(res, 200, { success: true, messages: msgCount, outputDirs: outDirs });
    return;
  }

  if (p === '/api/history/export' && req.method === 'GET') {
    // 统计与头部：逐分片计数（低内存）；正文按会话逐段拼接（导出为显式用户动作）
    const stat = store.countMessagesByTask();
    const tasksAll = store.getTasks();
    const ocAll = store.getOcSessions();
    const fmtTs = (t) => { const d = new Date(t); const p2 = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
    const roleOf = (m) => m.role === 'user' ? '👤 用户' : (m.agentName || '智能体') + (m.phase ? `（${m.phase}）` : '');
    const total = stat.main + Object.values(stat.counts).reduce((a, b) => a + b, 0);
    const divideArr = store.getMessages('__divide__');
    const lines = [
      '# Agents Chat 会话导出', '',
      `- 导出时间：${fmtTs(Date.now())}`,
      `- 会话数：${1 + (divideArr.length ? 1 : 0) + tasksAll.filter(t => (stat.counts[t.id] || 0) > 0).length + ocAll.filter(s => (stat.counts[s.id] || 0) > 0).length}（主会话 + 分工会话 + 任务会话 + 单聊会话）`,
      `- 消息总数：${total}`, ''
    ];
    const main = store.getMessages('');
    lines.push('---', '', '## 主会话', '');
    for (const m of main) {
      lines.push(`### ${fmtTs(m.timestamp)} · ${roleOf(m)}`, '');
      lines.push(String(m.content || '').trim() || '（无内容）');
      if (m.outputPath) lines.push('', `> 过程存档：${m.outputPath}`);
      lines.push('');
    }
    if (divideArr.length) {
      lines.push('---', '', '## 分工会话', '');
      for (const m of divideArr) {
        lines.push(`### ${fmtTs(m.timestamp)} · ${roleOf(m)}`, '');
        lines.push(String(m.content || '').trim() || '（无内容）');
        if (m.outputPath) lines.push('', `> 过程存档：${m.outputPath}`);
        lines.push('');
      }
    }
    for (const t of tasksAll.sort((a, b) => (a.scheduledAt || a.createdAt) - (b.scheduledAt || b.createdAt))) {
      const arr = store.getMessages(t.id);
      if (!arr.length) continue;
      lines.push('---', '', `## 任务：${t.title}`, '',
        `- 状态：${({ pending: '待执行', running: '执行中', done: '已完成', failed: '失败' })[t.status] || t.status}`,
        `- 类型：${t.kind === 'scheduled' ? '定时任务' : '顺序任务'}${t.runner === 'solo' ? '（单聊 OpenCode 执行）' : ''}`, '');
      for (const m of arr) {
        lines.push(`### ${fmtTs(m.timestamp)} · ${roleOf(m)}`, '');
        lines.push(String(m.content || '').trim() || '（无内容）');
        if (m.outputPath) lines.push('', `> 过程存档：${m.outputPath}`);
        lines.push('');
      }
    }
    for (const s of ocAll) {
      const arr = store.getMessages(s.id);
      if (!arr.length) continue;
      lines.push('---', '', `## 单聊会话：${s.title || s.id}`, '',
        `- 模型：${s.model || '默认'}`, '');
      for (const m of arr) {
        lines.push(`### ${fmtTs(m.timestamp)} · ${roleOf(m)}`, '');
        lines.push(String(m.content || '').trim() || '（无内容）');
        lines.push('');
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'attachment; filename="sessions.md"'
    });
    res.end(lines.join('\n'));
    return;
  }

  // ---------- 事项管控（卡牌）API ----------
  if (p === '/api/cards' && req.method === 'GET') {
    const cards = CardStore.list();
    // 附带每个卡牌当前过程消息条数（供 UI 角标展示）：逐分片计数，不合并全量消息
    let counts = {};
    try { counts = store.countMessagesByTask().counts; } catch { /* ignore */ }
    // 执行内核状态（前端据此显示内核徽标/缺失警告）与追加聊天进行中的卡
    let runnerInfo = { kind: 'unknown', label: '' };
    try {
      const { resolveRunner } = require('./lib/agent');
      const r = resolveRunner();
      runnerInfo = { kind: r.kind, label: r.kernel ? r.kernel.label : '' };
    } catch { /* ignore */ }
    const { getCorruptedFiles } = require('./lib/cards');
    // 版本与更新信息（cards 页无 health 轮询，随主列表接口下发；1 小时缓存）
    const upd = await checkLatest().catch(() => null);
    json(res, 200, {
      success: true, cards, running: cardRunner.isRunning(), maxParallel: cardRunner.maxP(), msgCounts: counts, config: CardStore.getConfig(),
      followupIds: cardRunner.getFollowupIds(), runner: runnerInfo, corrupted: getCorruptedFiles(),
      version: APP_VERSION, latestVersion: upd ? upd.latest : '', updateAvailable: upd ? upd.updateAvailable : false,
      updateCommand: upd && upd.updateAvailable && !IS_STANDALONE ? UPDATE_COMMAND : '', standalone: IS_STANDALONE
    });
    return;
  }

  // 拖拽重排：按给定 id 顺序重编 order
  if (p === '/api/cards/reorder' && req.method === 'POST') {
    const body = await readBody(req);
    if (!Array.isArray(body.ids)) { json(res, 400, { success: false, error: 'ids 必须是数组' }); return; }
    CardStore.reorder(body.ids.map(String));
    json(res, 200, { success: true, cards: CardStore.list() });
    return;
  }

  // 工作区等配置（可选；指定后 Agent 在其目录读写相关文件）
  if (p === '/api/cards/config' && req.method === 'GET') {
    json(res, 200, { success: true, config: CardStore.getConfig() });
    return;
  }
  if (p === '/api/cards/config' && req.method === 'POST') {
    const body = await readBody(req);
    // 按 patch 语义合并：仅写入请求中显式出现的字段（避免单项更新时清空另一项）
    const patch = {};
    if (body.workspace !== undefined) patch.workspace = String(body.workspace || '').trim().slice(0, 500);
    let parallelBad = false;
    if (body.maxParallel !== undefined) {
      const n = Number(body.maxParallel);
      if (n >= 1 && n <= 8) patch.maxParallel = Math.floor(n);
      else parallelBad = true;
    }
    if (parallelBad) { json(res, 400, { success: false, error: 'maxParallel 需在 1-8 之间' }); return; }
    const cfg = Object.keys(patch).length ? CardStore.setConfig(patch) : CardStore.getConfig();
    if (patch.maxParallel !== undefined) cardRunner.onConfigChanged(); // 并行度调大时立即补齐
    // 工作区校验：保存允许（可能是尚未创建的目录），但路径不存在时显式警告
    let warning = '';
    const ws = (cfg.workspace || '').trim();
    if (patch.workspace !== undefined && ws) {
      try { if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) warning = `工作区路径当前不存在或不是目录：${ws}，任务执行时将回退到默认目录`; } catch { warning = `工作区路径无法访问：${ws}`; }
    }
    json(res, 200, { success: true, config: cfg, warning });
    return;
  }

  if (p === '/api/cards' && req.method === 'POST') {
    const body = await readBody(req);
    if (!String(body.title || '').trim() && !String(body.content || '').trim()) {
      json(res, 400, { success: false, error: '标题或内容至少填一项' });
      return;
    }
    const card = CardStore.add({
      title: String(body.title || '').trim() || String(body.content || '').slice(0, 40),
      content: String(body.content || ''),
      priority: Number(body.priority) || 999,
      mode: body.mode,
      chainId: body.chainId,
      dependsOn: body.dependsOn,
      model: body.model
    });
    json(res, 200, { success: true, card });
    return;
  }

  if (p === '/api/cards/stats' && req.method === 'GET') {
    // 三模式标签角标：轻量统计（<1KB），避免主界面拉全量卡牌
    const stat = { total: 0, pending: 0, running: 0, done: 0, failed: 0 };
    for (const c of CardStore.list()) {
      stat.total++;
      if (stat[c.status] !== undefined) stat[c.status]++;
    }
    json(res, 200, { success: true, stats: stat });
    return;
  }

  if (p === '/api/cards/batch' && req.method === 'POST') {
    // AI 编排清单批量导入：importMode=append 追加 | replace 先清空全部再导入
    const body = await readBody(req);
    const tasksIn = Array.isArray(body.tasks) ? body.tasks : [];
    if (!tasksIn.length || tasksIn.length > 50) {
      json(res, 400, { success: false, error: 'tasks 必须是 1-50 个任务的数组' });
      return;
    }
    const { wouldCycle } = require('./lib/cards');
    let replaced = 0;
    if (String(body.importMode) === 'replace') {
      for (const c of CardStore.list()) { CardStore.remove(c.id); replaced++; }
    }
    // 第一步：先全部创建（暂不带依赖），拿到序号 → id 映射
    const idMap = new Map();
    const cards = [];
    tasksIn.forEach((t, i) => {
      const card = CardStore.add({
        title: String(t.title || '').trim() || String(t.content || '').slice(0, 40) || `任务${i + 1}`,
        content: String(t.content || ''),
        priority: Number.isFinite(Number(t.priority)) ? Number(t.priority) : 100 + i,
        mode: 'new'
      });
      idMap.set(i + 1, card.id);
      cards.push(card);
    });
    // 第二步：按清单回填 mode / deps（映射为批内 id）与续聊链首；环依赖丢弃并计警告
    const warnings = [];
    tasksIn.forEach((t, i) => {
      const id = idMap.get(i + 1);
      let mode = String(t.mode || 'new');
      if (!['new', 'continue', 'parallel'].includes(mode)) mode = 'new';
      let deps = Array.isArray(t.deps) ? t.deps : [];
      deps = [...new Set(deps.map(d => parseInt(d, 10)).filter(Number.isInteger))]
        .map(d => idMap.get(d)).filter(x => x && x !== id);
      let chainId = '';
      if (mode === 'continue' && deps.length) {
        chainId = deps[0]; // 续聊链首 = 第一个依赖（清单内前一步）
      } else if (mode === 'continue') {
        mode = 'new'; // 无链首的续聊退化为新进程
      }
      const safe = [];
      for (const d of deps) {
        if (wouldCycle(id, [...safe, d])) { warnings.push(`任务 ${i + 1} 的依赖（序号 ${d}）会形成循环，已跳过`); continue; }
        safe.push(d);
      }
      CardStore.update(id, { mode, dependsOn: safe, chainId });
      const c = cards.find(x => x.id === id);
      if (c) { c.mode = mode; c.dependsOn = safe; c.chainId = chainId; }
    });
    json(res, 200, { success: true, cards, warnings, replaced });
    return;
  }

  if (p === '/api/cards/clear' && req.method === 'POST') {
    const all = CardStore.list();
    for (const c of all) CardStore.remove(c.id);
    json(res, 200, { success: true });
    return;
  }

  // 垃圾桶：已删除任务的快照（默认保留 30 天）
  if (p === '/api/cards/trash' && req.method === 'GET') {
    json(res, 200, { success: true, trash: CardStore.getTrash() });
    return;
  }
  if (p === '/api/cards/trash/empty' && req.method === 'POST') {
    const n = CardStore.emptyTrash();
    json(res, 200, { success: true, cleared: n });
    return;
  }
  // 从垃圾桶还原任务
  const mTrashRestore = p.match(/^\/api\/cards\/trash\/restore\/([^/]+)$/);
  if (mTrashRestore && req.method === 'POST') {
    const card = CardStore.restoreFromTrash(decodeURIComponent(mTrashRestore[1]));
    json(res, card ? 200 : 404, { success: !!card, card });
    return;
  }

  // 当前运行的进程（PID + 是否工作中）
  if (p === '/api/cards/processes' && req.method === 'GET') {
    json(res, 200, { success: true, processes: cardRunner.getProcesses() });
    return;
  }

  if (p === '/api/cards/run' && req.method === 'POST') {
    const body = await readBody(req);
    const idem = claimIdempotency(body, 'cards');
    if (!idem.ok) { json(res, idem.resp.code, idem.resp.data); return; }
    cardRunner.start();
    settleClaim(idem.cid, true, { running: true });
    json(res, 200, { success: true, running: true });
    return;
  }

  if (p === '/api/cards/stop' && req.method === 'POST') {
    cardRunner.stop();
    json(res, 200, { success: true, running: false });
    return;
  }

  // 批量重跑失败任务：failed -> pending 后交给调度器（天然遵守并行度）
  if (p === '/api/cards/retry-failed' && req.method === 'POST') {
    let n = 0;
    for (const c of CardStore.list()) {
      if (c.status === 'failed') {
        CardStore.update(c.id, { status: 'pending', result: '', error: '' });
        n++;
      }
    }
    if (n) cardRunner.start();
    json(res, 200, { success: true, retried: n, running: cardRunner.isRunning() });
    return;
  }

  // 单任务导出 Markdown（元信息 + 过程 + 结果）
  if (p.startsWith('/api/cards/') && req.method === 'GET' && p.endsWith('/export.md')) {
    const id = p.slice('/api/cards/'.length, -'/export.md'.length);
    const card = CardStore.get(id);
    if (!card) { json(res, 404, { success: false, error: '卡牌不存在' }); return; }
    const msgs = store.getMessages(id);
    // 中文友好的日期时间（YYYY-MM-DD HH:mm，避免随系统 locale 变成英文格式）
    const fmtDateTime = (t) => {
      const d = new Date(t || Date.now());
      const p2 = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    };
    const roleOf = (m) => (m.role === 'user' ? '用户' : (m.phase === 'archive' ? '归档' : (m.phase === 'system' ? '系统' : 'Agent')));
    const lines = [
      `# ${card.title}`, '',
      `- 状态：${card.status}｜模式：${card.mode}｜优先级：P${card.priority}`,
      `- 创建：${fmtDateTime(card.createdAt)}${card.finishedAt ? `｜完成：${fmtDateTime(card.finishedAt)}` : ''}`,
      card.error ? `- 失败原因：${card.error.replace(/\n/g, ' ')}` : '',
      '', '## 任务内容', '', String(card.content || '').trim(), '', '## 执行过程', ''
    ];
    for (const m of msgs) {
      lines.push(`### ${fmtDateTime(m.timestamp || Date.now())} · ${roleOf(m)}`, '');
      lines.push(String(m.content || '').trim() || '（无内容）');
      lines.push('');
    }
    lines.push('## 最终结果', '', String(card.result || '').trim() || '（无）');
    const fname = `task-${String(card.title || 'task').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40)}.md`;
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(fname)}"`
    });
    res.end(lines.filter(l => l !== undefined).join('\n'));
    return;
  }

  if (p.startsWith('/api/cards/') && req.method === 'GET' && p.endsWith('/log')) {
    // 卡牌过程与结果：返回该卡牌的全部消息（含工具/产出）+ 当前卡牌状态
    const id = p.slice('/api/cards/'.length, -'/log'.length);
    const card = CardStore.get(id);
    if (!card) { json(res, 404, { success: false, error: '卡牌不存在' }); return; }
    const msgs = store.getMessages(id);
    json(res, 200, { success: true, card, messages: msgs });
    return;
  }

  if (p.startsWith('/api/cards/') && req.method === 'PUT') {
    const id = p.slice('/api/cards/'.length);
    const body = await readBody(req);
    // 运行中/追加聊天中的卡禁止编辑与重置：子进程结束时会回写状态，中途改写会产生竞争
    const target = CardStore.get(id);
    if (target && (target.status === 'running' || cardRunner.isFollowupRunning(id))) {
      json(res, 409, { success: false, error: target.status === 'running' ? '任务正在执行中，无法编辑或重置，请等待完成或先停止编排' : '该任务追加聊天进行中，稍后再修改' });
      return;
    }
    const patch = {};
    if (body.title !== undefined) patch.title = String(body.title).slice(0, 500);
    if (body.content !== undefined) patch.content = String(body.content).slice(0, 20000);
    if (body.priority !== undefined) patch.priority = Number(body.priority) || 999;
    if (body.mode !== undefined) patch.mode = ['new', 'continue', 'parallel'].includes(body.mode) ? body.mode : 'new';
    if (body.chainId !== undefined) patch.chainId = String(body.chainId).slice(0, 100);
    if (Array.isArray(body.dependsOn)) {
      const deps = body.dependsOn.map(String).slice(0, 50);
      // 环检测：修改依赖后若形成（直接或间接）循环依赖则拒绝写入
      if (wouldCycle(id, deps)) { json(res, 409, { success: false, error: '循环依赖：该任务的依赖链最终会依赖它自己，请调整依赖关系' }); return; }
      patch.dependsOn = deps;
    }
    if (body.model !== undefined) patch.model = String(body.model).slice(0, 80);
    // 状态手动复位：failed/pending -> pending 可重跑
    if (body.status === 'pending') { patch.status = 'pending'; patch.result = ''; patch.error = ''; patch.ocSessionId = ''; }
    const updated = CardStore.update(id, patch);
    if (!updated) { json(res, 404, { success: false, error: '任务不存在' }); return; }
    json(res, 200, { success: true, card: updated });
    return;
  }

  if (p.startsWith('/api/cards/') && req.method === 'DELETE') {
    const id = p.slice('/api/cards/'.length);
    if (!CardStore.get(id)) { json(res, 404, { success: false, error: '卡牌不存在' }); return; }
    cardRunner.killCard(id);
    CardStore.remove(id);
    json(res, 200, { success: true });
    return;
  }

  if (p.startsWith('/api/cards/') && req.method === 'POST' && p.endsWith('/run')) {
    const id = p.slice('/api/cards/'.length, -'/run'.length);
    const ok = await cardRunner.runOne(id);
    json(res, ok ? 200 : 409, { success: ok, running: cardRunner.isRunning() });
    return;
  }

  // 单卡停止：杀掉该卡子进程，状态复位为待执行（本轮编排不再自动调度它）
  if (p.startsWith('/api/cards/') && req.method === 'POST' && p.endsWith('/stop')) {
    const id = p.slice('/api/cards/'.length, -'/stop'.length);
    const ok = cardRunner.stopOne(id);
    json(res, ok ? 200 : 409, { success: ok, error: ok ? '' : '任务不在执行中，无法停止' });
    return;
  }

  // 追加聊天：任务完成后复用其 opencode 会话续聊（同一进程的第二轮输入）
  if (p.startsWith('/api/cards/') && req.method === 'POST' && p.endsWith('/chat')) {
    const id = p.slice('/api/cards/'.length, -'/chat'.length);
    const body = await readBody(req);
    const prompt = String(body.prompt || '').trim();
    if (!prompt) { json(res, 400, { success: false, error: '请输入追加内容' }); return; }
    if (!CardStore.get(id)) { json(res, 404, { success: false, error: '任务不存在' }); return; }
    const r = await cardRunner.chatFollowup(id, prompt);
    json(res, r.ok ? 200 : 409, { success: r.ok, error: r.error || '' });
    return;
  }

  if (p === '/api/cards/stream' && req.method === 'GET') {
    // SSE：实时推送卡牌生命周期事件（task_start/text/tool/task_done/all_done/runner_*）
    const send = sse(req, res);
    const unsub = sseSubscribe(send);
    send({ type: 'init', running: cardRunner.isRunning(), maxParallel: cardRunner.maxP() });
    req.on('close', unsub);
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
  } catch (err) {
    // 路由级兜底：数据文件损坏（safejson 只读保护）等意外异常时返回 500，避免响应悬挂
    recordDiagError(`${req.method} ${req.url}`, err);
    console.error('[route error]', req.method, req.url, err && (err.stack || err));
    try {
      if (!res.headersSent) json(res, 500, { success: false, error: '服务内部错误：' + (err && err.message || err) });
      else res.end();
    } catch { /* 连接已断 */ }
  }
});

// 优雅退出：停掉全部子进程、把执行中任务复位为待执行，避免残留与假死状态
// 幂等防重入：信号钩子与 exit 钩子可能先后触发，清理只执行一次
let shutdownDone = false;
function cleanupOnce() {
  if (shutdownDone) return;
  shutdownDone = true;
  try {
    if (termProc) { try { termProc.kill(); } catch { /* ignore */ } termProc = null; }
    const n = stopAllChildren();
    const m = store.resetRunningTasks();
    const mc = CardStore.resetRunning();
    if (n || m || mc) console.log(`退出清理：终止 ${n} 个子进程，复位 ${m} 个执行中任务、${mc} 张卡牌`);
  } catch (err) {
    console.error('[shutdown] 清理失败:', err && (err.stack || err));
  }
}
function shutdown(code) {
  try { feishu.stop(); } catch { /* ignore */ }
  cleanupOnce();
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
// SIGTERM/SIGHUP 也触发完整清理（某些容器/代理通过 SIGTERM 优雅停服务）
process.on('SIGTERM', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
// SIGPIPE：父进程管道断开时（如管道被 kill）Node 默认会退出，这里静默忽略避免污染日志
process.on('SIGPIPE', () => { /* 静默忽略，父进程已断 */ });
// SIGXCPU/SIGXFSZ：ulimit 限制触发；不拦截（进程应被系统终止），但记录日志便于排查
process.on('SIGXCPU', () => { console.error('[signal] SIGXCPU 触发：CPU 时间超限，检查任务是否有死循环'); shutdown(1); });
process.on('SIGXFSZ', () => { console.error('[signal] SIGXFSZ 触发：文件大小超过 ulimit'); shutdown(1); });
// 兜底：async 路由内的同步异常会以 unhandledRejection 形式出现——记录日志防静默丢错（请求层应自行捕获）
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && (err.stack || err));
});
// 兜底：显式 process.exit 路径（exit 钩子内仅允许同步操作，killTree 为同步调用）
process.on('exit', () => {
  if (!shutdownDone) {
    shutdownDone = true;
    try { stopAllChildren(); } catch { /* ignore */ }
  }
});

// ---------- 任务批次执行（SSE 手动触发与定时调度共用） ----------
// send: 事件推送（SSE 为真实推送，定时触发为 no-op，消息仍会持久化）
async function executeTaskBatch(selected, send, myToken) {
  const agents = store.getAgents();
  const butler = agents.find(a => a.id === 'butler');
  if (!butler) throw new Error('管家智能体缺失，配置异常');
  const subAgents = agents.filter(a => a.id !== 'butler');
  const resolveAssign = (task) => {
    if (!task.assign) return null;
    return agents.find(a => a.id === task.assign) || null;
  };
  const persist = (m) => store.addMessage({ ...m, timestamp: new Date().toISOString() });
  const sharedOpts = { getHistory: (tid) => buildHistoryText(tid), resolveAssign, scope: 'tasks', isStopped: () => stopTokens.tasks !== myToken, approval: approvalSetting(), requestApproval: makeRequestApproval(() => send), cancelApproval, taskCwd: (task) => (task.worktree && task.worktree.dir) || '' };
  const firstMsg = (task) => {
    if (store.getMessages(task.id).length === 0) {
      store.addMessage({
        role: 'user',
        content: `任务：${task.title}${task.notes ? `\n补充说明：${task.notes}` : ''}`,
        taskId: task.id,
        timestamp: new Date().toISOString()
      });
    }
  };

  // 批次含 DAG 依赖时走依赖驱动调度器（群聊默认并发 1 = 依赖生效但串行执行，环境变量灰度并行）
  const hasDag = selected.some(t => Array.isArray(t.dependsOn) && t.dependsOn.length > 0);
  if (hasDag) {
    const r = await dag.runDagBatch(selected, async (task) => {
      const status = await orchestrator.runSingleTask(task, butler, subAgents, sharedOpts, send, persist, firstMsg, (taskId, patch) => store.updateTask(taskId, patch));
      return status;
    }, {
      send,
      isStopped: () => stopTokens.tasks !== myToken,
      maxParallel: dag.dagMaxParallel('AGENTS_CHAT_DAG_MAX_PARALLEL_GROUP', 1),
      onTerminal: (id, s) => { if (s === 'blocked') store.updateTask(id, { status: 'blocked', result: '前置任务未完成，已被阻塞' }); }
    });
    if (r.blocked) send({ type: 'notice', content: `⛓ 本批次 ${r.blocked} 个任务因依赖前置失败被阻塞` });
    return; // all_done 由 runDagBatch 统一发出
  }

  await runTasks(
    selected, butler, subAgents,
    sharedOpts,
    send, persist,
    // 任务会话首条消息：任务本身（用户视角）
    firstMsg,
    (taskId, patch) => store.updateTask(taskId, patch)
  );
}

// ---------- 单聊任务批次执行（OpenCode 单体逐个完成，不经管家编排） ----------
// 单聊任务批量执行：按 link 字段编排（导入时 2.-xxx / 3.//xxx 语法解析而来）
//   new（默认）：独立新会话执行；continue：接续上一串行任务的 opencode 会话（同进程续聊）；
//   parallel：连续多个并行任务各自独立进程同时执行（Promise.all）
// 排序：seq 优先，其次 createdAt；会话 ID 记录在任务上（task.ocSessionId）供续聊
// SSE 事件：task_start / text(快照) / tool / notice / task_done / all_done
async function executeSoloTaskBatch(selected, send, myToken) {
  const { resolveRunner, missingHint } = require('./lib/agent');
  const list = selected.slice().sort((a, b) => ((a.seq ?? 0) - (b.seq ?? 0)) || (a.createdAt - b.createdAt));

  // 执行单个任务；ocSessionId 非空 = 在该 opencode 会话中续聊；返回本次会话 id
  const runOne = async (task, ocSessionId) => {
    store.updateTask(task.id, { status: 'running' });
    send({ type: 'task_start', taskId: task.id, title: task.title, solo: true, link: task.link || 'new' });
    const cont = !!ocSessionId; // 续聊：prompt 提示模型这是同一工作的延续
    if (store.getMessages(task.id).length === 0) {
      store.addMessage({
        role: 'user',
        content: `任务：${task.title}${task.notes ? `\n补充说明：${task.notes}` : ''}`,
        taskId: task.id,
        timestamp: new Date().toISOString()
      });
    }

    const runner = resolveRunner();
    if (runner.kind === 'missing') {
      store.updateTask(task.id, { status: 'failed', result: missingHint(runner).slice(0, 2000) });
      send({ type: 'task_done', taskId: task.id, title: task.title, status: 'failed' });
      notifyDone({ kind: 'task', title: task.title, status: 'failed', snippet: missingHint(runner) });
      return '';
    }

    const texts = new Map();
    const order = [];
    let doneError = '';
    let sesId = ocSessionId || '';
    // 任务隔离 worktree：整任务执行期间注入 cwd 上下文（ALS，与并发请求互不干扰）
    const worktreeMod = require('./lib/worktree');
    const wtDir = task.worktree && task.worktree.dir ? task.worktree.dir : '';
    if (wtDir) send({ type: 'notice', content: `🌿 本任务在 Git 隔离区执行：${wtDir}`, taskId: task.id });
    await worktreeMod.runWithTaskCwd(wtDir, () => new Promise((resolve) => {
      const kind = runner.kind === 'demo' ? 'demo' : (runner.kind === 'opencode' ? 'opencode' : 'fallback');
      const refsBlock = refs.buildRefsBlock(task.refs);
      oc.chatSolo(kind, runner, {
        prompt: cont
          ? `请在当前会话已有工作成果的基础上继续完成下一项任务：\n\n${task.title}${task.notes ? `\n补充说明：${task.notes}` : ''}${refsBlock}`
          : `请完成以下任务并给出结果：\n\n${task.title}${task.notes ? `\n补充说明：${task.notes}` : ''}${refsBlock}`,
        model: task.model || '', // 导入时记录的用户所选模型（单聊定时任务用页面所选模型执行）
        ocSessionId: sesId,
        behavior: 'solo-task'
      }, (ev) => {
        if (ev.type === 'session') {
          // 首个 sessionID 回填：continue 链与手动重跑都能续上同一会话
          sesId = ev.ocSessionId;
          store.updateTask(task.id, { ocSessionId: sesId });
        } else if (ev.type === 'text') {
          if (!texts.has(ev.partId)) order.push(ev.partId);
          texts.set(ev.partId, ev.text);
          send({ type: 'text', taskId: task.id, partId: ev.partId, text: ev.text, agentId: 'solo', agentName: 'OpenCode', phase: 'work' });
        } else if (ev.type === 'tool') {
          send({ type: 'notice', content: ev.summary, taskId: task.id });
        } else if (ev.type === 'done') {
          doneError = ev.error || '';
          resolve();
        }
      });
    }));

    const finalText = order.map(id => texts.get(id)).join('\n\n').trim();
    if (finalText) {
      store.addMessage({ role: 'assistant', agentId: 'solo', agentName: 'OpenCode', phase: 'work', taskId: task.id, content: finalText, timestamp: new Date().toISOString() });
    }
    const stopped = stopTokens.tasks !== myToken;
    store.updateTask(task.id, {
      status: stopped ? 'pending' : (doneError ? 'failed' : 'done'),
      result: (doneError ? `执行出错：${doneError}` : finalText).slice(0, 2000)
    });
    send({ type: 'task_done', taskId: task.id, title: task.title, status: stopped ? 'pending' : (doneError ? 'failed' : 'done') });
    notifyDone({ kind: 'task', title: task.title, status: doneError ? 'failed' : 'done', snippet: finalText || doneError });
    return stopped ? '' : sesId;
  };

  // 编排：批次含 DAG 依赖（← 语法）时走依赖驱动调度器（事件驱动解锁，可并行）；
  // 否则保持原顺序逻辑：串行任务（new/continue）按序执行，continue 复用串行链会话；
  // 连续 parallel 任务聚成一块同时执行（各独立会话），并行块等待前序串行任务完成
  const hasDag = list.some(t => Array.isArray(t.dependsOn) && t.dependsOn.length > 0);
  if (hasDag) {
    let lastChainSession = '';
    const r = await dag.runDagBatch(list, async (task) => {
      const ses = task.link === 'continue' ? lastChainSession : '';
      const ret = await runOne(task, ses); // 返回本次会话 id（'' = 停止/失败）
      if (ret) lastChainSession = ret;
      const now = store.getTask(task.id);
      return now && now.status === 'done' ? 'done' : (now && now.status === 'failed' ? 'failed' : 'stopped');
    }, {
      send,
      isStopped: () => stopTokens.tasks !== myToken,
      maxParallel: dag.dagMaxParallel('AGENTS_CHAT_DAG_MAX_PARALLEL_SOLO', 4),
      onTerminal: (id, s) => { if (s === 'blocked') store.updateTask(id, { status: 'blocked', result: '前置任务未完成，已被阻塞' }); }
    });
    if (r.blocked) send({ type: 'notice', content: `⛓ 本批次 ${r.blocked} 个任务因依赖前置失败被阻塞` });
    return; // all_done 由 runDagBatch 统一发出（含 dag 统计）
  }
  let lastChainSession = '';
  for (let i = 0; i < list.length; i++) {
    if (stopTokens.tasks !== myToken) break;
    const link = list[i].link || 'new';
    if (link === 'parallel') {
      const block = [list[i]];
      while (i + 1 < list.length && (list[i + 1].link || 'new') === 'parallel') block.push(list[++i]);
      if (block.length > 1) {
        send({ type: 'notice', content: `[并行] ${block.length} 个任务并行执行（各自独立进程）：${block.map(t => `「${t.title.slice(0, 20)}」`).join('、')}` });
      }
      await Promise.all(block.map(t => runOne(t, '')));
      continue;
    }
    if (link === 'continue') {
      const tt = String(list[i].title || '').slice(0, 20);
      if (lastChainSession) send({ type: 'notice', content: `↪ 任务「${tt}」接续上一任务的会话执行（同进程续聊）`, taskId: list[i].id });
      else send({ type: 'notice', content: `任务「${tt}」标记续聊但没有前序会话，已按新会话执行`, taskId: list[i].id });
    }
    const ses = await runOne(list[i], link === 'continue' ? lastChainSession : '');
    if (ses) lastChainSession = ses;
  }
  send({ type: 'all_done' });
}

// ---------- 定时调度器：到点的定时任务自动执行（无人值守） ----------
// 执行过程照常持久化到对应任务会话，用户打开会话即可查看全过程
const SCHED_INTERVAL_MS = 15000;
function startScheduler() {
  let firstScan = true; // 启动首扫：识别停机期间错过的定时任务并说明补跑
  const timer = setInterval(() => {
    if (runLocks.tasks) return; // 手动批次执行中，下轮再查
    if (store.getSchedEnabled() === false) return; // 用户关闭了定时调度总开关
    const now = Date.now();
    const due = store.getTasks().filter(t =>
      t.kind === 'scheduled' && t.status === 'pending' && t.scheduledAt && t.scheduledAt <= now);
    if (!due.length) { firstScan = false; return; }
    const missed = due.filter(t => now - t.scheduledAt > 60000); // 触发点已过 1 分钟以上 = 停机期间错过
    if (firstScan && missed.length) {
      console.log(`[scheduler] 检测到 ${missed.length} 个停机期间错过的定时任务，将立即补跑：${missed.map(t => t.title).join('、')}`);
    }
    firstScan = false;
    runLocks.tasks = true;
    const myToken = stopTokens.tasks;
    console.log(`[scheduler] 定时触发 ${due.length} 个任务：${due.map(t => t.title).join('、')}`);
    const groups = due.filter(t => t.runner !== 'solo');
    const solos = due.filter(t => t.runner === 'solo');
    (async () => {
      if (groups.length) await executeTaskBatch(groups, () => {}, myToken);
      if (solos.length) await executeSoloTaskBatch(solos, () => {}, myToken);
    })()
      .catch(err => console.error('[scheduler] 定时执行异常:', err && (err.stack || err)))
      .finally(() => { runLocks.tasks = false; });
  }, SCHED_INTERVAL_MS);
  timer.unref();
  return timer;
}

// ---------- 历史数据自动清理（动态文件与历史记录超期滚动清理） ----------
// 启动时清理一次 + 每日一次；天数 .env AGENTS_CHAT_PRUNE_DAYS 可调（默认 15）
const PRUNE_DAYS = Number(process.env.AGENTS_CHAT_PRUNE_DAYS) > 0 ? Number(process.env.AGENTS_CHAT_PRUNE_DAYS) : 15;
function pruneOldDataQuiet() {
  try {
    const stat = store.pruneOldData(PRUNE_DAYS);
    // Git 隔离区同步治理：无主（任务已删）或完结超期的 worktree 一并清理
    require('./lib/worktree').pruneStale(PRUNE_DAYS, store.getTasks())
      .then(ws => { if (ws.worktrees) { stat.worktrees = ws.worktrees; console.log('[maintenance] 清理过期 Git 隔离区:', ws.worktrees); } })
      .catch(() => {});
    // AI 编排聊天会话同步滚动清理（与任务/会话同一保留窗口）
    const pl = require('./lib/planner').pruneStale(PRUNE_DAYS);
    if (pl) { stat.plannerSessions = pl; console.log('[maintenance] 清理过期编排会话:', pl); }
    const touched = Object.values(stat).reduce((a, b) => a + b, 0);
    if (touched) console.log(`[maintenance] 自动清理超 ${PRUNE_DAYS} 天的历史数据：`, JSON.stringify(stat));
  } catch (e) { console.error('[maintenance] 自动清理失败:', e && (e.message || e)); }
}
function startPruneTimer() {
  pruneOldDataQuiet(); // 启动即清理一次
  const timer = setInterval(pruneOldDataQuiet, 24 * 3600 * 1000); // 每日滚动清理
  timer.unref();
}

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    const pidCmd = process.platform === 'win32'
      ? `netstat -ano | findstr :${PORT}`
      : `lsof -i :${PORT} | grep LISTEN`;
    const killCmd = process.platform === 'win32'
      ? 'taskkill /F /PID <PID> /T'
      : 'kill -9 <PID>';
    console.error(`\n[端口占用] 端口 ${PORT} 已被占用：很可能有一个旧版 Agents Chat 进程还在运行！`);
    console.error(`   请先结束旧进程：`);
    console.error(`   1) 查 PID：${pidCmd}`);
    console.error(`   2) 杀进程：${killCmd}`);
    console.error(`   3) 再重新运行 npm start，浏览器强刷页面\n`);
    process.exit(1);
  }
  console.error('服务器启动失败:', err && (err.stack || err));
  process.exit(1);
});

// 监听范围（安全默认）：桌面形态恒回环；npm/cli 形态配置了访问密码或显式 AGENTS_CHAT_LAN=1
// 才绑全接口（局域网/远程可访问），否则默认回环，防止无鉴权暴露到局域网
const LISTEN_HOST = auth.resolveListenHost({
  isDesktop: IS_DESKTOP,
  hasPassword: auth.isAuthEnabled(process.env),
  lan: process.env.AGENTS_CHAT_LAN,
});
server.listen(PORT, LISTEN_HOST, () => {
  const realPort = (server.address() && server.address().port) || PORT; // PORT=0 随机分配时取实际端口
  const { resolveRunner, detectKernels, KERNEL_DEFS } = require('./lib/agent');
  const runner = resolveRunner();
  const kindText = runner.kind === 'demo'
    ? '演示模式（AGENTS_CHAT_MOCK=1，输出为模拟结果）'
    : runner.kind === 'missing'
      ? (runner.missingKernel
        ? `已选择内核 ${runner.missingKernel.label} 但未检测到！任务将报错，请先安装并重启`
        : `未检测到任何内核！任务将报错，可安装其一：${KERNEL_DEFS.map(k => k.install).join(' / ')}`)
      : `${runner.kernel.label} 真实执行（${runner.cmd}）`;
  const detected = detectKernels();
  const avail = KERNEL_DEFS.filter(k => detected[k.id].ok).map(k => k.label).join('、') || '无';
  // 启动即修复孤儿状态：上次异常退出时仍标记「执行中」的任务复位为待执行
  const orphan = store.resetRunningTasks();
  if (orphan > 0) console.log(`检测到 ${orphan} 个上次未正常结束的任务，已复位为待执行`);
  const orphanCards = CardStore.resetRunning();
  if (orphanCards > 0) console.log(`检测到 ${orphanCards} 张上次未正常结束的卡牌，已复位为待执行`);
  startScheduler();
  // 飞书桥接：配置启用则随服务启动 WS 长连接（失败仅打日志，不影响主服务）
  try {
    const feishuCfg = store.getConfig().feishu;
    if (feishuCfg && feishuCfg.enabled && feishuCfg.appId && feishuCfg.appSecret) feishu.start(feishuCfg, feishuHooks);
  } catch (e) { console.error('[feishu] 启动异常:', e && (e.message || e)); }
  startAutoStop();
  startPruneTimer();
  console.log(`Agents Chat v${APP_VERSION} 已启动: http://localhost:${realPort}`);
  console.log(LISTEN_HOST === '127.0.0.1'
    ? '监听范围: 仅本机 (127.0.0.1)。局域网访问：配置 AGENTS_CHAT_PASSWORD（带鉴权）或 AGENTS_CHAT_LAN=1（无鉴权，有风险）后重启'
    : `监听范围: 全部接口${auth.isAuthEnabled(process.env) ? '（已开启密码验证）' : '（⚠ 无鉴权，局域网内任何人可访问）'}`);
  console.log(`运行内核: ${kindText}`);
  console.log('退出提示: 请用 Ctrl+C（或 agents-chat stop）退出，会自动清理执行中的 AI 子进程；直接关闭窗口可能残留正在执行的进程');
  console.log(`本机可用内核: ${avail}（配置页可切换）`);
  console.log(`数据目录: ${store.DATA_DIR}`);
  // 开发自检：页面内 PAGE_VERSION 落后于服务端 → 提示同步，避免互检误报强刷
  try {
    for (const f of ['index.html', 'cards.html']) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8');
      const m = html.match(/PAGE_VERSION\s*=\s*'([^']+)'/);
      if (m && m[1] !== APP_VERSION) console.warn(`[版本自检] ${f} 的 PAGE_VERSION（${m[1]}）与服务端（${APP_VERSION}）不一致，发版前请同步`);
    }
  } catch { /* ignore */ }
  // 异步更新检查：不阻塞启动，有新版打印一键升级提示
  checkLatest().then((upd) => {
    if (upd && upd.updateAvailable) {
      console.log(`──────────────────────────────────────────────`);
      console.log(`[更新] 发现新版本 v${upd.latest}（当前 v${APP_VERSION}）`);
      if (IS_STANDALONE) {
        console.log(`   单文件版：请到 GitHub Releases 下载最新版覆盖`);
        console.log(`   ${RELEASES_URL}`);
      } else {
        console.log(`   命令行一键升级: agents-chat update`);
        console.log(`   或手动执行: ${UPDATE_COMMAND}`);
      }
      console.log(`──────────────────────────────────────────────`);
    }
  }).catch(() => { /* ignore */ });
  // 单文件 exe 直接双击运行：自动打开浏览器（AGENTS_CHAT_NO_OPEN=1 可关闭；npm 版由 CLI 开，避免重复）
  if (IS_STANDALONE && process.env.AGENTS_CHAT_NO_OPEN !== '1') {
    try {
      const { exec } = require('child_process');
      const url = `http://localhost:${realPort}`;
      const cmd = process.platform === 'win32' ? `start "" "${url}"`
        : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
      setTimeout(() => { try { exec(cmd, () => {}); } catch { /* ignore */ } }, 600);
    } catch { /* ignore */ }
  }
});

// 桌面形态（Electron 主进程 require 本文件）使用的编程接口：
// CLI/单文件形态照旧当脚本执行，导出无副作用
module.exports = {
  server,
  getPort: () => (server.address() ? server.address().port : null), // PORT=0 时需轮询等待 listen 完成
  cleanupOnce, // 同步清理全部子进程并复位执行中状态（不含 process.exit，由调用方控制退出时机）
};
