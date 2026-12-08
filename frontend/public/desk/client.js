// 复核台底层工具：DOM 简写、带结构化错误的 API 封装、提示与小清单渲染。
export const $ = (id) => document.getElementById(id);

export function notify(message, error = false) {
  const node = $("status");
  if (!node) return;
  node.textContent = message || "";
  node.classList.toggle("error", Boolean(error));
}

function errorMessageFromBody(body, status) {
  if (body && typeof body === "object") {
    if (typeof body.detail === "string" && body.detail) return body.detail;
    if (body.detail && typeof body.detail === "object" && typeof body.detail.message === "string") {
      return body.detail.message;
    }
    if (typeof body.message === "string" && body.message) return body.message;
    if (typeof body.code === "string") return `请求被拒绝（${body.code}）`;
  }
  return `请求失败（${status}）`;
}

export async function api(path, data) {
  const response = await fetch(
    path,
    data === undefined
      ? { headers: { Accept: "application/json" } }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(data),
        },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(errorMessageFromBody(body, response.status));
    error.status = response.status;
    error.body = body;
    error.code = body?.detail?.code ?? body?.code ?? null;
    throw error;
  }
  return response.json();
}

// 表单级 busy 守卫：提交期间阻止重复按键，并给出 aria-busy。
export function action(element, event, fn) {
  let busy = false;
  element.addEventListener(event, async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    element.setAttribute("aria-busy", "true");
    try {
      await fn();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      busy = false;
      element.removeAttribute("aria-busy");
    }
  });
}

// 整表替换式渲染（保留给简单场景；近期列表使用 main.js 中的按编号对账渲染）。
export function list(items, render, empty) {
  const nodes = items.map((item) => {
    const article = document.createElement("article");
    render(article, item);
    return article;
  });
  $("items").replaceChildren(...(nodes.length ? nodes : [empty]));
}

const STATE_KEY = "desk.review.state.v1";
const WINDOW_KEY = "desk.window-id";

export function getWindowId() {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = (params.get("window") || params.get("holder") || "").trim();
  if (fromUrl) {
    try {
      localStorage.setItem(WINDOW_KEY, fromUrl);
    } catch {
      /* 隐私模式等场景下退回内存标识 */
    }
    return fromUrl;
  }
  try {
    let stored = localStorage.getItem(WINDOW_KEY);
    if (!stored) {
      stored = `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(WINDOW_KEY, stored);
    }
    return stored;
  } catch {
    return `w-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function loadState(windowId) {
  const fallback = {
    windowId,
    anchorId: null,
    pendingReceipt: null, // 写前回执：{key,id,label,mode,note,at}
    credentials: {}, // itemId -> claim/handoff token（本窗口确实领过的凭据）
    drafts: {}, // itemId -> {label, mode, note}
    lastSaved: {}, // itemId -> {label, at}
  };
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return {
      ...fallback,
      ...parsed,
      windowId, // 窗口身份以当前 URL/存储为准，避免状态串窗
      credentials: parsed.credentials && typeof parsed.credentials === "object" ? parsed.credentials : {},
      drafts: parsed.drafts && typeof parsed.drafts === "object" ? parsed.drafts : {},
      lastSaved: parsed.lastSaved && typeof parsed.lastSaved === "object" ? parsed.lastSaved : {},
    };
  } catch {
    return fallback;
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    /* 存储不可用时仅影响跨重开窗恢复，当前会话仍可办理 */
  }
}
