// 近期反馈复核台：列表更新与复核面板之间按「办理编号（feedback.id）」交接焦点。
//
// 关键不变量：
// 1. 一切选择/焦点/签回责任都以数字 id 为准，绝不按文本或列表位置回找，
//    因此同文两行、新行插到首位、刷新乱序都不会错位；
// 2. 列表按 id 对账复用 DOM 节点，刷新不整表替换，已聚焦的入口不会被销毁；
// 3. 保存+刷新成功后，焦点交还同一 id 的复核入口；该 id 确已离开列表窗口时，
//    落到上一顺序中同槽位的相邻行（可预测）；
// 4. 签回使用写前回执键（receipt_key）幂等，配合窗口 claim 凭据支持重开窗恢复
//    与两个窗口按不同顺序办理，余项在服务端一次性完成。
import {
  $,
  api,
  getWindowId,
  loadState,
  notify,
  saveState,
} from "./client.js";

const windowId = getWindowId();
const state = loadState(windowId);
$("window-badge").textContent = windowId;

/** @type {Array<Record<string, any>>} 最近一次成功加载的列表数据（服务端顺序） */
let items = [];
/** 当前 DOM 中渲染的 id 顺序（字符串） */
let renderedIds = [];
/** 上一次渲染前的 id 顺序，用于原编号移出窗口时的相邻落点 */
let previousRenderedIds = [];
/** 刷新请求序号：只接受最新一次响应，旧响应不得覆盖交接状态 */
let refreshSeq = 0;
let reviewBusy = false;
let predictBusy = false;
/** 服务端返回的本窗口队列（claims/receipts）缓存 */
let serverQueue = { claims: [], receipts: [], items: [] };

const LABEL_PLACEHOLDER = "请选择主题";

function cssId(id) {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(String(id)) : String(id);
}

// 列表对账可能移动/重建节点，DOM 重挂会让聚焦中的按钮退回 body。
// 渲染前记住列表/队列内聚焦按钮的 testid，渲染后按同一编号恢复焦点，
// 保证历史刷新与签回并发时只有获选行接住下一次键盘操作。
function captureListFocus() {
  const el = document.activeElement;
  if (el && el.tagName === "BUTTON" && el.closest("#items, #queue-items")) {
    return el.getAttribute("data-testid");
  }
  return null;
}

function restoreListFocus(testid) {
  if (!testid) return;
  const el = document.querySelector(`[data-testid="${cssId(testid)}"]`);
  if (el && typeof el.focus === "function") el.focus();
}

function entryButton(id) {
  return $("items").querySelector(`[data-testid="review-entry-${cssId(id)}"]`);
}

function rowById(id) {
  return items.find((row) => String(row.id) === String(id)) || null;
}

function entryName(row) {
  if (row.reviewed) return `查看复核 · ${row.reviewed}`;
  if (row.kind === "remainder") return "复核 · 待补来源";
  return `复核 · ${row.suggested || "待判断"}`;
}

function rowBadge(row) {
  if (row.kind === "remainder") {
    return row.reviewed ? `来源余项已签回 · ${row.reviewed}` : "仍待补的来源";
  }
  if (row.state === "split" && row.reviewed) return `已确认的原判断 · ${row.reviewed}`;
  if (row.reviewed) return `已复核 · ${row.reviewed}`;
  return "";
}

function ensureLabels(labels) {
  const select = $("label");
  const wanted = [LABEL_PLACEHOLDER, ...(labels || [])];
  const existing = [...select.options].map((o) => o.value);
  if (existing.length === wanted.length && wanted.every((v, i) => existing[i] === v)) return;
  select.replaceChildren(...wanted.map((value, index) => new Option(value === LABEL_PLACEHOLDER ? value : value, index === 0 ? "" : value)));
}

function createArticle(row) {
  const article = document.createElement("article");
  article.className = "recent-row";
  article.dataset.id = String(row.id);
  article.dataset.testid = `recent-row-${row.id}`;
  article.setAttribute("data-testid", `recent-row-${row.id}`);

  const text = document.createElement("p");
  text.className = "row-text";

  const meta = document.createElement("p");
  meta.className = "row-meta";
  const idTag = document.createElement("span");
  idTag.className = "row-id";
  idTag.textContent = `#${row.id}`;
  const badge = document.createElement("span");
  badge.className = "row-badge";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary review-entry";
  button.dataset.testid = `review-entry-${row.id}`;
  button.setAttribute("data-testid", `review-entry-${row.id}`);

  meta.append(idTag, badge);
  article.append(text, meta, button);
  return article;
}

function updateArticle(article, row) {
  article.dataset.kind = row.kind || "feedback";
  article.dataset.reviewed = row.reviewed ? "1" : "0";
  article.querySelector(".row-text").textContent = row.text;
  const badge = article.querySelector(".row-badge");
  badge.textContent = rowBadge(row);
  badge.dataset.state = row.state || "open";
  const button = article.querySelector("button.review-entry");
  const name = entryName(row);
  button.textContent = name;
  button.setAttribute("aria-label", `编号 ${row.id}，${name}`);
  button.dataset.label = row.reviewed || "";
}

/** 按 id 对账渲染：已有行只更新文本/按钮名，DOM 节点保持复用，焦点不被销毁。 */
function renderList(nextItems) {
  const keepFocus = captureListFocus();
  const container = $("items");
  previousRenderedIds = renderedIds.slice();
  const byId = new Map(nextItems.map((row) => [String(row.id), row]));

  for (const row of nextItems) {
    const key = String(row.id);
    let article = container.querySelector(`article[data-id="${cssId(key)}"]`);
    if (!article) {
      article = createArticle(row);
      container.appendChild(article);
    }
    updateArticle(article, row);
  }

  // 按服务端顺序（新反馈在前）重排，节点本身不重建。
  let anchor = null;
  for (let i = nextItems.length - 1; i >= 0; i--) {
    const key = String(nextItems[i].id);
    const article = container.querySelector(`article[data-id="${cssId(key)}"]`);
    if (article) container.insertBefore(article, anchor);
    anchor = article;
  }

  for (const article of [...container.querySelectorAll("article")]) {
    if (!byId.has(article.dataset.id)) article.remove();
  }

  let empty = container.querySelector(".empty-state");
  if (!nextItems.length) {
    if (!empty) {
      empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "尚无反馈。";
      container.appendChild(empty);
    }
  } else if (empty) {
    empty.remove();
  }

  renderedIds = nextItems.map((row) => String(row.id));
  $("list-meta").textContent = nextItems.length
    ? `共 ${nextItems.length} 条近期反馈，列表顺序为新反馈在前；办理以编号为准`
    : "";
  restoreListFocus(keepFocus);
}

function showListError(message) {
  const box = $("list-error");
  $("list-error-text").textContent = `历史读取失败：${message}。焦点与签回责任仍停留在原编号，可重新加载。`;
  box.hidden = false;
}

function hideListError() {
  $("list-error").hidden = true;
}

/** 原编号不在新列表时，取上一顺序同槽位（越界则钳到末端），给出可预测落点。 */
function adjacentId(missingId) {
  if (!renderedIds.length) return null;
  const index = previousRenderedIds.indexOf(String(missingId));
  if (index === -1) return renderedIds[0];
  return renderedIds[Math.min(index, renderedIds.length - 1)];
}

/** 保存/刷新后的焦点交接：优先原编号入口；确已移出则相邻落点。 */
function handoffToEntry(id) {
  const direct = entryButton(id);
  if (direct) {
    direct.focus();
    return { where: "entry", id };
  }
  const adj = adjacentId(id);
  if (adj != null) {
    const button = entryButton(adj);
    if (button) {
      button.focus();
      return { where: "adjacent", id: Number(adj) };
    }
  }
  $("refresh-recent").focus();
  return { where: "refresh", id };
}

async function refresh() {
  const seq = ++refreshSeq;
  hideListError();
  const data = await api("/api/triage/recent");
  if (seq !== refreshSeq) return { stale: true };
  items = data.items || [];
  ensureLabels(data.labels);
  renderList(items);
  renderQueue();
  return data;
}

async function reloadRecent() {
  const button = $("reload-recent");
  button.disabled = true;
  try {
    await refresh();
    notify("近期反馈已重新加载，仍按原编号接续办理");
  } catch (error) {
    showListError(error instanceof Error ? error.message : "业务列表读取失败");
  } finally {
    button.disabled = false;
  }
}

function syncPartialUi() {
  const partial = $("partial-mode");
  const noteField = $("remainder-note-field");
  noteField.hidden = !partial.checked;
  const save = $("save-review");
  save.textContent = partial.checked && !partial.disabled ? "部分签认并拆分余项" : "保存复核";
}

/** 打开复核面板并把办理焦点编号设为 row.id（面板与列表共用同一编号）。 */
async function openItem(row, options = {}) {
  const id = Number(row.id);
  state.anchorId = id;
  if (!state.drafts[id]) state.drafts[id] = { label: "", mode: "full", note: "" };
  saveState(state);

  $("result").hidden = false;
  const kindText =
    row.kind === "remainder"
      ? `来源余项 · 分拆自编号 #${row.parent_id}`
      : "近期反馈";
  $("panel-id").textContent = `办理编号 #${id}（${kindText}）`;
  $("prediction").textContent = row.suggested
    ? `${row.suggested} · 样本相似度 ${Math.round(Number(row.score || 0) * 100)}%`
    : row.kind === "remainder"
      ? "父行原判断已确认；本笔是仍待补的来源余项"
      : "证据不足，待人工复核";
  $("example").textContent = row.example
    ? `相近样本：${row.example}`
    : row.kind === "remainder" && row.note
      ? `待补来源说明：${row.note}`
      : "没有相同的文本特征";

  const labelSelect = $("label");
  labelSelect.value = options.label ?? row.reviewed ?? row.suggested ?? "";

  const partial = $("partial-mode");
  const canPartial = row.kind !== "remainder" && row.state !== "split";
  partial.disabled = !canPartial;
  partial.checked = Boolean(options.partial) && canPartial;
  $("remainder-note").value = options.note ?? state.drafts[id]?.note ?? "";
  syncPartialUi();

  // 领取本窗口对该编号的办理凭据（已持有 token 时不重复领取）。
  if (!state.credentials[id]) {
    try {
      const claim = await api(`/api/triage/${id}/claim`, { holder: windowId });
      state.credentials[id] = claim.claim_token;
      saveState(state);
      renderQueue();
    } catch (error) {
      if (error?.code === "claimed_by_other") {
        notify(`编号 #${id} 已被其他窗口领走，本窗口不能签回`, true);
      }
      // 其他错误（如离线/服务暂不可用）不阻止查看；提交时服务端仍会校验。
    }
  }

  if (options.focus === "save") $("save-review").focus();
  else if (options.focus === "select") labelSelect.focus();
  else if (options.focus === "entry") entryButton(id)?.focus();
}

function queueCard({ id, title, desc, badge, actionLabel, testid }) {
  const card = document.createElement("article");
  card.className = "queue-card";
  card.dataset.testid = `queue-card-${id}`;
  card.setAttribute("data-testid", `queue-card-${id}`);

  const body = document.createElement("div");
  body.className = "queue-card-body";
  const titleNode = document.createElement("p");
  titleNode.className = "queue-card-title";
  titleNode.textContent = title;
  const descNode = document.createElement("p");
  descNode.className = "queue-card-desc";
  descNode.textContent = desc;
  const badgeNode = document.createElement("span");
  badgeNode.className = "queue-badge";
  badgeNode.textContent = badge;
  body.append(titleNode, descNode, badgeNode);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary queue-resume";
  button.dataset.resumeId = String(id);
  button.setAttribute("data-testid", testid || `resume-${id}`);
  button.textContent = actionLabel || "接续办理";

  card.append(body, button);
  return card;
}

/** 待接续队列只放「未完成回执」和「余项凭据」，避免改变常规键盘 Tab 顺序。 */
function renderQueue() {
  const keepFocus = captureListFocus();
  const section = $("queue-section");
  const box = $("queue-items");
  const cards = [];
  const seen = new Set();

  const pushCard = (spec) => {
    const key = `${spec.kind}-${spec.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    cards.push(queueCard(spec));
  };

  if (state.pendingReceipt) {
    const receipt = state.pendingReceipt;
    const row = rowById(receipt.id) || serverQueue.items.find((r) => r.id === receipt.id);
    pushCard({
      kind: "receipt",
      id: receipt.id,
      title: `恢复回执 · 编号 #${receipt.id}${row ? `（${(row.text || "").slice(0, 18)}）` : ""}`,
      desc: `此前按下的确认尚未送达：标签「${receipt.label}」${receipt.mode === "partial" ? "，部分签认" : ""}；按接续键即凭原回执完成，不另选先办项。`,
      badge: "恢复回执",
      actionLabel: "接续确认",
      testid: `resume-${receipt.id}`,
    });
  }

  const remainderIds = new Set();
  for (const row of items) {
    if (row.kind === "remainder" && !row.reviewed) remainderIds.add(row.id);
  }
  for (const row of serverQueue.items) {
    if (row.kind === "remainder" && !row.reviewed) remainderIds.add(row.id);
  }
  for (const [idText, token] of Object.entries(state.credentials)) {
    const id = Number(idText);
    const row = rowById(id) || serverQueue.items.find((r) => r.id === id);
    const isRemainder = row?.kind === "remainder";
    const activeHandoff = serverQueue.claims.some(
      (c) => c.item_id === id && c.status === "active" && (c.scope === "handoff" || c.holder === windowId),
    );
    if (isRemainder && !row?.reviewed) {
      pushCard({
        kind: "remainder",
        id,
        title: `乙移交的余项 · 编号 #${id}`,
        desc: `仍待补的来源，持有一次性补办凭据${token ? "（凭据已在本窗口）" : ""}；完成后其他窗口不能重复签同一余项。`,
        badge: "仍待补的来源",
        actionLabel: "接续补办",
        testid: `resume-${id}`,
      });
    } else if (!isRemainder && activeHandoff && !(state.pendingReceipt && state.pendingReceipt.id === id)) {
      // 服务端队列里属于本窗口的普通活跃领取也给出接续入口。
      pushCard({
        kind: "claim",
        id,
        title: `已领记录 · 编号 #${id}`,
        desc: row ? (row.text || "").slice(0, 40) : "本窗口已领取的复核记录",
        badge: "本窗口已领",
        actionLabel: "接续办理",
        testid: `resume-${id}`,
      });
    }
  }

  // 列表中所有未签回的来源余项都给出接续入口（凭据在 state.credentials 时随卡携带）。
  for (const id of remainderIds) {
    pushCard({
      kind: "remainder",
      id,
      title: `乙移交的余项 · 编号 #${id}`,
      desc: `仍待补的来源${state.credentials[id] ? "，持有一次性补办凭据（本窗口）" : "，可领取后补办"}；完成后其他窗口不能重复签同一余项。`,
      badge: "仍待补的来源",
      actionLabel: "接续补办",
      testid: `resume-${id}`,
    });
  }

  section.hidden = cards.length === 0;
  box.replaceChildren(...cards);
  restoreListFocus(keepFocus);
}

async function refreshServerQueue() {
  try {
    serverQueue = await api(`/api/triage/windows/${encodeURIComponent(windowId)}/queue`);
    let changed = false;
    for (const claim of serverQueue.claims || []) {
      if (claim.status === "active" && claim.token) {
        if (state.credentials[claim.item_id] !== claim.token) {
          state.credentials[claim.item_id] = claim.token;
          changed = true;
        }
      }
    }
    // 本地回执若在服务端已是 applied（请求送达但响应丢失），不再当作未完成按下。
    if (state.pendingReceipt) {
      const mine = (serverQueue.receipts || []).find(
        (r) => r.receipt_key === state.pendingReceipt.key,
      );
      if (mine && mine.status === "applied") {
        state.pendingReceipt = null;
        changed = true;
      }
    }
    // 服务端登记的写前回执：换浏览器上下文（?window= 相同）重开窗也能恢复。
    if (!state.pendingReceipt) {
      const pending = (serverQueue.receipts || []).find((r) => r.status === "pending");
      if (pending) {
        state.pendingReceipt = {
          key: pending.receipt_key,
          id: pending.item_id,
          label: pending.label,
          mode: pending.mode || "full",
          note: "",
          at: Date.now(),
          server: true,
        };
        changed = true;
      }
    }
    if (changed) saveState(state);
    renderQueue();
  } catch {
    // 队列恢复是增强能力；历史列表本身仍可工作。
  }
}

async function registerPendingReceipt(receipt) {
  try {
    await api(`/api/triage/windows/${encodeURIComponent(windowId)}/receipts`, {
      receipt_key: receipt.key,
      item_id: receipt.id,
      label: receipt.label,
      mode: receipt.mode,
      remainder_note: receipt.note || null,
    });
  } catch {
    // 本地回执仍在 localStorage，重开窗/重试可凭同一 key 幂等恢复。
  }
}

async function resumeFromQueue(id) {
  let row = rowById(id) || serverQueue.items.find((r) => r.id === id);
  if (!row) {
    try {
      row = await api(`/api/triage/${id}`);
    } catch {
      notify(`编号 #${id} 当前不可用`, true);
      return;
    }
  }
  const receipt = state.pendingReceipt && state.pendingReceipt.id === id ? state.pendingReceipt : null;
  await openItem(row, {
    focus: "save",
    label: receipt?.label ?? row.reviewed ?? row.suggested ?? "",
    partial: receipt?.mode === "partial",
    note: receipt?.note ?? "",
  });
  if (receipt) {
    $("label").value = receipt.label;
    $("partial-mode").checked = receipt.mode === "partial";
    syncPartialUi();
  }
  $("save-review").focus();
}

function setReviewBusy(busy) {
  reviewBusy = busy;
  const form = $("review");
  form.setAttribute("aria-busy", busy ? "true" : "false");
  $("review-busy").hidden = !busy;
  $("save-review").setAttribute("aria-disabled", busy ? "true" : "false");
}

async function onReviewSubmit(event) {
  event.preventDefault();
  if (reviewBusy) return;
  const id = state.anchorId;
  if (id == null) {
    notify("请先用键盘在「近期反馈」中选定一条记录", true);
    return;
  }
  const label = $("label").value;
  if (!label) {
    notify("请选择确认的主题", true);
    $("label").focus();
    return;
  }
  const partialOn = $("partial-mode").checked && !$("partial-mode").disabled;
  const mode = partialOn ? "partial" : "full";
  const note = $("remainder-note").value.trim();

  // 同一笔「此前按下的确认」复用同一回执键；只有换了编号/标签/方式才新开回执。
  let receipt = state.pendingReceipt;
  if (!receipt || receipt.id !== id || receipt.label !== label || receipt.mode !== mode) {
    receipt = {
      key: `rcpt-${windowId}-${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      id,
      label,
      mode,
      note,
      at: Date.now(),
    };
    state.pendingReceipt = receipt;
    saveState(state);
  }
  state.drafts[id] = { label, mode, note };
  saveState(state);
  await registerPendingReceipt(receipt);

  setReviewBusy(true);
  try {
    const body = { label, holder: windowId, receipt_key: receipt.key, mode };
    const token = state.credentials[id];
    if (token) body.claim_token = token;
    if (mode === "partial") body.remainder_note = note;

    const result = await api(`/api/triage/${id}/review`, body);

    // 签回已交付：清掉未完成回执，登记拆分出的余项凭据。
    state.pendingReceipt = null;
    state.lastSaved[id] = { label: result.reviewed, at: Date.now(), receiptKey: receipt.key };
    const split = result.split;
    const remainder = split?.remainder;
    const handoffCredential = split?.credential;
    if (remainder?.id && handoffCredential?.claim_token) {
      state.credentials[remainder.id] = handoffCredential.claim_token;
      state.drafts[remainder.id] = { label: "", mode: "full", note: "" };
    }
    saveState(state);

    let message;
    if (mode === "partial" && remainder) {
      message = `编号 #${id} 已部分签认：原判断确认为「${result.reviewed}」；拆出的来源余项 #${remainder.id} 已保留一次性补办凭据`;
    } else if (result.kind === "remainder") {
      message = `来源余项 #${id} 已签回（标签：${result.reviewed}），该余项凭据已失效，其他窗口不能重复办理`;
    } else {
      message = `编号 #${id} 复核已保存（标签：${result.reviewed}），后续判断将使用该样本`;
    }

    // 刷新近期清单（失败也不丢交接），然后把焦点交回同一编号的复核入口。
    let refreshFailed = null;
    try {
      await refresh();
    } catch (error) {
      refreshFailed = error;
      showListError(error instanceof Error ? error.message : "业务列表读取失败");
    }
    const handoff = handoffToEntry(id);
    if (handoff.where === "adjacent") {
      message += `；原编号 #${id} 已移出列表窗口，焦点按相邻顺序落到 #${handoff.id}`;
    }
    if (refreshFailed) {
      message += "；列表刷新失败，可点「重新加载」，焦点与签回责任仍沿原编号";
    }
    notify(message);
    renderQueue();
    refreshServerQueue();
  } catch (error) {
    // 保留写前回执：再次按键或重新开窗都会凭同一 key 恢复，服务端幂等去重。
    const code = error?.code;
    const text =
      code === "already_signed" || code === "credential_used"
        ? `编号 #${id} 的同一余项已由另一窗口签回，本笔凭据已失效；另一笔仍可按队列接续`
        : code === "claimed_by_other" || code === "holder_mismatch"
          ? error.message || `编号 #${id} 不属于本窗口，不能签回`
          : `${error instanceof Error ? error.message : "复核保存失败"}；回执已保留，可再次按键重试`;
    notify(text, true);
    renderQueue();
    $("save-review").focus();
  } finally {
    setReviewBusy(false);
  }
}

async function onPredictSubmit(event) {
  event.preventDefault();
  if (predictBusy) return;
  const text = $("message").value.trim();
  if (text.length < 2) {
    notify("请输入至少两个字符的反馈原文", true);
    return;
  }
  predictBusy = true;
  const button = $("form").querySelector("button[type=submit]");
  if (button) button.setAttribute("aria-disabled", "true");
  try {
    const item = await api("/api/triage/predict", { text });
    await refresh();
    await openItem(item);
    notify("预测已保存；已在近期反馈中按编号打开本条，可用键盘继续复核");
  } catch (error) {
    notify(error instanceof Error ? error.message : "预测失败", true);
  } finally {
    predictBusy = false;
    if (button) button.removeAttribute("aria-disabled");
  }
}

// 事件委托：列表行入口（含键盘 Enter/Space 触发的 click）。
$("items").addEventListener("click", (event) => {
  const button = event.target.closest("button.review-entry");
  if (!button) return;
  const article = button.closest("article[data-id]");
  if (!article) return;
  const id = Number(article.dataset.id);
  const row = rowById(id) || serverQueue.items.find((r) => r.id === id);
  if (row) void openItem(row);
});

// 事件委托：待接续队列。
$("queue-items").addEventListener("click", (event) => {
  const button = event.target.closest("button.queue-resume");
  if (!button) return;
  void resumeFromQueue(Number(button.dataset.resumeId));
});

$("review").addEventListener("submit", onReviewSubmit);
$("form").addEventListener("submit", onPredictSubmit);
$("refresh-recent").addEventListener("click", () => void refresh().catch((error) => {
  showListError(error instanceof Error ? error.message : "业务列表读取失败");
}));
$("reload-recent").addEventListener("click", () => void reloadRecent());
$("partial-mode").addEventListener("change", syncPartialUi);

// 同一浏览器上下文的多个窗口/标签共享 localStorage：另一页更新回执/凭据后同步队列。
window.addEventListener("storage", (event) => {
  if (event.key !== "desk.review.state.v1") return;
  const next = loadState(windowId);
  state.anchorId = next.anchorId;
  state.pendingReceipt = next.pendingReceipt;
  state.credentials = next.credentials;
  state.drafts = next.drafts;
  state.lastSaved = next.lastSaved;
  renderQueue();
});

async function boot() {
  try {
    await refresh();
  } catch (error) {
    showListError(error instanceof Error ? error.message : "业务列表读取失败");
  }
  await refreshServerQueue();

  const params = new URLSearchParams(window.location.search);
  const anchorParam = Number(params.get("anchor") || params.get("id") || "");
  const pending = state.pendingReceipt;

  if (pending) {
    // 重新开窗且存在此前按下的确认：把唯一的直接提交位置交给原编号与原回执。
    let row = rowById(pending.id) || serverQueue.items.find((r) => r.id === pending.id);
    if (!row) {
      try {
        row = await api(`/api/triage/${pending.id}`);
      } catch {
        row = null;
      }
    }
    if (row) {
      await openItem(row, {
        focus: "save",
        label: pending.label,
        partial: pending.mode === "partial",
        note: pending.note || "",
      });
      $("label").value = pending.label;
      $("partial-mode").checked = pending.mode === "partial";
      syncPartialUi();
      $("save-review").focus();
      notify(`已恢复编号 #${pending.id} 此前按下的确认（标签「${pending.label}」），按 Enter 即完成该笔`);
    }
  } else if (anchorParam && rowById(anchorParam)) {
    await openItem(rowById(anchorParam), { focus: "entry" });
  } else if (state.anchorId && rowById(state.anchorId)) {
    // 普通重开窗：面板仍停在上次办理的同一编号，但不抢初始焦点。
    await openItem(rowById(state.anchorId));
  }
  renderQueue();

  // 供自动化核对与自检使用的只读/动作句柄（不参与正常交互）。
  window.__DESK__ = {
    version: 2,
    windowId,
    get state() {
      return state;
    },
    get items() {
      return items;
    },
    refresh,
    openItem,
    handoffToEntry,
    resumeFromQueue,
    submit: () => $("review").requestSubmit(),
  };
}

void boot();
