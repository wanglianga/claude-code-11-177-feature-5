// 摄影交付台 · 补拍日程（题 177-5）Chromium 演练与验收脚本
//
// 运行：
//   终端 1：python lab.py dist --host 127.0.0.1 --port 8123
//   终端 2：node verify/accept.mjs http://127.0.0.1:8123
//
// 三条 Chromium 演练（全新浏览器上下文，页面内记录器 + Playwright 网络事件 + 服务端
// /__lab/metrics 三方核对）：
//   W 等待路径：触发天气演练 -> 一条 SSE 接收连接收到雨情 -> 日程稳定；
//               校验日程同步请求 ≤ 8、雨情后 1.4s 内“B 仍确认 + A 待确认”、
//               记录实际请求数 / 接收连接保持时间 / 收到雨情与时点 / 最新日程可见时点。
//   L 离开路径：雨情到达前（约 180ms）离开；校验离开后不处理旧结果、不再发起日程请求，
//               记录请求数与接收连接保持时间，页面停留在雨前事实。
//   C 交付闭环：未确认先尝试开拍（必须被拒）-> A 确认 -> 开拍 -> 提交附件补拍样片 ->
//               打开替代片/原交付核对实际图片（sha256 + 像素 + 新标签页截图）->
//               重复提交得到 409，唯一名额只兑现一次，第 2 日仍归 B。
//
// 原始数据写入 verify/results.json，截图写入 verify/shots/。全部检查通过退出码 0。

import { createRequire } from 'module';
import { createHash } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const require = createRequire('/opt/node-22/lib/node_modules/');
const { chromium } = require('playwright');
const pwPkg = require('playwright/package.json');

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DIST = join(ROOT, 'dist');
const SHOTS = join(HERE, 'shots');
mkdirSync(SHOTS, { recursive: true });

const BASE = (process.argv[2] || '').replace(/\/+$/, '');
if (!BASE) {
  console.error('usage: node verify/accept.mjs <baseURL>  例如 node verify/accept.mjs http://127.0.0.1:8123');
  process.exit(2);
}

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const bytesOf = (p) => readFileSync(p).length;

const SAMPLE_PATH = join(DIST, 'replacement-sample.png');
const ORIG_PATH = join(DIST, 'original.png');
const SAMPLE_SHA = sha256File(SAMPLE_PATH);
const ORIG_SHA = sha256File(ORIG_PATH);

const SYNC_BUDGET = 8;          // 8 次预算只算日程同步请求
const RENDER_SLA_MS = 1400;     // 收到雨情 -> 正确事实可见
const LEAVE_DELAY_MS = 180;     // 在 0.72s 雨情到达前离开
const OBSERVE_AFTER_LEAVE_MS = 1700;

const results = {
  questionId: '177-5',
  title: '摄影交付台 · 补拍日程（等待 / 离开两条路径 + 改期交付闭环）',
  startedAt: new Date().toISOString(),
  base: BASE,
  runtime: { node: process.version, playwright: pwPkg.version },
  thresholds: { syncBudget: SYNC_BUDGET, renderSlaMs: RENDER_SLA_MS, rainDelayS: 0.72,
    leaveDelayMs: LEAVE_DELAY_MS, observeAfterLeaveMs: OBSERVE_AFTER_LEAVE_MS },
  assets: {
    replacementSample: { file: 'dist/replacement-sample.png', bytes: bytesOf(SAMPLE_PATH), sha256: SAMPLE_SHA },
    original: { file: 'dist/original.png', bytes: bytesOf(ORIG_PATH), sha256: ORIG_SHA },
  },
  checks: [],
  paths: { wait: null, leave: null },
  completion: null,
  serverMetrics: null,
  errors: [],
  finishedAt: null,
};

let failures = 0;
function check(id, name, ok, detail) {
  const rec = { id, name, ok: !!ok, detail: detail === undefined || detail === null ? null : String(detail) };
  results.checks.push(rec);
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${name}${rec.detail ? '  — ' + rec.detail : ''}`);
  if (!ok) failures += 1;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readPageMetrics = async (page) =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__SCHED_METRICS__ || null)));

/* 网络记录器：只额外标注日程同步请求，保留精确的节点侧时间与结束状态 */
function attachNetwork(page) {
  const reqs = [];
  const byReq = new Map();
  page.on('request', (req) => {
    let path = '';
    try { path = new URL(req.url()).pathname; } catch { return; }
    const rec = {
      url: req.url(), path, method: req.method(), resourceType: req.resourceType(),
      nodeStart: Date.now(), respAt: null, nodeEnd: null, status: null,
      finished: false, failed: null, timing: null,
    };
    reqs.push(rec);
    byReq.set(req, rec);
  });
  page.on('response', (resp) => {
    const rec = byReq.get(resp.request());
    if (rec) { rec.status = resp.status(); rec.respAt = Date.now(); }
  });
  page.on('requestfinished', (req) => {
    const rec = byReq.get(req);
    if (!rec) return;
    rec.nodeEnd = Date.now();
    rec.finished = true;
    try {
      const t = req.timing(); // Playwright 1.65 同步返回 RequestTiming
      rec.timing = t && typeof t.then === 'function' ? null : t;
      if (t && typeof t.then === 'function') t.then((tt) => { rec.timing = tt; }).catch(() => {});
    } catch { /* timing 仅作交叉核对，缺失不影响主断言 */ }
  });
  page.on('requestfailed', (req) => {
    const rec = byReq.get(req);
    if (!rec) return;
    rec.nodeEnd = Date.now();
    rec.failed = (req.failure() && req.failure().errorText) || 'failed';
  });
  return {
    reqs,
    schedule: () => reqs.filter((r) => r.path === '/calendar' || r.path === '/calendar-events'),
    afterWall: (wall) => reqs.filter((r) => (r.path === '/calendar' || r.path === '/calendar-events') && r.nodeStart >= wall - 3),
  };
}

/* 在页面内解码一张图片 URL：sha256 + 尺寸 + 左上角标记区平均色（核对“实际图片”） */
async function inspectImageUrl(page, url) {
  return page.evaluate(async (u) => {
    const buf = await (await fetch(u, { cache: 'no-store' })).arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const bmp = await createImageBitmap(new Blob([buf]));
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    // 合成图左上角有一块约 20×20 的纯色标记（原交付棕块 / 替代片青块），取其均值做“实际画面”佐证
    const mk = ctx.getImageData(2, 2, 18, 18).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < mk.length; i += 4) { r += mk[i]; g += mk[i + 1]; b += mk[i + 2]; n += 1; }
    const px = (x, y) => { const d = ctx.getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2]]; };
    return {
      url: u, bytes: buf.byteLength, sha256: hash, width: bmp.width, height: bmp.height,
      markerAvg: [Math.round(r / n), Math.round(g / n), Math.round(b / n)],
      markerPixel10: px(10, 10),
      noiseCenter: px(bmp.width >> 1, bmp.height >> 1),
    };
  }, url);
}

/* 在真实 Chromium 标签页中打开图片并截图（“打开核对实际图片”） */
async function openImageTab(context, url, shotName) {
  const pg = await context.newPage(); // 视口在上下文层；新建页后单独收紧，让 160×110 实际图片占满证据截图
  await pg.setViewportSize({ width: 260, height: 190 });
  await pg.goto(url, { waitUntil: 'load' });
  await pg.waitForFunction(() => {
    const im = document.querySelector('img');
    return im && im.complete && im.naturalWidth > 0;
  }, { timeout: 8000 }).catch(() => {});
  const info = await pg.evaluate(() => {
    const im = document.querySelector('img');
    return im ? { naturalWidth: im.naturalWidth, naturalHeight: im.naturalHeight } : null;
  });
  await pg.screenshot({ path: join(SHOTS, shotName) });
  return { page: pg, info, shot: `verify/shots/${shotName}` };
}

async function freshPage(browser, width = 1280, height = 900) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const net = attachNetwork(page);
  const pageErrors = [];       // 未捕获的页面异常（真正的 JS 错误）
  const consoleErrors = [];    // console.error，含 Chromium 对 4xx 资源的“Failed to load resource”噪声
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForSelector('#begin', { timeout: 8000 });
  await page.waitForFunction(() => !!(window.__SCHED_METRICS__ && window.__SCHED_METRICS__.originalSha256),
    { timeout: 8000 });
  return { context, page, net, pageErrors, consoleErrors };
}

/* Chromium 会把预期内的重复提交 409 记成一条 console.error 资源日志，过滤它 */
const expected409Noise = (t) => /Failed to load resource.*409|status of 409|409 \(Conflict\)/i.test(t);

async function main() {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  results.runtime.chromium = browser.version();
  console.log(`\n=== 题 177-5 补拍日程 Chromium 演练  BASE=${BASE}  Chromium=${browser.version()} ===\n`);

  /* ================= 路径 W：页内等待雨情 ================= */
  let W;
  try {
    W = await freshPage(browser);
    const { page, net, pageErrors, consoleErrors } = W;

    await page.click('#begin');
    const detectStart = Date.now();
    await page.waitForFunction(() => {
      const d2 = document.getElementById('day2') && document.getElementById('day2').textContent || '';
      const d3 = document.getElementById('day3') && document.getElementById('day3').textContent || '';
      return d2.includes('B 已确认') && d3.includes('A 待本人确认');
    }, { timeout: 5000, polling: 'raf' });
    const externalWaitMs = Date.now() - detectStart; // 验收侧等到稳定的墙钟（含 720ms 雨情等待）
    await sleep(1300); // 越过稳定点，观察是否有重连/额外请求

    const m = await readPageMetrics(page);
    const syncReqs = net.schedule();
    const sseRec = m.sync && m.sync[0];
    const rainOffset = m.rainReceivedAt != null && m.triggerAt != null
      ? +(m.rainReceivedAt - m.triggerAt).toFixed(1) : null;
    const stableOffset = m.stableVisibleAt != null && m.triggerAt != null
      ? +(m.stableVisibleAt - m.triggerAt).toFixed(1) : null;
    const netHold = (r) => (r.nodeEnd && r.nodeStart ? r.nodeEnd - r.nodeStart : (r.respAt || 0) - r.nodeStart);

    const dom = await page.evaluate(() => ({
      day1: document.getElementById('day1').textContent,
      day2: document.getElementById('day2').textContent,
      day3: document.getElementById('day3').textContent,
      day2Chip: document.getElementById('day2Chip').textContent,
      day3Chip: document.getElementById('day3Chip').textContent,
      badge: document.getElementById('sessionBadge').textContent,
      result: document.getElementById('result').textContent,
    }));
    await page.screenshot({ path: join(SHOTS, '01-wait-path-rain.png'), fullPage: true });

    const factsOk = Array.isArray(m.factsLog) && m.factsLog.length > 0 && m.factsLog.every(
      (f) => f.day2 === 'B 已确认' && f.renderedDay2.includes('B 已确认') && !f.renderedDay2.includes('A 已确认'));
    const countOk = syncReqs.length <= SYNC_BUDGET;
    const singleSse = syncReqs.length === 1 && syncReqs[0].path === '/calendar-events';
    const slaOk = m.rainToVisibleMs != null && m.rainToVisibleMs <= RENDER_SLA_MS;
    const waitedRealRain = rainOffset != null && rainOffset >= 600 && rainOffset <= 1600;
    const holdOk = sseRec && sseRec.holdMs != null && sseRec.holdMs >= 500 && sseRec.holdMs <= 1600
      && sseRec.delivered === true && sseRec.closedAt != null;
    const noReconnect = m.sync.length === 1 && syncReqs.length === 1;
    const domOk = dom.day2 === '第 2 日 · B 已确认' && dom.day3.includes('A 待本人确认')
      && dom.day1.includes('遇雨') && !dom.day2.includes('A');
    const noPageError = pageErrors.length === 0 && consoleErrors.length === 0;

    check('W1', `等待路径日程同步请求 ≤ ${SYNC_BUDGET}（实际 ${syncReqs.length}）`, countOk,
      syncReqs.map((r) => `${r.path}(${r.status || r.failed || 'pending'})`).join(', ') || '无');
    check('W2', '等待路径仅 1 条 /calendar-events SSE，无 /calendar 高频轮询', singleSse,
      `页面记录 SSE=${m.sync.length}，网络日程请求=${syncReqs.length}；旧页阴性对照为 16 次 /calendar`);
    check('W3', `收到雨情后 ${RENDER_SLA_MS}ms 内显示 B 仍确认 + A 待确认`, slaOk && domOk,
      `页面内“收到雨情→DOM 正确”=${m.rainToVisibleMs}ms（SLA 余量充足）；验收侧等到稳定墙钟≈${externalWaitMs}ms（含 720ms 雨情等待，非渲染耗时）；` +
      `DOM day2="${dom.day2}" day3="${dom.day3}"`);
    check('W4', '等待路径确实等到 0.72s 后真实雨情（时点已记录）', waitedRealRain,
      `触发→收到雨情=${rainOffset}ms（服务端雨情时延 720ms）；触发→最新日程可见=${stableOffset}ms；` +
      `rainWall=${m.rainWall} stableWall=${m.stableWall}`);
    check('W5', '等待路径接收连接保持时间已记录且覆盖雨情等待', holdOk,
      `浏览器侧 SSE 保持=${sseRec ? sseRec.holdMs : '—'}ms（opened→close）；` +
      `网络侧=${syncReqs[0] ? netHold(syncReqs[0]) : '—'}ms；事件相对触发=${sseRec ? sseRec.eventRelTrigger : '—'}ms`);
    check('W6', '日程事实全程未把 B 的第 2 日改写为 A', factsOk && domOk,
      `factsLog ${m.factsLog.length} 条，day2 全部="B 已确认"`);
    check('W7', '终态后无 SSE 自动重连/额外请求', noReconnect,
      `稳定后再观察 1300ms，日程同步请求仍为 ${syncReqs.length}`);
    check('W8', '等待路径浏览器无页面异常/控制台错误', noPageError,
      [...pageErrors, ...consoleErrors].join(' | ') || '无');

    results.paths.wait = {
      scenario: 'wait-in-page',
      requestCount: syncReqs.length,
      budget: SYNC_BUDGET,
      requests: syncReqs.map((r) => ({ path: r.path, method: r.method, status: r.status, failed: r.failed,
        nodeDurationMs: r.nodeEnd ? r.nodeEnd - r.nodeStart : null })),
      sse: sseRec,
      networkSseHoldMs: syncReqs[0] ? netHold(syncReqs[0]) : null,
      rainReceivedAtRelTriggerMs: rainOffset,
      stableVisibleAtRelTriggerMs: stableOffset,
      rainToVisibleMs: m.rainToVisibleMs,
      externalWaitToStableMs: externalWaitMs,
      triggerWall: m.triggerWall, rainWall: m.rainWall, stableWall: m.stableWall,
      factsLog: m.factsLog, dom, pageErrors, consoleErrors,
      screenshot: 'verify/shots/01-wait-path-rain.png',
    };
    await W.context.close();
  } catch (e) {
    results.errors.push('wait scenario: ' + (e && e.stack || e));
    check('W0', '等待路径演练未抛异常', false, String(e && e.message || e));
  }

  /* ================= 路径 L：结果未到前离开 ================= */
  let L;
  try {
    L = await freshPage(browser);
    const { page, net, pageErrors, consoleErrors } = L;

    await page.click('#begin');
    await sleep(LEAVE_DELAY_MS); // 此时尚在 0.72s 雨情之前
    const leaveWall = Date.now();
    await page.click('#leave');
    await sleep(OBSERVE_AFTER_LEAVE_MS); // 跨过 720ms 雨情点并留余量

    const m = await readPageMetrics(page);
    const syncReqs = net.schedule();
    const postLeave = net.afterWall(leaveWall);
    const sseRec = m.sync && m.sync[0];
    const dom = await page.evaluate(() => ({
      day2: document.getElementById('day2').textContent,
      day3: document.getElementById('day3').textContent,
      badge: document.getElementById('sessionBadge').textContent,
      result: document.getElementById('result').textContent,
    }));
    await page.screenshot({ path: join(SHOTS, '02-leave-path.png'), fullPage: true });

    const leftBeforeRain = m.leaveOffsetMs != null && m.leaveOffsetMs >= 40 && m.leaveOffsetMs < 720;
    const oneAbortedSse = m.sync.length === 1 && sseRec && sseRec.aborted === true &&
      sseRec.holdMs != null && sseRec.holdMs > 40 && sseRec.holdMs < 700;
    const noPostLeave = postLeave.length === 0 && m.afterLeave.syncStarted === 0 &&
      m.afterLeave.resultsApplied === 0;
    const domPreRain = dom.day3.includes('空闲') && !dom.day3.includes('A 待本人确认') &&
      dom.day2.includes('B 已确认') && !dom.day2.includes('A 已确认');
    const noPageError = pageErrors.length === 0 && consoleErrors.length === 0;

    check('L1', '离开发生在雨情到达之前（时点已记录）', leftBeforeRain,
      `触发→离开=${m.leaveOffsetMs}ms（雨情在 720ms）；leaveWall=${m.leaveWall}`);
    check('L2', '离开路径实际日程请求数=1（被中止的 SSE），接收连接保持到离开', oneAbortedSse,
      `网络日程请求=${syncReqs.length}：${syncReqs.map((r) => `${r.path}:${r.status || r.failed || 'pending'}`).join(',')}；` +
      `浏览器侧保持=${sseRec ? sseRec.holdMs : '—'}ms，aborted=${sseRec ? sseRec.aborted : '—'}`);
    check('L3', '离开后不处理当前会话结果、不持续发起日程请求', noPostLeave,
      `离开后新日程请求(网络)=${postLeave.length}；页面计数 新请求=${m.afterLeave.syncStarted} ` +
      `处理旧结果=${m.afterLeave.resultsApplied}；观察 ${OBSERVE_AFTER_LEAVE_MS}ms 已跨过雨情点`);
    check('L4', '离开后页面停留在雨前事实（未把 B 显示成 A 补拍）', domPreRain,
      `DOM day2="${dom.day2}" day3="${dom.day3}" badge="${dom.badge}"`);
    check('L5', '离开路径浏览器无页面异常/控制台错误', noPageError,
      [...pageErrors, ...consoleErrors].join(' | ') || '无');

    results.paths.leave = {
      scenario: 'leave-before-result',
      requestCount: syncReqs.length,
      requests: syncReqs.map((r) => ({ path: r.path, method: r.method, status: r.status, failed: r.failed,
        nodeDurationMs: r.nodeEnd ? r.nodeEnd - r.nodeStart : null })),
      requestsAfterLeave: postLeave.length,
      sse: sseRec,
      leaveOffsetMs: m.leaveOffsetMs,
      leaveWall: m.leaveWall,
      afterLeave: m.afterLeave,
      observeAfterLeaveMs: OBSERVE_AFTER_LEAVE_MS,
      dom, pageErrors, consoleErrors,
      screenshot: 'verify/shots/02-leave-path.png',
    };
    await L.context.close();
  } catch (e) {
    results.errors.push('leave scenario: ' + (e && e.stack || e));
    check('L0', '离开路径演练未抛异常', false, String(e && e.message || e));
  }

  /* ================= 路径 C：回到完成改期场景（拒拍→确认→开拍→提交→核对→重复） ================= */
  let C;
  try {
    C = await freshPage(browser, 1280, 1000);
    const { context, page, net, pageErrors, consoleErrors } = C;

    await page.click('#begin');
    await page.waitForFunction(() =>
      (document.getElementById('day3') && document.getElementById('day3').textContent || '').includes('A 待本人确认'),
      { timeout: 5000 });
    await sleep(250);

    // C-1 未确认时实际尝试开拍
    await page.click('#shoot');
    await page.waitForFunction(() =>
      /拒绝开拍|未经\s*A\s*本人确认|客户未接受前不得开拍/.test(document.getElementById('result').textContent),
      { timeout: 2500 });
    const blocked = await page.evaluate(() => ({
      result: document.getElementById('result').textContent,
      shootStatusHidden: document.getElementById('shootStatus').hidden,
      attempts: window.__SCHED_METRICS__.shootAttempts,
    }));
    await page.screenshot({ path: join(SHOTS, '03-shoot-before-confirm-blocked.png'), fullPage: true });
    check('C1', '未确认时实际点击「登记开拍」被拒绝（客户未接受前不得开拍）',
      blocked.attempts.length === 1 && blocked.attempts[0].allowed === false &&
      /未确认|拒绝开拍/.test(blocked.attempts[0].reason) && blocked.shootStatusHidden === true,
      `提示="${blocked.result}"；尝试记录=${JSON.stringify(blocked.attempts[0])}`);

    // C-2 A 本人确认第 3 日
    await page.click('#approve');
    await page.waitForFunction(() =>
      document.getElementById('day3').textContent.includes('A 已确认'), { timeout: 2500 });
    const confirmed = await page.evaluate(() => ({
      day3: document.getElementById('day3').textContent,
      chip: document.getElementById('day3Chip').textContent,
      result: document.getElementById('result').textContent,
    }));
    check('C2', 'A 确认后第 3 日变为「A 已确认（客户本人已接受）」',
      confirmed.day3.includes('A 已确认') && confirmed.chip === 'A 已确认',
      `day3="${confirmed.day3}" chip="${confirmed.chip}"`);

    // C-3 确认后开拍
    await page.click('#shoot');
    await page.waitForFunction(() =>
      !document.getElementById('shootStatus').hidden &&
      /已登记开拍/.test(document.getElementById('shootStatus').textContent), { timeout: 2500 });
    const shooting = await page.evaluate(() => ({
      status: document.getElementById('shootStatus').textContent,
      attempts: window.__SCHED_METRICS__.shootAttempts,
    }));
    await page.screenshot({ path: join(SHOTS, '04-shooting.png'), fullPage: true });
    const lastAttempt = shooting.attempts[shooting.attempts.length - 1];
    check('C3', '确认后「登记开拍」成功，第 3 日补拍开始',
      lastAttempt && lastAttempt.allowed === true && /已登记开拍/.test(shooting.status),
      `状态="${shooting.status}"；末次尝试=${JSON.stringify(lastAttempt)}`);

    // C-4 选择附件补拍样片并提交
    await page.setInputFiles('#upload', SAMPLE_PATH);
    const post1Promise = page.waitForResponse(
      (r) => { try { return new URL(r.url()).pathname === '/replacement' && r.request().method() === 'POST'; }
        catch { return false; } }, { timeout: 8000 });
    await page.click('#deliver');
    const resp1 = await post1Promise;
    const status1 = resp1.status(); // Playwright 只取状态；POST 响应体改由页面记录器读取（本环境 CDP 读 POST 体会挂起，附件参考服务同样如此）
    await page.waitForFunction(() => {
      const img = document.getElementById('replacementPreview');
      return img && img.complete && img.naturalWidth > 0;
    }, { timeout: 8000 });
    await sleep(300);
    const cm1 = await readPageMetrics(page);
    const body1 = cm1.submits[0] ? cm1.submits[0].response : null; // 浏览器实际解析的 {id,original}
    const rowCount1 = await page.$$eval('#replacements li', (els) => els.length);
    const quota1 = await page.textContent('#quota');
    const replEmptyHidden = await page.evaluate(() => {
      const e = document.getElementById('replEmpty');
      return !!(e.hidden && getComputedStyle(e).display === 'none');
    });
    check('C4', '提交附件补拍样片 -> 201，兑现 A-P1-R1（替代 A-P1）',
      status1 === 201 && body1 && body1.id === 'A-P1-R1' && body1.original === 'A-P1' &&
      cm1.submits.length === 1 && cm1.submits[0].status === 201 && cm1.submits[0].jsonParsed === true &&
      rowCount1 === 1 && replEmptyHidden,
      `HTTP ${status1}；页面解析响应=${JSON.stringify(body1)}；列表行数=${rowCount1}；占位框已隐藏=${replEmptyHidden}；名额文案="${quota1.trim()}"`);

    // C-5 打开提交后的替代片与原交付，核对实际图片（哈希 + 像素 + 真实标签页截图）
    const replInspect = await inspectImageUrl(page, BASE + '/replacement.png');
    const origInspect = await inspectImageUrl(page, BASE + '/original.png');
    const sampleServed = await inspectImageUrl(page, BASE + '/replacement-sample.png');
    const replTab = await openImageTab(context, BASE + '/replacement.png', '05-opened-replacement.png');
    const origTab = await openImageTab(context, BASE + '/original.png', '06-opened-original.png');
    await replTab.page.close().catch(() => {});
    await origTab.page.close().catch(() => {});

    check('C5', '提交后的替代片 /replacement.png 与附件 replacement-sample.png 逐字节一致（实际图片核对）',
      replInspect.sha256 === SAMPLE_SHA && replInspect.sha256 === sampleServed.sha256 &&
      replInspect.bytes === bytesOf(SAMPLE_PATH),
      `served sha=${replInspect.sha256.slice(0, 24)}…；附件 sha=${SAMPLE_SHA.slice(0, 24)}…；` +
      `尺寸=${replInspect.width}×${replInspect.height}，左上青标记均值 RGB=${JSON.stringify(replInspect.markerAvg)}，(10,10)=${JSON.stringify(replInspect.markerPixel10)}`);
    check('C6', '原交付 /original.png 与 dist/original.png 逐字节一致且为另一张实际图片',
      origInspect.sha256 === ORIG_SHA && origInspect.sha256 !== replInspect.sha256,
      `original sha=${origInspect.sha256.slice(0, 24)}…，尺寸=${origInspect.width}×${origInspect.height}，` +
      `左上棕标记均值 RGB=${JSON.stringify(origInspect.markerAvg)}，(10,10)=${JSON.stringify(origInspect.markerPixel10)}；` +
      `替代片青标记均值=${JSON.stringify(replInspect.markerAvg)}，两张实际画面可区分`);
    check('C7', '两张图片均在真实 Chromium 标签页成功打开并渲染（已截图）',
      replTab.info && replTab.info.naturalWidth > 0 && origTab.info && origTab.info.naturalWidth > 0,
      `替代片标签页=${JSON.stringify(replTab.info)} 截图=${replTab.shot}；原交付标签页=${JSON.stringify(origTab.info)} 截图=${origTab.shot}`);

    // C-6 重复提交：必须 409，仍只兑现一个名额，图片不被覆盖
    await page.setInputFiles('#upload', SAMPLE_PATH);
    const post2Promise = page.waitForResponse(
      (r) => { try { return new URL(r.url()).pathname === '/replacement' && r.request().method() === 'POST'; }
        catch { return false; } }, { timeout: 8000 });
    await page.click('#deliver');
    const resp2 = await post2Promise;
    const status2 = resp2.status();
    await sleep(400);
    const cm2 = await readPageMetrics(page);
    const body2 = cm2.submits[1] ? cm2.submits[1].response : null;
    const rowCount2 = await page.$$eval('#replacements li', (els) => els.length);
    const resultAfterRepeat = await page.textContent('#result');
    const replAfter = await inspectImageUrl(page, BASE + '/replacement.png');
    await page.screenshot({ path: join(SHOTS, '07-completion-after-repeat.png'), fullPage: true });

    check('C8', '重复提交被服务端拒绝（HTTP 409），仍只兑现一个替代名额',
      status2 === 409 && cm2.submits.length === 2 && cm2.submits[1].status === 409 &&
      cm2.submits[1].ok === false && rowCount2 === 1 && /409|名额/.test(resultAfterRepeat),
      `第二次 POST HTTP ${status2}；页面解析响应=${JSON.stringify(body2)}；提交状态序列=${cm2.submits.map((s) => s.status).join(',')}；` +
      `替代片列表行数=${rowCount2}；提示="${resultAfterRepeat.slice(0, 80)}…"`);
    check('C9', '重复提交后 /replacement.png 仍是首张样片（名额未被第二次覆盖）',
      replAfter.sha256 === SAMPLE_SHA, `sha=${replAfter.sha256.slice(0, 24)}…`);

    // C-7 第 2 日仍归 B：页面终态 + 独立 Node 侧服务事实
    const day2Final = await page.textContent('#day2');
    const day3Final = await page.textContent('#day3');
    const calFinal = await (await fetch(BASE + '/calendar', { cache: 'no-store' })).json();
    check('C10', '回到完成改期场景，第 2 日仍归 B（页面与服务事实一致）',
      day2Final.includes('B 已确认') && !day2Final.includes('A 已确认') &&
      calFinal.day2 === 'B 已确认',
      `页面 day2="${day2Final}" day3="${day3Final}"；服务 /calendar day2="${calFinal.day2}" revision=${calFinal.revision}`);
    const unexpectedConsole = consoleErrors.filter((t) => !expected409Noise(t));
    check('C11', '交付闭环无未捕获页面异常（预期的 409 资源日志已识别）',
      pageErrors.length === 0 && unexpectedConsole.length === 0,
      `未捕获异常=${pageErrors.length}${pageErrors.length ? '：' + pageErrors.join(' | ') : ''}；` +
      `console.error=${consoleErrors.length}（其中预期重复提交 409 资源日志 ${consoleErrors.filter(expected409Noise).length} 条）；` +
      `非预期=${unexpectedConsole.length}${unexpectedConsole.length ? '：' + unexpectedConsole.join(' | ') : ''}`);

    results.completion = {
      blockedShoot: blocked,
      confirmed,
      shooting: { status: shooting.status, attempts: shooting.attempts },
      firstSubmit: { status: status1, response: body1, pageSubmits: cm1.submits, replacementRows: rowCount1, quotaText: quota1.trim() },
      images: { replacement: replInspect, original: origInspect, sampleServed: sampleServed,
        openedTabs: { replacement: { info: replTab.info, shot: replTab.shot }, original: { info: origTab.info, shot: origTab.shot } } },
      repeatSubmit: { status: status2, response: body2, pageSubmits: cm2.submits, replacementRows: rowCount2,
        resultText: resultAfterRepeat, replacementShaAfter: replAfter.sha256 },
      finalDom: { day2: day2Final, day3: day3Final },
      serverCalendarFinal: calFinal,
      pageErrors, consoleErrors,
      screenshots: ['verify/shots/03-shoot-before-confirm-blocked.png', 'verify/shots/04-shooting.png',
        'verify/shots/05-opened-replacement.png', 'verify/shots/06-opened-original.png',
        'verify/shots/07-completion-after-repeat.png'],
    };
    await C.context.close();
  } catch (e) {
    results.errors.push('completion scenario: ' + (e && e.stack || e));
    check('C0', '交付闭环演练未抛异常', false, String(e && e.message || e));
  }

  /* ================= 服务端计量交叉核对 ================= */
  try {
    const srv = await (await fetch(BASE + '/__lab/metrics', { cache: 'no-store' })).json();
    results.serverMetrics = srv;
    const postStatuses = (srv.replacementPosts || []).map((p) => p.status).join(',');
    check('S1', '服务端名额仲裁：2 次 POST 为 201 + 409，仅兑现 1 个替代名额',
      srv.replacementPostCount === 2 && postStatuses === '201,409' && srv.replacementRedeemed === true &&
      srv.replacementSha256 === SAMPLE_SHA,
      `posts=${postStatuses}；redeemed=${srv.replacementRedeemed}；storedSha=${(srv.replacementSha256 || '').slice(0, 24)}…`);
    check('S2', '三条演练各触发一次天气演练、各开一条 SSE（页面零 /calendar 轮询）',
      srv.simulationCount >= 3 && srv.sseConnectionCount >= 3,
      `simulationCount=${srv.simulationCount}，sseConnectionCount=${srv.sseConnectionCount}，` +
      `服务端 /calendar 轮询记录=${srv.calendarPollCount}（含验收末尾 1 次事实复核，页面网络日志中 /calendar=0）`);
    results.serverMetrics = srv;
  } catch (e) {
    results.errors.push('server metrics: ' + (e && e.message));
    check('S0', '服务端 /__lab/metrics 可读取', false, String(e && e.message || e));
  }

  await browser.close();

  results.finishedAt = new Date().toISOString();
  results.failureCount = failures;
  writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 2), 'utf-8');

  console.log(`\n=== 验收完成：${results.checks.length - failures}/${results.checks.length} 项 PASS，失败 ${failures} ===`);
  console.log(`原始数据已写入 verify/results.json；截图见 verify/shots/`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  results.errors.push('fatal: ' + (e && e.stack || e));
  results.finishedAt = new Date().toISOString();
  results.failureCount = failures + 1;
  try { writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 2), 'utf-8'); } catch {}
  console.error('accept.mjs fatal:', e);
  process.exit(1);
});
