// background.js - 智能表单通用填充助手 后台服务

// 插件初始化时创建右键菜单并设置原生侧边栏行为
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "bind-field",
      title: "智能填表：将此输入框绑定为字段...",
      contexts: ["editable"]
    });
    console.log("智能表单通用填充助手已成功初始化右键菜单。");
  });

  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .then(() => console.log("成功开启点击图标唤起原生浏览器侧边栏行为。"))
      .catch((err) => console.warn("设置 Side Panel 行为时发生异常: ", err));
  }
});

// 监听右键菜单的点击事件
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "bind-field" && tab && tab.id) {
    chrome.tabs.sendMessage(tab.id, { action: "INITIATE_BINDING" }, () => {
      if (chrome.runtime.lastError) {
        console.warn("无法向该页面发送绑定请求，可能是页面未刷新导致的孤儿脚本连接中断。");
      }
    });
  }
});

// 监听来自 Content Script / Sidepanel 的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "SAVE_SUBMITTED_DATA") {
    handleDataFusion(request.formData, sendResponse);
    return true; // 异步响应
  } else if (request.action === "GET_AI_ALIGNMENT") {
    handleAIAlignment(
      request.pageLabels, 
      request.profileKeys, 
      request.currentFormValues, 
      sender.tab?.id, 
      sendResponse,
      { aiOnlyMode: !!request.aiOnlyMode }
    );
    return true; // 异步响应
  } else if (request.action === "TEST_AI_CONNECTION") {
    handleTestConnection(request, sendResponse);
    return true;
  } else if (request.action === "RELAY_TO_TAB") {
    // 侧边栏 → background → 按 frame 聚合转发
    handleRelayToTab(request, sendResponse);
    return true;
  } else if (request.action === "ENSURE_TAB_READY") {
    ensureTabContentScripts(request.tabId)
      .then((ok) => sendResponse({ success: !!ok }))
      .catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
    return true;
  } else if (request.action === "ACTIVATE_TAB") {
    activateAssistantOnTab(request.tabId)
      .then(() => sendResponse({ success: true, tabId: request.tabId }))
      .catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
    return true;
  }
});

async function handleTestConnection(request, sendResponse) {
  try {
    const baseUrl = request.baseUrl;
    const model = request.model;
    const apiKey = request.apiKey;
    const timeoutMs = request.timeoutMs || 30000;
    if (!baseUrl || !apiKey || !model) {
      sendResponse({ success: false, error: "缺少 Base URL / Model / API Key" });
      return;
    }
    await callLLMAPI(
      baseUrl,
      model,
      apiKey,
      '请仅返回 JSON：{"ok":true}',
      timeoutMs
    );
    sendResponse({ success: true });
  } catch (err) {
    sendResponse({ success: false, error: err.message || String(err) });
  }
}

function sendMessageToFrame(tabId, frameId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, { frameId }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message, frameId });
        } else {
          resolve({ ...(response || {}), frameId, success: response?.success !== false });
        }
      });
    } catch (err) {
      resolve({ success: false, error: err.message, frameId });
    }
  });
}

function sleepBg(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRestrictedTabUrl(url) {
  if (!url) return true;
  return (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("devtools://") ||
    url.startsWith("view-source:")
  );
}

/** 探测 → 注入 → 再探测，确保目标 tab 可接收消息 */
async function ensureTabContentScripts(tabId) {
  if (!tabId) return false;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (isRestrictedTabUrl(tab?.url)) return false;
  } catch (e) {
    return false;
  }

  const ping = async () => {
    const res = await sendMessageToFrame(tabId, 0, { action: "PING" });
    return !!(res?.success || res?.pong);
  };

  if (await ping()) return true;

  const isAlreadyLoadedError = (err) =>
    /already loaded|skip re-init/i.test(String(err?.message || err || ""));

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"]
    });
  } catch (err) {
    if (!isAlreadyLoadedError(err)) {
      console.warn("注入 content.js 失败:", err?.message || err);
      // 再试一次仅顶层
      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          files: ["content.js"]
        });
      } catch (err2) {
        if (!isAlreadyLoadedError(err2)) {
          console.warn("顶层注入 content.js 失败:", err2?.message || err2);
          // 仍可能已有可用脚本，下面继续 ping
        }
      }
    }
  }

  await sleepBg(180);
  if (await ping()) return true;

  await sleepBg(220);
  return await ping();
}

async function broadcastActionToTab(tabId, action) {
  // 先定向 top，再尝试全 tab 广播（兼容 all_frames）
  await sendMessageToFrame(tabId, 0, { action });
  try {
    await new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, { action }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  } catch (e) { /* ignore */ }
}

async function discoverFormFrames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        let isTop = true;
        try {
          isTop = window.top === window;
        } catch (e) {
          isTop = false;
        }
        const nodes = document.querySelectorAll(
          "input:not([type='hidden']):not([type='submit']):not([type='button']):not([type='image']):not([type='reset']):not([type='file']):not([type='password']), textarea, select, [role='combobox'], [contenteditable='true']"
        );
        return { isTop, fieldHint: nodes.length, href: location.href };
      }
    });
    const frames = [];
    for (const r of results || []) {
      if (r.frameId == null || !r.result) continue;
      frames.push({
        frameId: r.frameId,
        isTop: !!r.result.isTop,
        fieldHint: Number(r.result.fieldHint) || 0,
        href: r.result.href || ""
      });
    }
    if (!frames.some((f) => f.frameId === 0)) {
      frames.unshift({ frameId: 0, isTop: true, fieldHint: 0, href: "" });
    }
    return frames;
  } catch (err) {
    return [{ frameId: 0, isTop: true, fieldHint: 0, href: "", error: err.message }];
  }
}

function mergeFillReports(results) {
  const report = {
    filled: [],
    failed: [],
    skipped: [],
    aiFilled: [],
    generated: [],
    notes: []
  };
  for (const r of results) {
    const src = r.report || {};
    for (const key of ["filled", "failed", "skipped", "aiFilled", "generated"]) {
      if (Array.isArray(src[key])) report[key].push(...src[key]);
    }
    if (Array.isArray(src.notes)) {
      const prefix = r.frameId ? `[frame ${r.frameId}] ` : "";
      report.notes.push(...src.notes.map((n) => prefix + n));
    }
  }
  return report;
}

function mergeAnalyzeResults(results) {
  const matches = [];
  const unmatches = [];
  let tableAnalysis = null;
  let scope = null;
  let bestFields = -1;
  for (const r of results) {
    if (Array.isArray(r.matches)) matches.push(...r.matches);
    if (Array.isArray(r.unmatches)) unmatches.push(...r.unmatches);
    const hint = Number(r.fieldHint) || (r.matches?.length || 0) + (r.unmatches?.length || 0);
    if (hint > bestFields) {
      bestFields = hint;
      if (r.description) scope = r.description;
      if (r.scope) scope = r.scope;
      if (r.tableAnalysis) tableAnalysis = r.tableAnalysis;
    }
  }
  return {
    success: results.some((r) => r.success),
    matches,
    unmatches,
    tableAnalysis,
    description: scope || { text: "填充范围：多框架聚合", locked: false, source: null },
    fieldHint: bestFields
  };
}

async function handleRelayToTab(request, sendResponse) {
  const tabId = request.tabId;
  const message = request.message || {};
  if (!tabId || !message.action) {
    sendResponse({ success: false, error: "缺少 tabId 或 message" });
    return;
  }

  const topOnlyActions = new Set([
    "START_ELEMENT_PICKER",
    "CLEAR_ELEMENT_PICKER_HIGHLIGHT"
  ]);
  const aggregateActions = new Set([
    "FILL_PAGE_FORM",
    "REFRESH_SCOPE_AND_ANALYZE",
    "GET_PAGE_FORM_DATA",
    "UNDO_LAST_FILL",
    "TRIGGER_FORM_ANALYSIS",
    "HIGHLIGHT_FIELD"
  ]);

  try {
    const ready = await ensureTabContentScripts(tabId);
    if (!ready) {
      sendResponse({
        success: false,
        error: "无法连接当前网页，请刷新页面后重试",
        report: {
          filled: [],
          failed: [],
          skipped: [],
          aiFilled: [],
          generated: [],
          notes: ["无法连接当前网页：content script 未就绪"]
        }
      });
      return;
    }

    // 侧栏打开时，确保目标页处于激活工作态
    if (sidePanelPortCount > 0) {
      await sendMessageToFrame(tabId, 0, { action: "ASSISTANT_ACTIVE" });
      lastAssistantTabId = tabId;
    }

    if (topOnlyActions.has(message.action)) {
      const res = await sendMessageToFrame(tabId, 0, message);
      sendResponse(res);
      return;
    }

    const frames = await discoverFormFrames(tabId);
    const targets = aggregateActions.has(message.action)
      ? frames.filter((f) => f.fieldHint > 0 || f.isTop || f.frameId === 0)
      : frames.filter((f) => f.isTop || f.frameId === 0);

    const uniqueIds = [...new Set(targets.map((f) => f.frameId))];
    if (uniqueIds.length === 0) uniqueIds.push(0);

    if (!aggregateActions.has(message.action) || uniqueIds.length === 1) {
      const res = await sendMessageToFrame(tabId, uniqueIds[0], message);
      sendResponse(res);
      return;
    }

    const results = [];
    for (const frameId of uniqueIds) {
      results.push(await sendMessageToFrame(tabId, frameId, message));
    }

    if (message.action === "FILL_PAGE_FORM") {
      sendResponse({
        success: results.some((r) => r.success),
        report: mergeFillReports(results),
        frameCount: results.length
      });
      return;
    }
    if (message.action === "REFRESH_SCOPE_AND_ANALYZE" || message.action === "GET_CURRENT_SCOPE") {
      sendResponse(mergeAnalyzeResults(results));
      return;
    }
    if (message.action === "UNDO_LAST_FILL") {
      sendResponse({
        success: results.some((r) => r.success),
        undoneFrames: results.filter((r) => r.success).length
      });
      return;
    }
    if (message.action === "GET_PAGE_FORM_DATA") {
      const merged = {};
      for (const r of results) {
        Object.assign(merged, r.data || {});
      }
      sendResponse({ success: true, data: merged });
      return;
    }
    if (message.action === "TRIGGER_FORM_ANALYSIS") {
      sendResponse({ success: results.some((r) => r.success), frameCount: results.length });
      return;
    }
    if (message.action === "HIGHLIGHT_FIELD") {
      sendResponse({ success: results.some((r) => r.success), frameCount: results.length });
      return;
    }

    sendResponse(results[0] || { success: false, error: "无可用 frame" });
  } catch (err) {
    sendResponse({ success: false, error: err.message || String(err) });
  }
}

// 快捷键：填充 / 撤销
chrome.commands?.onCommand?.addListener((command) => {
  chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
    const tab = tabs[0];
    if (!tab?.id) return;
    if (command === "fill-form") {
      chrome.storage.local.get(
        ["userProfile", "activeProfileId", "profiles", "aiApiKey", "aiFallbackEnable", "autoFillHosts"],
        async (result) => {
          const profile = await resolveActiveProfileData(result);
          const keys = Object.keys(profile).filter((k) => k !== "_table_rows");
          const hasDict = keys.length > 0 || !!profile._table_rows;
          const aiReady = result.aiFallbackEnable !== false && !!(result.aiApiKey && String(result.aiApiKey).trim());
          if (!hasDict && !aiReady) return;
          handleRelayToTab(
            {
              tabId: tab.id,
              message: { action: "FILL_PAGE_FORM", formData: profile, allowAiOnly: !hasDict }
            },
            () => {}
          );
        }
      );
    } else if (command === "undo-fill") {
      handleRelayToTab(
        { tabId: tab.id, message: { action: "UNDO_LAST_FILL" } },
        () => {}
      );
    }
  });
});

/** 解析多档案结构（兼容旧版单一 userProfile） */
async function resolveActiveProfileData(storageResult) {
  const migrated = await ensureProfileSchema(storageResult);
  return migrated.data || {};
}

function ensureProfileSchema(storageResult) {
  return new Promise((resolve) => {
    const profiles = storageResult.profiles;
    const activeProfileId = storageResult.activeProfileId;
    if (profiles && typeof profiles === "object" && Object.keys(profiles).length > 0) {
      const id = activeProfileId && profiles[activeProfileId] ? activeProfileId : Object.keys(profiles)[0];
      resolve({ id, data: profiles[id]?.data || {}, profiles, name: profiles[id]?.name || id });
      return;
    }
    // 迁移：旧 userProfile → profiles.default
    const legacy = storageResult.userProfile || {};
    const nextProfiles = {
      default: { name: "默认档案", data: legacy, updatedAt: Date.now() }
    };
    chrome.storage.local.set(
      {
        profiles: nextProfiles,
        activeProfileId: "default",
        userProfile: legacy,
        profileSchemaVersion: 1
      },
      () => resolve({ id: "default", data: legacy, profiles: nextProfiles, name: "默认档案" })
    );
  });
}

// ==========================================
// 侧边栏激活态：仅打开侧边栏时，页面对外可见地工作
// ==========================================
let sidePanelPortCount = 0;
let lastAssistantTabId = null;

function sendToTab(tabId, action) {
  if (!tabId) return;
  broadcastActionToTab(tabId, action);
}

function setAssistantPanelOpen(open) {
  try {
    chrome.storage.session.set({ assistantPanelOpen: open });
  } catch (e) {
    chrome.storage.local.set({ assistantPanelOpen: open });
  }
}

async function activateAssistantOnTab(tabId) {
  if (!tabId) return false;
  if (lastAssistantTabId && lastAssistantTabId !== tabId) {
    await broadcastActionToTab(lastAssistantTabId, "ASSISTANT_INACTIVE");
  }

  const ready = await ensureTabContentScripts(tabId);
  lastAssistantTabId = tabId;

  if (ready) {
    await broadcastActionToTab(tabId, "ASSISTANT_ACTIVE");
  } else {
    console.warn("activateAssistantOnTab: content script 未就绪", tabId);
  }

  chrome.runtime.sendMessage({ action: "ACTIVE_TAB_CHANGED", tabId }, () => {
    void chrome.runtime.lastError;
  });
  return ready;
}

function deactivateAssistantEverywhere() {
  if (lastAssistantTabId) {
    broadcastActionToTab(lastAssistantTabId, "ASSISTANT_INACTIVE");
  }
  lastAssistantTabId = null;
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    tabs.forEach((t) => broadcastActionToTab(t.id, "ASSISTANT_INACTIVE"));
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "formpilot-sidepanel") return;

  sidePanelPortCount += 1;
  setAssistantPanelOpen(true);

  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (tabId) activateAssistantOnTab(tabId);
  });

  port.onDisconnect.addListener(() => {
    sidePanelPortCount = Math.max(0, sidePanelPortCount - 1);
    if (sidePanelPortCount === 0) {
      setAssistantPanelOpen(false);
      deactivateAssistantEverywhere();
    }
  });
});

function isAssistantPanelOpen() {
  return new Promise((resolve) => {
    try {
      chrome.storage.session.get(["assistantPanelOpen"], (res) => {
        if (chrome.runtime.lastError) {
          chrome.storage.local.get(["assistantPanelOpen"], (res2) => {
            resolve(!!res2.assistantPanelOpen);
          });
          return;
        }
        resolve(!!res.assistantPanelOpen);
      });
    } catch (e) {
      chrome.storage.local.get(["assistantPanelOpen"], (res) => {
        resolve(!!res.assistantPanelOpen);
      });
    }
  });
}

// 侧边栏打开时：先 ensure 注入，再激活 content，最后通知 sidepanel
async function refreshTabFormScopeIfActive(tabId) {
  if (!tabId) return;
  const open = sidePanelPortCount > 0 || (await isAssistantPanelOpen());
  if (!open) return;
  await activateAssistantOnTab(tabId);
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  refreshTabFormScopeIfActive(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab.active) {
    refreshTabFormScopeIfActive(tabId);
  }
});

// ==========================================
// 1. 通用 OpenAI 兼容接口请求函数
// ==========================================
const DEFAULT_AI_TIMEOUT_MS = 30000;

async function getAiTimeoutMs() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["aiTimeoutMs"], (res) => {
      const n = Number(res.aiTimeoutMs);
      resolve(Number.isFinite(n) && n >= 5000 ? n : DEFAULT_AI_TIMEOUT_MS);
    });
  });
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callLLMAPI(baseUrl, model, apiKey, prompt, timeoutMs) {
  const apiBase = baseUrl || "https://api.openai.com/v1";
  const modelName = model || "gpt-3.5-turbo";
  const ms = timeoutMs || (await getAiTimeoutMs());

  let url = apiBase.trim();
  if (!url.includes("/chat/completions")) {
    url = url.replace(/\/$/, "") + "/chat/completions";
  }

  const requestBody = {
    model: modelName,
    messages: [
      {
        role: "system",
        content: "你是一个专门返回规范 JSON 数据结构的数据助手。请仅返回合法的 JSON 对象，不要包含 markdown 代码块标记，不要包含多余解释。"
      },
      {
        role: "user",
        content: prompt
      }
    ]
  };

  const bodyWithJsonFormat = {
    ...requestBody,
    response_format: { type: "json_object" }
  };

  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey.trim()}`
  };

  try {
    let response = await fetchWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(bodyWithJsonFormat) },
      ms
    );

    // 部分兼容端点不支持 response_format，用独立超时重试
    if (response.status === 400) {
      console.warn("API 似乎不支持 response_format，正在使用常规格式发起重试...");
      response = await fetchWithTimeout(
        url,
        { method: "POST", headers, body: JSON.stringify(requestBody) },
        ms
      );
    }

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`API 响应失败 status: ${response.status}. Detail: ${errText}`);
    }

    const resJson = await response.json();
    let text = resJson.choices?.[0]?.message?.content;
    if (!text) throw new Error("大模型未返回有效的 content 内容。");

    text = text.trim();
    if (text.startsWith("```")) {
      text = text.replace(/^```json\s*/i, "").replace(/```$/, "").trim();
    }

    return JSON.parse(text);
  } catch (e) {
    if (e.name === "AbortError") {
      throw new Error(`大模型 API 请求响应超时（超过 ${Math.round(ms / 1000)} 秒限制）`);
    }
    throw e;
  }
}

// ==========================================
// 2. AI 画像自融合逻辑 (后台过滤防代码污染机制)
// ==========================================
// 判断字段名(Key)或字段值(Value)是否属于垃圾/代码/占位文案
function isPlaceholderLike(text) {
  if (!text) return true;
  const t = String(text).trim();
  if (!t) return true;
  if (/^(请(?:输入|选择|填写|填写完整)|如[：:]|例如|示例|样例)/.test(t)) return true;
  if (/^(please\s+(enter|select|input|choose)|e\.g\.|eg[:.])/i.test(t)) return true;
  return false;
}

const MAX_LABEL_KEY_LEN = 30;
const MAX_FIELD_VALUE_LEN = 200;

function looksLikeCodeOrMarkup(text) {
  const t = String(text || "");
  if (!t) return false;
  if (/<\/?[a-zA-Z][^>]*>/.test(t)) return true;
  if (/[{}]/.test(t) && /:/.test(t) && /;/.test(t)) return true;
  if (/\b(function\s*\(|=>\s*\{|typeof\s+)/.test(t)) return true;
  if (/\b(html|body)\s*\{/i.test(t)) return true;
  if (/<(style|script)\b/i.test(t)) return true;
  if (/\btype\s*=\s*["']text\//i.test(t)) return true;
  if (/\.(el|ant|n|ivu|arco)-[a-z0-9_-]{2,}/i.test(t) && t.length > 20) return true;
  return false;
}

function isDataContaminated(key, val) {
  if (!key || val === undefined || val === null) return true;

  const cleanKey = key.trim();
  const cleanVal = String(val).trim();

  if (cleanKey.length > MAX_LABEL_KEY_LEN || cleanVal.length > MAX_FIELD_VALUE_LEN) return true;
  if (isPlaceholderLike(cleanKey) || /^如[：:]/.test(cleanKey)) return true;
  if (cleanVal !== "valid" && (isPlaceholderLike(cleanVal) || /^如[：:]/.test(cleanVal))) return true;
  if (looksLikeCodeOrMarkup(cleanKey)) return true;
  if (cleanVal !== "valid" && looksLikeCodeOrMarkup(cleanVal)) return true;

  return false;
}

async function handleDataFusion(newBatch, sendResponse) {
  chrome.storage.local.get(
    ["userProfile", "profiles", "activeProfileId", "aiBaseUrl", "aiModelName", "aiApiKey", "aiMergeEnable"],
    async (result) => {
    const schema = await ensureProfileSchema(result);
    let userProfile = schema.data || {};
    const aiBaseUrl = result.aiBaseUrl;
    const aiModelName = result.aiModelName;
    const aiApiKey = result.aiApiKey;
    const aiMergeEnable = result.aiMergeEnable !== false;

    const now = Date.now();

    // 核心过滤：首先清洗掉 newBatch 中所有潜在的污染数据
    const sanitizedBatch = {};
    for (const [key, val] of Object.entries(newBatch)) {
      if (key === "_table_rows") {
        sanitizedBatch[key] = val;
      } else if (!isDataContaminated(key, val)) {
        sanitizedBatch[key] = val;
      }
    }

    let mergeWarning = null;
    if (aiMergeEnable && aiApiKey) {
      try {
        console.log("启动单次打包 AI 智能画像融合分析...");
        userProfile = await performAIMergingBatch(aiBaseUrl, aiModelName, aiApiKey, userProfile, sanitizedBatch, now);
      } catch (err) {
        console.warn("AI 画像融合由于 API 异常降级为本地合并：", err.message);
        mergeWarning = err.message || "AI 画像融合失败，已降级为本地合并";
        userProfile = fallbackMerge(userProfile, sanitizedBatch, now);
      }
    } else {
      userProfile = fallbackMerge(userProfile, sanitizedBatch, now);
    }

    // 后置清洗：去掉脏 Key，并清掉历史误学的占位文案字段
    const finalCleanProfile = {};
    for (const [k, v] of Object.entries(userProfile)) {
      if (k === "_table_rows") {
        finalCleanProfile[k] = v;
        continue;
      }
      if (k.length > MAX_LABEL_KEY_LEN || isDataContaminated(k, "valid")) continue;

      if (Array.isArray(v)) {
        const cleanedVals = v.filter((item) => {
          const val = item?.value;
          if (val === undefined || val === null) return false;
          return !isDataContaminated(k, val);
        });
        if (cleanedVals.length > 0) {
          finalCleanProfile[k] = cleanedVals;
        }
      } else if (v != null && !isDataContaminated(k, v)) {
        finalCleanProfile[k] = v;
      }
    }

    const profiles = { ...(schema.profiles || {}) };
    const activeId = schema.id || "default";
    profiles[activeId] = {
      name: profiles[activeId]?.name || "默认档案",
      data: finalCleanProfile,
      updatedAt: Date.now()
    };

    chrome.storage.local.set({
      userProfile: finalCleanProfile,
      profiles,
      activeProfileId: activeId
    }, () => {
      console.log("画像合并更新完成：", finalCleanProfile);
      sendResponse({
        success: true,
        profile: finalCleanProfile,
        mergeWarning: mergeWarning || undefined
      });
    });
  });
}

function fallbackMerge(userProfile, newBatch, now) {
  const clonedProfile = JSON.parse(JSON.stringify(userProfile));

  for (const [label, value] of Object.entries(newBatch)) {
    if (label === "_table_rows") {
      clonedProfile["_table_rows"] = value;
      continue;
    }
    if (!label || !value || !value.trim()) continue;
    const cleanVal = value.trim();

    if (!clonedProfile[label]) {
      clonedProfile[label] = [];
    }

    const existingIndex = clonedProfile[label].findIndex(item => item.value === cleanVal);
    if (existingIndex > -1) {
      clonedProfile[label][existingIndex].count += 1;
      clonedProfile[label][existingIndex].lastUsed = now;
    } else {
      clonedProfile[label].push({ value: cleanVal, count: 1, lastUsed: now });
    }

    clonedProfile[label].sort((a, b) => (b.count + b.lastUsed / 1e12) - (a.count + a.lastUsed / 1e12));
    if (clonedProfile[label].length > 5) {
      clonedProfile[label] = clonedProfile[label].slice(0, 5);
    }
  }
  return clonedProfile;
}

async function performAIMergingBatch(baseUrl, model, apiKey, oldProfile, newBatch, now) {
  const updatedProfile = JSON.parse(JSON.stringify(oldProfile));

  if (newBatch["_table_rows"]) {
    updatedProfile["_table_rows"] = newBatch["_table_rows"];
  }

  const batchToMerge = {};
  for (const [label, value] of Object.entries(newBatch)) {
    if (label !== "_table_rows" && label && value && value.trim()) {
      batchToMerge[label] = value.trim();
    }
  }

  if (Object.keys(batchToMerge).length === 0) {
    return updatedProfile;
  }

  const simplifiedOldProfile = {};
  for (const [label, cands] of Object.entries(updatedProfile)) {
    if (label !== "_table_rows" && Array.isArray(cands) && cands.length > 0) {
      simplifiedOldProfile[label] = cands.map(c => c.value);
    }
  }

  const prompt = `你是一个数据去重与画像融合助手。
已知当前用户的画像数据库（已存各字段的历史值）为:
${JSON.stringify(simplifiedOldProfile)}

当前用户在表单里最新填写了一批数据为:
${JSON.stringify(batchToMerge)}

请对比新填数据与已有历史值：
- 分析新值是否与已有的某个历史值在语义上指向同一个实体或意思（比如公司全称和简称“万华化学”/“万华化学股份有限公司”；或者人名“张三(经办)”/“张三”）。
- 如果是语义相同，请在输出中指示“进行合并”，并指定合并后的“最规范、最完整的值”（比如保留全称）。
- 如果是语义不同或全新字段，指示“作为新值添加”。

请必须返回如下格式 of JSON 数组：
[
  {
    "field": "字段名称",
    "value": "当前新填入的值",
    "shouldMerge": true 或 false,
    "matchedValue": "如果是 true，请输入被合并的已存历史值；如果是 false 则为空字符串",
    "finalValue": "如果合并，返回最规范的合并全称；如果不合并，返回 value 本身"
  }
]`;

  try {
    const mergeDirectives = await callLLMAPI(baseUrl, model, apiKey, prompt);

    if (Array.isArray(mergeDirectives)) {
      mergeDirectives.forEach(dir => {
        const label = dir.field;
        const newVal = dir.value;
        
        if (!label || !newVal) return;
        // 融会防御性过滤：如果 AI 合并指令里含有代码特征或过长，过滤
        if (isDataContaminated(label, newVal)) return;

        if (!updatedProfile[label]) {
          updatedProfile[label] = [];
        }

        if (dir.shouldMerge && dir.matchedValue) {
          const idx = updatedProfile[label].findIndex(item => item.value === dir.matchedValue);
          if (idx > -1) {
            const oldItem = updatedProfile[label][idx];
            updatedProfile[label] = updatedProfile[label].filter(item => item.value !== dir.matchedValue);
            
            const finalVal = dir.finalValue || newVal;
            const finalCount = oldItem.count + 1;
            
            updatedProfile[label].push({ value: finalVal, count: finalCount, lastUsed: now });
          } else {
            insertOrIncrementVal(updatedProfile[label], newVal, now);
          }
        } else {
          const finalVal = dir.finalValue || newVal;
          insertOrIncrementVal(updatedProfile[label], finalVal, now);
        }

        updatedProfile[label].sort((a, b) => (b.count + b.lastUsed / 1e12) - (a.count + a.lastUsed / 1e12));
        if (updatedProfile[label].length > 5) {
          updatedProfile[label] = updatedProfile[label].slice(0, 5);
        }
      });
    } else {
      throw new Error("大模型未返回预期的 JSON 数组结构");
    }
  } catch (err) {
    console.warn("AI 批量画像融合请求失败，降级为常规精确匹配合并:", err.message);
    return fallbackMerge(updatedProfile, newBatch, now);
  }

  return updatedProfile;
}

function insertOrIncrementVal(candsList, value, now) {
  const existingIdx = candsList.findIndex(item => item.value === value);
  if (existingIdx > -1) {
    candsList[existingIdx].count += 1;
    candsList[existingIdx].lastUsed = now;
  } else {
    candsList.push({ value: value, count: 1, lastUsed: now });
  }
}

// ==========================================
// 3. AI 跨域字段映射与生成式填充双重引擎 (LLM Field Alignment & Generative Fill)
// ==========================================
function handleAIAlignment(pageLabels, profileKeys, currentFormValues, tabId, sendResponse, extra = {}) {
  chrome.storage.local.get(["aiBaseUrl", "aiModelName", "aiApiKey", "aiFallbackEnable"], async (result) => {
    const aiBaseUrl = result.aiBaseUrl;
    const aiModelName = result.aiModelName;
    const aiApiKey = result.aiApiKey;
    const aiFallbackEnable = result.aiFallbackEnable !== false;

    if (!aiFallbackEnable || !aiApiKey || !pageLabels || pageLabels.length === 0) {
      const reason = !aiFallbackEnable
        ? "未开启 AI 对齐与生成式填充"
        : !aiApiKey
          ? "未配置 API Key"
          : "无待对齐字段";
      sendResponse({ success: false, alignment: {}, generations: {}, error: reason });
      return;
    }

    const cleanProfileKeys = (profileKeys || []).filter(k => k !== "_table_rows");
    const aiOnlyMode = !!extra.aiOnlyMode || cleanProfileKeys.length === 0;

    const prompt = aiOnlyMode
      ? `你是一个出色的智能表单填充专家。用户目前没有任何历史填报字典，需要你直接为网页表单生成合理取值。

当前页面上已经填入的部分表单内容为：${JSON.stringify(currentFormValues || {})}
需要生成填充值的表单 Label 列表为：${JSON.stringify(pageLabels)}。

请结合页面已有上下文与行业常识（如危化品入库、物流申报等场景），为每个 Label 生成一个合理、可直接填入的值。
注意：
1. 日期字段生成当天或合理业务日期（YYYY-MM-DD）
2. 电话、编号等给出格式正确的示例值
3. 不要返回「请输入」「如：」这类占位文案
4. 必须且仅返回如下 JSON：
{
  "mappings": {},
  "generations": {
    "网页表单Label": "生成的填充文本"
  }
}`
      : `你是一个出色的智能表单填充专家。
我们正在进行一项自动填表任务，目前有两类任务需要你处理：

【任务一：映射字段对齐 (Mapping)】
已知用户已有的画像字段 Key 列表为: ${JSON.stringify(cleanProfileKeys)}。
当前目标网页上提取到了如下未匹配的表单 Label 列表: ${JSON.stringify(pageLabels)}。
请根据语义，分析网页表单中的每个 Label 最匹配画像字段中的哪一个 Key？建立它们之间的最佳映射对齐。如果实在对齐不上，请忽略。

【任务二：常识与上下文生成式填充 (Generative Fill)】
已知当前页面上已经填入的部分表单内容为：${JSON.stringify(currentFormValues || {})}
如果在【任务一】中，某些网页 Label 无法匹配画像中的任何字段，说明我们画像中没有这个值。
但作为一个智能 AI，请你结合【当前页面已填入的内容】（如品名、公司等上下文）以及你本身拥有的【行业常识】（如危化品品名对应的类别、危规号常识、或者是为备注字段生成一句通顺描述），为这些无法映射的空白字段“自动推导并生成”一个合理、符合规范的值。

请必须且仅返回如下严格的 JSON 格式数据：
{
  "mappings": {
    "网页表单Label": "匹配到的已存画像字段Key"
  },
  "generations": {
    "网页表单Label": "你通过常识和当前页面上下文，智能推导并生成的填充文本"
  }
}`;

    try {
      console.log(aiOnlyMode ? "启动 AI 纯生成式填充…" : "启动 AI 对齐映射 + 生成式填充…");
      const llmResult = await callLLMAPI(aiBaseUrl, aiModelName, aiApiKey, prompt);
      console.log("AI 大模型计算成功！结果为:", llmResult);

      sendResponse({
        success: true,
        alignment: llmResult.mappings || {},
        generations: llmResult.generations || {}
      });
    } catch (err) {
      console.warn("AI 字段对齐计算接口失败，进入常规模式:", err.message);
      sendResponse({ success: false, alignment: {}, generations: {}, error: err.message || "AI 接口异常" });
    }
  });
}
