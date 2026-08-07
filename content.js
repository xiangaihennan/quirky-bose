// content.js - 智能表单通用填充助手 核心注入脚本

// ==========================================
// 0. 孤儿脚本安全防护 + 防重复注入
// ==========================================
if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id) {
  console.warn("智能表单填充助手：检测到插件已重新加载，旧脚本失效，请刷新页面。");
  throw new Error("Orphaned content script detected. Stopping execution.");
}

// 编程式二次注入时跳过，避免双监听 / 双响应竞态
if (globalThis.__FORMPILOT_CS_LOADED__) {
  let stillAlive = false;
  try {
    stillAlive = !!(chrome.runtime && chrome.runtime.id);
  } catch (e) {
    stillAlive = false;
  }
  if (stillAlive) {
    try {
      if (typeof globalThis.__FORMPILOT_WAKE__ === "function") {
        globalThis.__FORMPILOT_WAKE__();
      }
    } catch (e) { /* ignore */ }
    throw new Error("FormPilot content script already loaded; skip re-init.");
  }
  // 扩展重载后旧脚本已失效，清除标记以允许重新初始化
  globalThis.__FORMPILOT_CS_LOADED__ = false;
}
globalThis.__FORMPILOT_CS_LOADED__ = true;

/** 顶层页面守卫：圈选引导条等全局 UI 仅在顶层渲染 */
let IS_TOP = true;
try {
  IS_TOP = window.top === window;
} catch (e) {
  IS_TOP = false; // 跨域 iframe 访问 top 可能抛错，按子帧处理
}

// 记录最后一次右键点击的元素
let lastRightClickedElement = null;
// 页面暂存的填报数据
let pageSessionData = {};
// 悬浮气泡容器
let activeSuggestionContainer = null;
let activeFocusedInput = null;

// 圈选模式的全局监听函数与高亮标记
let currentHoveredElement = null;
let originalOutlineStyle = "";

// ==========================================
// 1. 初始化监听器与表单预分析触发
// ==========================================
function isOrphaned() {
  try {
    return !chrome.runtime || !chrome.runtime.id;
  } catch (e) {
    return true;
  }
}

// ==========================================
// 表单范围：按页面自动识别（弹层优先）+ 手动纠正
// ==========================================
let cachedScope = { selector: null, source: null, element: null };
let scopeRefreshTimer = null;
let pickerModeActive = false;
let lastPersistedScopeKey = "";
let assistantActive = false;
let formScopeObserver = null;

const DIALOG_SCOPE_SELECTORS = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  ".ant-modal-content",
  ".ant-modal-body",
  ".el-dialog",
  ".el-dialog__body",
  ".el-drawer__body",
  ".el-drawer",
  ".ant-drawer-content",
  ".ant-drawer-body",
  ".n-modal",
  ".ivu-modal-content",
  ".layui-layer",
  ".arco-modal",
  ".semi-modal-content",
  ".modal-content",
  ".v-dialog",
  "[class*='dialog-content']",
  "[class*='DialogContent']",
  "[class*='drawer-content']",
  "[class*='DrawerContent']"
];

/** 已打开 overlay 的根节点（Modal / Drawer / Dialog 容器） */
const OVERLAY_ROOT_SELECTORS = [
  ".ant-modal-wrap:not(.ant-modal-wrap-hidden)",
  ".ant-drawer.ant-drawer-open",
  ".ant-drawer-open",
  ".el-drawer.open",
  ".el-overlay",
  ".el-dialog__wrapper",
  ".el-drawer__container",
  ".ivu-modal-wrap",
  ".arco-modal-wrapper",
  ".n-modal-container",
  ".semi-modal-wrap",
  ".layui-layer",
  '[role="dialog"][aria-modal="true"]',
  "[aria-modal='true']"
];

const EXTENSION_UI_SELECTOR =
  "#agy-binder-modal-container, #agy-sidebar-helper-container, #agy-picker-guide, #agy-scope-badge";

function isExtensionUi(el) {
  return !!el?.closest(EXTENSION_UI_SELECTOR);
}

function countFillableInputs(root) {
  // 运行时委托给 collectFillableElements，与填充阶段字段统计一致
  if (typeof countScopeFillableFields === "function") {
    return countScopeFillableFields(root);
  }
  if (!root || !root.querySelectorAll) return 0;
  let count = 0;
  deepQuerySelectorAll(root, "input, textarea, select").forEach((input) => {
    const type = input.type ? input.type.toLowerCase() : "";
    if (["submit", "button", "image", "reset", "hidden", "file", "password"].includes(type)) return;
    if (input.closest?.(EXTENSION_UI_SELECTOR)) return;
    if (!isElementVisible(input)) return;
    count += 1;
  });
  return count;
}

function getPageKey() {
  try {
    // 含 hash，避免 SPA hash 路由串用 scope 缓存
    return `${location.origin}${location.pathname}${location.search}${location.hash}`;
  } catch (e) {
    return location.href || "unknown";
  }
}

/** 穿透 open ShadowRoot 的 querySelectorAll */
function deepQuerySelectorAll(root, selector) {
  const results = [];
  if (!root) return results;

  const visit = (node) => {
    if (!node?.querySelectorAll) return;
    try {
      node.querySelectorAll(selector).forEach((el) => results.push(el));
    } catch (e) { /* 非法 selector 时忽略 */ }

    let children;
    try {
      children = node.querySelectorAll("*");
    } catch (e) {
      return;
    }
    children.forEach((el) => {
      if (el.shadowRoot) visit(el.shadowRoot);
    });
  };

  visit(root);
  return results;
}

function getZIndexScore(el) {
  let score = 0;
  let node = el;
  while (node && node !== document.documentElement) {
    const z = parseInt(window.getComputedStyle(node).zIndex, 10);
    if (!Number.isNaN(z)) score = Math.max(score, z);
    node = node.parentElement;
  }
  return score;
}

function isDialogLike(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el.getAttribute("role") === "dialog" || el.getAttribute("aria-modal") === "true") return true;
  const cls = `${el.className || ""}`;
  return /modal|dialog|drawer|popup|layer/i.test(cls);
}

function normalizeOverlayRoot(el) {
  if (!el) return null;
  return (
    el.closest(
      ".ant-modal-wrap, .ant-drawer, .el-overlay, .el-dialog__wrapper, .el-drawer__container, " +
      ".ivu-modal-wrap, .arco-modal-wrapper, .n-modal-container, .layui-layer"
    ) || el
  );
}

function isOverlayRootOpen(root) {
  if (!root || isExtensionUi(root)) return false;
  if (root.getAttribute("aria-hidden") === "true") return false;

  const style = window.getComputedStyle(root);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;

  if (root.classList.contains("ant-modal-wrap")) {
    return !root.classList.contains("ant-modal-wrap-hidden");
  }
  if (root.classList.contains("ant-drawer")) {
    return root.classList.contains("ant-drawer-open");
  }
  if (root.classList.contains("el-drawer")) {
    return root.classList.contains("open") && isElementVisible(root);
  }
  if (root.classList.contains("el-overlay") || root.classList.contains("el-dialog__wrapper")) {
    const rect = root.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  if (root.getAttribute("role") === "dialog" || root.getAttribute("aria-modal") === "true") {
    return isElementVisible(root);
  }

  const cls = `${root.className || ""}`;
  if (/wrap-hidden|drawer-close|is-hidden|modal-hidden/i.test(cls)) return false;
  if (/drawer-open|modal-open|layui-layer/i.test(cls)) return true;

  return isDialogLike(root) && isElementVisible(root);
}

function collectOpenOverlayRoots() {
  const roots = new Set();

  OVERLAY_ROOT_SELECTORS.forEach((sel) => {
    try {
      document.querySelectorAll(sel).forEach((el) => {
        if (isExtensionUi(el)) return;
        const root = normalizeOverlayRoot(el);
        if (root && isOverlayRootOpen(root)) roots.add(root);
      });
    } catch (e) { /* 忽略非法 selector */ }
  });

  // 兜底：从 dialog 内容节点反查 overlay 根
  DIALOG_SCOPE_SELECTORS.forEach((sel) => {
    document.querySelectorAll(sel).forEach((el) => {
      if (isExtensionUi(el) || !isElementVisible(el)) return;
      const root = normalizeOverlayRoot(el);
      if (root && isOverlayRootOpen(root)) roots.add(root);
    });
  });

  // 命中检测：抽屉常在右侧，视口中心可能落在遮罩上
  const hitPoints = [
    [window.innerWidth * 0.78, window.innerHeight * 0.38],
    [window.innerWidth * 0.62, window.innerHeight * 0.42],
    [window.innerWidth * 0.5, window.innerHeight * 0.45]
  ];
  hitPoints.forEach(([x, y]) => {
    if (x <= 0 || y <= 0) return;
    const hit = document.elementFromPoint(x, y);
    if (!hit || isExtensionUi(hit)) return;
    const root = normalizeOverlayRoot(hit);
    if (root && isOverlayRootOpen(root)) roots.add(root);
  });

  return Array.from(roots);
}

function getEffectiveZIndex(el) {
  let max = getZIndexScore(el);
  let node = el;
  while (node && node !== document.documentElement) {
    const pos = window.getComputedStyle(node).position;
    if (pos === "fixed" || pos === "sticky") {
      max = Math.max(max, 900 + getZIndexScore(node));
    }
    node = node.parentElement;
  }
  return max;
}

function resolveFormScopeInsideOverlay(overlayRoot) {
  if (!overlayRoot) return null;

  const innerSelectors = [
    "form",
    ".ant-drawer-body",
    ".ant-modal-body",
    ".el-drawer__body",
    ".el-dialog__body",
    ".ant-drawer-content",
    ".ant-modal-content",
    ".el-drawer",
    ".el-dialog",
    '[role="dialog"]'
  ];

  let best = null;
  let bestFields = 0;

  innerSelectors.forEach((sel) => {
    const nodes = overlayRoot.matches?.(sel) ? [overlayRoot] : Array.from(overlayRoot.querySelectorAll(sel));
    nodes.forEach((node) => {
      if (!isElementVisible(node) || isExtensionUi(node)) return;
      const fields = countFillableInputs(node);
      if (fields > bestFields) {
        bestFields = fields;
        best = node;
      }
    });
  });

  if (best && bestFields >= 1) return best;
  if (countFillableInputs(overlayRoot) >= 1) return overlayRoot;
  return null;
}

function isInsideClosedOverlay(el) {
  if (!el) return false;
  const closed = el.closest(
    ".ant-modal-wrap-hidden, .ant-drawer:not(.ant-drawer-open), .el-overlay[style*='display: none']"
  );
  return !!closed;
}

function findFocusedDialog() {
  const active = document.activeElement;
  if (!active || active === document.body) return null;
  for (const sel of DIALOG_SCOPE_SELECTORS) {
    const hit = active.closest(sel);
    if (hit && isElementVisible(hit) && countFillableInputs(hit) >= 1) {
      const root = normalizeOverlayRoot(hit);
      return resolveFormScopeInsideOverlay(root) || hit;
    }
  }
  return null;
}

function collectDialogCandidates() {
  const set = new Set();
  DIALOG_SCOPE_SELECTORS.forEach((sel) => {
    document.querySelectorAll(sel).forEach((el) => set.add(el));
  });
  return Array.from(set);
}

function detectBestFormScope() {
  // 1. 焦点已在弹层/抽屉内 → 直接锁定该层
  const focusedScope = findFocusedDialog();
  if (focusedScope) return focusedScope;

  // 2. 按 z-index 取最上层已打开的 Modal / Drawer
  const openOverlays = collectOpenOverlayRoots()
    .map((root) => {
      const scope = resolveFormScopeInsideOverlay(root);
      const fields = scope ? countFillableInputs(scope) : 0;
      return { root, scope, fields, z: getEffectiveZIndex(root) };
    })
    .filter((item) => item.scope && item.fields >= 1)
    .sort((a, b) => {
      if (b.z !== a.z) return b.z - a.z;
      return b.fields - a.fields;
    });

  if (openOverlays.length > 0) return openOverlays[0].scope;

  // 3. 有 overlay 打开 → 绝不回落到底层页面（即便字段尚在加载）
  const openRoots = collectOpenOverlayRoots().sort((a, b) => getEffectiveZIndex(b) - getEffectiveZIndex(a));
  if (openRoots.length > 0) {
    return resolveFormScopeInsideOverlay(openRoots[0]) || openRoots[0];
  }

  // 4. 无 overlay：页面内 form / 卡片 / 表单区（排除已关闭的弹层 DOM）
  const pageFieldFilter = (el) =>
    isElementVisible(el) && !isExtensionUi(el) && !isInsideClosedOverlay(el);

  const forms = Array.from(document.querySelectorAll("form"))
    .filter(pageFieldFilter)
    .filter((el) => countFillableInputs(el) >= 2)
    .map((el) => ({ el, score: countFillableInputs(el) * 50 + getZIndexScore(el) }))
    .sort((a, b) => b.score - a.score);

  if (forms.length > 0) return forms[0].el;

  let best = null;
  let bestScore = 0;
  document.querySelectorAll("section, main, article, .el-card, .ant-card, [class*='form'], [class*='Form']").forEach((el) => {
    if (!pageFieldFilter(el) || el === document.body) return;
    const fields = countFillableInputs(el);
    if (fields < 3) return;
    const score = fields * 30 + Math.min(el.getBoundingClientRect().height, 800) / 10;
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  });
  return best;
}

function getScopeTitleHint(element) {
  if (!element) return "";
  const titleSelectors =
    "h1, h2, h3, h4, .el-dialog__title, .ant-modal-title, .ant-drawer-title, .el-drawer__title, .modal-title, [class*='title']";
  const local = element.querySelector(titleSelectors);
  if (local?.textContent) {
    const t = local.textContent.trim().replace(/\s+/g, " ").slice(0, 20);
    if (t) return t;
  }
  const overlayRoot = normalizeOverlayRoot(element);
  if (overlayRoot && overlayRoot !== element) {
    const headerTitle = overlayRoot.querySelector(titleSelectors);
    if (headerTitle?.textContent) {
      const t = headerTitle.textContent.trim().replace(/\s+/g, " ").slice(0, 20);
      if (t) return t;
    }
  }
  return "";
}

function describeScope(record, element) {
  if (!record || !record.selector) {
    return { text: "填充范围：全页扫描", detail: "", locked: false, source: null };
  }
  const shortSel = record.selector.split(" > ").pop();
  const titleHint = getScopeTitleHint(element);
  if (record.source === "manual") {
    return {
      text: titleHint ? `已手动锁定：${titleHint}` : "已手动锁定表单区域",
      detail: shortSel,
      locked: true,
      source: "manual"
    };
  }
  return {
    text: titleHint ? `自动识别：${titleHint}` : "自动识别表单区域",
    detail: shortSel,
    locked: true,
    source: "auto"
  };
}

function persistPageScope(selector, source, done) {
  if (isOrphaned()) return;
  const pageKey = getPageKey();
  const persistKey = `${pageKey}|${source}|${selector || ""}`;
  if (persistKey === lastPersistedScopeKey) {
    if (done) done();
    return;
  }
  lastPersistedScopeKey = persistKey;

  chrome.storage.local.get(["formScopeMap"], (res) => {
    if (isOrphaned()) return;
    const map = { ...(res.formScopeMap || {}) };
    if (!selector) {
      delete map[pageKey];
    } else {
      map[pageKey] = { selector, source, updatedAt: Date.now() };
    }
    chrome.storage.local.set({ formScopeMap: map }, () => {
      // 清理旧全局字段，避免跨页串扰
      chrome.storage.local.remove(["selectedFormSelector"], () => {
        if (done) done();
      });
    });
  });
}

function applyCachedScope(element, record) {
  cachedScope = {
    selector: record?.selector || null,
    source: record?.source || null,
    element: element || null
  };
}

function resolveSearchScope(callback) {
  if (isOrphaned()) {
    callback(document, null);
    return;
  }

  const pageKey = getPageKey();
  chrome.storage.local.get(["formScopeMap", "selectedFormSelector"], (result) => {
    if (isOrphaned()) {
      callback(document, null);
      return;
    }

    const map = result.formScopeMap || {};
    let record = map[pageKey] || null;

    // 兼容旧版全局 selector：仅当本页尚无记录时迁入为手动
    if (!record && result.selectedFormSelector) {
      const legacyEl = document.querySelector(result.selectedFormSelector);
      if (legacyEl && isElementVisible(legacyEl)) {
        record = { selector: result.selectedFormSelector, source: "manual" };
        persistPageScope(record.selector, "manual");
      }
    }

    if (record?.source === "manual" && record.selector) {
      const manualEl = document.querySelector(record.selector);
      if (manualEl && isElementVisible(manualEl)) {
        applyCachedScope(manualEl, record);
        callback(manualEl, record);
        return;
      }
      // 手动节点已消失（如弹窗关闭），回退自动识别
    }

    const detected = detectBestFormScope();
    if (detected) {
      const selector = getUniqueSelector(detected);
      const autoRecord = { selector, source: "auto" };
      applyCachedScope(detected, autoRecord);
      persistPageScope(selector, "auto");
      callback(detected, autoRecord);
      return;
    }

    applyCachedScope(null, null);
    persistPageScope(null, null);
    callback(document, null);
  });
}

function restoreScopeHighlightFromRecord(record) {
  clearPickerScopeDOM();
  if (!assistantActive || !record?.selector) return;

  const target = document.querySelector(record.selector);
  if (!target) return;

  target.classList.add("agy-locked-scope");
  const outlineColor = record.source === "manual" ? "#3eb87a" : "#3eb87a";
  target.style.outline = `2.5px dashed ${outlineColor}`;
  target.style.outlineOffset = "4px";

  const badge = document.createElement("div");
  badge.id = "agy-scope-badge";
  badge.style.cssText = `
    position: absolute; background: ${record.source === "manual" ? "#3eb87a" : "#2f6fed"};
    color: white; padding: 4px 10px; font-size: 10px; font-weight: 700;
    border-radius: 4px; z-index: 99998; pointer-events: none;
    box-shadow: 0 4px 10px rgba(0,0,0,0.18);
    font-family: sans-serif;
  `;
  badge.innerText = record.source === "manual" ? "手动锁定表单区域" : "自动识别表单区域";

  const rect = target.getBoundingClientRect();
  const scrollTop = window.scrollY || document.documentElement.scrollTop;
  const scrollLeft = window.scrollX || document.documentElement.scrollLeft;
  badge.style.top = `${rect.top + scrollTop - 24}px`;
  badge.style.left = `${rect.left + scrollLeft}px`;
  document.body.appendChild(badge);
}

function refreshFormScopeAndAnalyze() {
  if (isOrphaned() || pickerModeActive || !assistantActive) return Promise.resolve(null);
  return new Promise((resolve) => {
    resolveSearchScope((scopeEl, record) => {
      restoreScopeHighlightFromRecord(record);
      analyzeFormAndNotify().then(resolve);
    });
  });
}

function scheduleScopeRefresh(delay = 350) {
  if (isOrphaned() || pickerModeActive || !assistantActive) return;
  clearTimeout(scopeRefreshTimer);
  scopeRefreshTimer = setTimeout(refreshFormScopeAndAnalyze, delay);
}

function startFormScopeObserver() {
  if (typeof MutationObserver === "undefined" || formScopeObserver) return;
  formScopeObserver = new MutationObserver((mutations) => {
    if (pickerModeActive || isOrphaned() || !assistantActive) return;
    let relevant = false;
    for (const m of mutations) {
      if (m.type === "childList" && (m.addedNodes.length || m.removedNodes.length)) {
        relevant = true;
        break;
      }
      if (m.type === "attributes") {
        const name = (m.attributeName || "").toLowerCase();
        if (name === "class" || name === "style" || name === "aria-hidden") {
          relevant = true;
          break;
        }
      }
    }
    if (relevant) scheduleScopeRefresh(280);
  });

  formScopeObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "aria-hidden", "aria-modal"]
  });
}

function stopFormScopeObserver() {
  if (formScopeObserver) {
    formScopeObserver.disconnect();
    formScopeObserver = null;
  }
  clearTimeout(scopeRefreshTimer);
  scopeRefreshTimer = null;
}

function clearMatchHighlights() {
  document.querySelectorAll("[data-agy-matched]").forEach((el) => {
    el.style.border = "";
    el.removeAttribute("title");
    el.removeAttribute("data-agy-matched");
  });
}

let autoFillOnceKey = "";

function maybeAutoFillForHost() {
  if (!assistantActive || isOrphaned()) return;
  const host = location.hostname;
  const pageKey = getPageKey();
  if (autoFillOnceKey === pageKey) return;

  chrome.storage.local.get(
    ["autoFillHosts", "userProfile", "aiApiKey", "aiFallbackEnable"],
    (res) => {
      if (isOrphaned() || !assistantActive) return;
      if (!res.autoFillHosts?.[host]) return;
      const profile = res.userProfile || {};
      const keys = Object.keys(profile).filter((k) => k !== "_table_rows");
      const hasDict = keys.length > 0 || !!profile._table_rows;
      const aiReady =
        res.aiFallbackEnable !== false && !!(res.aiApiKey && String(res.aiApiKey).trim());
      if (!hasDict && !aiReady) return;
      autoFillOnceKey = pageKey;
      setTimeout(() => {
        if (!assistantActive || isOrphaned()) return;
        fillPageForm(profile, { allowAiOnly: !hasDict });
      }, 600);
    }
  );
}

function setAssistantActive(active) {
  if (isOrphaned()) return;
  if (assistantActive === active) {
    if (active) {
      restoreOverlayInlineStyles();
      refreshFormScopeAndAnalyze();
      maybeAutoFillForHost();
    }
    return;
  }
  assistantActive = active;
  if (active) {
    restoreOverlayInlineStyles();
    startFormScopeObserver();
    refreshFormScopeAndAnalyze();
    maybeAutoFillForHost();
  } else {
    stopFormScopeObserver();
    pickerModeActive = false;
    stopPickerModeQuiet();
    clearPickerScopeDOM();
    clearMatchHighlights();
    closeSuggestionsBubble();
    activeFocusedInput = null;
  }
}

// 供二次注入时唤醒（不重绑监听器）
globalThis.__FORMPILOT_WAKE__ = () => {
  try {
    setAssistantActive(true);
  } catch (e) { /* ignore */ }
};

function stopPickerModeQuiet() {
  try {
    document.removeEventListener("mouseover", onPickerMouseOver, true);
    document.removeEventListener("mouseout", onPickerMouseOut, true);
    document.removeEventListener("click", onPickerClick, true);
    document.removeEventListener("keydown", onPickerKeyDown, true);
  } catch (e) {}
  const guide = document.getElementById("agy-picker-guide");
  if (guide) guide.remove();
  if (currentHoveredElement) {
    currentHoveredElement.style.outline = originalOutlineStyle;
    currentHoveredElement = null;
  }
}

// 默认安静：仅当侧边栏已打开时才进入工作态
setTimeout(() => {
  if (isOrphaned()) return;
  const apply = (open) => {
    if (open) setAssistantActive(true);
  };
  try {
    chrome.storage.session.get(["assistantPanelOpen"], (res) => apply(!!res.assistantPanelOpen));
  } catch (e) {
    chrome.storage.local.get(["assistantPanelOpen"], (res) => apply(!!res.assistantPanelOpen));
  }
}, 400);

document.addEventListener("contextmenu", (event) => {
  if (isOrphaned()) return;
  if (
    event.target.tagName === "INPUT" ||
    event.target.tagName === "TEXTAREA" ||
    event.target.tagName === "SELECT"
  ) {
    lastRightClickedElement = event.target;
  }
}, true);

// 监听失焦，暂存数据；仅激活时刷新分析 UI
document.addEventListener("blur", (event) => {
  if (isOrphaned()) return;
  const el = event.target;
  if (
    (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") &&
    !["submit", "button", "hidden", "file", "checkbox", "radio"].includes(el.type?.toLowerCase())
  ) {
    const label = findLabelForElement(el);
    const val = el.value?.trim();
    if (label && val) {
      pageSessionData[label] = val;
    }
    if (assistantActive) {
      setTimeout(analyzeFormAndNotify, 300);
    }
  }
}, true);

document.addEventListener("submit", () => {
  if (isOrphaned()) return;
  saveSessionDataToProfile();
});

window.addEventListener("beforeunload", () => {
  if (isOrphaned()) return;
  saveSessionDataToProfile();
});

/** SPA 路由变化时重算填充范围 */
function onSpaNavigation() {
  if (isOrphaned() || !assistantActive) return;
  cachedScope = { selector: null, source: null, element: null };
  lastPersistedScopeKey = "";
  autoFillOnceKey = ""; // 允许新路由再次自动填充
  scheduleScopeRefresh(200);
  maybeAutoFillForHost();
}

window.addEventListener("hashchange", onSpaNavigation);
window.addEventListener("popstate", onSpaNavigation);
(function patchHistoryForSpa() {
  const wrap = (method) => {
    const original = history[method];
    if (typeof original !== "function") return;
    history[method] = function (...args) {
      const ret = original.apply(this, args);
      try {
        window.dispatchEvent(new Event("formpilot:locationchange"));
      } catch (e) { /* ignore */ }
      return ret;
    };
  };
  wrap("pushState");
  wrap("replaceState");
  window.addEventListener("formpilot:locationchange", onSpaNavigation);
})();

// 已取消 focus 悬浮推荐气泡（与原生下拉抢交互）；候选改由侧边栏字典管理
document.addEventListener("focus", (event) => {
  if (isOrphaned()) return;
  const el = event.target;
  if (
    (el.tagName === "INPUT" || el.tagName === "TEXTAREA") &&
    !["submit", "button", "hidden", "file", "checkbox", "radio", "password"].includes(el.type?.toLowerCase())
  ) {
    activeFocusedInput = el;
  }
}, true);

// 监听来自 Background/Sidepanel 的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (isOrphaned()) {
    sendResponse({
      success: false,
      error: "orphaned",
      description: { text: "填充范围：请重新加载扩展后刷新页面", locked: false, source: null }
    });
    return;
  }

  try {
    if (request.action === "INITIATE_BINDING") {
      if (lastRightClickedElement) {
        handleQuickPromptBinding(lastRightClickedElement);
        sendResponse({ success: true });
      } else {
        if (IS_TOP) alert("请右键点击一个输入框进行绑定！");
        sendResponse({ success: false });
      }
    } else if (request.action === "GET_PAGE_FORM_DATA") {
      const data = extractPageFormData();
      sendResponse({ data: data, isTop: IS_TOP });
    } else if (request.action === "FILL_PAGE_FORM") {
      if (!assistantActive) setAssistantActive(true);
      fillPageForm(request.formData || {}, { allowAiOnly: !!request.allowAiOnly }).then((report) => {
        sendResponse({ success: true, report, isTop: IS_TOP });
      });
      return true;
    } else if (request.action === "PING") {
      sendResponse({
        success: true,
        pong: true,
        isTop: IS_TOP,
        fieldHint: typeof countFillableInputs === "function" ? countFillableInputs(document) : 0
      });
    } else if (request.action === "PROBE_FRAME") {
      const fields = typeof countFillableInputs === "function" ? countFillableInputs(document) : 0;
      sendResponse({
        success: true,
        isTop: IS_TOP,
        fieldHint: fields,
        href: location.href
      });
    } else if (request.action === "REFRESH_SCOPE_AND_ANALYZE") {
      if (!assistantActive) {
        assistantActive = true;
        startFormScopeObserver();
      }
      refreshFormScopeAndAnalyze().then((payload) => {
        sendResponse({
          success: !!payload,
          description: payload?.scope || { text: "填充范围：全页扫描", locked: false, source: null },
          matches: payload?.matches,
          unmatches: payload?.unmatches,
          tableAnalysis: payload?.tableAnalysis,
          fieldHint: payload?.fieldHint,
          isTop: IS_TOP
        });
      });
      return true;
    } else if (request.action === "TRIGGER_FORM_ANALYSIS") {
      if (!assistantActive) setAssistantActive(true);
      else refreshFormScopeAndAnalyze();
      sendResponse({ success: true });
    } else if (request.action === "REFRESH_FORM_SCOPE") {
      if (assistantActive) refreshFormScopeAndAnalyze();
      sendResponse({ success: true });
    } else if (request.action === "ASSISTANT_ACTIVE") {
      setAssistantActive(true);
      sendResponse({ success: true });
    } else if (request.action === "ASSISTANT_INACTIVE") {
      setAssistantActive(false);
      sendResponse({ success: true });
    } else if (request.action === "START_ELEMENT_PICKER") {
      // 圈选仅顶层：跨域 iframe 无法跨帧定位
      if (!IS_TOP) {
        sendResponse({ success: false, error: "picker_top_only", isTop: false });
        return;
      }
      if (!assistantActive) setAssistantActive(true);
      startPickerMode();
      sendResponse({ success: true, isTop: true });
    } else if (request.action === "CLEAR_ELEMENT_PICKER_HIGHLIGHT") {
      if (!IS_TOP) {
        sendResponse({ success: true, skipped: true });
        return;
      }
      clearPickerScope();
      sendResponse({ success: true });
    } else if (request.action === "UNDO_LAST_FILL") {
      const undone = undoLastFill();
      sendResponse({ success: undone, isTop: IS_TOP });
    } else if (request.action === "HIGHLIGHT_FIELD") {
      const ok = highlightFieldByLabel(request.label || "");
      sendResponse({ success: ok, isTop: IS_TOP });
    } else if (request.action === "GET_CURRENT_SCOPE") {
      resolveSearchScope((_el, record) => {
        const el = record?.selector ? document.querySelector(record.selector) : null;
        const desc = describeScope(record, el);
        sendResponse({ scope: record, description: desc, success: true });
      });
      return true;
    }
  } catch (e) {
    console.error("处理消息异常:", e);
    sendResponse({
      success: false,
      error: e.message,
      description: { text: "填充范围：识别异常", locked: false, source: null }
    });
  }
});

// ==========================================
// 2. 启发式 Label 提取与分析对齐算法 (防代码污染清洗加固)
// ==========================================
function isPlaceholderLike(text) {
  if (!text) return true;
  const t = String(text).trim();
  if (!t) return true;
  // 占位/示例文案，不能当字段名
  if (/^(请(?:输入|选择|填写|填写完整)|如[：:]|例如|示例|样例)/.test(t)) return true;
  if (/^(please\s+(enter|select|input|choose)|e\.g\.|eg[:.])/i.test(t)) return true;
  if (/^选(?:择|填)/.test(t) && t.length <= 10) return true;
  return false;
}

const MAX_LABEL_KEY_LEN = 30;
const MAX_FIELD_VALUE_LEN = 200;

/** CSS/HTML 垃圾指纹：特征组合检测，避免硬编码类名遗漏 */
function looksLikeCodeOrMarkup(text) {
  const t = String(text || "");
  if (!t) return false;
  if (/<\/?[a-zA-Z][^>]*>/.test(t)) return true; // HTML 标签
  if (/[{}]/.test(t) && /:/.test(t) && /;/.test(t)) return true; // CSS 块特征
  if (/\b(function\s*\(|=>\s*\{|typeof\s+)/.test(t)) return true;
  if (/\b(html|body)\s*\{/i.test(t)) return true;
  if (/<(style|script)\b/i.test(t)) return true;
  if (/\btype\s*=\s*["']text\//i.test(t)) return true;
  // 组件库 class 指纹混入（仅作辅助，不当唯一依据）
  if (/\.(el|ant|n|ivu|arco)-[a-z0-9_-]{2,}/i.test(t) && t.length > 20) return true;
  return false;
}

/** 从「请输入企业名称」这类提示里抽出真实字段名 */
function extractFieldNameFromHint(text) {
  if (!text) return "";
  const t = String(text).trim().replace(/\s+/g, " ");
  const m = t.match(/^请(?:输入|选择|填写)(.+)$/);
  if (m && m[1]) {
    const name = m[1].replace(/[（(].*$/, "").trim();
    if (name && name.length <= MAX_LABEL_KEY_LEN && !isPlaceholderLike(name) && !/^如[：:]/.test(name)) {
      return name;
    }
  }
  return "";
}

function cleanLabelText(text) {
  if (!text) return "";
  let clean = text.trim()
    .replace(/^[\s*＊※]+/, "")
    .replace(/[\s*＊※：:]+$/, "")
    .replace(/\s+/g, " ")
    .replace(/\n+/g, " ");

  // 去掉「字段名：」后多余内容，只保留首段短标签
  if (clean.includes("：") || clean.includes(":")) {
    const parts = clean.split(/[：:]/);
    if (parts[0] && parts[0].length <= MAX_LABEL_KEY_LEN) {
      clean = parts[0].trim();
    }
  }

  if (
    !clean ||
    clean.length > MAX_LABEL_KEY_LEN ||
    isPlaceholderLike(clean) ||
    /^如[：:]/.test(clean) ||
    looksLikeCodeOrMarkup(clean)
  ) {
    return "";
  }
  return clean;
}

function isElementVisible(element) {
  if (!element) return false;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  if (element.offsetWidth === 0 && element.offsetHeight === 0) {
    return false;
  }
  return true;
}

/** 组件内 hidden input（如 Ant Select）仍视为可填；opacity:0 的 combobox 看宿主是否可见 */
function isFillableElementVisible(element) {
  if (!element) return false;
  if (isElementVisible(element)) return true;
  const host =
    getComponentHost(element) ||
    element.closest?.(".ant-select, .el-select, .ant-picker, .el-date-editor, .n-base-selection");
  if (host && isElementVisible(host)) return true;
  if (element.getAttribute?.("role") === "combobox" && host && isElementVisible(host)) return true;
  return false;
}

const COMPONENT_HOST_SELECTOR =
  ".ant-select, .el-select, .ant-picker, .el-date-editor, .n-base-selection, .ivu-select, .arco-select";

function getComponentHost(element) {
  return element?.closest(COMPONENT_HOST_SELECTOR) || null;
}

function getSelectRepresentativeInput(box) {
  if (!box) return null;
  return (
    box.querySelector("input.ant-select-selection-search-input") ||
    box.querySelector("[role='combobox']") ||
    box.querySelector("input:not([type='hidden'])") ||
    box.querySelector("input")
  );
}

function extractShortLabelFromNode(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE || !isElementVisible(node)) return "";
  if (node.querySelector("input, textarea, select, .ant-select, .el-select, .ant-picker, .el-date-editor")) {
    return "";
  }
  const clone = node.cloneNode(true);
  clone.querySelectorAll(
    ".anticon, .el-icon, svg, img, i[class*='icon'], [class*='tooltip'], [class*='help'], button"
  ).forEach((n) => n.remove());
  const raw = (clone.innerText || clone.textContent || "").trim();
  if (!raw) return "";
  const t = cleanLabelText(raw.replace(/^[：:\s]+/, "").replace(/[：:\s]+$/, ""));
  return t;
}

/** 栅格/双列布局：从左侧 label 列或前方兄弟节点取字段名 */
function findLabelFromRowLayout(element) {
  let node = element;
  for (let depth = 0; depth < 8 && node; depth++) {
    let prev = node.previousElementSibling;
    for (let hops = 0; prev && hops < 4; hops++) {
      const t = extractShortLabelFromNode(prev);
      if (t) return t;
      prev = prev.previousElementSibling;
    }

    const parent = node.parentElement;
    if (parent) {
      let pPrev = parent.previousElementSibling;
      for (let hops = 0; pPrev && hops < 3; hops++) {
        const t = extractShortLabelFromNode(pPrev);
        if (t) return t;
        pPrev = pPrev.previousElementSibling;
      }
    }
    node = node.parentElement;
  }
  return "";
}

function extractLabelTextFromElement(labelEl) {
  if (!labelEl) return "";
  const clone = labelEl.cloneNode(true);
  clone.querySelectorAll(
    "input, textarea, select, button, .el-input, .ant-input, .anticon, svg, img, sup, sub, " +
    "[class*='tooltip'], [class*='help'], i[class*='icon']"
  ).forEach((n) => n.remove());
  return (clone.innerText || clone.textContent || "").trim();
}

/** 在当前根（含 ShadowRoot）内按 id 查找，兼容 Shadow DOM */
function findElementById(id, contextEl) {
  if (!id) return null;
  try {
    const root = contextEl?.getRootNode?.();
    if (root && typeof root.getElementById === "function") {
      const hit = root.getElementById(id);
      if (hit) return hit;
    }
  } catch (e) { /* ignore */ }
  return document.getElementById(id);
}

function findLabelByForAttribute(element) {
  if (!element.id) return "";
  const scopes = [
    element.closest(".ant-form-item, .el-form-item, .form-item, [class*='form-item']"),
    element.closest("form"),
    element.getRootNode?.() || document
  ].filter(Boolean);
  for (const scope of scopes) {
    const label = scope.querySelector?.(`label[for="${CSS.escape(element.id)}"]`);
    if (!label) continue;
    const t = cleanLabelText(extractLabelTextFromElement(label));
    if (t) return t;
  }
  return "";
}

/** 老系统常见：左侧 td 为标签、右侧 td 为控件 */
function findLabelFromAdjacentTableCell(control) {
  const cell = control.closest("td, th");
  if (!cell) return "";
  let prev = cell.previousElementSibling;
  while (prev) {
    if (prev.matches("td, th")) {
      const t = cleanLabelText(extractLabelTextFromElement(prev));
      if (t) return t;
    }
    prev = prev.previousElementSibling;
  }
  return "";
}

/** title / data-label / data-title 属性兜底 */
function findLabelFromDataAttributes(control, groupRoot) {
  const hosts = [control, getComponentHost(control), groupRoot].filter(Boolean);
  for (const el of hosts) {
    for (const attr of ["data-label", "data-title", "title", "data-field-name", "data-name"]) {
      const raw = el.getAttribute?.(attr);
      const t = cleanLabelText(raw || "");
      if (t) return t;
    }
  }
  return "";
}

/** 控件前最近的非空文本节点（不依赖框架类名） */
function findLabelFromPrecedingText(control) {
  const host = getComponentHost(control) || control;
  let node = host;
  for (let depth = 0; depth < 4 && node; depth++) {
    let walker = node.previousSibling;
    while (walker) {
      if (walker.nodeType === Node.TEXT_NODE) {
        const t = cleanLabelText(walker.textContent || "");
        if (t) return t;
      } else if (walker.nodeType === Node.ELEMENT_NODE) {
        if (walker.matches?.("input, textarea, select, button, [role='combobox']")) break;
        const t = cleanLabelText(extractLabelTextFromElement(walker));
        if (t && t.length <= MAX_LABEL_KEY_LEN) return t;
      }
      walker = walker.previousSibling;
    }
    node = node.parentElement;
  }
  return "";
}

// ==========================================
// 通用表单项识别：Field Unit（标签区 + 控件区 → 单一代表控件）
// 不依赖具体 UI 库 class，优先 aria / label / 表单项结构
// ==========================================

const FIELD_GROUP_SELECTORS = [
  ".ant-form-item",
  ".el-form-item",
  ".n-form-item",
  ".ivu-form-item",
  ".arco-form-item",
  "[class*='form-item']",
  "[class*='FormItem']",
  "fieldset",
  "[role='group']",
  "[role='radiogroup']",
  ".form-group",
  ".form-row"
];

function isSkippableInputType(type) {
  return ["submit", "button", "image", "reset", "file", "password"].includes(type);
}

/** 向上找完整表单项（优先外层 .ant-form-item，避免误命中 *-control / *-label 子节点） */
function findFieldGroupRoot(element) {
  if (!element) return null;
  const preferred = element.closest(
    ".ant-form-item, .el-form-item, .n-form-item, .ivu-form-item, .arco-form-item, fieldset, .form-group"
  );
  if (preferred && !preferred.closest("#agy-picker-guide, #agy-scope-badge")) return preferred;

  for (const sel of FIELD_GROUP_SELECTORS) {
    const hit = element.closest(sel);
    if (hit && !hit.closest("#agy-picker-guide, #agy-scope-badge")) {
      return hit.closest(".ant-form-item, .el-form-item, .n-form-item, fieldset, .form-group") || hit;
    }
  }
  return element.parentElement || element;
}

function normalizeFieldGroupRoot(groupRoot) {
  return (
    groupRoot?.closest(".ant-form-item, .el-form-item, .n-form-item, fieldset, .form-group") ||
    groupRoot
  );
}

function scoreControlCandidate(el) {
  if (!el) return -100;
  const role = el.getAttribute?.("role") || "";
  const type = (el.type || "").toLowerCase();
  if (type === "hidden") return -100;
  if (role === "combobox") return 100;
  if (el.tagName === "SELECT") return 90;
  if (el.tagName === "TEXTAREA") return 80;
  if (type === "radio") return 70;
  if (type === "checkbox") return 65;
  if (el.isContentEditable) return 60;
  if (el.tagName === "INPUT") return 50;
  if (el.matches?.(COMPONENT_HOST_SELECTOR) && isElementVisible(el)) return 40;
  return 0;
}

/** 在同一 Field Unit 内选唯一可交互代表控件（跳过 hidden / 伴生字段） */
function findRepresentativeControl(groupRoot) {
  if (!groupRoot?.querySelectorAll) return null;

  const candidates = [];
  const push = (el) => {
    if (!el || candidates.includes(el)) return;
    candidates.push(el);
  };

  deepQuerySelectorAll(
    groupRoot,
    "input, textarea, select, [role='combobox'], [contenteditable='true']"
  ).forEach((el) => {
    const type = (el.type || "").toLowerCase();
    if (isSkippableInputType(type) || type === "hidden") return;
    if (!isFillableElementVisible(el) && !getComponentHost(el)) return;
    push(el);
  });

  deepQuerySelectorAll(groupRoot, COMPONENT_HOST_SELECTOR).forEach((box) => {
    if (!isElementVisible(box)) return;
    const inner = getSelectRepresentativeInput(box);
    if (inner) push(inner);
    else push(box);
  });

  deepQuerySelectorAll(groupRoot, ".ant-picker, .el-date-editor, .el-date-picker").forEach((box) => {
    if (!isElementVisible(box)) return;
    const inner = box.querySelector("input:not([type='hidden'])") || box.querySelector("input");
    if (inner) push(inner);
  });

  if (!candidates.length) return null;
  candidates.sort((a, b) => scoreControlCandidate(b) - scoreControlCandidate(a));
  return candidates[0];
}

function discoverFieldGroups(searchScope) {
  const groups = new Set();

  // 主路径：每个完整表单项 = 一个 Field Unit（穿透 Shadow DOM）
  deepQuerySelectorAll(
    searchScope,
    ".ant-form-item, .el-form-item, .n-form-item, fieldset, .form-group"
  ).forEach((item) => {
    if (!isElementVisible(item)) return;
    if (findRepresentativeControl(item)) groups.add(item);
  });

  const note = (el) => {
    if (!el) return;
    groups.add(normalizeFieldGroupRoot(findFieldGroupRoot(el)));
  };

  // 兜底：非标准布局（无 form-item 包裹）
  deepQuerySelectorAll(
    searchScope,
    "input, textarea, select, [role='combobox'], [contenteditable='true']"
  ).forEach((el) => {
    const type = (el.type || "").toLowerCase();
    if (isSkippableInputType(type)) return;
    if (type !== "hidden" && !isFillableElementVisible(el) && !getComponentHost(el)) return;
    if (el.closest(".ant-form-item, .el-form-item, .n-form-item, fieldset, .form-group")) return;
    note(el);
  });

  deepQuerySelectorAll(searchScope, COMPONENT_HOST_SELECTOR).forEach((box) => {
    if (!isElementVisible(box)) return;
    if (box.closest(".ant-form-item, .el-form-item, .n-form-item, fieldset, .form-group")) return;
    note(box);
  });

  return Array.from(groups);
}

function findLabelInFieldGroup(formItem, control) {
  if (!formItem || !control) return "";

  if (control.id) {
    const byId = formItem.querySelector(`label[for="${CSS.escape(control.id)}"]`);
    if (byId) return cleanLabelText(extractLabelTextFromElement(byId));
  }

  if (control.name) {
    const byName = formItem.querySelector(`label[for="${CSS.escape(control.name)}"]`);
    if (byName) return cleanLabelText(extractLabelTextFromElement(byName));
  }

  const labelCol = formItem.querySelector(
    "[class*='form-item-label'], [class*='FormItemLabel'], .el-form-item__label"
  );
  if (labelCol) {
    const inner = labelCol.querySelector("label, span, div") || labelCol;
    const t = cleanLabelText(extractLabelTextFromElement(inner));
    if (t) return t;
  }

  const anyLabel = formItem.querySelector("label[for]");
  if (anyLabel) {
    const t = cleanLabelText(extractLabelTextFromElement(anyLabel));
    if (t) return t;
  }

  return "";
}

/** 有序标签策略链：每项返回清洗后的 label 或空串 */
const LABEL_STRATEGIES = [
  function strategyRadioGroup(ctx) {
    const { control, groupRoot, tryClean } = ctx;
    const inputType = (control.type || "").toLowerCase();
    if (inputType !== "radio" && inputType !== "checkbox") return "";
    const fieldset = control.closest("fieldset") || (groupRoot?.tagName === "FIELDSET" ? groupRoot : null);
    if (fieldset) {
      const t = tryClean(extractLabelTextFromElement(fieldset.querySelector("legend")));
      if (t) return t;
    }
    const roleGroup = control.closest("[role='radiogroup'], [role='group']") || groupRoot;
    const groupAria = tryClean(roleGroup?.getAttribute("aria-label") || "");
    if (groupAria) return groupAria;
    const groupLabelledBy = roleGroup?.getAttribute("aria-labelledby");
    if (groupLabelledBy) {
      for (const id of groupLabelledBy.split(/\s+/)) {
        const ref = findElementById(id, control);
        const t = tryClean(extractLabelTextFromElement(ref));
        if (t) return t;
      }
    }
    return "";
  },
  function strategyAriaLabelledBy(ctx) {
    const { control, tryClean } = ctx;
    const labelledBy = control.getAttribute("aria-labelledby");
    if (!labelledBy) return "";
    for (const id of labelledBy.split(/\s+/)) {
      const ref = findElementById(id, control);
      const t = tryClean(extractLabelTextFromElement(ref));
      if (t) return t;
    }
    return "";
  },
  function strategyLabelFor(ctx) {
    return ctx.tryClean(findLabelByForAttribute(ctx.control));
  },
  function strategyFieldGroup(ctx) {
    return findLabelInFieldGroup(ctx.formItem, ctx.control);
  },
  function strategyFormItemLabelLegend(ctx) {
    const { formItem, tryClean } = ctx;
    if (!formItem) return "";
    const labelEl = formItem.querySelector("label, legend");
    return labelEl ? tryClean(extractLabelTextFromElement(labelEl)) : "";
  },
  function strategyAriaLabel(ctx) {
    const { control, groupRoot, tryClean } = ctx;
    return tryClean(control.getAttribute("aria-label") || groupRoot?.getAttribute("aria-label") || "");
  },
  function strategyRowLayout(ctx) {
    const labelTarget = getComponentHost(ctx.control) || ctx.control;
    return ctx.tryClean(findLabelFromRowLayout(labelTarget));
  },
  function strategyAdjacentTd(ctx) {
    return findLabelFromAdjacentTableCell(ctx.control);
  },
  function strategyPlaceholder(ctx) {
    const { control, tryClean } = ctx;
    const ph = control.placeholder || "";
    if (!ph || /^如[：:]/.test(ph.trim())) return "";
    const extracted = extractFieldNameFromHint(ph);
    let t = tryClean(extracted);
    if (t) return t;
    const pickM = ph.trim().match(/^请选(?:择|填)(.+)$/);
    if (pickM?.[1]) {
      t = tryClean(pickM[1].replace(/[（(].*$/, "").trim());
      if (t) return t;
    }
    return "";
  },
  function strategyComponentPlaceholder(ctx) {
    const { control, tryClean } = ctx;
    const labelTarget = getComponentHost(control) || control;
    const box = labelTarget.closest?.(".ant-select, .el-select, .n-base-selection") || getComponentHost(control);
    if (!box) return "";
    const phEl = box.querySelector(".ant-select-selection-placeholder, .el-select__placeholder");
    const phText = (phEl?.innerText || phEl?.textContent || "").trim();
    const pickM = phText.match(/^请选(?:择|填)(.+)$/);
    if (pickM?.[1]) {
      return tryClean(pickM[1].replace(/[（(].*$/, "").trim());
    }
    return "";
  },
  function strategyDataAttributes(ctx) {
    return findLabelFromDataAttributes(ctx.control, ctx.groupRoot);
  },
  function strategyPrecedingText(ctx) {
    return findLabelFromPrecedingText(ctx.control);
  },
  function strategyNameAttr(ctx) {
    const { control, tryClean } = ctx;
    if (!control.name) return "";
    return tryClean(
      control.name.replace(/[-_]/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    );
  }
];

/** 通用标签解析：按 LABEL_STRATEGIES 顺序尝试 */
function resolveFieldLabel(groupRoot, control) {
  if (!control) return "";
  const ctx = {
    control,
    groupRoot,
    formItem: normalizeFieldGroupRoot(groupRoot),
    tryClean: (raw) => cleanLabelText(raw)
  };
  for (const strategy of LABEL_STRATEGIES) {
    try {
      const t = strategy(ctx);
      if (t) return t;
    } catch (e) {
      /* 单策略失败不阻断整条链 */
    }
  }
  return "";
}

function getRadioOptionLabel(radio) {
  const parentLabel = radio.closest("label");
  if (parentLabel) {
    return cleanLabelText(extractLabelTextFromElement(parentLabel));
  }
  const aria = radio.getAttribute("aria-label");
  if (aria) return cleanLabelText(aria);
  return "";
}

/** 收集可填控件：按 Field Unit 去重，每组只保留一个代表控件 */
function collectFillableElements(searchScope) {
  const seen = new Set();
  const elements = [];

  const add = (el) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    elements.push(el);
  };

  discoverFieldGroups(searchScope).forEach((groupRoot) => {
    const radioByName = new Map();
    groupRoot.querySelectorAll("input[type=radio]").forEach((r) => {
      if (!isFillableElementVisible(r)) return;
      const key = r.name || getUniqueSelector(r);
      if (!radioByName.has(key)) radioByName.set(key, r);
    });
    radioByName.forEach((r) => add(r));

    const rep = findRepresentativeControl(groupRoot);
    if (!rep) return;
    if ((rep.type || "").toLowerCase() === "radio") return;
    add(rep);
  });

  // 补漏：opacity:0 / readonly 的 combobox（ProFieldSearchSelect 等）
  searchScope.querySelectorAll("[role='combobox']").forEach((combo) => {
    const type = (combo.type || "").toLowerCase();
    if (type === "hidden" || isSkippableInputType(type)) return;
    if (!isFillableElementVisible(combo)) return;
    add(combo);
  });

  return elements;
}

function countScopeFillableFields(root) {
  if (!root) return 0;
  return collectFillableElements(root).length;
}

function findFormItemLabel(element) {
  return resolveFieldLabel(findFieldGroupRoot(element), element);
}

function findLabelForElement(element) {
  if (!element) return "";
  const groupRoot = normalizeFieldGroupRoot(findFieldGroupRoot(element));
  const control =
    element.matches?.(COMPONENT_HOST_SELECTOR) ?
      findRepresentativeControl(groupRoot) || element :
      element;
  return resolveFieldLabel(groupRoot, control);
}

// 主动分析当前范围的匹配状态并通知（仅激活态）
function analyzeFormAndNotify() {
  if (isOrphaned() || !assistantActive) return Promise.resolve(null);

  const host = window.location.hostname;

  return new Promise((resolve) => {
    resolveSearchScope((searchScope, scopeRecord) => {
      chrome.storage.local.get(["userProfile", "customRules"], (result) => {
        if (isOrphaned() || !assistantActive) {
          resolve(null);
          return;
        }

      const userProfile = result.userProfile || {};
      const customRules = result.customRules || {};
      const domainRules = customRules[host] || [];

      clearMatchHighlights();

      const inputs = collectFillableElements(searchScope);
      const matches = [];
      const unmatches = [];

      inputs.forEach((input) => {
        const type = input.type ? input.type.toLowerCase() : "";
        if (["submit", "button", "image", "reset", "hidden", "file", "password"].includes(type)) return;
        if (input.closest("#agy-binder-modal-container")) return;
        if (input.closest("#agy-sidebar-helper-container")) return;
        if (input.closest("tr, .table-row, .grid-row")) return;

        const label = findLabelForElement(input);
        if (!label) return;

        const elementSelector = getUniqueSelector(input);
        const xpath = getElementXPath(input);
        const matchedRule = domainRules.find(r => r.selector === elementSelector || r.xpath === xpath);

        let matchedVal = null;
        let matchedKey = null;

        if (matchedRule && userProfile[matchedRule.mappedLabel] !== undefined) {
          const valArr = userProfile[matchedRule.mappedLabel];
          matchedVal = Array.isArray(valArr) ? valArr[0]?.value : valArr;
          matchedKey = matchedRule.mappedLabel;
        } else {
          matchedKey = getBestMatchKey(label, Object.keys(userProfile).filter((k) => k !== "_table_rows"));
          if (matchedKey && userProfile[matchedKey] !== undefined) {
            const valArr = userProfile[matchedKey];
            matchedVal = Array.isArray(valArr) ? valArr[0]?.value : valArr;
          }
        }

        if (matchedVal) {
          matches.push({ label: label, val: matchedVal });
          input.style.border = "1.5px dashed rgba(62, 184, 122, 0.65)";
          input.setAttribute("data-agy-matched", "1");
          input.setAttribute("title", `已匹配字典字段「${matchedKey}」，可一键填充`);
        } else {
          unmatches.push({ label: label });
        }
      });

      const tableRowsData = Array.isArray(userProfile._table_rows) ? userProfile._table_rows : [];
      const tableAnalysis = analyzeTableRowsForAlignment(searchScope, tableRowsData);

      const scopeMeta = describeScope(scopeRecord, searchScope === document ? null : searchScope);
      const payload = {
        matches,
        unmatches,
        tableAnalysis,
        scope: scopeMeta,
        isTop: IS_TOP,
        fieldHint: inputs.length,
        frameHref: location.href
      };

      try {
        chrome.runtime.sendMessage({
          action: "UPDATE_PAGE_MATCH_STATUS",
          ...payload
        }, () => {
          if (chrome.runtime.lastError) {}
        });
      } catch (e) {}

      resolve(payload);
    });
  });
  });
}

// 判断字段数据是否可疑（写入字典前）
function isDataSuspicious(key, val) {
  if (!key || !val) return true;

  const cleanKey = key.trim();
  const cleanVal = String(val).trim();

  if (cleanKey.length > MAX_LABEL_KEY_LEN || cleanVal.length > MAX_FIELD_VALUE_LEN) return true;
  if (isPlaceholderLike(cleanKey) || /^如[：:]/.test(cleanKey)) return true;
  if (isPlaceholderLike(cleanVal) || /^如[：:]/.test(cleanVal)) return true;
  if (looksLikeCodeOrMarkup(cleanKey) || looksLikeCodeOrMarkup(cleanVal)) return true;
  return false;
}

function getRowIndex(rowElement) {
  const parent = rowElement.parentNode;
  if (!parent) return 0;
  const rows = Array.from(parent.children).filter((el) => {
    if (el.tagName === "TR") {
      if (el.parentElement?.tagName === "THEAD") return false;
      if (el.querySelector("th") && !el.querySelector("td")) return false;
      return true;
    }
    return !!(el.classList && (
      el.classList.contains("table-row") ||
      el.classList.contains("grid-row") ||
      el.classList.contains("el-table__row")
    ));
  });
  const idx = rows.indexOf(rowElement);
  return idx >= 0 ? idx : 0;
}

/** 表格单元格：用列头（品名/数量等）作为字段名 */
function findTableColumnLabel(input) {
  const cell = input.closest("td, th, .el-table__cell, [class*='table-cell'], [role='cell'], [role='gridcell']");
  const row = input.closest("tr, .table-row, .grid-row, .el-table__row, [role='row']");
  if (!row) return "";

  let colIndex = -1;
  if (cell && cell.parentElement === row) {
    const cells = Array.from(row.children).filter((el) =>
      /^(TD|TH)$/.test(el.tagName) || el.getAttribute("role") === "cell" || el.classList?.contains("el-table__cell")
    );
    colIndex = cells.indexOf(cell);
  }
  if (colIndex < 0) {
    // 回退：行内第几个可填控件
    const inputs = Array.from(row.querySelectorAll("input, textarea, select")).filter((el) => {
      const type = el.type ? el.type.toLowerCase() : "";
      return !["submit", "button", "hidden", "file", "password"].includes(type);
    });
    colIndex = inputs.indexOf(input);
  }
  if (colIndex < 0) return "";

  const table = row.closest("table, .el-table, .ant-table, .table-container, [role='table']");
  if (!table) return "";

  // thead / 表头行
  const headerRow =
    table.querySelector("thead tr") ||
    table.querySelector(".el-table__header-wrapper tr, .ant-table-thead tr") ||
    Array.from(table.querySelectorAll("tr")).find((tr) => tr.querySelector("th"));

  if (headerRow) {
    const headers = Array.from(headerRow.children).filter((el) =>
      /^(TD|TH)$/.test(el.tagName) || el.classList?.contains("el-table__cell")
    );
    const headerCell = headers[colIndex];
    if (headerCell) {
      const t = cleanLabelText((headerCell.innerText || headerCell.textContent || "").replace(/\n/g, " "));
      if (t) return t;
    }
  }

  // 无 thead：看第一行是否像表头文案
  const firstRow = table.querySelector("tr, .table-row");
  if (firstRow && firstRow !== row) {
    const headers = Array.from(firstRow.children);
    const headerCell = headers[colIndex];
    if (headerCell && !headerCell.querySelector("input, textarea, select")) {
      const t = cleanLabelText((headerCell.innerText || headerCell.textContent || "").replace(/\n/g, " "));
      if (t) return t;
    }
  }

  return "";
}

function findLabelForElementWithTable(input) {
  const tableLabel = findTableColumnLabel(input);
  if (tableLabel) return tableLabel;
  return findLabelForElement(input);
}

/** 是否为表格数据行内的可填控件（非表头行） */
function isTableBodyInput(element) {
  const row = element.closest("tr, .table-row, .grid-row, .el-table__row, [role='row']");
  if (!row) return false;
  if (row.parentElement?.tagName === "THEAD") return false;
  if (row.querySelector("th") && !row.querySelector("td")) return false;
  return true;
}

/** 查找「添加行」按钮（动态表格增行） */
function findAddRowButton() {
  const searchScope = cachedScope.element && document.contains(cachedScope.element)
    ? cachedScope.element
    : document;
  const candidates = searchScope.querySelectorAll(
    "button, a, [role='button'], .btn-add, .el-button, .ant-btn"
  );
  const keywords = ["添加", "新增", "增行", "加一行", "add row", "add item", "insert row"];
  for (const btn of candidates) {
    if (!isElementVisible(btn)) continue;
    const text = (btn.innerText || btn.textContent || btn.getAttribute("aria-label") || "").trim().toLowerCase();
    if (keywords.some((k) => text.includes(k))) return btn;
  }
  return null;
}

/** 表单范围内的表格数据行（排除表头行） */
function findTableDataRowsInScope(searchScope) {
  return Array.from(
    searchScope.querySelectorAll("tbody tr, .table-container .table-row")
  ).filter((row) => {
    if (row.parentElement?.tagName === "THEAD") return false;
    if (row.querySelector("th") && !row.querySelector("td")) return false;
    return !!row.querySelector("input, textarea, select");
  });
}

/** 读取表格列头文案（按列索引） */
function getTableColumnHeaders(searchScope) {
  const table = searchScope.querySelector("table, .el-table, .ant-table, .table-container, [role='table']");
  if (!table) return [];

  const headerRow =
    table.querySelector("thead tr") ||
    table.querySelector(".el-table__header-wrapper tr, .ant-table-thead tr") ||
    Array.from(table.querySelectorAll("tr")).find((tr) => tr.querySelector("th"));

  if (!headerRow) return [];

  return Array.from(headerRow.children)
    .filter((el) => /^(TD|TH)$/.test(el.tagName) || el.classList?.contains("el-table__cell"))
    .map((cell) => cleanLabelText((cell.innerText || cell.textContent || "").replace(/\n/g, " ")))
    .filter(Boolean);
}

/** 对齐分析：仅分析页面上已有的表格行；字典多出行合并为一条汇总 */
function analyzeTableRowsForAlignment(searchScope, tableRowsData) {
  if (!Array.isArray(tableRowsData) || tableRowsData.length === 0) return null;

  const hasTable = !!searchScope.querySelector("table, .el-table, .ant-table, .table-container, [role='table']");
  const existingRows = findTableDataRowsInScope(searchScope);
  if (!hasTable && existingRows.length === 0) return null;

  const columnHeaders = getTableColumnHeaders(searchScope);
  const pageRowCount = existingRows.length;
  const dictRowCount = tableRowsData.length;
  const willAddRows = Math.max(0, dictRowCount - pageRowCount);
  const hasAddButton = !!findAddRowButton();
  const pageItems = [];

  // 只分析 DOM 上真实存在的行（与字典按行号一一对应）
  existingRows.forEach((domRow, rowIndex) => {
    const rowData = tableRowsData[rowIndex];
    if (!rowData) {
      pageItems.push({
        label: `行${rowIndex + 1}`,
        val: "",
        status: "no_dict",
        detail: "字典无对应行数据",
        rowIndex
      });
      return;
    }

    const dataKeys = Object.keys(rowData).filter((k) => k !== "_table_rows");
    dataKeys.forEach((dictKey) => {
      const val = normalizeProfileValue(rowData[dictKey]);
      if (val === null || val === undefined || val === "") return;

      let colLabel = dictKey;
      let status = "ready";
      let detail = "";

      if (columnHeaders.length > 0) {
        for (const header of columnHeaders) {
          if (getBestMatchKey(header, [dictKey]) === dictKey) {
            colLabel = header;
            break;
          }
        }
      }

      const rowInputs = domRow.querySelectorAll("input, textarea, select");
      let matchedInput = null;
      for (const input of rowInputs) {
        const type = input.type ? input.type.toLowerCase() : "";
        if (["submit", "button", "image", "reset", "hidden", "file", "password"].includes(type)) continue;
        if (!isElementVisible(input)) continue;

        let label = findLabelForElementWithTable(input);
        if (!label) {
          const ph = (input.placeholder || "").trim();
          if (ph && !/^如[：:]/.test(ph)) label = cleanLabelText(ph);
        }
        if (getBestMatchKey(label, [dictKey]) === dictKey) {
          matchedInput = input;
          colLabel = label || colLabel;
          break;
        }
      }

      if (matchedInput) {
        matchedInput.style.border = "1.5px dashed rgba(62, 184, 122, 0.65)";
        matchedInput.setAttribute("data-agy-matched", "1");
        matchedInput.setAttribute("title", `行${rowIndex + 1}「${colLabel}」→ ${val}`);
      } else {
        status = "unmatch";
        detail = "列未能对齐";
      }

      pageItems.push({
        label: `行${rowIndex + 1}·${colLabel}`,
        val: String(val).slice(0, 40),
        status,
        detail,
        dictKey,
        rowIndex
      });
    });
  });

  // 字典多出的行：不逐列展开，合并为一条「填充计划」
  let pendingSummary = null;
  if (willAddRows > 0) {
    const pendingRows = tableRowsData.slice(pageRowCount);
    const previews = pendingRows.map((row, i) => {
      const rowNum = pageRowCount + i + 1;
      const parts = Object.entries(row)
        .filter(([k]) => k !== "_table_rows")
        .map(([k, v]) => {
          const val = normalizeProfileValue(v);
          return val ? `${k}=${String(val).slice(0, 12)}` : null;
        })
        .filter(Boolean);
      return { rowNum, text: parts.join("，") };
    });
    pendingSummary = {
      count: willAddRows,
      fromRow: pageRowCount + 1,
      toRow: dictRowCount,
      hint: hasAddButton ? "填充时将自动增行并写入" : "需手动增行后才会写入",
      previews
    };
  }

  return {
    pageRowCount,
    dictRowCount,
    willAddRows,
    hasAddButton,
    pageItems,
    pendingSummary
  };
}

function collectFormDataFromScope(searchScope) {
  const extracted = {};
  const tableDataTemp = {};
  const inputs = collectFillableElements(searchScope);

  inputs.forEach((input) => {
    if (!isFillableElementVisible(input)) return;
    const type = input.type ? input.type.toLowerCase() : "";
    if (["submit", "button", "image", "reset", "hidden", "file", "password"].includes(type)) return;

    let value = "";
    if (input.tagName === "SELECT") {
      value = input.value;
      // Element/Ant 伪装 select：取已选文案
      if (!value) {
        const wrap = input.closest(".el-select, .ant-select");
        const selected = wrap?.querySelector(".el-select__selected-item, .ant-select-selection-item");
        if (selected) value = (selected.innerText || selected.textContent || "").trim();
      }
    } else if (input.type === "checkbox" || input.type === "radio") {
      if (!input.checked) return;
      value = getRadioOptionLabel(input) || input.value || "on";
    } else {
      value = input.value;
    }

    const cleanVal = (value || "").trim();
    if (!cleanVal) return;

    const inTable = input.closest("tr, .table-row, .grid-row, .el-table__row, [role='row']");
    const label = inTable ? findLabelForElementWithTable(input) : findLabelForElement(input);
    if (!label || isDataSuspicious(label, cleanVal)) return;

    if (inTable) {
      // 表头行本身跳过
      if (inTable.querySelector("th") && !inTable.querySelector("td")) return;
      const rowIndex = getRowIndex(inTable);
      if (!tableDataTemp[rowIndex]) tableDataTemp[rowIndex] = {};
      tableDataTemp[rowIndex][label] = cleanVal;
    } else if (!extracted[label]) {
      extracted[label] = cleanVal;
    }
  });

  const tableRows = Object.keys(tableDataTemp)
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => tableDataTemp[k])
    .filter((row) => Object.keys(row).length > 0);

  if (tableRows.length > 0) {
    extracted["_table_rows"] = tableRows;
  }
  return extracted;
}

// 提取当前区域的表单数据（异步版，尊重锁定范围）
function extractPageFormData() {
  return queryFormAction((searchScope) => collectFormDataFromScope(searchScope || document), {});
}

// 辅助包装器：在当前识别/锁定的表单范围内执行
function queryFormAction(actionCallback, defaultRet = {}) {
  return new Promise((resolve) => {
    resolveSearchScope((searchScope) => {
      try {
        const res = actionCallback(searchScope || document);
        resolve(res);
      } catch (e) {
        console.warn("queryFormAction 执行失败:", e);
        resolve(defaultRet);
      }
    });
  });
}

function extractPageFormDataSync() {
  const searchScope = cachedScope.element && document.contains(cachedScope.element)
    ? cachedScope.element
    : document;
  return collectFormDataFromScope(searchScope);
}

function saveSessionDataToProfile() {
  const currentFormValues = extractPageFormDataSync();
  const mergedBatch = { ...pageSessionData, ...currentFormValues };
  // 表格行以当前提取为准（避免 session 扁平字段覆盖）
  if (currentFormValues._table_rows) {
    mergedBatch._table_rows = currentFormValues._table_rows;
  }

  const cleanMergedBatch = {};
  for (const [k, v] of Object.entries(mergedBatch)) {
    if (k === "_table_rows") {
      if (Array.isArray(v) && v.length > 0) cleanMergedBatch[k] = v;
      continue;
    }
    if (!isDataSuspicious(k, v)) {
      cleanMergedBatch[k] = v;
    }
  }

  if (Object.keys(cleanMergedBatch).length > 0) {
    try {
      chrome.runtime.sendMessage({
        action: "SAVE_SUBMITTED_DATA",
        formData: cleanMergedBatch
      }, () => {
        if (chrome.runtime.lastError) return;
        pageSessionData = {};
        setTimeout(analyzeFormAndNotify, 500);
      });
    } catch (err) {
      console.warn("智能表单填充助手：插件上下文失效，跳过融合发送。", err.message);
    }
  }
}

// ==========================================
// 3. 智能匹配与填充算法
// ==========================================
function getSimilarity(s1, s2) {
  s1 = s1.toLowerCase();
  s2 = s2.toLowerCase();
  if (s1 === s2) return 1.0;
  
  if (s1.includes(s2) || s2.includes(s1)) {
    if (Math.min(s1.length, s2.length) >= 2) {
      return 0.85;
    }
  }

  const len1 = s1.length;
  const len2 = s2.length;
  const matrix = Array.from({ length: len1 + 1 }, () => Array(len2 + 1).fill(0));

  for (let i = 0; i <= len1; i++) matrix[i][0] = i;
  for (let j = 0; j <= len2; j++) matrix[0][j] = j;

  for (let i = 1; i <= len1; i++) {
    for (let j = 1; j <= len2; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }

  const maxLen = Math.max(len1, len2);
  return 1.0 - matrix[len1][len2] / maxLen;
}

function checkSynonym(label1, label2) {
  const synonyms = [
    ["企业名称", "企业名", "企业全称", "公司名称", "单位名称", "销售方名称", "公司", "单位"],
    ["入库详细地址", "入库地址"],
    ["出库详细地址", "出库地址"],
    ["详细地址", "联系地址", "地址"],
    ["入库经办人", "经办人", "经手人", "录入人", "经办人姓名", "姓名", "经办"],
    ["交易编号", "交易号", "业务编号", "订单号", "编号"],
    ["经办人/法人电话", "联系电话", "手机号", "电话", "联系方式", "法人电话", "手机"],
    ["入库日期", "入库时间", "填报日期", "填报时间", "日期", "时间"],
    ["品名", "货物名", "货物名称", "商品名", "名称", "物料名"],
    ["危险化学品类别", "危化分类", "危化品分类", "危险类别", "化学品分类", "分类"],
    ["数量", "件数", "吨数", "重量", "数目"],
    ["承运类型", "运输方式", "运输类型", "承运方式"]
  ];
  
  for (const group of synonyms) {
    if (group.includes(label1) && group.includes(label2)) {
      return true;
    }
  }
  return false;
}

function getBestMatchKey(label, keys) {
  if (!label) return null;
  if (keys.includes(label)) return label;

  let bestKey = null;
  let maxSimilarity = 0.0;

  for (const key of keys) {
    if (checkSynonym(label, key)) {
      return key;
    }
    const sim = getSimilarity(label, key);
    if (sim > maxSimilarity) {
      maxSimilarity = sim;
      bestKey = key;
    }
  }

  return maxSimilarity >= 0.5 ? bestKey : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 通过原生 value setter 写入，兼容 React 17+ 受控组件 */
function setNativeInputValue(element, value) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(element, value);
  } else {
    element.value = value;
  }
}

function simulateReactVueInput(element, value, options = {}) {
  if (!element) return;
  const { focus = true } = options;
  if (focus) element.focus();
  const lastValue = element.value;
  setNativeInputValue(element, value);

  const tracker = element._valueTracker;
  if (tracker) {
    tracker.setValue(lastValue);
  }

  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function findOpenDatePickerPanel() {
  return Array.from(
    document.querySelectorAll(".ant-picker-dropdown, .el-picker-panel, .el-date-picker__popper")
  ).find((el) => {
    if (el.classList?.contains("ant-picker-dropdown-hidden")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }) || null;
}

/** 在弹层内安全收拢浮层：点标题等非控件区域，触发 Ant 的 outside-click，不关 Modal */
async function softOutsideClose(fromEl) {
  const shell =
    fromEl?.closest(
      ".ant-modal-content, .ant-drawer-content, .el-dialog, .el-drawer, [role='dialog']"
    ) || null;
  const safe =
    shell?.querySelector(
      ".ant-modal-title, .ant-drawer-title, .el-dialog__title, .el-drawer__title, .ant-modal-header, .ant-drawer-header"
    ) ||
    shell ||
    null;
  if (!safe) return;

  safe.dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window, button: 0 })
  );
  safe.dispatchEvent(
    new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window, button: 0 })
  );
  await sleep(50);
}

function clickMatchingDateCell(panel, dateValue) {
  if (!panel || !dateValue) return false;
  const dm = String(dateValue).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!dm) return false;
  const dayText = String(parseInt(dm[3], 10));
  const dayCells = panel.querySelectorAll(
    ".ant-picker-cell-in-view:not(.ant-picker-cell-disabled) .ant-picker-cell-inner, " +
    ".el-date-table td.available:not(.disabled) span, .el-date-table td.available:not(.disabled)"
  );
  for (const cell of dayCells) {
    if ((cell.textContent || "").trim() === dayText) {
      cell.click();
      return true;
    }
  }
  const selected = panel.querySelector(
    ".ant-picker-cell-selected .ant-picker-cell-inner, .ant-picker-cell-selected"
  );
  if (selected) {
    selected.click();
    return true;
  }
  return false;
}

/** 关闭日期/时间选择器浮层（点选日期格确认，禁止 Esc / 永久 style） */
async function dismissDatePickerPanels(activeElement, dateValue) {
  const panel = findOpenDatePickerPanel();
  const pickerRoot = activeElement?.closest(".ant-picker, .el-date-editor, .el-date-picker");
  const pickerOpen =
    !!pickerRoot &&
    (pickerRoot.classList.contains("ant-picker-focused") ||
      pickerRoot.classList.contains("ant-picker-open") ||
      pickerRoot.classList.contains("is-active"));

  if (!panel && !pickerOpen) return;

  // 点对应日期格：Ant 会确认并自动关闭（Modal 内也安全，不会关弹窗）
  if (panel) {
    clickMatchingDateCell(panel, dateValue);
    await sleep(100);
    panel.querySelector(".ant-picker-ok button")?.click();
    await sleep(40);
  }

  const pickerInput =
    pickerRoot?.querySelector("input") ||
    (activeElement?.closest(".ant-picker, .el-date-editor") ? activeElement : null);
  if (pickerInput) pickerInput.blur();

  // 仍开着：点弹层标题触发 outside-close
  if (findOpenDatePickerPanel()) {
    await softOutsideClose(pickerRoot || activeElement);
  }

  restoreOverlayInlineStyles();
  await sleep(30);
}

function findOpenSelectDropdown() {
  return getVisibleDropdown();
}

/** 清除此前误写在 portal 上的 inline 样式，避免下拉永久失灵 */
function restoreOverlayInlineStyles() {
  document.querySelectorAll(
    ".ant-select-dropdown, .ant-picker-dropdown, .el-select-dropdown, .el-autocomplete-suggestion, .el-picker-panel, .el-date-picker__popper, .el-popper"
  ).forEach((el) => {
    el.style.removeProperty("display");
    el.style.removeProperty("visibility");
    el.style.removeProperty("pointer-events");
  });
}

/** 收拢 Select/AutoComplete：blur + 弹层内 outside-click，不污染 portal */
async function dismissSelectDropdown(activeElement) {
  const selectRoot = activeElement?.closest(
    ".ant-select, .el-select, .el-autocomplete, .ant-select-auto-complete, .ant-auto-complete, .n-base-selection, .ivu-select, .arco-select"
  );

  const searchInput =
    selectRoot?.querySelector("input.ant-select-selection-search-input, input:not([type=hidden])") ||
    (activeElement?.tagName === "INPUT" ? activeElement : null);

  if (searchInput) searchInput.blur();
  await sleep(40);

  const stillOpen =
    selectRoot?.classList.contains("ant-select-open") ||
    !!findOpenSelectDropdown();
  if (stillOpen) {
    await softOutsideClose(selectRoot || activeElement);
  }

  restoreOverlayInlineStyles();
  await sleep(30);
}

/** 整次填充结束后再清一次残留浮层 */
async function dismissAllOpenOverlays(scopeEl) {
  const root = scopeEl || document;
  if (findOpenDatePickerPanel()) {
    const picker = root.querySelector(".ant-picker-open, .ant-picker-focused") || document.activeElement;
    await dismissDatePickerPanels(picker);
  }
  if (findOpenSelectDropdown()) {
    const select =
      root.querySelector(".ant-select-open, .ant-select-focused") || document.activeElement;
    await dismissSelectDropdown(select);
  }
  restoreOverlayInlineStyles();
}

/** 填充期间临时禁用 Modal 遮罩点击，避免误关弹窗；结束后恢复 portal 样式 */
function beginFillGuard() {
  restoreOverlayInlineStyles();

  const maskSaved = Array.from(
    document.querySelectorAll(".ant-modal-mask, .ant-drawer-mask")
  ).map((el) => ({
    el,
    pointerEvents: el.style.pointerEvents
  }));
  maskSaved.forEach(({ el }) => {
    el.style.pointerEvents = "none";
  });

  return () => {
    maskSaved.forEach(({ el, pointerEvents }) => {
      el.style.pointerEvents = pointerEvents;
    });
    restoreOverlayInlineStyles();
  };
}

function setInputValueQuiet(element, value) {
  if (!element) return;
  const lastValue = element.value;
  setNativeInputValue(element, value);
  const tracker = element._valueTracker;
  if (tracker) tracker.setValue(lastValue);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function normalizeProfileValue(raw) {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw[0]?.value ?? null;
  if (typeof raw === "object" && raw !== null && "value" in raw) return raw.value;
  return raw;
}

function getVisibleDropdown() {
  const dropdowns = document.querySelectorAll(
    ".el-select-dropdown, .ant-select-dropdown, .el-autocomplete-suggestion, .el-popper, .ant-select-dropdown-hidden, [role='listbox'], .rc-virtual-list, .ant-cascader-menus"
  );
  return Array.from(dropdowns).reverse().find((el) => {
    if (el.classList?.contains("ant-select-dropdown-hidden")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }) || null;
}

function collectDropdownOptions(root) {
  if (!root) return [];
  const emptyTexts = /^(暂无|无匹配|无数据|not found|no data|no results)/i;
  return Array.from(root.querySelectorAll(
    ".el-select-dropdown__item, .ant-select-item-option, .el-autocomplete-suggestion li, [role='option'], .ant-cascader-menu-item, .el-select-dropdown__item span"
  )).filter((opt) => {
    const text = (opt.innerText || opt.textContent || "").trim();
    return text && isElementVisible(opt) && !emptyTexts.test(text);
  });
}

/** 远程搜索常用：全称无结果时尝试更短关键字 */
function buildSearchKeywords(targetValue) {
  const full = String(targetValue).trim();
  if (!full) return [];
  const keywords = [full];
  const cn = full.replace(/[^\u4e00-\u9fff]/g, "");
  if (cn.length >= 6) keywords.push(cn.slice(0, 4));
  if (cn.length >= 4) keywords.push(cn.slice(0, 3));
  if (cn.length >= 3) keywords.push(cn.slice(0, 2));
  return [...new Set(keywords)];
}

async function typeIntoSearchSelect(searchInput, keyword) {
  searchInput.focus();
  simulateReactVueInput(searchInput, "");
  await sleep(40);
  simulateReactVueInput(searchInput, String(keyword));
  searchInput.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Unidentified" }));
  searchInput.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Unidentified" }));
}

function findBestOption(options, targetValue) {
  let bestOption = null;
  let maxSim = 0;
  const target = String(targetValue).trim();
  options.forEach((opt) => {
    const optText = (opt.innerText || opt.textContent || "").trim();
    if (!optText) return;
    if (optText === target) {
      bestOption = opt;
      maxSim = 1;
      return;
    }
    if (optText.includes(target) || target.includes(optText)) {
      const sim = 0.9;
      if (sim > maxSim) {
        maxSim = sim;
        bestOption = opt;
      }
      return;
    }
    const sim = getSimilarity(optText, target);
    if (sim > maxSim) {
      maxSim = sim;
      bestOption = opt;
    }
  });
  return maxSim >= 0.5 ? bestOption : null;
}

async function waitForMatchingOption(targetValue, timeoutMs = 2200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const dropdown = getVisibleDropdown();
    const best = findBestOption(collectDropdownOptions(dropdown), targetValue);
    if (best) return best;
    await sleep(140);
  }
  return null;
}

function detectControlKind(element) {
  if (!element) return "unknown";

  const host = getComponentHost(element) || (element.matches?.(COMPONENT_HOST_SELECTOR) ? element : null);
  const combo =
    element.getAttribute("role") === "combobox" ? element : host?.querySelector("[role='combobox']") || null;

  if (combo) {
    const readonly =
      combo.readOnly ||
      combo.hasAttribute("readonly") ||
      combo.getAttribute("aria-readonly") === "true";
    const autocomplete = combo.getAttribute("aria-autocomplete");
    if (readonly || autocomplete !== "list") return "complex-select";
    return "search-select";
  }

  if (host?.matches?.(".ant-select, .el-select, .n-base-selection, .ivu-select, .arco-select")) {
    return "complex-select";
  }

  const type = (element.type || "").toLowerCase();
  if (element.closest(".el-autocomplete, .ant-select-auto-complete, [class*='auto-complete'], [class*='autocomplete']")) {
    return "search-select";
  }
  if (element.getAttribute("role") === "combobox" || element.getAttribute("aria-autocomplete") === "list") {
    return "search-select";
  }
  if (element.tagName === "SELECT") return "native-select";
  if (type === "checkbox") return "checkbox";
  if (type === "radio") return "radio";
  if (type === "date" || type === "datetime-local" || type === "time" || type === "month") return "date";
  if (element.closest(".el-date-editor, .ant-picker, .el-date-picker")) return "date-picker";
  if (element.tagName === "TEXTAREA") return "textarea";
  if (element.isContentEditable) return "contenteditable";
  return "text";
}

async function simulateComplexSelect(selectContainer, targetValue) {
  const clickTarget =
    selectContainer.querySelector(".ant-select-selector, .el-input, .el-select__wrapper, .n-base-selection") ||
    selectContainer;
  try {
    restoreOverlayInlineStyles();
    clickTarget.click();
    await sleep(120);

    let best = await waitForMatchingOption(targetValue, 1800);
    if (!best) {
      // 仅可编辑搜索框才输入过滤；readonly combobox 强行写入会破坏组件状态
      const searchInput =
        selectContainer.querySelector(
          "input.ant-select-selection-search-input:not([readonly]), input:not([type=hidden]):not([readonly])"
        ) ||
        document.querySelector(
          ".ant-select-dropdown input:not([readonly]), .el-select-dropdown input:not([readonly])"
        );
      if (searchInput && !searchInput.readOnly && !searchInput.hasAttribute("readonly")) {
        simulateReactVueInput(searchInput, String(targetValue));
        best = await waitForMatchingOption(targetValue, 2000);
      }
    }

    if (best) {
      best.click();
      await sleep(100);
      return { ok: true, method: "complex-select" };
    }
    return { ok: false, method: "complex-select", detail: "下拉中未找到匹配项" };
  } finally {
    await dismissSelectDropdown(selectContainer.querySelector("input") || selectContainer);
  }
}

async function simulateSearchSelect(element, targetValue) {
  const container =
    element.closest(".ant-select, .el-select, .el-autocomplete, .ant-select-auto-complete, [class*='select']") ||
    element.parentElement;
  const opener =
    container?.querySelector(".ant-select-selector, .el-input__wrapper, .el-input, .el-select__wrapper") ||
    element;
  const searchInput =
    container?.querySelector("input.ant-select-selection-search-input, input:not([type=hidden])") ||
    element;

  try {
    opener.click();
    await sleep(80);

    const keywords = buildSearchKeywords(targetValue);
    let best = null;
    for (let i = 0; i < keywords.length; i++) {
      if (i > 0) {
        opener.click();
        await sleep(80);
      }
      await typeIntoSearchSelect(searchInput, keywords[i]);
      best = await waitForMatchingOption(targetValue, i === 0 ? 2600 : 1800);
      if (best) break;
    }

    if (best) {
      best.click();
      await sleep(100);
      return { ok: true, method: "search-select" };
    }

    // 搜索无选项：保留关键字但明确提示未选中（下拉由 finally 收拢）
    const emptyHint = findOpenSelectDropdown()?.textContent || "";
    const noData = /暂无|无匹配|无数据|no data|no result/i.test(emptyHint);
    const cur = (searchInput.value || "").trim();
    if (cur && (cur.includes(String(targetValue)) || getSimilarity(cur, String(targetValue)) >= 0.55)) {
      return {
        ok: true,
        method: "search-type",
        detail: noData
          ? "已输入关键字，远程无匹配项，请手动选择"
          : "已输入关键字，未自动点中选项，请确认"
      };
    }
    return { ok: false, method: "search-select", detail: noData ? "搜索无匹配结果" : "搜索无匹配结果" };
  } finally {
    await dismissSelectDropdown(searchInput);
  }
}

async function fillNativeSelect(element, strVal) {
  const options = Array.from(element.options || []);
  let matched = options.find((opt) => opt.value === strVal || opt.text === strVal);
  if (!matched) {
    let best = null;
    let maxSim = 0;
    options.forEach((opt) => {
      const sim = Math.max(
        getSimilarity(opt.text || "", strVal),
        getSimilarity(opt.value || "", strVal)
      );
      if (sim > maxSim) {
        maxSim = sim;
        best = opt;
      }
    });
    if (best && maxSim >= 0.5) matched = best;
  }
  if (!matched) return { ok: false, method: "native-select", detail: "无匹配选项" };
  element.value = matched.value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
  element.dispatchEvent(new Event("input", { bubbles: true }));
  return { ok: true, method: "native-select" };
}

async function fillDateControl(element, strVal) {
  let v = String(strVal).trim();
  const m = v.match(/(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})/);
  if (m) {
    v = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  const type = (element.type || "").toLowerCase();

  if (type === "date" || type === "month" || type === "datetime-local" || type === "time") {
    setInputValueQuiet(element, v);
    if (!element.value) {
      simulateReactVueInput(element, v, { focus: false });
    }
    await sleep(40);
    await dismissDatePickerPanels(element, v);
    return { ok: !!element.value, method: "date" };
  }

  // Ant/Element：静默写值后，若面板打开则点日期格确认关闭
  setInputValueQuiet(element, v);
  if (!element.value) {
    simulateReactVueInput(element, v, { focus: false });
  }
  await sleep(60);

  let panel = findOpenDatePickerPanel();
  if (!panel) {
    // 部分 Ant Picker 需点开后再点选才会同步表单状态
    const opener = element.closest(".ant-picker") || element;
    opener.click?.();
    await sleep(120);
    panel = findOpenDatePickerPanel();
  }
  if (panel) {
    clickMatchingDateCell(panel, v);
    await sleep(100);
  }

  await dismissDatePickerPanels(element, v);
  return { ok: true, method: "date-picker" };
}

/** 统一填充入口：返回 { ok, method, detail? } */
async function fillInputElement(element, value) {
  if (!element || value === null || value === undefined) {
    return { ok: false, method: "none", detail: "空值" };
  }
  const strVal = String(value);
  const kind = detectControlKind(element);

  try {
    // 仅在有打开的日期/下拉面板时收拢，避免误关 Modal
    if (kind !== "date" && kind !== "date-picker" && findOpenDatePickerPanel()) {
      await dismissDatePickerPanels(document.activeElement);
    }
    if (kind !== "complex-select" && kind !== "search-select" && findOpenSelectDropdown()) {
      await dismissSelectDropdown(document.activeElement);
    }

    if (kind === "complex-select") {
      const box = element.closest(".el-select, .ant-select, .n-base-selection, .ivu-select, .arco-select");
      return await simulateComplexSelect(box || element, strVal);
    }
    if (kind === "search-select") {
      return await simulateSearchSelect(element, strVal);
    }
    if (kind === "native-select") {
      return await fillNativeSelect(element, strVal);
    }
    if (kind === "radio") {
      const name = element.name;
      const group = name
        ? document.querySelectorAll(`input[type=radio][name="${CSS.escape(name)}"]`)
        : [element];
      let hit = null;
      group.forEach((r) => {
        const optionLabel = getRadioOptionLabel(r);
        if (
          r.value === strVal ||
          optionLabel === strVal ||
          getSimilarity(r.value || "", strVal) >= 0.8 ||
          getSimilarity(optionLabel, strVal) >= 0.8
        ) {
          hit = r;
        }
      });
      if (hit) {
        hit.checked = true;
        hit.dispatchEvent(new Event("change", { bubbles: true }));
        hit.dispatchEvent(new Event("click", { bubbles: true }));
        return { ok: true, method: "radio" };
      }
      return { ok: false, method: "radio", detail: "未找到匹配的选项" };
    }
    if (kind === "checkbox") {
      const shouldCheck =
        strVal === "on" ||
        strVal === "true" ||
        strVal === "1" ||
        strVal === element.value ||
        getSimilarity(strVal, element.value || "") >= 0.8;
      element.checked = shouldCheck;
      element.dispatchEvent(new Event("change", { bubbles: true }));
      element.dispatchEvent(new Event("click", { bubbles: true }));
      return { ok: true, method: "checkbox" };
    }
    if (kind === "date" || kind === "date-picker") {
      return await fillDateControl(element, strVal);
    }
    if (kind === "contenteditable") {
      element.focus();
      element.textContent = strVal;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true, method: "contenteditable" };
    }

    simulateReactVueInput(element, strVal);
    element.blur();
    return { ok: true, method: kind === "textarea" ? "textarea" : "text" };
  } catch (err) {
    return { ok: false, method: kind, detail: err.message || "填充异常" };
  }
}

function getElementXPath(element) {
  if (element.id) return `//*[@id="${element.id}"]`;
  if (element === document.body) return element.tagName.toLowerCase();

  let ix = 0;
  const siblings = element.parentNode ? element.parentNode.childNodes : [];
  for (let i = 0; i < siblings.length; i++) {
    const sibling = siblings[i];
    if (sibling === element) {
      return getElementXPath(element.parentNode) + '/' + element.tagName.toLowerCase() + '[' + (ix + 1) + ']';
    }
    if (sibling.nodeType === 1 && sibling.tagName === element.tagName) ix++;
  }
  return "";
}

function getUniqueSelector(element) {
  if (element.id) return `#${CSS.escape(element.id)}`;
  if (element === document.body) return "body";
  
  let path = [];
  let current = element;

  while (current && current.nodeType === Node.ELEMENT_NODE) {
    let tag = current.nodeName.toLowerCase();
    
    if (current.id) {
      path.unshift(`#${CSS.escape(current.id)}`);
      break;
    }
    
    let sibCount = 0;
    let sibIndex = 0;
    let sib = current.parentNode ? current.parentNode.firstChild : null;
    
    while (sib) {
      if (sib.nodeType === Node.ELEMENT_NODE && sib.nodeName === current.nodeName) {
        sibCount++;
        if (sib === current) {
          sibIndex = sibCount;
        }
      }
      sib = sib.nextSibling;
    }
    
    if (sibCount > 1) {
      path.unshift(`${tag}:nth-of-type(${sibIndex})`);
    } else {
      path.unshift(tag);
    }
    
    current = current.parentNode;
  }
  
  return path.join(" > ");
}

/** 最近一次填充的原值快照，供一键撤销 */
let lastFillSnapshot = null;

/** 按字段 label 定位并闪烁高亮（供侧栏失败项点击） */
function highlightFieldByLabel(label) {
  const target = String(label || "").trim();
  if (!target) return false;
  const scope = cachedScope?.element || document;
  const inputs = collectFillableElements(scope);
  let hit = null;
  for (const input of inputs) {
    const lbl = findLabelForElementWithTable(input) || findLabelForElement(input) || "";
    if (lbl === target || lbl.includes(target) || target.includes(lbl)) {
      hit = getComponentHost(input) || input;
      break;
    }
  }
  if (!hit) return false;
  try {
    hit.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) { /* ignore */ }
  const prevOutline = hit.style.outline;
  const prevOffset = hit.style.outlineOffset;
  hit.style.outline = "2px solid #e85d5d";
  hit.style.outlineOffset = "2px";
  setTimeout(() => {
    hit.style.outline = prevOutline;
    hit.style.outlineOffset = prevOffset;
  }, 1600);
  return true;
}

function captureElementValue(el) {
  if (!el) return null;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    if (el.type === "checkbox" || el.type === "radio") {
      return { kind: "check", checked: !!el.checked, value: el.value };
    }
    return { kind: "value", value: el.value ?? "" };
  }
  if (el.isContentEditable) {
    return { kind: "text", value: el.textContent ?? "" };
  }
  return { kind: "value", value: el.value ?? "" };
}

function restoreElementValue(el, snap) {
  if (!el || !snap) return;
  if (snap.kind === "check") {
    el.checked = !!snap.checked;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  if (snap.kind === "text") {
    el.textContent = snap.value ?? "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  setNativeInputValue(el, snap.value ?? "");
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function undoLastFill() {
  if (!lastFillSnapshot?.length) return false;
  let ok = 0;
  for (const item of lastFillSnapshot) {
    try {
      const el = item.selector ? document.querySelector(item.selector) : null;
      if (!el) continue;
      restoreElementValue(el, item.before);
      ok += 1;
    } catch (e) { /* ignore */ }
  }
  lastFillSnapshot = null;
  return ok > 0;
}

// 自动填表执行器（异步，返回填充报告）
function fillPageForm(formData, options = {}) {
  return new Promise((resolve) => {
    const host = window.location.hostname;
    const report = {
      filled: [],
      failed: [],
      skipped: [],
      aiFilled: [],
      generated: [],
      notes: []
    };

    const profileKeys = Object.keys(formData || {}).filter((k) => k !== "_table_rows");
    if (profileKeys.length === 0 && !formData?._table_rows) {
      report.notes.push(options.allowAiOnly ? "字典为空，仅使用 AI 常识生成" : "字典为空");
    }

    const pushResult = (bucket, label, value, method, detail) => {
      report[bucket].push({
        label: label || "(未命名)",
        value: value != null ? String(value).slice(0, 40) : "",
        method: method || "",
        detail: detail || ""
      });
    };

    resolveSearchScope(async (searchScope) => {
      try {
        const result = await new Promise((res) => {
          chrome.storage.local.get(["customRules", "aiApiKey", "aiFallbackEnable"], res);
        });
        if (isOrphaned()) {
          resolve(report);
          return;
        }

        const customRules = result.customRules || {};
        const domainRules = customRules[host] || [];
        const aiApiKey = result.aiApiKey;
        const aiFallbackEnable = result.aiFallbackEnable !== false;
        const aiReady = aiFallbackEnable && !!(aiApiKey && String(aiApiKey).trim());

        if (profileKeys.length === 0 && !formData?._table_rows && !aiReady) {
          report.notes.push("未配置 AI，无法在空字典时填充");
          resolve(report);
          return;
        }

        const inputs = collectFillableElements(searchScope);
        const unmatchedElements = [];

        const hasTableRowsData = Array.isArray(formData["_table_rows"]) && formData["_table_rows"].length > 0;

        // 填充前快照，供撤销
        const snapshot = [];
        inputs.forEach((input) => {
          try {
            snapshot.push({
              selector: getUniqueSelector(input),
              before: captureElementValue(input)
            });
          } catch (e) { /* ignore */ }
        });
        lastFillSnapshot = snapshot;

        const endFillGuard = beginFillGuard();
        try {
        // --- 第一阶段：本地对齐（串行，避免多个下拉互相抢焦点）---
        for (const input of inputs) {
          const type = input.type ? input.type.toLowerCase() : "";
          if (["submit", "button", "image", "reset", "hidden", "file", "password"].includes(type)) continue;
          // 表格明细行由 fillTableRows 统一处理，避免无标签误报跳过
          if (hasTableRowsData && isTableBodyInput(input)) continue;

          const label = findLabelForElementWithTable(input) || "";
          const elementSelector = getUniqueSelector(input);
          const xpath = getElementXPath(input);
          const matchedRule = domainRules.find(r => r.selector === elementSelector || r.xpath === xpath);

          let finalVal = null;
          let matchedKey = null;
          if (matchedRule && formData[matchedRule.mappedLabel] !== undefined) {
            matchedKey = matchedRule.mappedLabel;
            finalVal = normalizeProfileValue(formData[matchedKey]);
          } else if (profileKeys.length > 0) {
            matchedKey = getBestMatchKey(label, profileKeys);
            if (matchedKey && formData[matchedKey] !== undefined) {
              finalVal = normalizeProfileValue(formData[matchedKey]);
            }
          }

          if (finalVal === null || finalVal === undefined || finalVal === "") {
            if (label) {
              unmatchedElements.push({ element: input, label, selector: elementSelector, xpath });
            } else {
              pushResult("skipped", "(无标签)", "", "skip", "无法识别字段名");
            }
            continue;
          }

          const fillRes = await fillInputElement(input, finalVal);
          if (fillRes.ok) {
            pushResult("filled", label || matchedKey, finalVal, fillRes.method, fillRes.detail);
            if (fillRes.detail) report.notes.push(`${label || matchedKey}: ${fillRes.detail}`);
            input.style.outline = "2px dashed #3eb87a";
            setTimeout(() => { input.style.outline = ""; }, 1600);
          } else {
            pushResult("failed", label || matchedKey, finalVal, fillRes.method, fillRes.detail);
          }
          await sleep(60);
        }

        // --- 第二阶段：AI 对齐与常识生成 ---
        if (aiReady && unmatchedElements.length > 0) {
          const pageLabels = unmatchedElements.map(item => item.label);
          const currentValues = extractPageFormDataSync();

          const response = await new Promise((res) => {
            try {
              chrome.runtime.sendMessage({
                action: "GET_AI_ALIGNMENT",
                pageLabels,
                profileKeys,
                currentFormValues: currentValues,
                aiOnlyMode: profileKeys.length === 0
              }, (resp) => {
                if (chrome.runtime.lastError) res(null);
                else res(resp);
              });
            } catch (e) {
              res(null);
            }
          });

          if (response && response.success) {
            const alignment = response.alignment || {};
            const generations = response.generations || {};
            const newRules = [...domainRules];

            for (const item of unmatchedElements) {
              const matchedProfileKey = alignment[item.label];
              if (matchedProfileKey && formData[matchedProfileKey] !== undefined) {
                const val = normalizeProfileValue(formData[matchedProfileKey]);
                if (val !== null && val !== undefined && val !== "") {
                  const fillRes = await fillInputElement(item.element, val);
                  if (fillRes.ok) {
                    pushResult("aiFilled", item.label, val, fillRes.method, `AI对齐→${matchedProfileKey}`);
                    item.element.style.outline = "2px dashed #3eb87a";
                    setTimeout(() => { item.element.style.outline = ""; }, 1600);
                    newRules.push({
                      selector: item.selector,
                      xpath: item.xpath,
                      mappedLabel: matchedProfileKey
                    });
                  } else {
                    pushResult("failed", item.label, val, fillRes.method, fillRes.detail || "AI对齐后写入失败");
                  }
                  await sleep(60);
                  continue;
                }
              }

              if (generations[item.label] !== undefined && generations[item.label] !== null) {
                const generatedVal = String(generations[item.label]).trim();
                if (generatedVal) {
                  const fillRes = await fillInputElement(item.element, generatedVal);
                  if (fillRes.ok) {
                    pushResult("generated", item.label, generatedVal, fillRes.method, "AI常识生成");
                    item.element.style.outline = "2px dashed #c9a45c";
                    setTimeout(() => { item.element.style.outline = ""; }, 2200);
                  } else {
                    pushResult("failed", item.label, generatedVal, fillRes.method, fillRes.detail || "生成值写入失败");
                  }
                  await sleep(60);
                } else {
                  pushResult("skipped", item.label, "", "unmatched", "AI未生成有效值");
                }
              } else {
                pushResult("skipped", item.label, "", "unmatched", "字典无匹配且AI未覆盖");
              }
            }

            customRules[host] = newRules;
            chrome.storage.local.set({ customRules });
          } else {
            const aiError = response?.error || (response ? "AI 未返回有效结果" : "无法连接后台服务");
            unmatchedElements.forEach((item) => {
              pushResult("skipped", item.label, "", "unmatched", `AI 失败：${aiError}`);
            });
            report.notes.push(`AI 对齐/生成未成功：${aiError}`);
          }
        } else {
          unmatchedElements.forEach((item) => {
            pushResult("skipped", item.label, "", "unmatched", aiReady ? "无本地匹配" : "无本地匹配且未开启AI");
          });
          if (!aiReady && unmatchedElements.length > 0) {
            report.notes.push("有未匹配字段，但未配置/未开启 AI 生成");
          }
        }

        // --- 表格行 ---
        const tableRowsData = formData["_table_rows"];
        if (tableRowsData && Array.isArray(tableRowsData) && tableRowsData.length > 0) {
          let existingRows = findTableDataRowsInScope(searchScope);
          if (existingRows.length > 0) {
            if (existingRows.length < tableRowsData.length) {
              const addBtn = findAddRowButton();
              if (addBtn) {
                const need = tableRowsData.length - existingRows.length;
                for (let i = 0; i < need; i++) {
                  addBtn.click();
                  await sleep(120);
                }
                existingRows = findTableDataRowsInScope(searchScope);
              }
            }
            const tableFilled = await fillTableRows(existingRows, tableRowsData);
            report.filled.push(...tableFilled.filled);
            report.failed.push(...tableFilled.failed);
            report.notes.push(`表格行：尝试填充 ${tableRowsData.length} 行`);
          }
        }
        } finally {
          await dismissAllOpenOverlays(searchScope);
          endFillGuard();
        }

        setTimeout(analyzeFormAndNotify, 400);
        resolve(report);
      } catch (err) {
        report.notes.push(`填充过程异常：${err.message || err}`);
        resolve(report);
      }
    });
  });
}

async function fillTableRows(rowElements, rowsData) {
  const filled = [];
  const failed = [];
  for (let rowIndex = 0; rowIndex < rowElements.length; rowIndex++) {
    const row = rowElements[rowIndex];
    const data = rowsData[rowIndex];
    if (!row || !data) continue;

    const dataKeys = Object.keys(data).filter((k) => k !== "_table_rows");
    const rowInputs = row.querySelectorAll("input, textarea, select");
    for (const input of rowInputs) {
      const type = input.type ? input.type.toLowerCase() : "";
      if (["submit", "button", "image", "reset", "hidden", "file", "password"].includes(type)) continue;
      if (!isElementVisible(input)) continue;

      let label = findLabelForElementWithTable(input);
      if (!label) {
        const ph = (input.placeholder || "").trim();
        if (ph && !/^如[：:]/.test(ph)) {
          label = cleanLabelText(ph);
        }
      }

      const matchedKey = getBestMatchKey(label, dataKeys);
      if (!matchedKey || data[matchedKey] === undefined) {
        failed.push({
          label: `行${rowIndex + 1}:${label || "(无标签)"}`,
          value: "",
          method: "skip",
          detail: "列名与字典行字段无法对齐"
        });
        continue;
      }

      const val = normalizeProfileValue(data[matchedKey]);
      if (val === null || val === undefined || val === "") continue;

      const fillRes = await fillInputElement(input, val);
      const item = {
        label: `行${rowIndex + 1}:${label || matchedKey}`,
        value: String(val).slice(0, 40),
        method: fillRes.method,
        detail: fillRes.detail || ""
      };
      if (fillRes.ok) filled.push(item);
      else failed.push(item);
      await sleep(40);
    }
  }
  return { filled, failed };
}

// ==========================================
// 4. 输入框 Focus 悬浮气泡（已停用入口，保留函数以免旧引用报错）
// ==========================================
function showSuggestionsBubble(targetInput) {
  closeSuggestionsBubble();

  const label = findLabelForElement(targetInput);
  if (!label) return;

  const host = window.location.hostname;

  chrome.storage.local.get(["userProfile", "customRules"], (result) => {
    if (isOrphaned()) return;

    const userProfile = result.userProfile || {};
    const customRules = result.customRules || {};
    const domainRules = customRules[host] || [];

    const selector = getUniqueSelector(targetInput);
    const xpath = getElementXPath(targetInput);
    const matchedRule = domainRules.find(r => r.selector === selector || r.xpath === xpath);

    let profileKey = matchedRule ? matchedRule.mappedLabel : getBestMatchKey(label, Object.keys(userProfile));

    if (!profileKey || !userProfile[profileKey] || userProfile[profileKey].length === 0) {
      return;
    }

    const candidates = userProfile[profileKey];

    activeSuggestionContainer = document.createElement("div");
    activeSuggestionContainer.id = "agy-suggestions-container";
    document.body.appendChild(activeSuggestionContainer);

    const shadow = activeSuggestionContainer.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      .bubble {
        position: absolute;
        z-index: 9999999;
        background: rgba(255, 255, 255, 0.9);
        backdrop-filter: blur(16px) saturate(180%);
        border: 1px solid rgba(0, 0, 0, 0.1);
        border-radius: 12px;
        box-shadow: 0 4px 20px rgba(0,0,0,0.12);
        padding: 6px;
        width: max-content;
        max-width: 280px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 13px;
        color: #333;
        animation: slideDown 0.2s cubic-bezier(0.16, 1, 0.3, 1);
      }
      @keyframes slideDown {
        from { transform: translateY(-5px); opacity: 0; }
        to { transform: translateY(0); opacity: 1; }
      }
      .bubble-header {
        font-size: 10px;
        color: #007aff;
        padding: 4px 8px;
        font-weight: 600;
        text-transform: uppercase;
        border-bottom: 1px solid rgba(0,0,0,0.05);
        margin-bottom: 4px;
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .suggestion-item {
        padding: 8px 10px;
        border-radius: 6px;
        cursor: pointer;
        display: flex;
        justify-content: space-between;
        align-items: center;
        transition: background 0.15s;
        gap: 12px;
      }
      .suggestion-item:hover {
        background: rgba(0, 122, 255, 0.1);
        color: #007aff;
      }
      .val-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: 500;
      }
      .shortcut {
        font-size: 10px;
        color: #aeaeb2;
        background: rgba(0,0,0,0.05);
        padding: 2px 5px;
        border-radius: 4px;
        font-family: monospace;
      }
      .suggestion-item:hover .shortcut {
        background: rgba(0,122,255,0.15);
        color: #007aff;
      }
    `;
    shadow.appendChild(style);

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    
    const rect = targetInput.getBoundingClientRect();
    const scrollTop = window.scrollY || document.documentElement.scrollTop;
    const scrollLeft = window.scrollX || document.documentElement.scrollLeft;
    
    bubble.style.top = `${rect.bottom + scrollTop + 6}px`;
    bubble.style.left = `${rect.left + scrollLeft}px`;

    let htmlContent = `<div class="bubble-header">✨ AI 智能推荐 - ${profileKey}</div>`;
    
    candidates.slice(0, 3).forEach((item, idx) => {
      htmlContent += `
        <div class="suggestion-item" data-val="${encodeURIComponent(item.value)}">
          <span class="val-text">${item.value}</span>
          <span class="shortcut">Ctrl+${idx + 1}</span>
        </div>
      `;
    });

    bubble.innerHTML = htmlContent;
    shadow.appendChild(bubble);

    shadow.querySelectorAll(".suggestion-item").forEach(item => {
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const val = decodeURIComponent(item.getAttribute("data-val"));
        simulateReactVueInput(targetInput, val);
        closeSuggestionsBubble();
      });
    });

    targetInput.addEventListener("blur", onInputBlurClose);
  });
}

function onInputBlurClose() {
  setTimeout(() => {
    closeSuggestionsBubble();
  }, 150);
}

function closeSuggestionsBubble() {
  if (activeFocusedInput) {
    activeFocusedInput.removeEventListener("blur", onInputBlurClose);
  }
  if (activeSuggestionContainer) {
    activeSuggestionContainer.remove();
    activeSuggestionContainer = null;
  }
  setTimeout(analyzeFormAndNotify, 300);
}

// ==========================================
// 5. 右键快捷精确绑定
// ==========================================
function handleQuickPromptBinding(targetElement) {
  const detectedLabel = findLabelForElement(targetElement) || "";
  
  const finalLabel = prompt(
    `【智能字段精准映射绑定】\n您正在将当前网页的输入框进行规则绑定。\n\n当前提取的 Label: "${detectedLabel}"\n请输入要绑定在画像数据库中的字段 Key 名称（如: 企业名称、经办人）：`,
    detectedLabel
  );

  if (finalLabel === null) return;
  
  const cleanLabel = finalLabel.trim();
  if (!cleanLabel) {
    alert("绑定的字段名不能为空！");
    return;
  }

  const host = window.location.hostname;
  const selector = getUniqueSelector(targetElement);
  const xpath = getElementXPath(targetElement);

  chrome.storage.local.get(["customRules"], (result) => {
    if (isOrphaned()) return;
    const customRules = result.customRules || {};
    if (!customRules[host]) customRules[host] = [];

    customRules[host] = customRules[host].filter(r => r.selector !== selector && r.xpath !== xpath);
    customRules[host].push({ selector, xpath, mappedLabel: cleanLabel });

    chrome.storage.local.set({ customRules: customRules }, () => {
      chrome.storage.local.get(["userProfile"], (profRes) => {
        if (isOrphaned()) return;
        const userProfile = profRes.userProfile || {};
        if (userProfile[cleanLabel] && userProfile[cleanLabel].length > 0) {
          simulateReactVueInput(targetElement, userProfile[cleanLabel][0].value);
        }
      });
      
      targetElement.style.outline = "2px solid #007aff";
      setTimeout(() => { targetElement.style.outline = ""; }, 1000);
      setTimeout(analyzeFormAndNotify, 500);
    });
  });
}

// ==========================================
// 6. 圈选区域交互（手动纠正自动识别结果）
// ==========================================
function startPickerMode() {
  if (isOrphaned()) return;
  if (!IS_TOP) return; // 圈选引导条仅顶层
  // 已在圈选中：再次触发视为取消
  if (pickerModeActive) {
    cancelPickerMode();
    return;
  }
  pickerModeActive = true;

  const guideDiv = document.createElement("div");
  guideDiv.id = "agy-picker-guide";
  guideDiv.style.cssText = `
    position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
    background: rgba(18, 26, 34, 0.96); backdrop-filter: blur(10px);
    color: #e8eef4; padding: 10px 12px 10px 16px; border-radius: 12px;
    font-size: 13px; font-weight: 600; z-index: 999999;
    box-shadow: 0 8px 24px rgba(0,0,0,0.35);
    border: 1px solid rgba(148, 173, 194, 0.28);
    display: flex; align-items: center; gap: 12px;
    pointer-events: auto; max-width: calc(100vw - 32px);
    font-family: system-ui, -apple-system, "PingFang SC", sans-serif;
  `;
  guideDiv.innerHTML = `
    <span style="line-height:1.35;">点击要填充的表单区域 · Esc 取消</span>
    <button type="button" id="agy-picker-cancel" style="
      flex-shrink:0; border:1px solid rgba(232,93,93,0.45); background:rgba(232,93,93,0.14);
      color:#e85d5d; border-radius:8px; padding:6px 12px; font-size:12px; font-weight:700;
      cursor:pointer; font-family:inherit;
    ">取消</button>
  `;
  document.body.appendChild(guideDiv);

  const cancelBtn = document.getElementById("agy-picker-cancel");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      cancelPickerMode();
    }, true);
  }

  document.addEventListener("mouseover", onPickerMouseOver, true);
  document.addEventListener("mouseout", onPickerMouseOut, true);
  document.addEventListener("click", onPickerClick, true);
  document.addEventListener("keydown", onPickerKeyDown, true);

  try {
    chrome.runtime.sendMessage({ action: "PICKER_MODE_CHANGED", active: true }, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {}
}

function cancelPickerMode() {
  if (currentHoveredElement) {
    currentHoveredElement.style.outline = originalOutlineStyle;
    currentHoveredElement = null;
  }
  stopPickerMode();
  // 取消后恢复当前识别/锁定高亮，不改写手动范围
  if (assistantActive) {
    restoreScopeHighlight();
  }
  try {
    chrome.runtime.sendMessage({ action: "PICKER_MODE_CHANGED", active: false, cancelled: true }, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {}
}

function stopPickerMode() {
  pickerModeActive = false;
  document.removeEventListener("mouseover", onPickerMouseOver, true);
  document.removeEventListener("mouseout", onPickerMouseOut, true);
  document.removeEventListener("click", onPickerClick, true);
  document.removeEventListener("keydown", onPickerKeyDown, true);

  const guide = document.getElementById("agy-picker-guide");
  if (guide) guide.remove();
}

function onPickerKeyDown(e) {
  if (!pickerModeActive) return;
  if (e.key === "Escape" || e.key === "Esc") {
    e.preventDefault();
    e.stopPropagation();
    cancelPickerMode();
  }
}

function onPickerMouseOver(e) {
  e.stopPropagation();
  if (e.target.closest("#agy-picker-guide")) return;
  const target = e.target.closest("form, table, .form-container, .table-container, [role='dialog'], .ant-modal-content, .el-dialog, div");
  if (!target || target === document.body || target === document.documentElement) return;
  if (target.id && target.id.startsWith("agy-")) return;

  if (currentHoveredElement !== target) {
    if (currentHoveredElement) {
      currentHoveredElement.style.outline = originalOutlineStyle;
    }
    currentHoveredElement = target;
    originalOutlineStyle = target.style.outline;
    target.style.outline = "2px dashed #3eb87a";
  }
}

function onPickerMouseOut(e) {
  if (currentHoveredElement && e.target === currentHoveredElement) {
    currentHoveredElement.style.outline = originalOutlineStyle;
    currentHoveredElement = null;
  }
}

function onPickerClick(e) {
  // 点取消按钮由按钮自己处理
  if (e.target.closest("#agy-picker-guide")) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  e.preventDefault();
  e.stopPropagation();

  if (currentHoveredElement) {
    const selectedEl = currentHoveredElement;
    const selector = getUniqueSelector(selectedEl);
    selectedEl.style.outline = originalOutlineStyle;
    currentHoveredElement = null;

    persistPageScope(selector, "manual", () => {
      stopPickerMode();
      const record = { selector, source: "manual" };
      applyCachedScope(selectedEl, record);
      restoreScopeHighlightFromRecord(record);
      analyzeFormAndNotify();
      try {
        chrome.runtime.sendMessage({ action: "PICKER_MODE_CHANGED", active: false, cancelled: false }, () => {
          void chrome.runtime.lastError;
        });
      } catch (err) {}
    });
  } else {
    // 点空白处不强制结束，避免误触；用户可用取消 / Esc
  }
}

function restoreScopeHighlight() {
  if (isOrphaned()) return;
  resolveSearchScope((_el, record) => {
    restoreScopeHighlightFromRecord(record);
  });
}

function clearPickerScopeDOM() {
  const badge = document.getElementById("agy-scope-badge");
  if (badge) badge.remove();

  const elements = document.querySelectorAll(".agy-locked-scope");
  elements.forEach(el => {
    el.classList.remove("agy-locked-scope");
    el.style.outline = "";
    el.style.outlineOffset = "";
  });
}

function clearPickerScope() {
  // 清除本页手动锁定，恢复自动识别
  if (isOrphaned()) return;
  const pageKey = getPageKey();
  chrome.storage.local.get(["formScopeMap"], (res) => {
    const map = { ...(res.formScopeMap || {}) };
    delete map[pageKey];
    lastPersistedScopeKey = "";
    chrome.storage.local.set({ formScopeMap: map }, () => {
      chrome.storage.local.remove(["selectedFormSelector"], () => {
        clearPickerScopeDOM();
        refreshFormScopeAndAnalyze();
      });
    });
  });
}
