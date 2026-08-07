// options.js - FormPilot AI 配置页面逻辑

document.addEventListener("DOMContentLoaded", () => {
  loadSettings();
  document.getElementById("opt-save-btn").addEventListener("click", saveSettings);
  document.getElementById("opt-test-btn").addEventListener("click", testConnection);
});

function loadSettings() {
  chrome.storage.local.get([
    "aiBaseUrl",
    "aiModelName",
    "aiApiKey",
    "aiMergeEnable",
    "aiFallbackEnable",
    "aiTimeoutMs"
  ], (res) => {
    document.getElementById("opt-base-url").value = res.aiBaseUrl || "";
    document.getElementById("opt-model-name").value = res.aiModelName || "";
    document.getElementById("opt-api-key").value = res.aiApiKey || "";
    const timeoutSec = Number(res.aiTimeoutMs) > 0 ? Math.round(Number(res.aiTimeoutMs) / 1000) : 30;
    document.getElementById("opt-timeout").value = String(timeoutSec);

    document.getElementById("opt-merge-enable").checked = res.aiMergeEnable !== false;
    document.getElementById("opt-fallback-enable").checked = res.aiFallbackEnable !== false;
  });
}

function readFormValues() {
  const timeoutSec = Math.max(5, Math.min(120, Number(document.getElementById("opt-timeout").value) || 30));
  return {
    aiBaseUrl: document.getElementById("opt-base-url").value.trim(),
    aiModelName: document.getElementById("opt-model-name").value.trim(),
    aiApiKey: document.getElementById("opt-api-key").value.trim(),
    aiMergeEnable: document.getElementById("opt-merge-enable").checked,
    aiFallbackEnable: document.getElementById("opt-fallback-enable").checked,
    aiTimeoutMs: timeoutSec * 1000
  };
}

function saveSettings() {
  const data = readFormValues();
  chrome.storage.local.set(data, () => {
    showToast();
  });
}

function setTestResult(text, ok) {
  const el = document.getElementById("opt-test-result");
  if (!el) return;
  el.textContent = text;
  el.style.color = ok === true ? "var(--accent)" : ok === false ? "#f87171" : "var(--text-muted)";
}

async function testConnection() {
  const data = readFormValues();
  const resultEl = document.getElementById("opt-test-result");
  const btn = document.getElementById("opt-test-btn");

  if (!data.aiBaseUrl) {
    setTestResult("请先填写 API Base URL", false);
    return;
  }
  if (!data.aiApiKey) {
    setTestResult("请先填写 API Key", false);
    return;
  }
  if (!data.aiModelName) {
    setTestResult("请先填写 Model Name", false);
    return;
  }

  btn.disabled = true;
  setTestResult("正在测试连接…", null);

  try {
    const response = await chrome.runtime.sendMessage({
      action: "TEST_AI_CONNECTION",
      baseUrl: data.aiBaseUrl,
      model: data.aiModelName,
      apiKey: data.aiApiKey,
      timeoutMs: data.aiTimeoutMs
    });
    if (response?.success) {
      setTestResult("连接成功，API 可用", true);
    } else {
      setTestResult(classifyApiError(response?.error || "未知错误"), false);
    }
  } catch (err) {
    setTestResult(classifyApiError(err.message || String(err)), false);
  } finally {
    btn.disabled = false;
    if (resultEl && !resultEl.textContent) setTestResult("测试未返回结果", false);
  }
}

function classifyApiError(raw) {
  const msg = String(raw || "");
  if (/超时|timeout|AbortError/i.test(msg)) return "连接超时，请检查网络或增大超时秒数";
  if (/401|403|Unauthorized|invalid.?api.?key|Incorrect API key/i.test(msg)) return "API Key 无效或无权访问";
  if (/404|ENOTFOUND|Failed to fetch|NetworkError|DNS/i.test(msg)) return "API Base URL 无法访问，请检查地址";
  if (/model|不存在|does not exist|not found/i.test(msg) && /model/i.test(msg)) {
    return "模型名可能不正确，请核对 Model Name";
  }
  if (/status:\s*400/i.test(msg)) return "请求被拒绝（400），请检查模型名与端点是否匹配";
  return `连接失败：${msg.slice(0, 180)}`;
}

function showToast() {
  const toast = document.getElementById("toast-success");
  if (!toast) return;

  toast.classList.add("show");
  setTimeout(() => {
    toast.classList.remove("show");
  }, 2000);
}
