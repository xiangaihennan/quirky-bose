// sidepanel.js - FormPilot AI 侧边栏逻辑

let currentEditingFieldKey = null;
let scopeSyncTimer = null;
let scopeSyncSeq = 0;
let fieldSearchQuery = "";
let confirmResolver = null;
let frameMatchCache = new Map(); // frameId -> payload，用于多 frame 合并预览
let canUndoFill = false;
let alignReadyExpanded = false;

document.addEventListener("DOMContentLoaded", () => {
  initPanel();
});

function isDirtyProfileKey(key) {
  if (!key || key === "_table_rows") return false;
  const t = String(key).trim();
  if (t.length > 30) return true;
  if (/^(请(?:输入|选择|填写)|如[：:]|例如|示例)/.test(t)) return true;
  return false;
}

function isDirtyProfileValue(val) {
  const t = String(val ?? "").trim();
  if (!t) return true;
  if (/^(请(?:输入|选择|填写)|如[：:]|例如|示例)/.test(t)) return true;
  return false;
}

function getStorage(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

function setStorage(data) {
  return new Promise((resolve) => chrome.storage.local.set(data, resolve));
}

/** 确保多档案结构存在，并返回当前档案数据 */
async function loadActiveProfile() {
  const res = await getStorage(["userProfile", "profiles", "activeProfileId", "profileSchemaVersion"]);
  if (res.profiles && typeof res.profiles === "object" && Object.keys(res.profiles).length > 0) {
    const id =
      res.activeProfileId && res.profiles[res.activeProfileId]
        ? res.activeProfileId
        : Object.keys(res.profiles)[0];
    const data = res.profiles[id]?.data || {};
    // 镜像到 userProfile，供 content.js 兼容读取
    if (JSON.stringify(res.userProfile || {}) !== JSON.stringify(data)) {
      await setStorage({ userProfile: data, activeProfileId: id });
    }
    return { id, name: res.profiles[id]?.name || id, data, profiles: res.profiles };
  }

  const legacy = res.userProfile || {};
  const profiles = {
    default: { name: "默认档案", data: legacy, updatedAt: Date.now() }
  };
  await setStorage({
    profiles,
    activeProfileId: "default",
    userProfile: legacy,
    profileSchemaVersion: 1
  });
  return { id: "default", name: "默认档案", data: legacy, profiles };
}

async function saveActiveProfileData(data, profileState) {
  const id = profileState?.id || "default";
  const profiles = { ...(profileState?.profiles || {}) };
  profiles[id] = {
    name: profiles[id]?.name || profileState?.name || "默认档案",
    data,
    updatedAt: Date.now()
  };
  await setStorage({ userProfile: data, profiles, activeProfileId: id });
}

/** 打开侧边栏时清掉误学的占位 Key/Value */
async function scrubDirtyProfileKeys() {
  const state = await loadActiveProfile();
  const profile = state.data || {};
  let changed = false;
  const next = {};

  for (const [k, v] of Object.entries(profile)) {
    if (k === "_table_rows") {
      next[k] = v;
      continue;
    }
    if (isDirtyProfileKey(k)) {
      changed = true;
      continue;
    }
    if (Array.isArray(v)) {
      const cleaned = v.filter((item) => !isDirtyProfileValue(item?.value));
      if (cleaned.length !== v.length) changed = true;
      if (cleaned.length > 0) next[k] = cleaned;
      else changed = true;
    } else if (!isDirtyProfileValue(v)) {
      next[k] = v;
    } else {
      changed = true;
    }
  }

  if (changed) {
    await saveActiveProfileData(next, state);
    updateFieldsList();
  }
}

function showToastStatus(text, type = "is-success") {
  const statusBar = document.getElementById("fill-status-bar");
  if (!statusBar) return;
  statusBar.style.opacity = "0";
  statusBar.className = `status-bar ${type}`;
  statusBar.innerText = text;
  statusBar.style.display = "block";
  requestAnimationFrame(() => {
    statusBar.style.opacity = "1";
  });
}

function setUndoVisible(visible) {
  canUndoFill = !!visible;
  const btn = document.getElementById("btn-undo-fill");
  if (btn) btn.classList.toggle("is-visible", canUndoFill);
}

function setFillLoading(loading) {
  const btn = document.getElementById("btn-fill");
  const label = document.getElementById("btn-fill-label");
  if (!btn) return;
  btn.classList.toggle("is-loading", !!loading);
  btn.disabled = !!loading;
  if (label) label.textContent = loading ? "填充中…" : "一键自动填充";
}

function askConfirm(message) {
  return new Promise((resolve) => {
    const bar = document.getElementById("confirm-bar");
    const msg = document.getElementById("confirm-message");
    if (!bar || !msg) {
      resolve(window.confirm(message));
      return;
    }
    if (confirmResolver) confirmResolver(false);
    confirmResolver = resolve;
    msg.textContent = message;
    bar.classList.add("is-visible");
  });
}

function closeConfirm(result) {
  const bar = document.getElementById("confirm-bar");
  if (bar) bar.classList.remove("is-visible");
  if (confirmResolver) {
    const r = confirmResolver;
    confirmResolver = null;
    r(!!result);
  }
}

function initPanel() {
  chrome.runtime.connect({ name: "formpilot-sidepanel" });
  scrubDirtyProfileKeys();

  document.getElementById("btn-settings").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  document.getElementById("confirm-ok")?.addEventListener("click", () => closeConfirm(true));
  document.getElementById("confirm-cancel")?.addEventListener("click", () => closeConfirm(false));

  updateFieldsList();
  updateProfileSelect();
  updateCustomRulesList();
  updateAutoFillButton();

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.userProfile || changes.profiles || changes.activeProfileId) {
      updateFieldsList();
      updateProfileSelect();
      if (currentEditingFieldKey) refreshModalValues(currentEditingFieldKey);
    }
    if (changes.customRules) updateCustomRulesList();
    if (changes.autoFillHosts) updateAutoFillButton();
  });

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "UPDATE_PAGE_MATCH_STATUS") {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const activeId = tabs[0]?.id;
        if (sender.tab?.id && activeId && sender.tab.id !== activeId) {
          sendResponse({ success: false, ignored: true });
          return;
        }

        const frameId = sender.frameId ?? (request.isTop ? 0 : Date.now());
        frameMatchCache.set(frameId, request);

        // 合并多 frame 预览
        let matches = [];
        let unmatches = [];
        let tableAnalysis = null;
        let bestScope = null;
        let bestHint = -1;
        for (const payload of frameMatchCache.values()) {
          if (Array.isArray(payload.matches)) matches = matches.concat(payload.matches);
          if (Array.isArray(payload.unmatches)) unmatches = unmatches.concat(payload.unmatches);
          const hint = Number(payload.fieldHint) || 0;
          if (hint > bestHint) {
            bestHint = hint;
            if (payload.scope) bestScope = payload.scope;
            if (payload.tableAnalysis) tableAnalysis = payload.tableAnalysis;
          }
        }

        if (bestScope) updateScopeStatusBar(bestScope);
        renderAlignmentPreview(matches, unmatches, tableAnalysis);
        sendResponse({ success: true });
      });
      return true;
    }
    if (request.action === "ACTIVE_TAB_CHANGED") {
      frameMatchCache.clear();
      if (request.tabId) scheduleScopeSync(request.tabId);
      sendResponse({ success: true });
    }
    if (request.action === "PICKER_MODE_CHANGED") {
      setPickerButtonState(!!request.active);
      sendResponse({ success: true });
    }
  });

  document.getElementById("btn-fill").addEventListener("click", performFillForm);
  document.getElementById("btn-undo-fill")?.addEventListener("click", performUndoFill);
  document.getElementById("btn-toggle-autofill")?.addEventListener("click", toggleAutoFillForCurrentHost);
  document.getElementById("btn-picker").addEventListener("click", startElementPicker);
  document.getElementById("btn-clear-scope").addEventListener("click", clearElementPickerScope);
  document.getElementById("btn-refresh-scope").addEventListener("click", refreshScopeWithoutReload);
  document.getElementById("btn-clear-profile")?.addEventListener("click", () => {
    closeDictMenu();
    clearUserProfileProfile();
  });
  document.getElementById("btn-export-profile")?.addEventListener("click", () => {
    closeDictMenu();
    exportProfile();
  });
  document.getElementById("btn-import-profile")?.addEventListener("click", () => {
    closeDictMenu();
    document.getElementById("import-file-input")?.click();
  });
  document.getElementById("import-file-input")?.addEventListener("change", importProfileFromFile);
  document.getElementById("profile-select")?.addEventListener("change", onProfileSelectChange);
  document.getElementById("btn-profile-add")?.addEventListener("click", addProfile);
  document.getElementById("btn-profile-del")?.addEventListener("click", () => {
    closeDictMenu();
    deleteProfile();
  });
  document.getElementById("btn-dict-more")?.addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("dict-more-menu")?.classList.toggle("is-open");
  });
  document.addEventListener("click", () => closeDictMenu());
  document.getElementById("fill-report-toggle")?.addEventListener("click", () => {
    document.getElementById("fill-report")?.classList.toggle("is-collapsed");
  });
  document.getElementById("align-section-toggle")?.addEventListener("click", () => {
    const card = document.getElementById("align-card");
    if (!card) return;
    const nextCollapsed = !card.classList.contains("is-collapsed");
    card.classList.toggle("is-collapsed", nextCollapsed);
    try {
      localStorage.setItem("fp_align_open", nextCollapsed ? "0" : "1");
    } catch (e) { /* ignore */ }
  });
  document.getElementById("rules-section-toggle")?.addEventListener("click", () => {
    document.getElementById("custom-rules-section")?.classList.toggle("is-collapsed");
  });
  document.getElementById("field-search")?.addEventListener("input", (e) => {
    fieldSearchQuery = e.target.value.trim().toLowerCase();
    updateFieldsList();
  });
  setUndoVisible(false);

  document.getElementById("btn-close-modal").addEventListener("click", closeValueManager);
  document.getElementById("value-manager-overlay").addEventListener("click", closeValueManager);
  document.getElementById("btn-field-delete-all").addEventListener("click", deleteEntireField);

  // Modal Esc + 简易 focus trap
  document.addEventListener("keydown", (e) => {
    const modal = document.getElementById("value-manager-modal");
    if (!modal?.classList.contains("active")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeValueManager();
      return;
    }
    if (e.key === "Tab") {
      const focusables = modal.querySelectorAll("button, input, [href], select, textarea, [tabindex]:not([tabindex='-1'])");
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  updateScopeStatusBar({ text: "填充范围：识别中…", locked: false, source: null });
  getActiveTab().then((tab) => {
    if (tab?.id) scheduleScopeSync(tab.id);
  });

  if (chrome.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener(({ tabId }) => {
      frameMatchCache.clear();
      // 通知 background：ensure 注入并激活新 tab
      chrome.runtime.sendMessage({ action: "ACTIVATE_TAB", tabId }, () => {
        void chrome.runtime.lastError;
        scheduleScopeSync(tabId);
      });
      updateCustomRulesList();
      updateAutoFillButton();
    });
  }
  if (chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.status !== "complete" || !tab.active) return;
      frameMatchCache.clear();
      chrome.runtime.sendMessage({ action: "ACTIVATE_TAB", tabId }, () => {
        void chrome.runtime.lastError;
        scheduleScopeSync(tabId);
      });
      updateCustomRulesList();
      updateAutoFillButton();
    });
  }
}

function relayTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ action: "RELAY_TO_TAB", tabId, message }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response);
      }
    });
  });
}

async function syncScopeStatusFromActiveTab() {
  const tab = await getActiveTab();
  if (!tab?.id || (tab.url && (tab.url.startsWith("chrome://") || tab.url.startsWith("chrome-extension://")))) {
    updateScopeStatusBar({ text: "填充范围：等待可填报页面", locked: false, source: null });
    return false;
  }
  try {
    const response = await relayTabMessage(tab.id, { action: "GET_CURRENT_SCOPE" });
    if (!response?.description) {
      updateScopeStatusBar({
        text: "填充范围：未连接，请点击重新识别",
        locked: false,
        source: null
      });
      return false;
    }
    updateScopeStatusBar(response.description);
    return true;
  } catch (e) {
    updateScopeStatusBar({
      text: "填充范围：未连接，请点击重新识别",
      locked: false,
      source: null
    });
    return false;
  }
}

function sendTabMessage(tabId, message) {
  return relayTabMessage(tabId, message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduleScopeSync(tabId) {
  if (!tabId) return;
  clearTimeout(scopeSyncTimer);
  scopeSyncTimer = setTimeout(() => {
    recognizeFormScopeOnTab(tabId);
  }, 120);
}

async function ensureContentScript(tabId) {
  if (!tabId) return false;
  try {
    const res = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: "ENSURE_TAB_READY", tabId }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(response);
        }
      });
    });
    return !!res?.success;
  } catch (e) {
    // 回退：侧栏本地点 ping / 注入
    try {
      await relayTabMessage(tabId, { action: "PING" });
      return true;
    } catch (e2) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ["content.js"]
        });
        await sleep(200);
        await relayTabMessage(tabId, { action: "PING" });
        return true;
      } catch (e3) {
        return false;
      }
    }
  }
}

async function refreshScopeWithoutReload() {
  const tab = await getActiveTab();
  if (!tab?.id) {
    showToastStatus("无法获取当前活动网页。", "is-warn");
    return;
  }
  await recognizeFormScopeOnTab(tab.id);
}

async function recognizeFormScopeOnTab(tabId) {
  const btn = document.getElementById("btn-refresh-scope");
  const seq = ++scopeSyncSeq;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.id) return;
  if (tab.url && (tab.url.startsWith("chrome://") || tab.url.startsWith("chrome-extension://"))) {
    updateScopeStatusBar({ text: "填充范围：等待可填报页面", locked: false, source: null });
    return;
  }

  const active = await getActiveTab();
  if (active?.id !== tabId) return;

  if (btn) btn.disabled = true;
  updateScopeStatusBar({ text: "填充范围：识别中…", locked: false, source: null });

  try {
    const ready = await ensureContentScript(tabId);
    if (!ready) {
      updateScopeStatusBar({
        text: "填充范围：未连接，请刷新浏览器标签页后重试",
        locked: false,
        source: null
      });
      return;
    }

    await sleep(80);
    const response = await sendTabMessage(tabId, { action: "REFRESH_SCOPE_AND_ANALYZE" });
    if (seq !== scopeSyncSeq) return;

    if (!response?.success && !response?.description) {
      updateScopeStatusBar({
        text: "填充范围：识别失败，请稍后再试",
        locked: false,
        source: null
      });
      return;
    }
    if (response.description) updateScopeStatusBar(response.description);
    if (
      response.matches !== undefined ||
      response.unmatches !== undefined ||
      response.tableAnalysis !== undefined
    ) {
      renderAlignmentPreview(
        response.matches || [],
        response.unmatches || [],
        response.tableAnalysis || null
      );
    }
  } catch (err) {
    if (seq !== scopeSyncSeq) return;
    updateScopeStatusBar({
      text: "填充范围：未连接，请点击重新识别",
      locked: false,
      source: null
    });
  } finally {
    if (seq === scopeSyncSeq && btn) btn.disabled = false;
  }
}

function closeDictMenu() {
  document.getElementById("dict-more-menu")?.classList.remove("is-open");
}

function humanizeScopeText(scopeMeta) {
  if (!scopeMeta) return { text: "填充范围：全页扫描", detail: "" };
  if (typeof scopeMeta === "string") {
    const cleanName = scopeMeta.split(" > ").pop();
    return { text: "已手动锁定表单区域", detail: cleanName };
  }
  let text = scopeMeta.text || "填充范围：全页扫描";
  // 去掉历史技术 selector 展示：自动识别：[ #xxx ]
  text = text.replace(/：[ \t]*\[[^\]]+\]\s*$/, "");
  if (/^自动识别$/.test(text.trim()) || text.includes("[ #") || text.includes("[.")) {
    text = "自动识别表单区域";
  }
  if (/^手动锁定$/.test(text.trim())) text = "已手动锁定表单区域";
  return { text, detail: scopeMeta.detail || "" };
}

function updateScopeStatusBar(scopeMeta) {
  const infoEl = document.getElementById("scope-info-text");
  const textEl = document.querySelector("#scope-info-text span");
  const clearBtn = document.getElementById("btn-clear-scope");
  const card = document.getElementById("scope-status-card");
  if (!textEl || !card) return;

  const { text, detail } = humanizeScopeText(scopeMeta);
  textEl.innerText = text;
  if (infoEl) infoEl.title = detail ? `选择器：${detail}` : text;

  if (!scopeMeta) {
    card.classList.remove("is-locked");
    clearBtn.style.display = "none";
    return;
  }

  if (typeof scopeMeta === "string") {
    card.classList.add("is-locked");
    clearBtn.style.display = "block";
    clearBtn.textContent = "恢复自动识别";
    return;
  }

  if (scopeMeta.locked) card.classList.add("is-locked");
  else card.classList.remove("is-locked");

  if (scopeMeta.source === "manual") {
    clearBtn.style.display = "block";
    clearBtn.textContent = "恢复自动识别";
  } else {
    clearBtn.style.display = "none";
  }
}

async function startElementPicker() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    showToastStatus("无法获取当前活动网页。", "is-warn");
    return;
  }

  if (
    tab.url &&
    (tab.url.startsWith("chrome://") ||
      tab.url.startsWith("chrome-extension://") ||
      tab.url.startsWith("edge://"))
  ) {
    showToastStatus("圈选失败：系统页禁止运行选择器。", "is-warn");
    return;
  }

  try {
    const ready = await ensureContentScript(tab.id);
    if (!ready) {
      showToastStatus("无法连接当前网页，请刷新后重试", "is-warn");
      setPickerButtonState(false);
      return;
    }
    await relayTabMessage(tab.id, { action: "START_ELEMENT_PICKER" });
  } catch (err) {
    console.warn("启动范围纠正异常：", err.message);
    showToastStatus("无法启动圈选，请确保网页加载完成。", "is-warn");
    setPickerButtonState(false);
  }
}

function setPickerButtonState(active) {
  const btn = document.getElementById("btn-picker");
  if (!btn) return;
  if (active) {
    btn.classList.add("is-picking");
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>
      取消圈选
    `;
  } else {
    btn.classList.remove("is-picking");
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"/><path d="M13 13l6 6"/></svg>
      圈选表单区域
    `;
  }
}

async function clearElementPickerScope() {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  try {
    await relayTabMessage(tab.id, { action: "CLEAR_ELEMENT_PICKER_HIGHLIGHT" });
  } catch (e) { /* ignore */ }
  setTimeout(() => {
    getActiveTab().then((t) => {
      if (t?.id) recognizeFormScopeOnTab(t.id);
    });
  }, 200);
}

async function clearUserProfileProfile() {
  const ok = await askConfirm("确定要清空当前档案的全部填报字典吗？");
  if (!ok) return;
  const state = await loadActiveProfile();
  await saveActiveProfileData({}, state);
  showToastStatus("已清空当前档案字典", "is-success");
  updateFieldsList();
  triggerPageAnalysis();
}

async function triggerPageAnalysis() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return;
  if (tab.url && (tab.url.startsWith("chrome://") || tab.url.startsWith("chrome-extension://"))) return;
  try {
    await relayTabMessage(tab.id, { action: "TRIGGER_FORM_ANALYSIS" });
  } catch (err) {
    console.warn("主动分析表单请求发生异常：", err.message);
  }
}

function renderAlignmentPreview(matches, unmatches, tableAnalysis) {
  const container = document.getElementById("preview-list-container");
  const summaryEl = document.getElementById("align-summary");
  const card = document.getElementById("align-card");
  if (!container) return;

  const pageItems = tableAnalysis?.pageItems || [];
  const pendingSummary = tableAnalysis?.pendingSummary || null;
  const readyItems = matches || [];
  const pendingItems = unmatches || [];
  const tableReady = pageItems.filter((i) => i.status === "ready" || !i.status || i.status === "match");
  const tablePending = pageItems.filter((i) => i.status === "unmatch" || i.status === "no_dict");
  const tableRows = Number(tableAnalysis?.pageRowCount) || 0;
  const readyCount = readyItems.length + tableReady.length;
  const pendingCount = pendingItems.length + tablePending.length;
  const hasAnything = readyCount > 0 || pendingCount > 0 || tableRows > 0 || !!pendingSummary;

  if (summaryEl) {
    summaryEl.textContent = hasAnything
      ? `已就绪 ${readyCount} · 待生成 ${pendingCount}${tableRows ? ` · 表格 ${tableRows} 行` : ""}`
      : "当前范围内未检测到表单元素";
  }

  // 默认：有未就绪则展开；全就绪则折叠（可被 localStorage 覆盖）
  if (card) {
    let openPref = null;
    try {
      openPref = localStorage.getItem("fp_align_open");
    } catch (e) { /* ignore */ }
    const shouldOpen = openPref === "1" ? true : openPref === "0" ? false : pendingCount > 0;
    card.classList.toggle("is-collapsed", !shouldOpen);
  }

  if (!hasAnything) {
    container.innerHTML = `<div class="preview-empty">当前范围内未检测到表单元素</div>`;
    return;
  }

  container.innerHTML = "";

  // 未就绪始终展示
  pendingItems.forEach((item) => {
    const el = document.createElement("div");
    el.className = "preview-item";
    el.innerHTML = `
      <span class="preview-label">🏷️ ${escapeHtml(item.label)}</span>
      <span class="preview-badge badge-ai">待生成</span>
    `;
    container.appendChild(el);
  });

  tablePending.forEach((item) => {
    const el = document.createElement("div");
    el.className = "preview-item preview-item-table";
    el.innerHTML = `
      <span class="preview-label">📋 ${escapeHtml(item.label)}</span>
      <span class="preview-badge badge-ai">${item.status === "no_dict" ? "无字典数据" : "列未对齐"}</span>
    `;
    container.appendChild(el);
  });

  if (tableRows > 0) {
    const allTableReady = tablePending.length === 0;
    const el = document.createElement("div");
    el.className = "preview-item preview-item-table";
    el.innerHTML = `
      <span class="preview-label">📋 货物明细：${tableRows} 行${allTableReady ? "已对齐" : "部分未对齐"}</span>
      <span class="preview-badge ${allTableReady ? "badge-ready" : "badge-ai"}">${allTableReady ? "已就绪" : "需关注"}</span>
    `;
    container.appendChild(el);
  }

  if (pendingSummary) {
    const el = document.createElement("div");
    el.className = "preview-item preview-item-table preview-item-pending";
    el.innerHTML = `
      <span class="preview-label">📋 字典待写入 ${pendingSummary.count} 行</span>
      <span class="preview-badge badge-table-add">${escapeHtml(pendingSummary.hint || "")}</span>
    `;
    container.appendChild(el);
  }

  // 已就绪折叠组
  if (readyItems.length > 0) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "align-group-toggle";
    toggle.textContent = `已就绪 ${readyItems.length} 项（点击展开）`;
    const list = document.createElement("div");
    list.className = "align-ready-list";
    if (alignReadyExpanded) {
      list.classList.add("is-open");
      toggle.textContent = `已就绪 ${readyItems.length} 项（点击收起）`;
    }
    readyItems.forEach((item) => {
      const el = document.createElement("div");
      el.className = "preview-item";
      el.innerHTML = `
        <span class="preview-label">🏷️ ${escapeHtml(item.label)}</span>
        <span class="preview-badge badge-ready" title="画像值: ${escapeHtml(item.val)}">已就绪</span>
      `;
      list.appendChild(el);
    });
    toggle.addEventListener("click", () => {
      alignReadyExpanded = !alignReadyExpanded;
      list.classList.toggle("is-open", alignReadyExpanded);
      toggle.textContent = alignReadyExpanded
        ? `已就绪 ${readyItems.length} 项（点击收起）`
        : `已就绪 ${readyItems.length} 项（点击展开）`;
    });
    container.appendChild(toggle);
    container.appendChild(list);
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function getActiveTab() {
  // 侧栏获焦时 currentWindow 可能不是浏览器主窗口，优先 lastFocusedWindow
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs?.[0]) {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  }
  return tabs?.[0] || null;
}

async function performFillForm() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    showToastStatus("无法获取当前活动网页。", "is-warn");
    return;
  }

  if (
    tab.url &&
    (tab.url.startsWith("chrome://") ||
      tab.url.startsWith("chrome-extension://") ||
      tab.url.startsWith("edge://") ||
      tab.url.startsWith("about:"))
  ) {
    showToastStatus("填充失败：请切换到常规网页。", "is-warn");
    return;
  }

  const state = await loadActiveProfile();
  const aiRes = await getStorage(["aiApiKey", "aiFallbackEnable"]);
  const userProfile = state.data || {};
  const keys = Object.keys(userProfile).filter((k) => k !== "_table_rows");
  const hasDict = keys.length > 0 || !!userProfile._table_rows;
  const aiReady = aiRes.aiFallbackEnable !== false && !!(aiRes.aiApiKey && String(aiRes.aiApiKey).trim());

  if (!hasDict && !aiReady) {
    showToastStatus("字典为空且未配置 AI，请先学习数据或配置 Key。", "is-warn");
    document.getElementById("onboarding-card").style.display = "block";
    return;
  }

  const reportBox = document.getElementById("fill-report");
  if (reportBox) {
    reportBox.classList.remove("is-visible");
    reportBox.classList.add("is-collapsed");
  }

  setFillLoading(true);
  showToastStatus(
    hasDict ? "正在填充…" : "字典为空，正在用 AI 生成…",
    "is-working"
  );

  try {
    const ready = await ensureContentScript(tab.id);
    if (!ready) {
      showToastStatus("无法连接当前网页，请刷新后重试", "is-warn");
      setUndoVisible(false);
      return;
    }

    const response = await relayTabMessage(tab.id, {
      action: "FILL_PAGE_FORM",
      formData: userProfile,
      allowAiOnly: !hasDict
    });

    if (response?.success === false && response?.error) {
      showToastStatus(response.error, "is-warn");
      setUndoVisible(false);
      if (response.report) renderFillReport(response.report);
      return;
    }

    renderFillReport(response?.report || null);
    setUndoVisible(true);
    setTimeout(triggerPageAnalysis, 500);
  } catch (err) {
    showToastStatus("填充失败：" + (err.message || "无法连接网页"), "is-warn");
    setUndoVisible(false);
  } finally {
    setFillLoading(false);
  }
}

async function performUndoFill() {
  const tab = await getActiveTab();
  if (!tab?.id) {
    showToastStatus("无法获取当前活动网页。", "is-warn");
    return;
  }
  try {
    const ready = await ensureContentScript(tab.id);
    if (!ready) {
      showToastStatus("无法连接当前网页，请刷新后重试", "is-warn");
      return;
    }
    const res = await relayTabMessage(tab.id, { action: "UNDO_LAST_FILL" });
    if (res?.success) {
      showToastStatus("已撤销最近一次填充", "is-success");
      setUndoVisible(false);
      const reportBox = document.getElementById("fill-report");
      if (reportBox) reportBox.classList.remove("is-visible");
    } else {
      showToastStatus("没有可撤销的填充记录", "is-warn");
      setUndoVisible(false);
    }
    setTimeout(triggerPageAnalysis, 300);
  } catch (err) {
    showToastStatus("撤销失败：" + (err.message || ""), "is-warn");
  }
}

async function toggleAutoFillForCurrentHost() {
  const tab = await getActiveTab();
  let host = "";
  try {
    host = tab?.url ? new URL(tab.url).hostname : "";
  } catch (e) {
    host = "";
  }
  if (!host) {
    showToastStatus("当前页面无法设置自动填充", "is-warn");
    return;
  }
  const res = await getStorage(["autoFillHosts"]);
  const hosts = { ...(res.autoFillHosts || {}) };
  const next = !hosts[host];
  if (next) hosts[host] = true;
  else delete hosts[host];
  await setStorage({ autoFillHosts: hosts });
  updateAutoFillButton();
  showToastStatus(next ? `已开启 ${host} 自动填充` : `已关闭 ${host} 自动填充`, "is-success");
}

async function updateAutoFillButton() {
  const btn = document.getElementById("btn-toggle-autofill");
  if (!btn) return;
  const tab = await getActiveTab();
  let host = "";
  try {
    host = tab?.url ? new URL(tab.url).hostname : "";
  } catch (e) {
    host = "";
  }
  const res = await getStorage(["autoFillHosts"]);
  const on = !!(host && res.autoFillHosts?.[host]);
  btn.textContent = on ? "开" : "关";
  btn.style.borderColor = on ? "var(--accent-border)" : "";
  btn.style.color = on ? "var(--accent)" : "";
}

function methodLabel(method) {
  const map = {
    text: "文本",
    textarea: "多行文本",
    date: "日期",
    "date-picker": "日期选择",
    "native-select": "下拉",
    "complex-select": "组件下拉",
    "search-select": "搜索选择",
    "search-type": "搜索输入",
    checkbox: "复选",
    radio: "单选",
    contenteditable: "富文本",
    unmatched: "未匹配",
    skip: "跳过"
  };
  return map[method] || method || "";
}

async function highlightFieldOnPage(label) {
  const tab = await getActiveTab();
  if (!tab?.id || !label) return;
  try {
    await relayTabMessage(tab.id, { action: "HIGHLIGHT_FIELD", label });
  } catch (e) {
    console.warn("高亮字段失败", e.message);
  }
}

function renderFillReport(report) {
  const reportBox = document.getElementById("fill-report");
  const summaryEl = document.getElementById("fill-report-summary");
  const listEl = document.getElementById("fill-report-list");
  const chipsEl = document.getElementById("fill-report-chips");
  const toggleText = document.getElementById("fill-report-toggle-text");

  if (!report) {
    showToastStatus("填充完成，但未收到详细结果", "is-warn");
    return;
  }

  const localCount = report.filled?.length || 0;
  const aiCount = report.aiFilled?.length || 0;
  const genCount = report.generated?.length || 0;
  const okCount = localCount + aiCount + genCount;
  const failCount = report.failed?.length || 0;
  const skipCount = report.skipped?.length || 0;

  showToastStatus(
    failCount > 0
      ? `填充完成：成功 ${okCount} · 失败 ${failCount}`
      : `填充完成：成功 ${okCount}`,
    failCount > 0 ? "is-warn" : "is-success"
  );

  if (!reportBox || !summaryEl || !listEl) return;

  if (toggleText) {
    toggleText.textContent =
      failCount > 0
        ? `本次填充结果 · ${failCount} 项失败（点击展开）`
        : `本次填充结果 · 成功 ${okCount}（点击查看明细）`;
  }

  if (chipsEl) {
    chipsEl.innerHTML = `
      <span class="stat-chip ok">本地 ${localCount}</span>
      <span class="stat-chip ai">AI对齐 ${aiCount}</span>
      <span class="stat-chip ai">生成 ${genCount}</span>
      ${failCount ? `<span class="stat-chip fail">失败 ${failCount}</span>` : ""}
      ${skipCount ? `<span class="stat-chip">跳过 ${skipCount}</span>` : ""}
    `;
  }

  const noteText = (report.notes || []).slice(0, 2).join("；");
  summaryEl.textContent = noteText || "";
  summaryEl.style.display = noteText ? "block" : "none";

  const rows = [];
  const addRows = (arr, tag, tagClass) => {
    (arr || []).forEach((item) => rows.push({ ...item, tag, tagClass }));
  };
  // 失败置顶
  addRows(report.failed, "失败", "tag-fail");
  addRows(report.filled, "成功", "tag-ok");
  addRows(report.aiFilled, "AI对齐", "tag-ai");
  addRows(report.generated, "AI生成", "tag-ai");
  addRows(report.skipped, "跳过", "tag-skip");

  listEl.innerHTML = "";
  rows.slice(0, 40).forEach((item) => {
    const row = document.createElement("div");
    row.className = "fill-report-item";
    if (item.tag === "失败" || item.tag === "成功" || item.tag === "AI对齐" || item.tag === "AI生成") {
      row.classList.add("is-clickable");
      row.title = "点击在页面中定位该字段";
      row.addEventListener("click", () => highlightFieldOnPage(item.label));
    }
    const detail = item.detail ? ` · ${item.detail}` : "";
    const method = item.method ? ` (${methodLabel(item.method)})` : "";
    row.innerHTML = `
      <span class="tag ${item.tagClass}">${item.tag}</span>
      <span class="name" title="${escapeHtml(item.label || "")}">${escapeHtml(item.label || "")}${method}</span>
      <span class="val" title="${escapeHtml(item.value || "")}${escapeHtml(detail)}">${escapeHtml(item.value || "")}${escapeHtml(detail)}</span>
    `;
    listEl.appendChild(row);
  });

  reportBox.classList.add("is-visible");
  // 成功默认折叠；有失败自动展开
  reportBox.classList.toggle("is-collapsed", failCount === 0);
}

async function updateFieldsList() {
  const state = await loadActiveProfile();
  const userProfile = state.data || {};
  const container = document.getElementById("fields-container");
  const countEl = document.getElementById("field-count");
  const onboarding = document.getElementById("onboarding-card");
  if (!container) return;

  const keys = Object.keys(userProfile).filter((k) => k !== "_table_rows");
  const tableRows = Array.isArray(userProfile._table_rows) ? userProfile._table_rows : [];
  const q = fieldSearchQuery;

  const filteredKeys = q ? keys.filter((k) => k.toLowerCase().includes(q)) : keys;
  const showTable = tableRows.length > 0 && (!q || "多行明细".includes(q) || "table".includes(q));

  if (countEl) countEl.textContent = keys.length ? `(${keys.length})` : "";

  if (onboarding) {
    onboarding.style.display = keys.length === 0 && tableRows.length === 0 ? "block" : "none";
  }

  if (filteredKeys.length === 0 && !showTable) {
    container.innerHTML =
      keys.length === 0 && tableRows.length === 0
        ? `<div class="empty-fields">暂无保存的字段<br>在网页提交表单后将自动记入</div>`
        : `<div class="empty-fields">无匹配字段</div>`;
    return;
  }

  container.innerHTML = "";

  if (showTable) {
    const pill = document.createElement("span");
    pill.className = "field-pill";
    pill.textContent = `多行明细 (${tableRows.length}行)`;
    pill.title = tableRows
      .map((r, i) => `第${i + 1}行: ${Object.entries(r).map(([k, v]) => `${k}=${v}`).join("，")}`)
      .join("\n");
    pill.addEventListener("click", () => {
      const preview = tableRows
        .map(
          (r, i) =>
            `第${i + 1}行\n` + Object.entries(r).map(([k, v]) => `  ${k}: ${v}`).join("\n")
        )
        .join("\n\n");
      showToastStatus(`已保存 ${tableRows.length} 行表格数据（详情见字段 title）`, "is-success");
      console.log(preview);
    });
    container.appendChild(pill);
  }

  filteredKeys.forEach((key) => {
    const pill = document.createElement("span");
    pill.className = "field-pill";
    pill.textContent = key;
    pill.addEventListener("click", () => openValueManager(key));
    container.appendChild(pill);
  });
}

async function updateProfileSelect() {
  const select = document.getElementById("profile-select");
  if (!select) return;
  const state = await loadActiveProfile();
  select.innerHTML = "";
  Object.entries(state.profiles).forEach(([id, meta]) => {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = meta.name || id;
    if (id === state.id) opt.selected = true;
    select.appendChild(opt);
  });
}

async function onProfileSelectChange(e) {
  const id = e.target.value;
  const res = await getStorage(["profiles"]);
  const profiles = res.profiles || {};
  if (!profiles[id]) return;
  await setStorage({
    activeProfileId: id,
    userProfile: profiles[id].data || {}
  });
  updateFieldsList();
  triggerPageAnalysis();
  showToastStatus(`已切换到档案：${profiles[id].name || id}`, "is-success");
}

async function addProfile() {
  const name = prompt("请输入新档案名称：", `档案 ${Date.now().toString().slice(-4)}`);
  if (!name || !name.trim()) return;
  const state = await loadActiveProfile();
  const id = `p_${Date.now()}`;
  const profiles = { ...state.profiles };
  profiles[id] = { name: name.trim(), data: {}, updatedAt: Date.now() };
  await setStorage({
    profiles,
    activeProfileId: id,
    userProfile: {}
  });
  updateProfileSelect();
  updateFieldsList();
  showToastStatus(`已创建档案：${name.trim()}`, "is-success");
}

async function deleteProfile() {
  const state = await loadActiveProfile();
  const ids = Object.keys(state.profiles);
  if (ids.length <= 1) {
    showToastStatus("至少保留一个档案", "is-warn");
    return;
  }
  const ok = await askConfirm(`确定删除档案「${state.name}」吗？此操作不可恢复。`);
  if (!ok) return;
  const profiles = { ...state.profiles };
  delete profiles[state.id];
  const nextId = Object.keys(profiles)[0];
  await setStorage({
    profiles,
    activeProfileId: nextId,
    userProfile: profiles[nextId]?.data || {}
  });
  updateProfileSelect();
  updateFieldsList();
  showToastStatus("档案已删除", "is-success");
}

async function exportProfile() {
  const state = await loadActiveProfile();
  const payload = {
    type: "formpilot-profile",
    version: 1,
    exportedAt: new Date().toISOString(),
    profile: {
      id: state.id,
      name: state.name,
      data: state.data
    }
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `formpilot-${state.name || state.id}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToastStatus("已导出当前档案", "is-success");
}

async function importProfileFromFile(e) {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    const json = JSON.parse(text);
    let data = null;
    let name = file.name.replace(/\.json$/i, "");
    if (json?.type === "formpilot-profile" && json.profile?.data) {
      data = json.profile.data;
      name = json.profile.name || name;
    } else if (json && typeof json === "object" && !Array.isArray(json)) {
      // 兼容直接导出的 userProfile 对象
      data = json.data && typeof json.data === "object" ? json.data : json;
    }
    if (!data || typeof data !== "object") throw new Error("无法识别的档案格式");

    const state = await loadActiveProfile();
    const ok = await askConfirm(`导入将覆盖当前档案「${state.name}」的字典，是否继续？`);
    if (!ok) return;
    await saveActiveProfileData(data, state);
    updateFieldsList();
    triggerPageAnalysis();
    showToastStatus(`已导入：${name}`, "is-success");
  } catch (err) {
    showToastStatus("导入失败：" + (err.message || "JSON 无效"), "is-warn");
  }
}

async function updateCustomRulesList() {
  const section = document.getElementById("custom-rules-section");
  const container = document.getElementById("custom-rules-list");
  const titleEl = document.getElementById("rules-section-title");
  if (!container || !section) return;
  const tab = await getActiveTab();
  let host = "";
  try {
    host = tab?.url ? new URL(tab.url).hostname : "";
  } catch (e) {
    host = "";
  }
  const res = await getStorage(["customRules"]);
  const all = res.customRules || {};
  const rules = host ? all[host] || [] : [];

  if (!host || !rules.length) {
    section.hidden = true;
    container.innerHTML = "";
    return;
  }

  section.hidden = false;
  if (titleEl) titleEl.textContent = `本页绑定 ${rules.length} 条`;

  container.innerHTML = "";
  rules.forEach((rule) => {
    const row = document.createElement("div");
    row.className = "rule-item";
    row.innerHTML = `
      <div>
        <div><strong>${escapeHtml(rule.mappedLabel || "")}</strong></div>
        <div class="rule-meta">${escapeHtml(rule.selector || rule.xpath || "")}</div>
      </div>
      <button class="mini-btn danger" type="button">删除</button>
    `;
    row.querySelector("button").addEventListener("click", async () => {
      const ok = await askConfirm(`删除绑定「${rule.mappedLabel}」？`);
      if (!ok) return;
      const latest = await getStorage(["customRules"]);
      const customRules = { ...(latest.customRules || {}) };
      customRules[host] = (customRules[host] || []).filter(
        (r) => r.selector !== rule.selector || r.mappedLabel !== rule.mappedLabel
      );
      if (!customRules[host].length) delete customRules[host];
      await setStorage({ customRules });
      updateCustomRulesList();
      triggerPageAnalysis();
    });
    container.appendChild(row);
  });
}

function openValueManager(fieldKey) {
  currentEditingFieldKey = fieldKey;
  const overlay = document.getElementById("value-manager-overlay");
  const modal = document.getElementById("value-manager-modal");
  overlay.classList.add("active");
  modal.classList.add("active");
  refreshModalValues(fieldKey);
  setTimeout(() => {
    modal.querySelector("input,button")?.focus();
  }, 50);
}

function closeValueManager() {
  currentEditingFieldKey = null;
  document.getElementById("value-manager-overlay")?.classList.remove("active");
  document.getElementById("value-manager-modal")?.classList.remove("active");
}

async function refreshModalValues(fieldKey) {
  document.getElementById("modal-field-title").innerText = `管理字段：${fieldKey}`;
  const listContainer = document.getElementById("modal-values-list");
  if (!listContainer) return;

  const state = await loadActiveProfile();
  const candidates = state.data[fieldKey] || [];

  if (candidates.length === 0) {
    listContainer.innerHTML = `<div class="empty-fields" style="padding: 10px;">当前字段无可用数值</div>`;
    return;
  }

  listContainer.innerHTML = "";
  candidates.forEach((cand, idx) => {
    const row = document.createElement("div");
    row.className = "value-row";

    const input = document.createElement("input");
    input.type = "text";
    input.className = "value-text-input";
    input.value = cand.value;
    input.addEventListener("change", () => saveEditedValue(fieldKey, idx, input.value.trim()));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
    });

    const actions = document.createElement("div");
    actions.className = "value-actions";
    actions.innerHTML = `
      <button class="btn-val-del" title="删除此候选值">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
      </button>
    `;
    actions.querySelector(".btn-val-del").addEventListener("click", () => deleteSingleValue(fieldKey, idx));

    row.appendChild(input);
    row.appendChild(actions);
    listContainer.appendChild(row);
  });
}

async function saveEditedValue(fieldKey, index, newValue) {
  if (!newValue) {
    showToastStatus("常用填报值不能为空", "is-warn");
    refreshModalValues(fieldKey);
    return;
  }
  const state = await loadActiveProfile();
  const userProfile = { ...state.data };
  if (userProfile[fieldKey] && userProfile[fieldKey][index]) {
    userProfile[fieldKey] = [...userProfile[fieldKey]];
    userProfile[fieldKey][index] = { ...userProfile[fieldKey][index], value: newValue };
    await saveActiveProfileData(userProfile, state);
  }
}

async function deleteSingleValue(fieldKey, index) {
  const state = await loadActiveProfile();
  const userProfile = { ...state.data };
  if (!userProfile[fieldKey]) return;
  userProfile[fieldKey] = userProfile[fieldKey].filter((_, idx) => idx !== index);
  if (userProfile[fieldKey].length === 0) {
    delete userProfile[fieldKey];
    closeValueManager();
  }
  await saveActiveProfileData(userProfile, state);
  if (currentEditingFieldKey) refreshModalValues(fieldKey);
  triggerPageAnalysis();
}

async function deleteEntireField() {
  if (!currentEditingFieldKey) return;
  const ok = await askConfirm(
    `确定要从字典中删除字段「${currentEditingFieldKey}」及其全部已保存的值吗？`
  );
  if (!ok) return;
  const state = await loadActiveProfile();
  const userProfile = { ...state.data };
  delete userProfile[currentEditingFieldKey];
  await saveActiveProfileData(userProfile, state);
  closeValueManager();
  triggerPageAnalysis();
}
