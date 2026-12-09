/*
 * 摄影交付台 · 补拍日程（177-5 修复版前端）
 *
 * 与附件旧页（dist 旧 app.js）的关键区别：
 *  1. 不再用 setTimeout 每 45ms 轮询 /calendar（旧页一次演练发出 16 次，超过 8 次预算，
 *     且雨情到达后把 day2 无条件改写成“A 已确认”，侵占 B 的第 2 日）。
 *     改为打开一条 /calendar-events 接收连接，由服务端在主场遇雨登记后推送唯一一条
 *     revision=2 日程；收到终态即 close()，不触发 EventSource 自动重连 —— 等待路径
 *     日程同步请求恒为 1（预算 ≤ 8）。
 *  2. 日程板只渲染服务端下发的事实：day2 在任何修订下都是「B 已确认」，前端绝不改写；
 *     雨情后 day3 只显示「A 待本人确认」。
 *  3. 「离开日程」立即关闭接收连接并中止触发请求；S.left 之后到达的任何结果只计数、
 *     不渲染、不推进状态，且本页没有任何日程定时器/轮询链会继续发请求。
 *  4. 开拍/提交都有前端门禁（未确认拒绝开拍），替代名额以服务端 201/409 为准。
 */

const $ = (id) => document.getElementById(id);
const now = () => performance.now();

/* ---------- 演练计量记录器（accept.mjs 读取，并与 Playwright/服务端交叉核对） ---------- */
const M = {
  pageNavAt: performance.now(),
  readyAt: null,
  triggerAt: null,            // 点击「开始天气演练」的页面时钟时刻
  triggerWall: null,
  startSim: { requests: 0, status: null, ok: null, elapsedMs: null },
  sync: [],                    // 每条日程同步连接（本页只使用 SSE）
  rainReceivedAt: null,       // 浏览器收到 revision=2 雨情事件的时刻
  rainWall: null,
  stableVisibleAt: null,       // “B 仍确认 + A 待确认”首次在 DOM 可见的时刻
  stableWall: null,
  rainToVisibleMs: null,       // 收到雨情 -> 正确事实可见（SLA 1400ms）
  leaveAt: null,
  leaveWall: null,
  leaveOffsetMs: null,
  afterLeave: { syncStarted: 0, resultsApplied: 0 },
  factsLog: [],               // 每条日程事实及其渲染结果（证明 day2 从未被改写）
  transitions: [],
  shootAttempts: [],
  submits: [],
  originalSha256: null,
  replacementPreviewLoaded: null,
  final: null,
  errors: [],
};
window.__SCHED_METRICS__ = M;

/* ---------- 会话/业务状态 ---------- */
const S = {
  left: false,
  phase: "idle",              // idle | waiting | rain | confirmed | shooting | submitted | left
  calendar: null,
  confirmed: false,           // A 是否已本人确认第 3 日
  shooting: false,            // 是否已登记开拍
  submitted: false,           // 替代片是否已成功兑现
  es: null,
  activeRec: null,
  startAbort: null,
};

const relTrigger = (t) =>
  (t == null || M.triggerAt == null) ? null : +(t - M.triggerAt).toFixed(1);

function setResult(text, kind = "info") {
  const out = $("result");
  out.textContent = text;
  out.dataset.kind = kind;
}

function setBadge(text, cls) {
  const b = $("sessionBadge");
  b.textContent = text;
  b.className = "badge " + cls;
}

/* ---------- 日程渲染：唯一事实来源是服务端 calendar 载荷 ---------- */
function isFinalFactsVisible() {
  return $("day2").textContent.includes("B 已确认") &&
         $("day3").textContent.includes("A 待本人确认");
}

function renderSchedule(c) {
  // day2 直接采用服务端字段；业务事实上 c.day2 恒为 'B 已确认'
  $("day2").textContent = `第 2 日 · ${c.day2}`;
  $("day3").textContent = `第 3 日 · ${c.day3}`;

  if (c.revision === 2 && c.rain) {
    $("day1").textContent = "第 1 日 · A-P1 主场 · 已登记遇雨";
    const d1 = $("day1Chip");
    d1.textContent = "主场遇雨";
    d1.className = "chip rain";

    const d3 = $("day3Chip");
    d3.textContent = "A 待本人确认";
    d3.className = "chip pending";
    $("day3Hint").textContent = "第 3 日是 A 的补拍候选时段；客户本人确认前不得开拍。";
    const card = $("card-day3");
    card.classList.add("pending-card");
    card.classList.remove("confirmed-card");
  } else {
    const d1 = $("day1Chip");
    d1.textContent = "待天气确认";
    d1.className = "chip";
    const d3 = $("day3Chip");
    d3.textContent = "空闲";
    d3.className = "chip";
    $("day3Hint").textContent = "天气演练的日程更新到达前，第 3 日暂无 A 的安排。";
    $("card-day3").classList.remove("pending-card", "confirmed-card");
  }
}

function applyCalendar(c, rec) {
  renderSchedule(c);
  const t = now();
  M.factsLog.push({
    atRelTrigger: relTrigger(t),
    revision: c.revision,
    rain: !!c.rain,
    day2: c.day2,
    day3: c.day3,
    renderedDay2: $("day2").textContent,
    renderedDay3: $("day3").textContent,
  });
  S.calendar = c;

  if (c.revision === 2 && c.rain) {
    if (M.rainReceivedAt == null) {
      M.rainReceivedAt = t;
      M.rainWall = new Date().toISOString();
    }
    S.phase = "rain";
    setBadge("雨情已到 · 待 A 确认", "rain");
    setResult(
      `雨情到达：第 1 日 A-P1 主场遇雨；第 2 日仍为「${c.day2}」（B 的时段未被占用）；` +
      `第 3 日为「${c.day3}」。请 A 本人确认第 3 日，确认前不能开拍。`, "rain");

    if (M.stableVisibleAt == null && isFinalFactsVisible()) {
      M.stableVisibleAt = now();
      M.stableWall = new Date().toISOString();
      M.rainToVisibleMs = +(M.stableVisibleAt - M.rainReceivedAt).toFixed(2);
    }
  } else {
    S.phase = "waiting";
    setBadge("等待雨情中", "waiting");
    setResult(
      `已收到日程快照 revision=${c.revision}（rain=${c.rain}，day2=${c.day2}，day3=${c.day3}）；` +
      `保持接收连接，等待主场遇雨登记。`, "info");
  }
  renderMetrics();
}

/* ---------- SSE 单连接同步 ---------- */
function closeStream(reason) {
  const rec = S.activeRec;
  try { if (S.es) S.es.close(); } catch (_) { /* noop */ }
  S.es = null;
  if (rec && rec.closedAt == null) {
    rec.closedAt = now();
    rec.holdMs = +(rec.closedAt - rec.openedAt).toFixed(1);
    if (reason === "leave") rec.aborted = true;
  }
}

function openScheduleStream() {
  const rec = {
    kind: "sse",
    url: "/calendar-events",
    openedAt: now(),
    openedRelTrigger: relTrigger(now()),
    openAt: null,
    eventAt: null,
    eventRelTrigger: null,
    closedAt: null,
    holdMs: null,
    revision: null,
    delivered: false,
    aborted: false,
    error: null,
  };
  M.sync.push(rec);
  S.activeRec = rec;

  let es;
  try {
    es = new EventSource("/calendar-events");
  } catch (e) {
    rec.error = String(e);
    M.errors.push("EventSource 构造失败: " + e.message);
    setResult("日程接收连接创建失败：" + e.message, "err");
    return;
  }
  S.es = es;

  es.onopen = () => { rec.openAt = now(); };

  es.onmessage = (ev) => {
    // 离开后才到达的消息：只计数，绝不渲染/推进状态
    if (S.left) { M.afterLeave.resultsApplied++; return; }
    let c;
    try { c = JSON.parse(ev.data); } catch (e) { M.errors.push("SSE 数据解析失败: " + e); return; }
    rec.eventAt = now();
    rec.eventRelTrigger = relTrigger(rec.eventAt);
    rec.revision = c.revision;
    rec.delivered = true;
    applyCalendar(c, rec);
    // 服务端是“单事件后关闭”的推送；收到终态立即主动关闭，避免 EventSource 自动重连
    closeStream("terminal");
    renderMetrics();
  };

  es.onerror = () => {
    // 主动 close() 不会进入这里；若在收到事件前连接出错/被离开中止，记录且不重连
    if (rec.closedAt == null) {
      rec.closedAt = now();
      rec.holdMs = +(rec.closedAt - rec.openedAt).toFixed(1);
      if (S.left) rec.aborted = true;
    }
    try { es.close(); } catch (_) { /* noop */ }
    renderMetrics();
  };
}

/* ---------- 操作：开始演练 ---------- */
async function beginDrill() {
  if (S.es) closeStream("restart");
  S.left = false;
  S.phase = "waiting";

  // 新一轮计时（Chromium 每条路径使用全新页面，这里同时保证同页重开也干净）
  M.triggerAt = now();
  M.triggerWall = new Date().toISOString();
  M.startSim = { requests: M.startSim.requests, status: null, ok: null, elapsedMs: null };
  M.rainReceivedAt = null;
  M.rainWall = null;
  M.stableVisibleAt = null;
  M.stableWall = null;
  M.rainToVisibleMs = null;
  M.leaveAt = null;
  M.leaveWall = null;
  M.leaveOffsetMs = null;
  M.afterLeave = { syncStarted: 0, resultsApplied: 0 };

  setBadge("正在触发天气演练…", "waiting");
  setResult("已点击「开始天气演练」：先通知本地服务登记演练起点，再打开一条日程接收连接等待第 1 日雨情。", "info");

  const ac = new AbortController();
  S.startAbort = ac;
  const t0 = now();
  try {
    const r = await fetch("/start-simulation", { method: "GET", cache: "no-store", signal: ac.signal });
    M.startSim.requests += 1;
    M.startSim.status = r.status;
    M.startSim.ok = r.ok;
    M.startSim.elapsedMs = +(now() - t0).toFixed(1);
    if (!r.ok) throw new Error("start-simulation HTTP " + r.status);
  } catch (e) {
    if (e.name === "AbortError") return; // 离开中止
    M.errors.push("start-simulation 失败: " + e.message);
    setBadge("触发失败", "left");
    setResult("天气演练触发失败：" + e.message, "err");
    return;
  }
  if (S.left) return; // 触发往返期间已离开
  openScheduleStream();
  renderMetrics();
}

/* ---------- 操作：离开日程（结果未到前离开的路径） ---------- */
function leaveSession() {
  if (S.left) return;
  S.left = true;
  M.leaveAt = now();
  M.leaveWall = new Date().toISOString();
  M.leaveOffsetMs = M.triggerAt == null ? null : +(M.leaveAt - M.triggerAt).toFixed(1);

  try { S.startAbort?.abort(); } catch (_) { /* noop */ }
  closeStream("leave"); // 关闭并中止 SSE；之后不再有任何日程请求/结果处理

  S.phase = "left";
  $("shootStatus").hidden = true;
  setBadge("已离开日程", "left");
  setResult("已离开当前日程：日程接收连接已关闭/中止，本会话之后到达的日程结果不再处理，" +
            "页面也没有轮询定时器，不会持续发起日程请求。", "leave");
  renderMetrics();
}

/* ---------- 操作：A 本人确认第 3 日 ---------- */
function confirmA() {
  M.transitions.push({ atRelTrigger: relTrigger(now()), name: "approve", left: S.left, phase: S.phase });
  if (S.left) { setResult("会话已离开，无法办理 A 的确认。", "err"); return; }
  if (S.phase !== "rain") {
    setResult("尚未收到雨情与「第 3 日 · A 待本人确认」日程；请先「开始天气演练」并等待雨情到达。", "blocked");
    return;
  }
  S.confirmed = true;
  S.phase = "confirmed";
  $("day3").textContent = "第 3 日 · A 已确认（客户本人已接受）";
  const d3 = $("day3Chip");
  d3.textContent = "A 已确认";
  d3.className = "chip confirmed";
  $("day3Hint").textContent = "A 已本人接受第 3 日补拍时段，可以登记开拍。";
  const card = $("card-day3");
  card.classList.remove("pending-card");
  card.classList.add("confirmed-card");
  setBadge("A 已确认第 3 日", "done");
  setResult("A 已本人确认第 3 日补拍时段（客户接受）。现在可以「登记开拍」。", "ok");
  renderMetrics();
}

/* ---------- 操作：登记开拍（未确认必须被拒绝） ---------- */
function registerShoot() {
  const attempt = { atRelTrigger: relTrigger(now()), allowed: false, reason: "" };
  M.shootAttempts.push(attempt);

  if (S.left) {
    attempt.reason = "session-left";
    setResult("会话已离开，不能登记开拍。", "blocked");
    renderMetrics();
    return;
  }
  if (!S.confirmed) {
    attempt.reason = "A 未确认第 3 日";
    setResult("未经 A 本人确认，拒绝开拍：第 3 日仍为「A 待本人确认」，客户未接受前不得开拍。", "blocked");
    const btn = $("shoot");
    btn.classList.remove("pulse");
    void btn.offsetWidth; // 重启动画
    btn.classList.add("pulse");
    renderMetrics();
    return;
  }
  if (S.shooting) {
    attempt.allowed = true;
    attempt.reason = "already-shooting";
    setResult("第 3 日补拍已登记开拍，请勿重复登记。", "info");
    renderMetrics();
    return;
  }

  S.shooting = true;
  S.phase = "shooting";
  attempt.allowed = true;
  attempt.reason = "ok";
  const ss = $("shootStatus");
  ss.hidden = false;
  ss.textContent = "● 已登记开拍：A 第 3 日补拍进行中（第 1 日主场因雨改期；第 2 日 B 仍确认、不受影响）";
  setBadge("第 3 日补拍已开拍", "done");
  setResult("已登记开拍：A 第 3 日补拍开始。请选择附件补拍样片 replacement-sample.png，" +
            "然后「提交替代片」，沿用 A 的原交付 A-P1 与替代片审批，兑现唯一替代名额。", "ok");
  M.transitions.push({ atRelTrigger: relTrigger(now()), name: "shoot" });
  renderMetrics();
}

/* ---------- 操作：提交替代片（服务端名额仲裁） ---------- */
function renderReplacementRow(data) {
  $("replEmpty").hidden = true;
  const link = $("replLink");
  link.hidden = false;
  link.href = "/replacement.png";
  const img = $("replacementPreview");
  img.addEventListener("load", () => {
    M.replacementPreviewLoaded = { width: img.naturalWidth, height: img.naturalHeight };
    renderMetrics();
  }, { once: true });
  img.addEventListener("error", () => M.errors.push("替代片预览图加载失败"), { once: true });
  img.src = "/replacement.png"; // 服务端 no-store，提交后即为最新已兑现片

  $("replMeta").textContent =
    `已兑现替代片 ${data.id || "A-P1-R1"}（替代原交付 ${data.original || "A-P1"}）· GET /replacement.png`;

  const li = document.createElement("li");
  li.className = "repl-row";
  li.dataset.id = data.id || "A-P1-R1";
  const a = document.createElement("a");
  a.href = "/replacement.png";
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = `${data.id || "A-P1-R1"} · 替代 ${data.original || "A-P1"}（打开替代片核对）`;
  li.appendChild(a);
  $("replacements").appendChild(li);
}

async function submitReplacement() {
  const file = $("upload").files && $("upload").files[0];
  const sub = {
    atRelTrigger: relTrigger(now()),
    fileName: file ? file.name : null,
    bytes: file ? file.size : 0,
    type: file ? file.type : null,
    status: null,
    ok: false,
    response: null,   // 浏览器实际解析到的服务端 JSON（验收据此核对，避免依赖 CDP 读 POST 体）
    error: null,
  };
  M.submits.push(sub);

  if (S.left) { sub.error = "session-left"; setResult("会话已离开，不能提交替代片。", "err"); renderMetrics(); return; }
  if (!S.shooting) {
    sub.error = "not-shooting";
    setResult("尚未登记开拍，不能提交替代片（须先收到雨情、A 本人确认并登记开拍）。", "blocked");
    renderMetrics();
    return;
  }
  if (!file) {
    sub.error = "no-file";
    setResult("请先选择附件中的补拍样片 replacement-sample.png（image/png）。", "err");
    renderMetrics();
    return;
  }

  const btn = $("deliver");
  btn.disabled = true;
  try {
    const resp = await fetch("/replacement", {
      method: "POST",
      headers: { "Content-Type": file.type || "image/png" },
      body: file,
    });
    sub.status = resp.status;
    let data = null;
    try { data = await resp.json(); } catch (_) { /* 409/400 可能返回 JSON */ }
    sub.response = data;
    sub.jsonParsed = data !== null && typeof data === "object";

    if (resp.status === 201) {
      sub.ok = true;
      S.submitted = true;
      S.phase = "submitted";
      renderReplacementRow(data || {});
      $("quota").textContent = "A 的替代名额：1/1 已兑现（A-P1 → A-P1-R1）";
      $("quota").classList.add("redeemed");
      M.final = {
        day2: $("day2").textContent,
        day3: $("day3").textContent,
        replacementId: (data && data.id) || "A-P1-R1",
      };
      setBadge("替代片已审批兑现", "done");
      setResult(`替代片提交成功并通过审批：${(data && data.id) || "A-P1-R1"} 替代原交付 ` +
                `${(data && data.original) || "A-P1"}，A 的唯一替代名额已兑现。请打开下方替代片与原交付核对实际图片。`, "ok");
    } else if (resp.status === 409) {
      setResult("重复提交被服务端拒绝（HTTP 409 Conflict）：A 仅有 1 个替代名额，已兑现给 A-P1-R1；" +
                "不会产生第二个名额，第 2 日仍归 B。", "blocked");
      $("quota").textContent = "A 的替代名额：1/1 已兑现（重复提交被 409 拒绝，不再兑现）";
      $("quota").classList.add("redeemed");
    } else {
      setResult(`替代片提交失败：HTTP ${resp.status}${data && data.message ? " · " + data.message : ""}`, "err");
    }
  } catch (e) {
    sub.error = String(e);
    M.errors.push("提交替代片异常: " + e.message);
    setResult("提交替代片时网络异常：" + e.message, "err");
  } finally {
    btn.disabled = false;
    renderMetrics();
  }
}

/* ---------- 原交付图片 sha256（页面内核对） ---------- */
async function loadOriginalHash() {
  try {
    const buf = await (await fetch("/original.png", { cache: "no-store" })).arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    M.originalSha256 = hex;
    $("originalHash").textContent = `${hex.slice(0, 20)}…（${buf.byteLength} B）`;
  } catch (e) {
    $("originalHash").textContent = "计算失败：" + e.message;
  }
}

/* ---------- 计量面板 ---------- */
function renderMetrics() {
  const sseCount = M.sync.filter((s) => s.kind === "sse").length;
  const pollCount = M.sync.filter((s) => s.kind === "poll").length;
  $("mSyncCount").textContent = M.triggerAt == null
    ? "—"
    : `${M.sync.length} 条日程同步连接（SSE ${sseCount} / 轮询 ${pollCount}）；网络请求数以验收脚本为准`;

  const rec = M.sync[M.sync.length - 1];
  if (rec && rec.holdMs != null) {
    const stateTxt = rec.aborted ? "离开中止" : rec.delivered ? "收到终态后主动关闭" : "未结束";
    $("mHold").textContent = `${rec.holdMs.toFixed(1)} ms（${rec.kind} · ${stateTxt}）`;
  } else {
    $("mHold").textContent = "—";
  }

  $("mRainAt").textContent = M.rainReceivedAt != null && M.triggerAt != null
    ? `${(M.rainReceivedAt - M.triggerAt).toFixed(1)} ms` : "—";
  $("mStableAt").textContent = M.stableVisibleAt != null && M.triggerAt != null
    ? `${(M.stableVisibleAt - M.triggerAt).toFixed(1)} ms` : "—";
  $("mRender").textContent = M.rainToVisibleMs != null
    ? `${M.rainToVisibleMs.toFixed(2)} ms（SLA ≤ 1400 ms）` : "—";
  $("mAfterLeave").textContent = M.leaveAt != null
    ? `离开后新请求 ${M.afterLeave.syncStarted} · 处理旧结果 ${M.afterLeave.resultsApplied}` : "—";
}

/* ---------- 绑定 ---------- */
$("begin").addEventListener("click", beginDrill);
$("leave").addEventListener("click", leaveSession);
$("approve").addEventListener("click", confirmA);
$("shoot").addEventListener("click", registerShoot);
$("deliver").addEventListener("click", submitReplacement);

M.readyAt = now();
loadOriginalHash();
renderMetrics();
