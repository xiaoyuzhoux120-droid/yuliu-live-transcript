"use strict";

const $ = (selector) => document.querySelector(selector);
const Speech = window.YuliuSpeech;
let recognition = null;
let recording = false;
let recognitionMode = "";
let startTime = 0;
let tick = null;
let lines = [];
let demoTimer = null;
let activeSpeaker = 1;
let speakerCount = 2;
let mediaStream = null;
let mediaRecorder = null;
let segmentTimer = null;
let transcriptionQueue = Promise.resolve();
let uiLanguage = "zh";
let audioContext = null;
let analyser = null;
let meterFrame = null;
let detectedSound = false;
let soundWatchdog = null;
let recognitionWatchdog = null;
let micTestUrl = "";
// Elapsed time from earlier recordings in this session, so "Record again" keeps timestamps monotonic.
let elapsedOffset = 0;
// Bumped whenever the transcript is reset or a new summary starts; late async results compare against it.
let summaryGeneration = 0;
let cloudFailureStreak = 0;
// 本机识别服务暂时连不上的起始时间与跳过段数（只用于 localserver；恢复后清零）
let localOutage = null;
let pendingSegmentStop = null;
let nextLineId = 1;
let toastTimer = null;

// Timing knobs. Tests may override them before this script loads via window.__YULIU_TUNING__.
const TUNING = Object.assign({
  segmentMs: 6000,
  transcribeTimeoutMs: 45000,
  translateTimeoutMs: 20000,
  summaryTimeoutMs: 90000,
  maxCloudFailures: 3,
  retryDelayMs: 1500,
  transcribeRetries: 2,
  recognitionEndGraceMs: 1500,
  vad: {}, // overrides for Speech.VAD_DEFAULTS (pause-based segmentation)
}, window.__YULIU_TUNING__ || {});
let meterSamples = null;
let vadSegmenter = null;
let vadTimer = null;
let glossary = [];
const VAD_OPTIONS = { ...Speech.VAD_DEFAULTS, ...TUNING.vad };
const MAX_SEGMENT_MS = VAD_OPTIONS.maxSegmentMs;
let lastSummary = null; // structured summary from ai-engine.js (title, key_points, action_items…)
let summaryState = "idle"; // idle | nomodel | working | done | failed | none
// Workspace state (session, view, history)
let sessionId = newSessionId();
let sessionCreatedAt = Date.now();
let isDemoSession = false;
let speakerNames = {};
let scene = "meeting";
let viewMode = "both";
let fontSize = 18;
let searchQuery = "";
let searchCursor = -1;
let autosaveTimer = null;
let sideTimer = null;
let lastSummaryError = "";
const armedActions = new Map();
const scenePresets = {
  meeting: {},
  class: { 1: ["老师", "Teacher"], 2: ["学生", "Student"] },
  interview: { 1: ["主持人", "Host"], 2: ["嘉宾", "Guest"] },
};

const config = {
  key: "",
  endpoint: "https://api.deepseek.com/chat/completions",
  model: "deepseek-flash",
  defaultModel: "deepseek-flash",
  provider: "deepseek",
  mode: "economy",
  summaryModel: "",
  glossary: "",
};

const AI = window.YuliuAI;
const usageMeter = new AI.UsageMeter();
let lastModelErrorToast = 0;

function textModelConfig() {
  return { ...config, target: translationOn() ? $("#targetLang").value : "off", summaryLanguage: "auto" };
}

// ---------------------------------------------------------------------------
// 翻译开关：用户自己决定要不要实时翻译。关闭时不发任何翻译请求；
// 翻译模型连续失败（Key 错误、服务没启动、断网）会自动关掉开关，只提示一次。
// ---------------------------------------------------------------------------
let lastTargetLang = "en";
let translationFailures = 0;

function translationOn() {
  const toggle = $("#translateToggle");
  return (toggle ? toggle.checked : true) && $("#targetLang").value !== "off";
}

function syncTranslateToggle() {
  const toggle = $("#translateToggle");
  if (!toggle) return;
  if ($("#targetLang").value === "off") toggle.checked = false;
  $("#targetLang").disabled = !toggle.checked;
}

function setTranslation(on, { save = true } = {}) {
  const toggle = $("#translateToggle");
  if (!toggle) return;
  toggle.checked = on;
  if (on && $("#targetLang").value === "off") $("#targetLang").value = lastTargetLang;
  translationFailures = 0;
  syncTranslateToggle();
  if (save) writePref("yuliu:translate", on ? "1" : "0");
}

function onTranslateToggle() {
  const on = $("#translateToggle").checked;
  setTranslation(on);
  if (!on) {
    translator.pending.length = 0; // 丢掉还没发出的翻译请求
    toast(t("已关闭翻译，只记录原文", "Translation off; recording the original only"));
    return;
  }
  if (!AI.canUseTextModel(config)) {
    toast(t("翻译需要文本模型：请在“模型设置”里连接 DeepSeek 等服务，或用本机 Ollama（免费）", "Translation needs a text model: connect one in Model settings, or use a local Ollama (free)"));
    $("#modal").classList.add("open");
    return;
  }
  toast(t("已开启翻译", "Translation on"));
}

function reportTranslationError(error) {
  translationFailures += 1;
  const auth = error?.status === 401 || error?.status === 403;
  if (!translationOn()) return;
  if (!auth && translationFailures < 2) return reportModelError(error); // 偶发一次：照常提示，不关开关
  setTranslation(false, { save: false });
  translator.pending.length = 0;
  toast(auth
    ? t("翻译模型 API Key 无效，已自动关闭翻译，原文照常记录。改好设置后可在上方重新打开", "Text model key rejected; translation turned off and the original keeps recording. Fix settings, then turn it back on above.")
    : t("翻译模型连不上，已自动关闭翻译，原文照常记录。检查设置后可在上方重新打开", "Translation model unreachable; translation turned off and the original keeps recording. Check settings, then turn it back on above."));
}

function reportModelError(error) {
  // 同一类失败 20 秒内只提示一次，避免每句翻译都弹出错误。
  if (Date.now() - lastModelErrorToast < 20000) return;
  lastModelErrorToast = Date.now();
  const auth = error?.status === 401 || error?.status === 403;
  toast(auth ? t("文本模型 API Key 无效，已保留原始转写", "Text model API key rejected; original transcript kept") : t("翻译或总结模型连接失败，已保留原始转写", "Translation or summary model failed; original transcript kept"));
}

const translator = new AI.Translator({
  getConfig: textModelConfig,
  meter: usageMeter,
  timeoutMs: TUNING.translateTimeoutMs,
  onTranslated: (item, translation) => {
    // Re-translations after an edit are queued as { text, line }; drop them if the text changed again.
    const line = item.line || item;
    if (!lines.includes(line) || (item.line && line.text !== item.text)) return; // reset or edited meanwhile
    translationFailures = 0;
    line.translation = translation;
    updateLineElement(line);
  },
  onError: reportTranslationError,
});
const summarizer = new AI.Summarizer({ meter: usageMeter, timeoutMs: TUNING.summaryTimeoutMs });

const speechConfig = {
  mode: "auto", // auto | browser | cloud | local（浏览器内模型）| localserver（本机 whisper.cpp 等）
  provider: "openai",
  model: "gpt-transcribe",
  key: "",
  glossary: "",
  failed: false,
  localModel: "onnx-community/whisper-base",
  localHost: "https://huggingface.co/",
  serverUrl: window.YuliuLocalASR?.DEFAULT_SERVER_URL || "http://127.0.0.1:18790/v1/audio/transcriptions",
  serverModel: "",
};

// 本地识别（public/local-asr.js）。localModelsCached 由模型管理面板维护：已完整下载的模型 id。
const LocalASR = window.YuliuLocalASR || null;
const localEngine = LocalASR?.supportsLocalModel() ? new LocalASR.BrowserModelEngine() : null;
const localModelsCached = new Set();
// 当前分段识别实际用的引擎：cloud | local | localserver（recognitionMode 为 "cloud" 时有效）
let segmentEngine = "cloud";
// 本机服务最近一次诊断是否通过（自动模式据此决定能不能用本机服务）
let localServerHealthy = false;

function isLocalMode(mode) {
  return mode === "local" || mode === "localserver";
}

function engineName(engine) {
  if (engine === "local") return `${t("本地模型", "Local model")} ${LocalASR?.findModel(speechConfig.localModel)?.name || ""}`.trim();
  if (engine === "localserver") return t("本机语音服务", "Local speech server");
  if (engine === "browser") return t("浏览器语音", "Browser speech");
  return speechProviders[speechConfig.provider].name;
}

/**
 * 决定这次录音用哪个识别引擎；返回 { engine } 或 { problem }（需要用户去设置）。
 * 自动模式：麦克风 + 浏览器支持 → 浏览器识别；否则优先已下载的本地模型，再退回云端。
 */
function resolveSpeechEngine(mode = speechConfig.mode, source = audioSource()) {
  const shared = usesSharedAudio(source);
  if (mode === "browser") {
    if (shared) return { problem: t("浏览器实时识别只能听麦克风；共享会议/系统音频请选“本地模型”或“云端精准识别”", "Browser recognition only hears the microphone. For shared meeting/system audio choose a local model or cloud transcription.") };
    if (!supportsNativeRecognition()) return { problem: t("此浏览器不支持浏览器实时识别，请选择本地模型或云端精准识别", "This browser has no live recognition. Choose a local model or cloud transcription.") };
    return { engine: "browser" };
  }
  if (!supportsCloudRecording()) return { problem: t("当前浏览器无法录音，请改用最新版 Chrome、Edge 或 Safari", "This browser cannot record audio. Use the latest Chrome, Edge, or Safari.") };
  if (mode === "local") {
    if (!localEngine) return { problem: t("此浏览器不支持本地模型（需要 Web Worker、WebAssembly 与 Cache Storage）", "This browser cannot run local models (needs Web Workers, WebAssembly and Cache Storage).") };
    if (!localModelsCached.has(speechConfig.localModel)) return { problem: t("请先在下方“本地模型”里下载所选模型", "Download the selected model under “Local models” first.") };
    return { engine: "local" };
  }
  if (mode === "localserver") {
    const problem = LocalASR?.checkLocalServerUrl(speechConfig.serverUrl);
    return problem ? { problem } : { engine: "localserver" };
  }
  if (mode === "cloud") return speechConfig.key ? { engine: "cloud" } : { problem: t("云端精准识别需要填写 OpenAI 或 Groq API Key", "Cloud transcription needs an OpenAI or Groq API key.") };
  // auto：免费、音频不出本机的引擎优先；不会在用户没填 Key 时走云端
  if (!shared && supportsNativeRecognition()) return { engine: "browser" };
  if (localEngine && localModelsCached.has(speechConfig.localModel)) return { engine: "local" };
  if (localServerHealthy && !LocalASR?.checkLocalServerUrl(speechConfig.serverUrl)) return { engine: "localserver" };
  if (speechConfig.key) return { engine: "cloud" };
  return { problem: shared
    ? t("共享会议/系统音频需要识别引擎：下载一个本地模型（免费、离线），或填写云端 API Key", "Shared audio needs a recognizer: download a local model (free, offline) or enter a cloud API key.")
    : t("当前浏览器需要识别引擎：下载一个本地模型（免费、离线），或填写云端 API Key", "This browser needs a recognizer: download a local model (free, offline) or enter a cloud API key.") };
}

const providers = {
  deepseek: {
    name: "DeepSeek",
    endpoint: "https://api.deepseek.com/chat/completions",
    model: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    hint: "DeepSeek 官方 OpenAI 兼容接口",
    note: "DeepSeek 用于文字润色、翻译和总结；语音转文字由上方单独配置。",
  },
  siliconflow: {
    name: "硅基流动",
    endpoint: "https://api.siliconflow.cn/v1/chat/completions",
    model: "Pro/deepseek-ai/DeepSeek-R1",
    models: ["Pro/deepseek-ai/DeepSeek-R1", "Qwen/Qwen3-32B"],
    hint: "硅基流动 OpenAI 兼容接口",
    note: "可使用 DeepSeek、Qwen、GLM 等开源模型；请填写平台显示的完整模型 ID。",
  },
  openrouter: {
    name: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    model: "deepseek/deepseek-chat",
    models: ["deepseek/deepseek-chat", "qwen/qwen3-32b"],
    hint: "OpenRouter 多模型聚合接口",
    note: "通过一个接口切换多个开源模型；模型 ID 可在 OpenRouter 模型页复制。",
  },
  groq: {
    name: "Groq",
    endpoint: "https://api.groq.com/openai/v1/chat/completions",
    model: "openai/gpt-oss-20b",
    models: ["openai/gpt-oss-20b", "llama-3.3-70b-versatile"],
    hint: "Groq OpenAI 兼容高速推理接口",
    note: "适合低延迟翻译和快速总结；可手动替换为账号可用的模型 ID。",
  },
  ollama: {
    name: "Ollama",
    endpoint: "http://localhost:11434/v1/chat/completions",
    model: "qwen3:8b",
    models: ["qwen3:8b", "deepseek-r1:8b", "llama3.1:8b"],
    hint: "本机 Ollama OpenAI 兼容地址",
    note: "模型在你的设备内运行，不需要 API Key。浏览器访问本地服务时需要把 OLLAMA_ORIGINS 设为本站地址，不要设为 *，否则任何网页都能调用你的本地模型。",
  },
  custom: {
    name: "自定义",
    endpoint: "",
    model: "",
    models: [],
    hint: "填写完整的 /chat/completions 地址",
    note: "支持任何实现 OpenAI Chat Completions 返回格式的服务。",
  },
};

const speechProviders = {
  openai: {
    name: "OpenAI",
    model: "gpt-transcribe",
    placeholder: "输入 OpenAI API Key",
  },
  groq: {
    name: "Groq Whisper",
    model: "whisper-large-v3-turbo",
    placeholder: "输入 Groq API Key",
  },
};

function supportsNativeRecognition() {
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

function supportsCloudRecording() {
  return Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
}

function t(chinese, english) {
  return uiLanguage === "zh" ? chinese : english;
}

function setText(selector, chinese, english) {
  const element = $(selector);
  if (element) element.textContent = t(chinese, english);
}

function setDirectText(selector, chinese, english) {
  const element = $(selector);
  if (!element) return;
  const textNode = Array.from(element.childNodes).find((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
  if (textNode) textNode.textContent = t(chinese, english);
}

function applyUiLanguage() {
  document.documentElement.lang = uiLanguage === "zh" ? "zh-CN" : "en";
  $("#uiLangBtn").textContent = uiLanguage === "zh" ? "English" : "中文";
  setDirectText(".nav button.active", "实时转写", "Live transcript");
  setDirectText("#historyBtn", "最近记录", "Recent sessions");
  setText(".privacy", "隐私设置", "Privacy");
  setText(".title h1", "实时转写", "Live transcript");
  setText(".title p", "让每一句话都清楚、准确、有上下文。", "Clear, accurate, contextual notes from every conversation.");
  updateProviderBadge();
  if (!recording) {
    setText("#statusText", lines.length ? "转写已完成" : "准备就绪", lines.length ? "Transcription complete" : "Ready");
    setText("#statusSub", lines.length ? `共记录 ${lines.length} 段内容` : (supportsNativeRecognition() ? "点击开始，允许麦克风访问" : "当前浏览器需配置云端语音识别"), lines.length ? `${lines.length} segments captured` : (supportsNativeRecognition() ? "Press start and allow microphone access" : "Cloud speech recognition is required in this browser"));
  }
  $("#sourceLang").options[0].text = t("自动识别（中英混合）", "Auto-detect (zh/en mixed)");
  $("#sourceLang").options[1].text = t("中文", "Chinese");
  $("#sourceLang").options[2].text = "English";
  setText("#translateToggleLabel", "翻译", "Translate");
  setText("label[for=glossary]", "专业术语表（可选）", "Glossary (optional)");
  $("#targetLang").options[0].text = "English";
  $("#targetLang").options[1].text = t("中文", "Chinese");
  $("#targetLang").options[2].text = t("不翻译", "Off");
  setText(".auto", "AI 自动纠错与标点", "AI punctuation and cleanup");
  setText("label[for=micDevice]", "麦克风", "Microphone");
  setText("label[for=audioSource]", "音频来源", "Audio source");
  const sourceOptions = $("#audioSource")?.options;
  if (sourceOptions) [["麦克风", "Microphone"], ["会议 / 系统音频", "Meeting / system audio"], ["系统音频 + 麦克风", "System audio + mic"]].forEach((pair, index) => { if (sourceOptions[index]) sourceOptions[index].text = t(...pair); });
  updateAudioSource();
  setText("#testMicBtn", "测试 3 秒", "Test 3 sec");
  if (!$("#micResult").classList.contains("ok") && !$("#micResult").classList.contains("warn")) setText("#micResult", "等待测试", "Not tested");
  setText(".speakerbar-label", "说话人区分", "Speakers");
  document.querySelectorAll("[data-zh]").forEach((element) => { element.textContent = t(element.dataset.zh, element.dataset.en); });
  document.querySelectorAll("[data-zh-ph]").forEach((element) => { element.placeholder = t(element.dataset.zhPh, element.dataset.enPh); });
  const sceneOptions = $("#sceneSelect")?.options;
  if (sceneOptions) [["会议", "Meeting"], ["课堂", "Lecture"], ["访谈", "Interview"]].forEach((pair, index) => { sceneOptions[index].text = t(...pair); });
  refreshSpeakerButtons();
  setText("#addSpeaker", "＋ 添加", "+ Add");
  setText(".speakerhelp", "录音时点按或按数字键切换 · 双击改名", "Tap or press 1–9 to switch · double-click to rename");
  if (!recording) setText("#recordLabel", lines.length ? "继续录音" : "开始录音", lines.length ? "Record again" : "Start recording");
  setText("#demoBtn", "体验演示", "Try demo");
  setText(".summary .eyebrow", "AI 摘要", "AI summary");
  if (summaryState !== "idle") restoreSummary(summaryState);
  else if (!lines.length) {
    setText("#summaryTitle", "录音结束后生成", "Generated after recording");
    setText("#summaryText", "将自动提炼核心结论、关键决定和下一步行动。", "Extract key conclusions, decisions, and next steps automatically.");
  }
  setText(".detail .eyebrow", "会话洞察", "Session insights");
  const insights = document.querySelectorAll(".detail .insight");
  if (insights[0]) { insights[0].querySelector("strong").textContent = t("说话人区分", "Speaker labels"); insights[0].querySelector("p").textContent = t("区分不同发言人，并可点按标签快速校正。", "Label speakers and tap any label to correct it quickly."); }
  if (insights[1]) { insights[1].querySelector("strong").textContent = t("实时翻译", "Live translation"); insights[1].querySelector("p").textContent = t("原文与译文同步对照，适合访谈与跨国会议。", "View source and translation together for interviews and global meetings."); }
  updateSideSoon();
  if (insights[2]) { insights[2].querySelector("strong").textContent = t("结构化总结", "Structured summary"); insights[2].querySelector("p").textContent = t("按发言人提取摘要、决定与待办事项。", "Extract summaries, decisions, and action items by speaker."); }
  setText("#modalTitle", "语音与模型设置", "Speech and model settings");
  setText(".dialog > p", "先选择语音转文字方式，再按需连接翻译与总结模型。接口地址、模型名等非敏感设置会保存在本浏览器；密钥只保存在当前页面内存中，刷新即清除；语音 Key 会经本站转发给语音服务但不会被记录，文本模型 Key 由浏览器直接发送到你填写的接口。", "Choose speech-to-text first, then optionally connect a translation and summary model. Endpoints and model names are remembered in this browser; keys live only in this page's memory and are cleared on reload. The speech key is relayed through this site to the speech service without being logged; the text model key goes straight from your browser to the endpoint you enter.");
  const sectionTitles = document.querySelectorAll(".settings-section-title");
  if (sectionTitles[0]) sectionTitles[0].textContent = t("语音转文字", "Speech to text");
  if (sectionTitles[1]) sectionTitles[1].textContent = t("翻译与会后总结", "Translation and summary");
  const speechLabels = document.querySelectorAll(".speech-grid label");
  const labelPairs = [["识别方式", "Recognition mode"], ["云端服务", "Cloud service"], ["语音模型", "Speech model"], ["语音 API Key", "Speech API key"]];
  speechLabels.forEach((label, index) => { if (labelPairs[index]) label.textContent = t(...labelPairs[index]); });
  $("#speechMode").options[0].text = t("自动选择", "Auto");
  $("#speechMode").options[1].text = t("浏览器实时识别", "Browser live recognition");
  $("#speechMode").options[2].text = t("云端精准识别", "Cloud transcription");
  if ($("#speechMode").options[3]) $("#speechMode").options[3].text = t("本地模型（免费·离线）", "Local model (free, offline)");
  if ($("#speechMode").options[4]) $("#speechMode").options[4].text = t("本机语音服务（whisper.cpp 等）", "Local speech server (whisper.cpp…)");
  const notes = document.querySelectorAll(".provider-note");
  if (notes[0]) notes[0].textContent = t("ChatGPT 登录只用于账号验证，不包含 OpenAI API 额度。云端识别会在说话停顿处自动断句后更新字幕。", "ChatGPT sign-in verifies your account; it does not include OpenAI API credits. Cloud captions update at natural pauses.");
  // Label by the input they belong to: index-based lookup broke whenever a field was added above.
  const textLabelPairs = { endpoint: ["Chat Completions 地址", "Chat Completions endpoint"], model: ["模型名称", "Model name"], apiKey: ["API Key", "API key"], aiMode: ["运行模式", "Run mode"], summaryModel: ["总结模型（可选）", "Summary model (optional)"] };
  Object.entries(textLabelPairs).forEach(([id, pair]) => setText(`label[for=${id}]`, ...pair));
  if ($("#aiMode")) {
    $("#aiMode").options[0].text = t("省钱模式：合并翻译请求、关闭思考", "Economy: batched translation, no reasoning");
    $("#aiMode").options[1].text = t("高质量模式：逐句带上文翻译、强模型总结", "Quality: per-line contextual translation, stronger summary model");
    $("#summaryModel").placeholder = t("留空则按模式自动选择", "Leave empty to pick by mode");
    $("#glossary").placeholder = t("每行一条，例如：语流 = Yuliu；OKR = OKR", "One per line, e.g. 语流 = Yuliu");
  }
  if (notes[1]) notes[1].textContent = uiLanguage === "zh" ? providers[config.provider].note : "Connect any OpenAI-compatible text model for translation and meeting summaries.";
  $("#endpointHint").textContent = uiLanguage === "zh" ? providers[config.provider].hint : "OpenAI-compatible text model endpoint";
  $("#speechKey").placeholder = uiLanguage === "zh" ? speechProviders[speechConfig.provider].placeholder : `Enter ${speechProviders[speechConfig.provider].name} API key`;
  setText("#cancelBtn", "取消", "Cancel");
  setText("#saveBtn", "保存设置", "Save settings");
  updateSpeechSupport();
  refreshMicrophones();
}

function toast(message) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.add("show");
  // Reset the timer so an earlier toast's timeout cannot hide a newer message early.
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => element.classList.remove("show"), 2600);
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// fetch() with a hard timeout so a stalled provider cannot freeze the queue or the summary forever.
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}


function microphoneConstraints() {
  const selected = $("#micDevice")?.value;
  return {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...(selected ? { deviceId: { exact: selected } } : {}),
  };
}

async function refreshMicrophones() {
  if (!navigator.mediaDevices?.enumerateDevices || !$("#micDevice")) return;
  try {
    const previous = $("#micDevice").value;
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput");
    $("#micDevice").innerHTML = `<option value="">${t("系统默认麦克风", "System default microphone")}</option>` + devices.map((device, index) => `<option value="${escapeHtml(device.deviceId)}">${escapeHtml(device.label || `${t("麦克风", "Microphone")} ${index + 1}`)}</option>`).join("");
    if (devices.some((device) => device.deviceId === previous)) $("#micDevice").value = previous;
  } catch { /* device labels may require permission */ }
}

// ---------------------------------------------------------------------------
// 音频来源：麦克风 / 会议·系统音频（getDisplayMedia）/ 两者混合。
// 系统音频只能交给“分段”识别（云端或本地模型），浏览器内置识别只听麦克风。
// ---------------------------------------------------------------------------
let captureParts = { streams: [], context: null };

function audioSource() {
  return $("#audioSource")?.value || "mic";
}

function usesSharedAudio(source = audioSource()) {
  return source === "system" || source === "mix";
}

function updateAudioSource() {
  const source = audioSource();
  const hint = $("#systemAudioHint");
  if ($("#micDevice")) $("#micDevice").disabled = source === "system";
  if (!hint) return;
  hint.hidden = !usesSharedAudio(source);
  hint.textContent = t(
    "在弹出的窗口里选“标签页”并勾选“共享标签页音频”（网页版会议最稳）。Windows / ChromeOS 选“整个屏幕”可勾选“共享系统音频”；macOS 只能共享标签页音频，桌面会议软件请用 BlackHole 等虚拟声卡并在上方选它作为麦克风。画面不会上传，可配合“本地模型”完全离线识别。",
    "In the picker choose a Tab and enable “Share tab audio” (web meetings work best). On Windows/ChromeOS, “Entire screen” offers “Share system audio”; on macOS only tab audio is available — for desktop meeting apps use a virtual device such as BlackHole and pick it as the microphone. Video is never uploaded; combine with a local model to stay fully offline.",
  );
}

/** 停止本次采集涉及的所有音轨（麦克风、共享流、混音输出），每条只停一次 */
function releaseCapture() {
  const tracks = new Set();
  captureParts.streams.forEach((stream) => stream.getTracks().forEach((track) => tracks.add(track)));
  tracks.forEach((track) => {
    track.removeEventListener("ended", handleTrackEnded);
    track.stop();
  });
  captureParts.context?.close().catch(() => {});
  captureParts = { streams: [], context: null };
}

async function captureSharedAudio() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error(t("此浏览器不支持共享音频，请使用桌面版 Chrome 或 Edge", "This browser cannot share audio. Use desktop Chrome or Edge."));
  }
  // video 必须请求（规范要求），但尽量压低帧率和分辨率；只取音轨送去识别
  const display = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 1, width: { max: 640 }, height: { max: 360 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
    systemAudio: "include",
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
    preferCurrentTab: false,
  });
  captureParts.streams.push(display);
  if (!display.getAudioTracks().length) {
    releaseCapture();
    throw new Error(t("没有共享到声音：请重新选择，并勾选“共享标签页音频 / 系统音频”", "No audio was shared. Pick again and enable “Share tab audio / system audio”."));
  }
  return display;
}

/** 按“音频来源”取得要送去识别的音频流；所有底层音轨结束（如点了“停止共享”）都会停止录音 */
async function acquireAudio() {
  releaseCapture();
  const source = audioSource();
  try {
    let result;
    if (source === "mic") {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints() });
      captureParts.streams.push(mic);
      result = mic;
    } else if (source === "system") {
      result = new MediaStream((await captureSharedAudio()).getAudioTracks());
    } else {
      const display = await captureSharedAudio();
      const mic = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints() });
      captureParts.streams.push(mic);
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      const context = new AudioContextClass();
      captureParts.context = context;
      const destination = context.createMediaStreamDestination();
      context.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(destination);
      context.createMediaStreamSource(mic).connect(destination);
      result = destination.stream;
    }
    const sourceStreams = [...captureParts.streams];
    if (!captureParts.streams.includes(result)) captureParts.streams.push(result);
    sourceStreams.forEach((stream) => stream.getTracks().forEach((track) => track.addEventListener("ended", handleTrackEnded)));
    return result;
  } catch (error) {
    releaseCapture();
    throw error;
  }
}

function startAudioMeter(stream) {
  stopAudioMeter();
  detectedSound = false;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  audioContext = new AudioContextClass();
  analyser = audioContext.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.72;
  const source = audioContext.createMediaStreamSource(stream);
  source.connect(analyser);
  meterSamples = new Uint8Array(analyser.fftSize);
  const bars = Array.from(document.querySelectorAll(".meter i"));
  $(".meter")?.classList.add("mic-live");
  const update = () => {
    const rms = currentRms();
    const level = Math.min(1, rms * 9);
    bars.forEach((bar, index) => {
      const shape = [0.55, 0.82, 1, 0.76, 0.48][index] || 0.6;
      bar.style.height = `${Math.max(6, Math.round(6 + level * 23 * shape))}px`;
    });
    meterFrame = window.requestAnimationFrame(update);
  };
  update();
}

function currentRms() {
  if (!analyser || !meterSamples) return 0;
  analyser.getByteTimeDomainData(meterSamples);
  const rms = Speech.rmsFromTimeDomain(meterSamples);
  if (rms > 0.018) detectedSound = true;
  return rms;
}

function stopAudioMeter() {
  if (meterFrame) window.cancelAnimationFrame(meterFrame);
  meterFrame = null;
  analyser = null;
  meterSamples = null;
  if (audioContext) audioContext.close().catch(() => {});
  audioContext = null;
  const meter = $(".meter");
  meter?.classList.remove("mic-live", "mic-silent");
  document.querySelectorAll(".meter i").forEach((bar) => { bar.style.height = "8px"; });
}

function scheduleSoundCheck() {
  window.clearTimeout(soundWatchdog);
  window.clearTimeout(recognitionWatchdog);
  soundWatchdog = window.setTimeout(() => {
    if (!recording || detectedSound) return;
    $(".meter")?.classList.add("mic-silent");
    $("#statusSub").textContent = t("没有检测到麦克风声音，请选择其他麦克风或运行测试", "No microphone input detected. Choose another device or run the mic test.");
  }, 3500);
  recognitionWatchdog = window.setTimeout(() => {
    if (!recording || recognitionMode !== "browser" || !detectedSound || lines.length) return;
    $("#statusSub").textContent = t("已检测到声音，但浏览器没有返回文字；请切换到云端精准识别", "Audio is present, but the browser returned no text. Switch to cloud transcription.");
  }, 9000);
}

async function testMicrophone() {
  if (recording) return toast(t("请先结束当前录音", "Stop the current recording first"));
  if (!navigator.mediaDevices?.getUserMedia) return toast(t("当前浏览器无法访问麦克风", "This browser cannot access the microphone"));
  $("#testMicBtn").disabled = true;
  $("#testMicBtn").textContent = t("测试中…", "Testing…");
  $("#micResult").className = "mic-result";
  $("#micResult").textContent = t("请正常说话", "Speak normally");
  let stream;
  try {
    stream = await acquireAudio();
    await refreshMicrophones();
    startAudioMeter(stream);
    const chunks = [];
    const mimeType = preferredAudioType();
    const recorder = window.MediaRecorder ? new MediaRecorder(stream, mimeType ? { mimeType } : undefined) : null;
    if (recorder) {
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      recorder.start();
    }
    await new Promise((resolve) => window.setTimeout(resolve, 3000));
    if (recorder?.state === "recording") {
      await new Promise((resolve) => { recorder.onstop = resolve; recorder.stop(); });
    }
    if (chunks.length) {
      if (micTestUrl) URL.revokeObjectURL(micTestUrl);
      micTestUrl = URL.createObjectURL(new Blob(chunks, { type: recorder?.mimeType || mimeType || "audio/webm" }));
      $("#micPlayback").src = micTestUrl;
      $("#micPlayback").hidden = false;
    }
    $("#micResult").className = `mic-result ${detectedSound ? "ok" : "warn"}`;
    $("#micResult").textContent = detectedSound ? t("检测到声音，可点击回放", "Audio detected — play it back") : t("未检测到声音，请更换麦克风", "No audio detected — choose another microphone");
  } catch (error) {
    $("#micResult").className = "mic-result warn";
    $("#micResult").textContent = error?.name === "NotAllowedError" ? t("权限被拒绝或已取消共享", "Permission denied or sharing cancelled") : (error?.message || t("无法打开麦克风", "Could not open microphone"));
  } finally {
    releaseCapture();
    stopAudioMeter();
    $("#testMicBtn").disabled = false;
    $("#testMicBtn").textContent = t("测试 3 秒", "Test 3 sec");
  }
}

function elapsedMs() {
  return elapsedOffset + (recording ? Math.max(0, Date.now() - startTime) : 0);
}

function stamp() {
  const total = Math.floor(elapsedMs() / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mmss = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours ? `${hours}:${mmss}` : mmss;
}

// --- Transcript rendering -------------------------------------------------
// Committed lines are rendered once and patched in place; only the interim row
// changes on every recognition event. Rebuilding the whole list on each interim
// result was O(n) per event and made hour-long sessions janky. A full rebuild
// (render) only happens on user actions: reset, language, search, names, scene.

function speakerLabel(number) {
  if (speakerNames[number]) return speakerNames[number];
  const preset = scenePresets[scene]?.[number];
  return preset ? t(...preset) : `${t("说话人", "Speaker")} ${number}`;
}

function speakerClass(number) {
  return `s${((Number(number) - 1) % 6) + 1}`;
}

function highlight(text) {
  const safe = escapeHtml(text);
  if (!searchQuery) return safe;
  const needle = escapeHtml(searchQuery).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return safe.replace(new RegExp(needle, "gi"), (match) => `<mark>${match}</mark>`);
}

function lineMarkup(line) {
  return `<span class="stamp">${escapeHtml(line.time)}</span>
      <div>
        <div class="utterance-head"><button type="button" class="speaker-badge ${speakerClass(line.speaker)}" data-action="speaker" title="${t("点按更换说话人", "Tap to change speaker")}">${escapeHtml(speakerLabel(line.speaker))}</button>${line.edited ? `<span class="edited-tag">${t("已校对", "edited")}</span>` : ""}<span class="line-actions"><button type="button" class="act-star" data-action="star" aria-label="${t("标记重点", "Mark as key moment")}" title="${t("标记重点", "Mark as key moment")}">${line.starred ? "★" : "☆"}</button><button type="button" data-action="edit" aria-label="${t("修改文字", "Edit text")}" title="${t("修改文字", "Edit text")}">✎</button><button type="button" data-action="copy" aria-label="${t("复制这一句", "Copy line")}" title="${t("复制这一句", "Copy line")}">⧉</button></span></div>
        <div class="words">${highlight(line.text)}</div>
        ${line.translation ? `<div class="translation">${highlight(line.translation)}</div>` : ""}
      </div>`;
}

function fillLineElement(element, line) {
  element.className = `line${line.starred ? " starred" : ""}`;
  element.dataset.lineId = String(line.id);
  element.innerHTML = lineMarkup(line);
}

function createLineElement(line) {
  const element = document.createElement("div");
  fillLineElement(element, line);
  return element;
}

function lineElementFor(line) {
  const id = String(line.id); // ids from local history are user data: compare, don't build a selector
  return Array.from($("#transcript").children).find((element) => element.dataset.lineId === id) || null;
}

function isNearBottom(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}

// Follow new content only if the reader is already at the bottom; otherwise offer a "jump to latest" pill.
function withAutoScroll(mutate, { grows = false } = {}) {
  const box = $("#transcript");
  const follow = isNearBottom(box);
  mutate(box);
  if (follow) {
    box.scrollTop = box.scrollHeight;
    $("#jumpLatest").hidden = true;
  } else if (grows && recording) {
    $("#jumpLatest").hidden = false;
  }
}

let interimText = "";

function setInterim(text = "") {
  interimText = text;
  withAutoScroll((box) => {
    let row = box.querySelector(".line.interim");
    if (!text) { row?.remove(); return; }
    if (!row) {
      row = document.createElement("div");
      row.className = "line interim";
      row.innerHTML = `<span class="stamp"></span><div><div class="utterance-head"><span class="speaker-badge"></span></div><div class="words"></div></div>`;
    }
    row.querySelector(".stamp").textContent = stamp();
    const badge = row.querySelector(".speaker-badge");
    badge.className = `speaker-badge ${speakerClass(activeSpeaker)}`;
    badge.textContent = speakerLabel(activeSpeaker);
    row.querySelector(".words").textContent = text;
    box.appendChild(row); // keep interim last
  }, { grows: Boolean(text) });
  if (!$("#captionView").hidden) renderCaptions(text);
}

// Bookkeeping after any committed-line change: captions, search count, stats, autosave.
function afterLinesChanged() {
  if (!$("#captionView").hidden) renderCaptions(interimText);
  if (searchQuery) updateSearchCount();
  updateSideSoon();
  scheduleAutosave();
}

function appendLineElement(line) {
  $("#empty")?.remove();
  withAutoScroll((box) => {
    box.insertBefore(createLineElement(line), box.querySelector(".line.interim"));
  }, { grows: true });
  afterLinesChanged();
}

function updateLineElement(line) {
  if (!lines.includes(line)) return; // transcript was reset while a request was in flight
  const element = lineElementFor(line);
  // Never clobber a line the user is editing; it is re-rendered when editing ends.
  if (!element || element.querySelector("[contenteditable=true]")) return;
  withAutoScroll(() => fillLineElement(element, line));
  afterLinesChanged();
}

// Full rebuild: used after a reset or a language, search, scene or speaker-name change.
function render(interim = interimText) {
  const box = $("#transcript");
  $("#empty")?.remove();
  const follow = isNearBottom(box) || !box.querySelector(".line");
  const scrollTop = box.scrollTop;
  const fragment = document.createDocumentFragment();
  lines.forEach((line) => fragment.appendChild(createLineElement(line)));
  box.replaceChildren(fragment);
  setInterim(interim);
  box.scrollTop = follow ? box.scrollHeight : scrollTop;
  if (searchQuery) updateSearchCount();
  updateSideSoon();
}

function selectSpeaker(number) {
  activeSpeaker = number;
  document.querySelectorAll("[data-speaker]").forEach((button) => {
    button.classList.toggle("active", Number(button.dataset.speaker) === number);
  });
}

function cycleSpeaker(index) {
  const line = lines[index];
  if (!line) return;
  line.speaker = line.speaker % speakerCount + 1;
  updateLineElement(line);
  toast(t(`已改为${speakerLabel(line.speaker)}`, `Changed to ${speakerLabel(line.speaker)}`));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  })[character]);
}

// Adds a committed line immediately. Translation is queued on the AI engine
// (batched in economy mode, per line with context in quality mode) and patches
// the line when it returns; callers on hot paths should not await it.
function addLine(text, translation = "", speaker = activeSpeaker, time = stamp(), source = "demo") {
  let cleaned = String(text || "").trim();
  if (!cleaned) return Promise.resolve();
  // 浏览器识别（尤其中文）没有句末标点：本地补全
  if (source === "browser") cleaned = Speech.ensureTerminalPunctuation(cleaned);
  const item = { id: `l${Date.now().toString(36)}${nextLineId++}`, time, at: secondsFromStamp(time), text: cleaned, translation, speaker, source, starred: false, edited: false };
  lines.push(item);
  appendLineElement(item);
  if (!translation) translator.enqueue(item);
  return Promise.resolve();
}

function setupNativeRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) return null;
  const instance = new SpeechRecognition();
  instance.continuous = true;
  instance.interimResults = true;
  // Web Speech API 只能指定一种语言；“中英混合”时使用中文模型，它能识别常见英文词
  instance.lang = $("#sourceLang").value === "auto" ? "zh-CN" : $("#sourceLang").value;
  instance.onresult = (event) => {
    let interim = "";
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const text = event.results[index][0].transcript;
      if (event.results[index].isFinal) addLine(text, "", activeSpeaker, stamp(), "browser");
      else interim += text;
    }
    // Finals can arrive after stop(); never resurrect the interim row then.
    setInterim(recording ? interim : "");
  };
  instance.onerror = (event) => {
    if (event.error === "aborted" || event.error === "no-speech") return;
    const fatal = ["not-allowed", "service-not-allowed", "network"].includes(event.error);
    toast(event.error === "not-allowed" ? t("麦克风权限被拒绝，请在浏览器设置中允许", "Microphone permission denied. Allow it in browser settings.") : t("浏览器语音识别不可用，可切换到云端识别", "Browser speech recognition is unavailable. Switch to cloud transcription."));
    if (fatal && recording) stopRecording();
  };
  instance.onend = () => {
    if (recording && recognitionMode === "browser" && recognition === instance) {
      // Chrome ends sessions after silence or ~60 s; restart, with a short delay to avoid a hot loop.
      window.setTimeout(() => {
        if (!recording || recognitionMode !== "browser" || recognition !== instance) return;
        try { instance.start(); } catch { /* already starting */ }
      }, 150);
      return;
    }
    instance.onend = null;
    instance.__ended = true;
    instance.__resolveEnded?.();
  };
  return instance;
}

// After stop(), engines still deliver the last final result before "end".
// Wait for it (bounded) so the summary includes the last sentence.
function waitForRecognitionEnd(instance) {
  if (!instance || instance.__ended) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => { instance.__resolveEnded = resolve; }),
    sleep(TUNING.recognitionEndGraceMs),
  ]);
}

function preferredAudioType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) || "";
}

function audioFilename(type) {
  if (type.includes("mp4")) return "segment.m4a";
  if (type.includes("ogg")) return "segment.ogg";
  return "segment.webm";
}

class TranscriptionError extends Error {
  constructor(message, { fatal = false, retriable = false, outage = false } = {}) {
    super(message);
    this.fatal = fatal;
    this.retriable = retriable;
    this.outage = outage; // 本机服务或其识别上游暂时连不上：录音继续，等服务恢复
  }
}

function cloudLanguage() {
  const value = $("#sourceLang").value;
  if (value === "auto") return "auto"; // 不指定语言，让模型自动处理中英混说
  return value.startsWith("zh") ? "zh" : "en";
}

function recentTranscriptText() {
  return lines.slice(-3).map((line) => line.text).join(" ");
}

async function requestTranscription(blob, prompt) {
  const form = new FormData();
  form.append("file", blob, audioFilename(blob.type));
  form.append("provider", speechConfig.provider);
  form.append("model", speechConfig.model);
  form.append("language", cloudLanguage());
  if (prompt) form.append("prompt", prompt);
  let response;
  try {
    response = await fetchWithTimeout("/api/transcribe", {
      method: "POST",
      headers: { "x-transcription-api-key": speechConfig.key },
      body: form,
    }, TUNING.transcribeTimeoutMs);
  } catch (error) {
    throw new TranscriptionError(error?.name === "AbortError" ? t("语音服务响应超时", "Speech service timed out") : t("网络连接中断", "Network connection lost"), { retriable: true });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    // The route marks config errors (bad key/model) with fatal:true; 400/413 for one bad segment just skip it.
    const fatal = response.status === 401 || response.status === 403 || data.fatal === true;
    const retriable = !fatal && (response.status === 429 || response.status >= 500);
    throw new TranscriptionError(data.error || t("语音服务返回错误", "Speech service error"), { fatal, retriable });
  }
  return typeof data.text === "string" ? data.text : "";
}

// 本地引擎的错误统一包装成 TranscriptionError：单段失败跳过，连续失败才停止。
async function recognizeSegment(blob, prompt) {
  if (segmentEngine === "cloud") return requestTranscription(blob, prompt);
  let pcm;
  try {
    pcm = await LocalASR.decodeToPcm(blob);
  } catch {
    throw new TranscriptionError(t("这一段音频无法解码，已跳过", "Could not decode this segment; skipped"));
  }
  const language = LocalASR.whisperLanguage($("#sourceLang").value);
  try {
    if (segmentEngine === "local") return await localEngine.transcribe(pcm, { language });
    return await LocalASR.transcribeWithLocalServer(pcm, { url: speechConfig.serverUrl, model: speechConfig.serverModel, language, prompt, timeoutMs: TUNING.transcribeTimeoutMs });
  } catch (error) {
    // 本机服务中途断开（进程被关、模型服务崩溃）：已下载浏览器内模型时自动切过去，录音不中断。
    // 不会回退到云端：用户选了本地，就不能在不知情时把音频发到云上。
    if (segmentEngine === "localserver" && error?.code === "unreachable") {
      localServerHealthy = false;
      if (await fallbackToBrowserModel()) return await localEngine.transcribe(pcm, { language });
    }
    const outage = segmentEngine === "localserver" && (error?.code === "unreachable" || error?.code === "timeout");
    throw new TranscriptionError(error?.message || t("本地识别出错", "Local recognition failed"), { retriable: Boolean(error?.retriable), fatal: Boolean(error?.fatal), outage });
  }
}

// 本机识别服务中途断开（模型服务崩溃、被重启）时不停止录音：原音频照常保存，
// 这期间的片段跳过，服务恢复后自动接着出字。实测见 docs/evidence/real-long-session.json。
function noteLocalOutage(capturedAt) {
  if (!localOutage) {
    localOutage = { since: capturedAt, skipped: 0 };
    toast(t("本机识别服务暂时连不上，录音继续，恢复后会自动接着识别", "Local speech server unreachable; recording continues and will resume when it is back"));
  }
  localOutage.skipped += 1;
  $("#statusSub").textContent = t(
    `本机识别服务连不上（从 ${localOutage.since} 起，已跳过 ${localOutage.skipped} 段），录音和原音频照常保存`,
    `Local speech server unreachable since ${localOutage.since} (${localOutage.skipped} segment(s) skipped); recording and audio continue`,
  );
}

function clearLocalOutage() {
  if (!localOutage) return;
  const { since, skipped } = localOutage;
  localOutage = null;
  toast(t(`本机识别服务已恢复（${since} 起跳过了 ${skipped} 段，可在原音频里回听）`, `Local speech server is back (${skipped} segment(s) since ${since} were skipped; they remain in the saved audio)`));
  $("#statusSub").textContent = t(`${engineName("localserver")} 识别中，音频不离开本机`, `${engineName("localserver")} transcribing; audio stays on this device`);
}

/** 本机服务不可用时改用浏览器内模型；没有已下载的模型则返回 false */
async function fallbackToBrowserModel() {
  if (!localEngine || !localModelsCached.has(speechConfig.localModel)) return false;
  try {
    if (!(localEngine.ready && localEngine.modelId === speechConfig.localModel)) {
      $("#statusSub").textContent = t("本机服务断开，正在改用浏览器内模型…", "Local server lost; switching to the in-browser model…");
      await localEngine.load(speechConfig.localModel, { host: speechConfig.localHost });
    }
  } catch {
    return false;
  }
  segmentEngine = "local";
  toast(t("本机语音服务连不上，已自动改用浏览器内模型继续识别", "Local speech server unreachable; continuing with the in-browser model"));
  $("#statusSub").textContent = t(`${engineName("local")} 识别中，音频不离开本机`, `${engineName("local")} transcribing; audio stays on this device`);
  return true;
}

/** 诊断结果 → 一段可读文字（消息 + 改法） */
function formatDiagnosis(result) {
  if (!result) return "";
  const hints = (result.hints || []).filter(Boolean);
  return hints.length ? `${result.message}。${hints.join("；")}` : result.message;
}

async function diagnoseServer({ quiet = false } = {}) {
  const url = $("#serverUrl")?.value.trim() || speechConfig.serverUrl;
  const out = $("#serverDiagnosis");
  if (out) {
    out.textContent = t("正在检查本机服务…", "Checking the local server…");
    out.className = "hint";
  }
  const result = await LocalASR.diagnoseLocalServer({ url });
  localServerHealthy = result.ok;
  if (out) {
    out.textContent = formatDiagnosis(result);
    out.className = `hint ${result.ok ? "ok" : "warn"}`;
  }
  if (!quiet) toast(result.message);
  return result;
}

// Runs serially on transcriptionQueue. A transient failure (timeout, 429, 5xx)
// is retried with backoff, then that segment is skipped and recording goes on;
// only auth/config errors or repeated failures stop cloud transcription.
async function transcribeAudio(blob, capturedAt, speaker = activeSpeaker) {
  if (speechConfig.failed || blob.size < 900) return;
  $("#recorder").classList.add("transcribing");
  // 分段识别要等一句说完才出字：先放一个占位，让用户知道这句正在识别
  setInterim(t("…识别中", "…transcribing"));
  // 术语表 + 上一段尾部作为识别 prompt，提升专有名词与中英混说的一致性
  const prompt = Speech.buildTranscriptionPrompt({ glossary, previousText: recentTranscriptText() });
  try {
    let text = "";
    for (let attempt = 0; ; attempt += 1) {
      try {
        text = await recognizeSegment(blob, prompt);
        break;
      } catch (error) {
        if (error.retriable && attempt < TUNING.transcribeRetries && !speechConfig.failed) {
          $("#statusSub").textContent = t(`识别请求失败，正在重试（${attempt + 1}/${TUNING.transcribeRetries}）…`, `Request failed, retrying (${attempt + 1}/${TUNING.transcribeRetries})…`);
          await sleep(TUNING.retryDelayMs * 2 ** attempt);
          continue;
        }
        throw error;
      }
    }
    cloudFailureStreak = 0;
    clearLocalOutage();
    text = await simplifyChinese(String(text || "").trim());
    // 静音段常被 Whisper 类模型“幻听”成“谢谢观看”等套话，丢弃
    if (text && !Speech.isLikelyHallucination(text)) addLine(text, "", speaker, capturedAt, segmentEngine); // translation continues in the background
  } catch (error) {
    if (error instanceof TranscriptionError && error.outage && !error.fatal) {
      noteLocalOutage(capturedAt);
      return;
    }
    cloudFailureStreak += 1;
    const fatal = !(error instanceof TranscriptionError) || error.fatal || cloudFailureStreak >= TUNING.maxCloudFailures;
    if (fatal) {
      failCloudTranscription(error?.message);
    } else {
      $("#statusSub").textContent = t(`有一段（${capturedAt}）识别失败，录音仍在继续`, `One segment (${capturedAt}) failed; recording continues`);
      toast(t("一段语音识别失败，已跳过并继续录音", "One segment failed to transcribe; recording continues."));
    }
  } finally {
    $("#recorder").classList.remove("transcribing");
    setInterim("");
  }
}

// ---------------------------------------------------------------------------
// 繁→简：Whisper 自动识别中文时经常输出繁体（实测 tiny/base/small 都会），
// 严格口径下字错率因此多出 30–40 个百分点。默认把识别结果统一成简体，可在设置里关闭。
// 转换表 opencc-js t2cn（本站托管，约 110 KB），第一次用到时才加载。
// ---------------------------------------------------------------------------
let simplifier = null;
let simplifierLoading = null;

function simplifiedEnabled() {
  return readPref("yuliu:simplified", "1") === "1" && $("#sourceLang")?.value !== "en-US";
}

function loadSimplifier() {
  if (simplifier) return Promise.resolve(simplifier);
  if (!simplifierLoading) {
    simplifierLoading = new Promise((resolve) => {
      const ready = () => {
        try {
          simplifier = window.OpenCC?.Converter({ from: "t", to: "cn" }) || null;
        } catch {
          simplifier = null;
        }
        resolve(simplifier);
      };
      if (window.OpenCC) return ready();
      const script = document.createElement("script");
      script.src = "/vendor/opencc/t2cn.js?v=1.4.2";
      script.onload = ready;
      script.onerror = () => { simplifierLoading = null; resolve(null); }; // 加载失败：保持原文，不影响识别
      document.head.append(script);
    });
  }
  return simplifierLoading;
}

async function simplifyChinese(text) {
  if (!text || !simplifiedEnabled() || !/[\u3400-\u9fff]/.test(text)) return text;
  const convert = await loadSimplifier();
  return convert ? convert(text) : text;
}

function failCloudTranscription(message) {
  if (speechConfig.failed) return;
  speechConfig.failed = true;
  toast(segmentEngine === "cloud" ? t("云端识别失败，请检查 API Key 与模型", "Cloud transcription failed. Check the API key and model.") : t("本地识别连续失败，已停止录音", "Local recognition kept failing; recording stopped."));
  // Stop outside the queue task (stopRecording waits for the queue), then show the reason.
  window.setTimeout(async () => {
    await stopRecording();
    $("#statusText").textContent = t("语音识别连接失败", "Speech recognition failed");
    $("#statusSub").textContent = message || t("请检查语音 API Key 和模型设置", "Check the speech API key and model settings");
  }, 0);
}

// 停顿断句：按音量判断说话停顿，在自然停顿处切片，而不是固定每 6 秒硬切
function startVad() {
  stopVad();
  vadSegmenter = Speech.createVadSegmenter(VAD_OPTIONS);
  // 用定时器而不是 requestAnimationFrame：页面切到后台时 rAF 会暂停
  vadTimer = window.setInterval(() => {
    const recorder = mediaRecorder;
    if (!recorder || recorder.state !== "recording") return;
    const decision = vadSegmenter.update(currentRms(), performance.now());
    if (decision) {
      recorder.segmentHasSpeech = decision.hasSpeech;
      pendingSegmentStop = recorder.__stopped;
      recorder.stop();
    }
  }, 50);
}

function stopVad() {
  window.clearInterval(vadTimer);
  vadTimer = null;
  vadSegmenter = null;
}

function startCloudSegment() {
  if (!recording || recognitionMode !== "cloud" || !mediaStream || speechConfig.failed) return;
  const chunks = [];
  const capturedAt = stamp();
  const speaker = activeSpeaker;
  const mimeType = preferredAudioType();
  let recorder;
  try {
    recorder = new MediaRecorder(mediaStream, mimeType ? { mimeType } : undefined);
  } catch {
    speechConfig.failed = true;
    $("#statusText").textContent = "无法创建录音";
    $("#statusSub").textContent = "当前浏览器不支持可用的录音格式";
    toast("当前浏览器无法创建录音文件");
    return;
  }
  mediaRecorder = recorder;
  let resolveStopped;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });
  recorder.__stopped = stopped;
  recorder.ondataavailable = (event) => {
    if (event.data?.size) chunks.push(event.data);
  };
  recorder.onerror = () => {
    toast(t("录音出现错误，请重新开始", "Recording error. Please start again."));
    if (recording) stopRecording();
  };
  recorder.onstop = () => {
    window.clearTimeout(segmentTimer);
    // Use this recorder's own type; the global may already point at the next segment.
    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
    chunks.length = 0;
    // 没有 VAD（AudioContext 不可用）时视为有语音，保持旧行为
    const hasSpeech = recorder.segmentHasSpeech ?? (vadSegmenter ? vadSegmenter.speechMs >= VAD_OPTIONS.minSpeechMs : true);
    if (mediaRecorder === recorder) mediaRecorder = null;
    if (pendingSegmentStop === stopped) pendingSegmentStop = null;
    if (recording && recognitionMode === "cloud") startCloudSegment();
    if (hasSpeech) transcriptionQueue = transcriptionQueue.then(() => transcribeAudio(blob, capturedAt, speaker));
    resolveStopped();
  };
  recorder.start();
  vadSegmenter?.reset(performance.now());
  // 兜底：VAD 不可用或后台定时器被节流时，仍保证最长片段时长
  segmentTimer = window.setTimeout(() => {
    if (recorder.state === "recording") {
      pendingSegmentStop = stopped;
      recorder.stop();
    }
  }, analyser ? MAX_SEGMENT_MS + 2000 : TUNING.segmentMs);
}

// Guards the async start/stop transitions: a second click while getUserMedia is
// pending, or while the previous session is still flushing, used to start a
// second session whose stream the old stop() then killed.
let transitioning = false;

async function toggleRecord() {
  if (transitioning) return;
  if (recording) {
    await stopRecording();
    return;
  }
  transitioning = true;
  try {
    await startRecording();
  } finally {
    transitioning = false;
  }
}

function handleTrackEnded() {
  if (!recording) return;
  toast(usesSharedAudio() ? t("共享已停止或音频源断开，录音已停止", "Sharing stopped or audio source disconnected; recording stopped.") : t("麦克风已断开，录音已停止", "Microphone disconnected; recording stopped."));
  stopRecording();
}

async function startRecording() {
  if (isDemoSession && lines.length) startNewSession({ force: true });
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    toast(t("当前页面无法使用麦克风，请使用 HTTPS 并允许麦克风权限", "Microphone access is unavailable. Use HTTPS and allow microphone permission."));
    return;
  }

  speechConfig.mode = $("#speechMode").value;
  const resolved = resolveSpeechEngine();
  let engine = resolved.engine;
  if (resolved.problem) {
    showSpeechSetup(resolved.problem);
    return;
  }

  // 本机服务：开麦前先确认连得上，连不上就说清楚原因（没启动 / CORS / 浏览器拒绝本地网络访问），不让用户白录
  if (engine === "localserver") {
    $("#statusText").textContent = t("正在连接本机语音服务…", "Connecting to the local speech server…");
    $("#statusSub").textContent = t("如果浏览器询问是否允许访问本地网络，请点“允许”", "If the browser asks to access the local network, choose Allow");
    const result = await LocalASR.diagnoseLocalServer({ url: speechConfig.serverUrl });
    localServerHealthy = result.ok;
    if (!result.ok) {
      if (localEngine && localModelsCached.has(speechConfig.localModel)) {
        engine = "local";
        toast(t(`本机服务不可用（${result.message}），改用浏览器内模型`, `Local server unavailable (${result.message}); using the in-browser model`));
      } else {
        $("#statusText").textContent = t("本机语音服务连不上", "Local speech server unreachable");
        $("#statusSub").textContent = result.message;
        showSpeechSetup(formatDiagnosis(result));
        const out = $("#serverDiagnosis");
        if (out) { out.textContent = formatDiagnosis(result); out.className = "hint warn"; }
        return;
      }
    }
  }

  // 本地模型：已下载但还没载入内存时先载入（几秒），期间不开麦，避免丢掉开头的话
  if (engine === "local" && !(localEngine.ready && localEngine.modelId === speechConfig.localModel)) {
    $("#statusText").textContent = t("正在载入本地模型…", "Loading local model…");
    $("#statusSub").textContent = t("首次载入需要几秒，之后无需联网", "First load takes a few seconds; no network needed afterwards");
    try {
      await localEngine.load(speechConfig.localModel, { host: speechConfig.localHost });
    } catch (error) {
      $("#statusText").textContent = t("本地模型载入失败", "Local model failed to load");
      showSpeechSetup(error?.message || t("本地模型载入失败", "Local model failed to load"));
      return;
    }
  }

  try {
    const stream = await acquireAudio();
    mediaStream = stream;
    await refreshMicrophones();
    startAudioMeter(stream);
    if (engine === "browser") {
      recognition = setupNativeRecognition();
      if (!recognition) {
        releaseCapture();
        stopAudioMeter();
        mediaStream = null;
        showSpeechSetup(t("浏览器实时识别不可用，请切换到本地模型或云端精准识别", "Browser recognition is unavailable. Switch to a local model or cloud transcription."));
        return;
      }
      recognitionMode = "browser";
      startSession(t("浏览器实时识别中", "Browser live recognition"));
      recognition.start();
    } else {
      speechConfig.failed = false;
      cloudFailureStreak = 0;
      localOutage = null;
      segmentEngine = engine;
      if (simplifiedEnabled()) loadSimplifier(); // 提前加载转换表，第一段出字时不用等
      recognitionMode = "cloud"; // 分段录音流水线（云端与本地共用）
      const where = engine === "cloud" ? "" : t("，音频不离开本机", ", audio stays on this device");
      startSession(`${engineName(engine)} ${t("识别中，按说话停顿自动断句", "transcribing, segments at natural pauses")}${where}`);
      if (analyser) startVad();
      startCloudSegment();
    }
    scheduleSoundCheck();
    // 同时录一份完整原音频，并把会话写成草稿：录音中刷新/崩溃也能在“最近记录”里找回
    sessionDecided = false;
    startAudioCapture(stream);
    writeDraft("recording");
  } catch (error) {
    stopAudioMeter();
    releaseCapture();
    mediaStream = null;
    toast(error?.name === "NotAllowedError" ? t("权限被拒绝或已取消共享", "Permission denied or sharing cancelled") : (error?.message || t("无法打开麦克风，请检查系统权限", "Could not open the microphone. Check system permission.")));
  }
}

function startSession(statusDetail) {
  recording = true;
  startTime = Date.now();
  $("#timer").textContent = stamp();
  $("#recorder").classList.add("recording");
  $("#statusText").textContent = t("正在聆听", "Listening");
  $("#statusSub").textContent = statusDetail;
  $("#recordLabel").textContent = t("结束录音", "Stop recording");
  $("#jumpLatest").hidden = true;
  updateSideSoon();
  tick = window.setInterval(() => {
    $("#timer").textContent = stamp();
    const duration = $("#statDuration");
    if (duration) duration.textContent = formatClock(currentElapsedSeconds());
  }, 500);
}

async function stopRecording() {
  if (!recording || transitioning) return;
  transitioning = true;
  try {
    await finishRecording();
  } finally {
    transitioning = false;
  }
  await settleAfterRecording();
  updateSideSoon();
  await translator.flush();
  if (lines.length) await summarize();
}

/** 录音结束：有内容就转为“待选择”草稿并弹出保存选择；没有任何内容则撤掉本次草稿 */
async function settleAfterRecording() {
  if (isDemoSession || !historyStore) return;
  const hasAudio = sessionAudio.takes.some((take) => take.bytes > 0) || (sessionAudio.storedTakes || []).length > 0;
  if (lines.length || hasAudio) {
    await writeDraft("pending");
    openSaveDialog(sessionId);
    return;
  }
  const id = sessionId;
  await queueHistoryWrite(async () => {
    const record = await historyStore.get(id);
    if (!record || record.status !== "recording") return;
    if (record.keep.notes || record.keep.audio) await historyStore.put({ ...record, status: "saved" });
    else await historyStore.delete(id);
  }).catch(reportStorageError);
  if (sessionPersist === "draft") sessionPersist = "none";
}

async function finishRecording() {
  recording = false;
  elapsedOffset += Math.max(0, Date.now() - startTime);
  window.clearInterval(tick);
  window.clearInterval(demoTimer);
  window.clearTimeout(segmentTimer);
  if (mediaRecorder && vadSegmenter) mediaRecorder.segmentHasSpeech = vadSegmenter.speechMs >= VAD_OPTIONS.minSpeechMs;
  stopVad();
  window.clearTimeout(soundWatchdog);
  window.clearTimeout(recognitionWatchdog);
  const endingRecognition = recognition;
  try { endingRecognition?.stop(); } catch { /* already stopped */ }
  setInterim("");

  if (recognitionMode === "cloud") {
    // A segment may be between stop() and its onstop event; let it enqueue first.
    if (pendingSegmentStop) await pendingSegmentStop;
    const current = mediaRecorder;
    if (current?.state === "recording") {
      current.stop();
      await current.__stopped;
    }
  } else if (recognitionMode === "browser") {
    await waitForRecognitionEnd(endingRecognition);
  }
  await transcriptionQueue;
  if (recognition === endingRecognition) recognition = null;
  await stopAudioCapture();
  releaseCapture(); // 也会停掉 mediaStream 的音轨
  stopAudioMeter();
  mediaStream = null;
  mediaRecorder = null;
  pendingSegmentStop = null;
  recognitionMode = "";
  setInterim("");

  $("#timer").textContent = stamp();
  $("#recorder").classList.remove("recording", "transcribing");
  $("#statusText").textContent = lines.length ? t("转写已完成", "Transcription complete") : t("没有识别到语音", "No speech recognized");
  $("#statusSub").textContent = lines.length ? t(`共记录 ${lines.length} 段内容`, `${lines.length} segments captured`) : t("请运行麦克风测试，或检查云端语音 API 设置", "Run the microphone test or check the cloud speech API settings");
  $("#recordLabel").textContent = t("继续录音", "Record again");
}

function usageLabel() {
  const usage = usageMeter.snapshot();
  if (!usage.requests) return "";
  const tokens = usage.totalTokens >= 1000 ? `${(usage.totalTokens / 1000).toFixed(1)}k` : String(usage.totalTokens);
  const cost = usage.costUsd === null ? "" : ` · ≈$${usage.costUsd < 0.01 ? usage.costUsd.toFixed(4) : usage.costUsd.toFixed(3)}`;
  return `${usage.requests} ${t("次请求", "requests")} · ${tokens} tokens${cost}`;
}

function renderSummary(summary) {
  const list = (title, items) => (items.length ? `<div class="summary-block"><strong>${escapeHtml(title)}</strong><ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul></div>` : "");
  const actions = summary.action_items.map((item) => `${item.task}（${t("负责人", "Owner")}：${item.owner}；${t("期限", "Due")}：${item.due}）`);
  return `${summary.summary ? `<p>${escapeHtml(summary.summary)}</p>` : ""}${list(t("核心结论", "Key points"), summary.key_points)}${list(t("关键决定", "Decisions"), summary.decisions)}${list(t("行动项", "Action items"), actions)}${list(t("待定问题", "Open questions"), summary.open_questions)}`;
}

function summaryInstruction() {
  const hints = [];
  if (scene === "class") hints.push("这是一堂课程：请额外整理知识点、老师强调的重点和课后任务。");
  if (scene === "interview") hints.push("这是一次访谈：请按“问题—回答要点”整理，并列出值得引用的原话。");
  // Transcript lines use S1/S2…; tell the model the names people gave them.
  const named = Array.from(new Set(lines.map((line) => line.speaker)))
    .map((speaker) => [speaker, speakerLabel(speaker)])
    .filter(([speaker, label]) => label !== `${t("说话人", "Speaker")} ${speaker}`);
  if (named.length) hints.push(`说话人对应：${named.map(([speaker, label]) => `S${speaker}=${label}`).join("，")}；输出中请使用这些名字。`);
  return hints.join("\n");
}

async function summarize() {
  // Only the newest summary may write to the panel (an older, slower one used to overwrite it).
  const generation = ++summaryGeneration;
  const textConfig = { ...textModelConfig(), summaryInstruction: summaryInstruction() };
  if (!AI.canUseTextModel(textConfig)) {
    restoreSummary("nomodel");
  } else {
    restoreSummary("working");
    let summary = null;
    let failure = "";
    try {
      summary = await summarizer.summarize(textConfig, lines);
    } catch (error) {
      failure = error?.message || String(error);
      if (generation === summaryGeneration) reportModelError(error);
    }
    if (generation !== summaryGeneration) return;
    lastSummary = summary;
    lastSummaryError = summary ? "" : (failure || t("模型没有返回内容", "The model returned nothing"));
    restoreSummary(summary ? "done" : "failed");
  }
  persistSummaryState();
}

function restoreSummary(state) {
  summaryState = state;
  const copy = {
    nomodel: [t("转写已完成", "Transcript ready"), t("如需自动生成摘要，请在模型设置中连接 DeepSeek、Groq 或其他文本模型。", "Connect DeepSeek, Groq, or another text model in Model settings to generate a summary.")],
    working: [t("正在整理…", "Summarizing…"), t("正在按发言人提炼本次会话的重点与行动项。", "Extracting key points and action items by speaker.")],
    failed: [t("摘要生成失败", "Summary failed"), t("原始转写已保留，请检查文本模型设置后重试。", "The transcript is kept. Check the text model settings and try again.")],
    none: [t("尚未生成摘要", "No summary yet"), t("可点击“生成摘要”，基于当前（含已校对）的转写重新整理。", "Press Summarize to build one from the current, edited transcript.")],
  }[state];
  if (state === "done" && lastSummary) {
    $("#summaryTitle").textContent = lastSummary.title || t("本次会话摘要", "Session summary");
    $("#summaryText").className = "summary-rich";
    $("#summaryText").innerHTML = renderSummary(lastSummary);
  } else {
    const [title, text] = copy || [t("录音结束后生成", "Generated after recording"), ""];
    $("#summaryTitle").textContent = title;
    $("#summaryText").className = "placeholder";
    $("#summaryText").textContent = text;
  }
  updateSideSoon();
  if (!lines.length) return;
  const speakers = new Set(lines.map((line) => line.speaker)).size;
  const usage = usageLabel();
  $("#chips").innerHTML = `<span class="chip">${t("已完成", "Done")}</span><span class="chip">${t(`${speakers} 位说话人`, `${speakers} speakers`)}</span><span class="chip">${t(`${lines.length} 段内容`, `${lines.length} segments`)}</span>${usage ? `<span class="chip" title="${t("本页累计文本模型用量（估算）", "Estimated text-model usage on this page")}">${escapeHtml(usage)}</span>` : ""}`;
}

function resetTranscript() {
  summaryGeneration += 1; // a summary still in flight must not land on the new session
  elapsedOffset = 0;
  lines = [];
  interimText = "";
  translator.reset();
  lastSummary = null;
  summaryState = "idle";
}

function runDemo() {
  if (recording || transitioning) return;
  if (!startNewSession()) return;
  isDemoSession = true;
  recognitionMode = "demo";
  startSession(t("演示字幕生成中", "Generating demo captions"));
  const samples = !$("#sourceLang").value.startsWith("en") ? [
    ["我们今天主要确认一下新版本的发布计划。", "Today, we mainly need to confirm the release plan for the new version.", 1],
    ["实时字幕已经可以正常工作，中英文切换也比较流畅。", "Live captions are working, and switching between Chinese and English feels smooth.", 2],
    ["下一步由产品团队整理测试反馈，周五之前完成。", "Next, the product team will consolidate testing feedback by Friday.", 1],
  ] : [
    ["Thanks everyone. Today we need to align on the product launch plan.", "谢谢大家。今天我们需要统一产品发布计划。", 1],
    ["The live captions are working well in both English and Chinese.", "中英文实时字幕目前运行良好。", 2],
    ["The product team will consolidate user feedback before Friday.", "产品团队将在周五前整理用户反馈。", 1],
  ];
  let index = 0;
  demoTimer = window.setInterval(() => {
    if (index < samples.length) {
      const sample = samples[index];
      index += 1;
      selectSpeaker(sample[2]);
      addLine(sample[0], sample[1], sample[2]);
    } else {
      stopRecording();
    }
  }, 1350);
}

function chooseProvider(id) {
  config.provider = id;
  const provider = providers[id];
  document.querySelectorAll(".provider-card").forEach((button) => button.classList.toggle("active", button.dataset.provider === id));
  $("#endpoint").value = provider.endpoint;
  $("#model").value = provider.model;
  config.defaultModel = provider.model;
  $("#endpointHint").textContent = uiLanguage === "zh" ? provider.hint : "OpenAI-compatible text model endpoint";
  $("#providerNote").textContent = uiLanguage === "zh" ? provider.note : "Use this model for translation, cleanup, and post-meeting summaries.";
  $("#apiKey").placeholder = id === "ollama" ? t("本地模型无需填写", "No key needed for local model") : t("可稍后填写", "Optional for now");
  $("#modelSuggestions").innerHTML = provider.models.map((model) => `<option value="${model}">`).join("");
}

function chooseSpeechProvider(id) {
  speechConfig.provider = id;
  const provider = speechProviders[id];
  $("#speechModel").value = provider.model;
  $("#speechKey").placeholder = uiLanguage === "zh" ? provider.placeholder : `Enter ${provider.name} API key`;
  updateSpeechSupport();
}

function updateSpeechSupport(message = "") {
  const nativeSupported = supportsNativeRecognition();
  const selectedMode = $("#speechMode").value;
  const support = $("#speechSupport");
  const cloudFieldsDisabled = selectedMode !== "cloud" && selectedMode !== "auto";
  $("#speechProvider").disabled = cloudFieldsDisabled;
  $("#speechModel").disabled = cloudFieldsDisabled;
  $("#speechKey").disabled = cloudFieldsDisabled;
  if ($("#localPanel")) $("#localPanel").hidden = !(selectedMode === "local" || selectedMode === "auto");
  if ($("#serverPanel")) $("#serverPanel").hidden = selectedMode !== "localserver";

  support.className = "speech-support";
  if (message) {
    support.textContent = message;
    support.classList.add("warn");
  } else if (selectedMode === "browser") {
    support.textContent = t("浏览器实时识别出字最快，但只能听麦克风，音频由浏览器厂商（Chrome 为 Google）的云端识别；它不能自动判断语言，“自动识别”时按中文识别。中英混说请用本地模型。", "Browser recognition is fastest but only hears the microphone, and the browser vendor's cloud does the recognition. It cannot auto-detect language (Auto uses Chinese); for mixed zh/en use a local model.");
  } else if (selectedMode === "local") {
    support.textContent = t("本地模型在浏览器里运行：免费、离线，音频不离开本机。首次需下载模型，之后断网也能用；有 WebGPU 时更快。", "Local models run in your browser: free and offline, audio never leaves this device. Download once; WebGPU makes it faster.");
  } else if (selectedMode === "localserver") {
    support.textContent = t("把音频发给本机运行的识别服务（推荐“语流本机服务”转发给 whisper.cpp），适合想用 GPU 跑大模型的电脑。音频只发到 127.0.0.1；服务连不上时，如已下载浏览器内模型会自动改用它，不会改走云端。", "Sends audio to a speech server on this computer (recommended: the Yuliu local service in front of whisper.cpp). Audio only goes to 127.0.0.1; if it becomes unreachable and an in-browser model is downloaded, recognition switches to it, never to the cloud.");
  } else if (selectedMode === "cloud") {
    support.textContent = t("将使用云端语音识别，在说话停顿处断句（通常 1–3 秒出字幕），静音片段不会上传。需要付费 API Key。", "Cloud transcription segments at pauses (captions usually in 1–3 s); silent audio is not uploaded. Needs a paid API key.");
  } else if (nativeSupported) {
    support.textContent = t("自动模式：用麦克风时优先浏览器实时识别；共享会议/系统音频时依次用已下载的本地模型、已诊断通过的本机服务，填了 Key 才会用云端。", "Auto: the microphone uses browser recognition; shared meeting/system audio uses a downloaded local model, then a verified local server, and the cloud only if you entered a key.");
  } else {
    support.textContent = t("当前浏览器不支持内置实时识别。可下载一个本地模型（免费、离线），或选择云端精准识别并填写 API Key。", "Built-in live recognition is unavailable. Download a local model (free, offline) or choose cloud transcription with an API key.");
    support.classList.add("warn");
  }
}

function showSpeechSetup(message) {
  $("#modal").classList.add("open");
  const mode = $("#speechMode").value;
  if (mode === "browser" && (!supportsNativeRecognition() || usesSharedAudio())) $("#speechMode").value = localEngine ? "local" : "cloud";
  updateSpeechSupport(message);
  window.YuliuLocalModelsUI?.refresh();
  const focus = $("#speechMode").value === "cloud" ? "#speechKey" : "#speechMode";
  window.setTimeout(() => $(focus)?.focus(), 50);
  toast(message);
}

function isLoopbackHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

// The text-model key and transcript are sent from the browser straight to this
// endpoint, so refuse anything that would expose them in transit.
function checkTextEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return t("文本模型接口地址无效，请填写完整的 https:// 地址", "The text model endpoint is not a valid URL. Enter a full https:// address.");
  }
  if (url.username || url.password) return t("接口地址中不能包含用户名或密码，请把密钥填在 API Key 中", "Do not put credentials in the endpoint URL. Use the API key field.");
  if (url.protocol === "https:") return "";
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return "";
  if (url.protocol === "http:") return t("非本机接口必须使用 https://，否则密钥和会议内容会以明文传输（浏览器也会拦截）", "Non-local endpoints must use https://; otherwise your key and meeting text travel in plain text (and the browser blocks it).");
  return t("文本模型接口只支持 https:// 或本机 http:// 地址", "Only https:// or local http:// endpoints are supported.");
}

let settingsSaved = false;

// ---------------------------------------------------------------------------
// 设置持久化（public/settings-store.js）：刷新/重新打开后保留 provider、接口、模型名、
// 本机服务地址等非敏感设置；API Key、token、带认证信息的 URL 一律不保存（Key 仍只在页面内存）。
// ---------------------------------------------------------------------------
const SettingsLib = window.YuliuSettings || null;

function settingsStorage() {
  try { return window.localStorage; } catch { return null; } // 部分隐私模式访问 localStorage 本身就会抛错
}

function settingsSnapshot() {
  return {
    text: { provider: config.provider, endpoint: config.endpoint, model: config.model, mode: config.mode, summaryModel: config.summaryModel },
    speech: { mode: speechConfig.mode, provider: speechConfig.provider, model: speechConfig.model, serverUrl: speechConfig.serverUrl, serverModel: speechConfig.serverModel, localModel: speechConfig.localModel, localHost: speechConfig.localHost },
  };
}

/** 保存设置到本机；返回给用户看的提示 */
function persistSettings() {
  const keyNote = config.key || speechConfig.key ? t("API Key 只在本页内存中，刷新后需重新填写", "API keys stay in memory only and must be re-entered after reload") : "";
  if (!SettingsLib) return t("设置已保存，可以开始录音", "Settings saved. You can start recording.");
  const result = SettingsLib.save(settingsStorage(), settingsSnapshot());
  if (!result.ok) {
    return t("设置已应用，但浏览器存储不可用（可能是隐私模式或空间已满），刷新后需重新设置", "Settings applied, but browser storage is unavailable (private mode or full); you will need to set them again after reload");
  }
  const urlDropped = result.dropped.filter((item) => /endpoint|serverUrl/.test(item.field)).length;
  if (urlDropped) {
    return t("设置已应用；接口地址带有认证信息，为安全起见没有保存到本机，刷新后需重新填写", "Settings applied; the endpoint contains credentials, so it was not stored and must be re-entered after reload");
  }
  return [t("设置已保存，刷新后仍保留", "Settings saved and kept after reload"), keyNote].filter(Boolean).join(t("；", "; "));
}

/** 启动时恢复设置。坏数据、旧格式、含凭据的字段会被丢弃并写回清理后的结果 */
function restoreSettings() {
  if (!SettingsLib) return;
  const storage = settingsStorage();
  const loaded = SettingsLib.load(storage);
  if (loaded.needsRewrite) {
    if (loaded.settings) SettingsLib.save(storage, loaded.settings);
    else SettingsLib.clear(storage);
  }
  if (loaded.dropped.length) {
    toast(t(`已忽略 ${loaded.dropped.length} 项无效或含凭据的已保存设置，请在“模型设置”中检查`, `Ignored ${loaded.dropped.length} invalid or credential-bearing saved setting(s); check Model settings`));
  }
  const saved = loaded.settings;
  if (!saved || (!Object.keys(saved.text).length && !Object.keys(saved.speech).length)) return;
  const { text, speech } = saved;
  if (text.provider && providers[text.provider]) chooseProvider(text.provider);
  if (text.endpoint && !checkTextEndpoint(text.endpoint)) { $("#endpoint").value = text.endpoint; config.endpoint = text.endpoint; } else { config.endpoint = $("#endpoint").value; }
  if (text.model) $("#model").value = text.model;
  config.model = $("#model").value;
  if (text.mode) { $("#aiMode").value = text.mode; config.mode = text.mode; }
  if (text.summaryModel !== undefined) { $("#summaryModel").value = text.summaryModel; config.summaryModel = text.summaryModel; }
  if (speech.provider && speechProviders[speech.provider]) { $("#speechProvider").value = speech.provider; chooseSpeechProvider(speech.provider); }
  if (speech.model) { $("#speechModel").value = speech.model; speechConfig.model = speech.model; }
  if (speech.serverUrl && !(LocalASR?.checkLocalServerUrl(speech.serverUrl))) { $("#serverUrl").value = speech.serverUrl; speechConfig.serverUrl = speech.serverUrl; }
  if (speech.serverModel) { $("#serverModel").value = speech.serverModel; speechConfig.serverModel = speech.serverModel; }
  // 浏览器内模型：记住选中的模型和下载源，否则刷新后回到默认模型，已下载的模型会被当成“未下载”
  if (speech.localModel && LocalASR?.findModel(speech.localModel)) speechConfig.localModel = speech.localModel;
  if (speech.localHost && LocalASR && Object.values(LocalASR.MODEL_HOSTS).some((host) => host.url === speech.localHost)) speechConfig.localHost = speech.localHost;
  if (speech.mode) { $("#speechMode").value = speech.mode; speechConfig.mode = speech.mode; }
  settingsSaved = true;
  updateSpeechSupport();
  updateProviderBadge();
}

function speechServiceName() {
  const { engine } = resolveSpeechEngine();
  if (engine) return engineName(engine);
  return isLocalMode(speechConfig.mode) ? engineName(speechConfig.mode) : speechProviders[speechConfig.provider].name;
}

// One source of truth for the header badge; applyUiLanguage() used to reset it to "Model settings".
function updateProviderBadge() {
  if (!settingsSaved) { $("#providerBadge").textContent = t("模型设置", "Model settings"); return; }
  const modeName = config.mode === "quality" ? t("高质量", "Quality") : t("省钱", "Economy");
  const speechName = speechServiceName();
  $("#providerBadge").textContent = AI.canUseTextModel(config) ? `${speechName} · ${providers[config.provider].name} · ${modeName}` : speechName;
}

function saveSettings() {
  const nextSpeech = {
    mode: $("#speechMode").value,
    provider: $("#speechProvider").value,
    model: $("#speechModel").value.trim(),
    key: $("#speechKey").value.trim(),
    localModel: $("#localModel")?.value || speechConfig.localModel,
    localHost: $("#localHost")?.value || speechConfig.localHost,
    serverUrl: $("#serverUrl")?.value.trim() || speechConfig.serverUrl,
    serverModel: $("#serverModel")?.value.trim() || "",
  };
  const nextText = {
    key: $("#apiKey").value.trim(),
    endpoint: $("#endpoint").value.trim(),
    model: $("#model").value.trim(),
    mode: $("#aiMode")?.value === "quality" ? "quality" : "economy",
    summaryModel: $("#summaryModel")?.value.trim() || "",
    // 同一份术语表既用于识别 prompt，也用于翻译
    glossary: $("#glossary")?.value.trim() || "",
  };

  // Validate everything before applying, so a rejected endpoint never receives the key.
  if (nextSpeech.mode === "cloud" && !nextSpeech.model) return toast(t("请填写语音模型名称", "Enter a speech model name"));
  const hasLocal = Boolean(localEngine) && localModelsCached.has(nextSpeech.localModel);
  const needsCloud = nextSpeech.mode === "cloud" || (nextSpeech.mode === "auto" && !supportsNativeRecognition() && !hasLocal);
  if (needsCloud && !nextSpeech.key) return toast(nextSpeech.mode === "auto" ? t("请下载一个本地模型，或填写云端语音 API Key", "Download a local model or enter a cloud speech API key") : t("当前识别方式需要语音 API Key", "This recognition mode requires a speech API key"));
  if (nextSpeech.mode === "local" && !hasLocal) return toast(t("请先下载所选的本地模型", "Download the selected local model first"));
  if (nextSpeech.mode === "localserver") {
    const serverProblem = LocalASR?.checkLocalServerUrl(nextSpeech.serverUrl);
    if (serverProblem) return toast(serverProblem);
  }
  if (!nextText.endpoint || !nextText.model) return toast(t("请填写文本模型接口和名称", "Enter the text model endpoint and name"));
  const endpointProblem = checkTextEndpoint(nextText.endpoint);
  if (endpointProblem) return toast(endpointProblem);
  Object.assign(speechConfig, nextSpeech);
  Object.assign(config, nextText);
  speechConfig.glossary = $("#glossary")?.value || "";
  glossary = Speech.parseGlossary(speechConfig.glossary);

  speechConfig.failed = false;
  settingsSaved = true;
  const speechName = speechServiceName();
  updateProviderBadge();
  $("#modal").classList.remove("open");
  $("#statusSub").textContent = t(`${speechName} 已就绪，点击开始录音`, `${speechName} is ready. Start recording.`);
  toast(persistSettings());
  // 选了本机服务：保存后在后台检查一次，结果显示在设置里，录音前还会再查
  if (speechConfig.mode === "localserver") diagnoseServer({ quiet: true });
}

// ---------------------------------------------------------------------------
// Workspace UX: sessions & local history, export, search, editing, captions.
// Sessions (notes and, if the user chooses, original audio) stay in this browser's
// IndexedDB only; API keys are never stored.
// ---------------------------------------------------------------------------

const emptyStateHtml = $("#transcript").innerHTML;
const initialChipsHtml = $("#chips").innerHTML;

function newSessionId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function readPref(key, fallback) {
  try { return window.localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

function writePref(key, value) {
  try { window.localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

function secondsFromStamp(value) {
  return String(value || "0").split(":").reduce((total, part) => total * 60 + (Number(part) || 0), 0);
}

function formatClock(totalSeconds, withHours = false) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const pad = (number) => String(number).padStart(2, "0");
  return hours || withHours ? `${pad(hours)}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`;
}

function currentElapsedSeconds() {
  return Math.floor(elapsedMs() / 1000);
}

function lineIndexOf(element) {
  const id = element?.dataset.lineId;
  return lines.findIndex((line) => String(line.id) === id);
}

/** Double-click arming for destructive actions, instead of blocking confirm() dialogs. */
function confirmByRepeat(action, message) {
  const now = Date.now();
  if ((armedActions.get(action) || 0) > now) {
    armedActions.delete(action);
    return true;
  }
  armedActions.set(action, now + 4000);
  toast(message);
  return false;
}

// --- Speakers --------------------------------------------------------------

function refreshSpeakerButtons() {
  document.querySelectorAll("[data-speaker]").forEach((button) => {
    if (!button.querySelector("input")) button.textContent = speakerLabel(Number(button.dataset.speaker));
  });
}

function rebuildSpeakerButtons(count) {
  document.querySelectorAll("[data-speaker]").forEach((button) => { if (Number(button.dataset.speaker) > 2) button.remove(); });
  speakerCount = 2;
  while (speakerCount < count) {
    speakerCount += 1;
    const number = speakerCount;
    const button = document.createElement("button");
    button.className = "speakerbtn";
    button.dataset.speaker = number;
    button.onclick = () => selectSpeaker(number);
    $("#addSpeaker").before(button);
  }
  refreshSpeakerButtons();
  selectSpeaker(Math.min(activeSpeaker, speakerCount));
}

function renameSpeaker(button) {
  const number = Number(button.dataset.speaker);
  const input = document.createElement("input");
  input.value = speakerLabel(number);
  input.maxLength = 24;
  input.setAttribute("aria-label", t("说话人名称", "Speaker name"));
  button.textContent = "";
  button.append(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save) {
      if (value && value !== speakerLabel(number)) speakerNames[number] = value;
      else if (!value) delete speakerNames[number];
      scheduleAutosave();
    }
    input.remove();
    refreshSpeakerButtons();
    render();
  };
  input.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    if (event.key === "Escape") finish(false);
  };
  input.onblur = () => finish(true);
  input.onclick = (event) => event.stopPropagation();
}

// --- Line actions (star / edit / copy / speaker) ---------------------------

function markLatest() {
  const line = lines[lines.length - 1];
  if (!line) return toast(t("还没有可标记的内容", "Nothing to mark yet"));
  line.starred = !line.starred;
  updateLineElement(line);
  toast(line.starred ? t(`已标记 ${line.time} 为重点`, `Marked ${line.time} as key moment`) : t("已取消标记", "Mark removed"));
}

function editLine(element, index) {
  const line = lines[index];
  const words = element.querySelector(".words");
  if (!line || !words || words.isContentEditable) return;
  words.textContent = line.text;
  words.contentEditable = "true";
  words.spellcheck = false;
  words.focus();
  const range = document.createRange();
  range.selectNodeContents(words);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const value = words.textContent.replace(/\s+/g, " ").trim();
    words.contentEditable = "false";
    const changed = save && value && value !== line.text;
    if (changed) {
      line.text = value;
      line.edited = true;
    }
    updateLineElement(line);
    // A corrected line gets a fresh translation (the old one described the wrong words).
    if (changed && line.translation && $("#targetLang").value !== "off") {
      translator.enqueue({ text: line.text, line });
      translator.flush();
    }
  };
  words.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); finish(true); }
    if (event.key === "Escape") finish(false);
  };
  words.onblur = () => finish(true);
}

$("#transcript").addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  const element = event.target.closest(".line:not(.interim)");
  if (!button || !element) return;
  const index = lineIndexOf(element);
  const line = lines[index];
  if (!line) return;
  const action = button.dataset.action;
  if (action === "speaker") cycleSpeaker(index);
  if (action === "star") { line.starred = !line.starred; updateLineElement(line); }
  if (action === "edit") editLine(element, index);
  if (action === "copy") {
    navigator.clipboard?.writeText(`${line.text}${line.translation ? `\n${line.translation}` : ""}`)
      .then(() => toast(t("已复制这一句", "Line copied")), () => toast(t("复制失败", "Copy failed")));
  }
});
$("#transcript").addEventListener("dblclick", (event) => {
  const element = event.target.closest(".line:not(.interim)");
  if (element && event.target.closest(".words")) editLine(element, lineIndexOf(element));
});
$("#transcript").addEventListener("scroll", () => {
  if (isNearBottom($("#transcript"))) $("#jumpLatest").hidden = true;
}, { passive: true });
$("#jumpLatest").onclick = () => {
  const box = $("#transcript");
  box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
  $("#jumpLatest").hidden = true;
};

// --- Search & view ---------------------------------------------------------

function searchMarks() {
  return Array.from($("#transcript").querySelectorAll(".line:not(.interim) mark"));
}

function updateSearchCount() {
  const count = searchQuery ? searchMarks().length : 0;
  $("#searchCount").textContent = searchQuery ? (count ? t(`${count} 处`, `${count} found`) : t("无结果", "No match")) : "";
}

function jumpToMatch(step) {
  const marks = searchMarks();
  if (!marks.length) return;
  searchCursor = (searchCursor + step + marks.length) % marks.length;
  marks.forEach((mark, index) => mark.classList.toggle("current", index === searchCursor));
  marks[searchCursor].scrollIntoView({ block: "center", behavior: "smooth" });
  $("#searchCount").textContent = `${searchCursor + 1}/${marks.length}`;
}

$("#searchInput").addEventListener("input", (event) => {
  searchQuery = event.target.value.trim();
  searchCursor = -1;
  if (lines.length) render();
  updateSearchCount();
});
$("#searchInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); jumpToMatch(event.shiftKey ? -1 : 1); }
  if (event.key === "Escape") { event.target.value = ""; event.target.dispatchEvent(new Event("input")); event.target.blur(); }
});

function applyView() {
  const box = $("#transcript");
  box.classList.toggle("view-source", viewMode === "source");
  box.classList.toggle("view-translation", viewMode === "translation");
  box.style.setProperty("--fs", `${fontSize}px`);
  document.querySelectorAll("#viewMode [data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === viewMode);
    button.setAttribute("aria-pressed", String(button.dataset.view === viewMode));
  });
  writePref("yuliu:view", JSON.stringify({ viewMode, fontSize }));
}

try {
  const saved = JSON.parse(readPref("yuliu:view", "{}"));
  if (["both", "source", "translation"].includes(saved.viewMode)) viewMode = saved.viewMode;
  if (Number(saved.fontSize) >= 14 && Number(saved.fontSize) <= 30) fontSize = Number(saved.fontSize);
} catch { /* ignore malformed prefs */ }
document.querySelectorAll("#viewMode [data-view]").forEach((button) => { button.onclick = () => { viewMode = button.dataset.view; applyView(); }; });
$("#fontDown").onclick = () => { fontSize = Math.max(14, fontSize - 2); applyView(); };
$("#fontUp").onclick = () => { fontSize = Math.min(30, fontSize + 2); applyView(); };
$("#sceneSelect").onchange = (event) => {
  scene = event.target.value;
  refreshSpeakerButtons();
  render();
  scheduleAutosave();
};

// --- Live session stats ----------------------------------------------------

function countWords(text) {
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) || []).length;
  const latin = (text.replace(/[㐀-鿿豈-﫿]/g, " ").match(/[A-Za-z0-9]+(?:['’][A-Za-z]+)?/g) || []).length;
  return cjk + latin;
}

function updateSideSoon() {
  window.clearTimeout(sideTimer);
  sideTimer = window.setTimeout(updateSide, 250);
}

function updateSide() {
  const has = lines.length > 0;
  $("#newSessionBtn").hidden = !has || recording;
  $("#resummarizeBtn").hidden = !has || recording || summaryState === "working";
  $(".detail")?.classList.toggle("has-stats", has);
  const box = $("#statsBox");
  box.hidden = !has;
  if (!has) return;
  const perSpeaker = new Map();
  let words = 0;
  lines.forEach((line) => {
    const count = countWords(line.text);
    words += count;
    perSpeaker.set(line.speaker, (perSpeaker.get(line.speaker) || 0) + count);
  });
  const starred = lines.filter((line) => line.starred);
  const shares = Array.from(perSpeaker.entries()).sort((a, b) => b[1] - a[1]).map(([speaker, count]) => {
    const percent = words ? Math.round((count / words) * 100) : 0;
    return `<div class="share-row"><span>${escapeHtml(speakerLabel(speaker))}</span><span class="share-bar"><i style="width:${percent}%"></i></span><em>${percent}%</em></div>`;
  }).join("");
  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat"><b id="statDuration">${formatClock(currentElapsedSeconds())}</b><span>${t("时长", "Duration")}</span></div>
      <div class="stat"><b>${words.toLocaleString()}</b><span>${t("字 / 词", "Words")}</span></div>
      <div class="stat"><b>${lines.length}</b><span>${t("段落", "Segments")}</span></div>
      <div class="stat"><b>${starred.length}</b><span>${t("重点标记", "Key moments")}</span></div>
    </div>
    <h4>${t("发言占比", "Talk time share")}</h4><div class="share">${shares}</div>
    ${starred.length ? `<h4>${t("重点标记", "Key moments")}</h4><div class="marks">${starred.slice(-6).map((line) => `<button type="button" data-goto="${escapeHtml(String(line.id))}"><span>${escapeHtml(line.time)}</span>${escapeHtml(line.text.slice(0, 42))}</button>`).join("")}</div>` : ""}`;
}

$("#statsBox").addEventListener("click", (event) => {
  const target = event.target.closest("[data-goto]");
  if (!target) return;
  const line = lines.find((item) => String(item.id) === target.dataset.goto);
  if (line) lineElementFor(line)?.scrollIntoView({ block: "center", behavior: "smooth" });
});

// --- Sessions & persistent history -------------------------------------------
// 存储：public/history-store.js（IndexedDB）。文字记录与原音频分开保存，用户每次录音结束后
// 自己选择“纪要 / 原音频 / 都保存 / 都不保存”。录音期间会把逐字稿和音频分块临时写进
// 同一个数据库作为草稿（防止崩溃、刷新、断电丢失），选择之后按选择保留或删除。

const HistoryLib = window.YuliuHistory;
let historyStore = null;
let historyReady = null;
let historyWrites = Promise.resolve();
// 当前会话在存储里的状态：none 未写入 / draft 草稿（录音中或待选择）/ saved 已按选择保存
let sessionPersist = "none";
let sessionKeep = { notes: false, audio: false };
let sessionDecided = false; // 用户是否已对当前内容做过选择（包括“不保存”）
let sessionTitleText = "";
let sessionAudio = { takes: [] }; // 本页内存中的原音频副本（写入存储失败时仍可下载）
let audioCapture = null;
let historyFilter = { query: "", kind: "all" };
let historyDetailId = "";
const summaryRetrying = new Set();
const objectUrls = new Set();

function initHistory() {
  if (!HistoryLib) return Promise.resolve(null);
  historyReady = HistoryLib.openStore().then(async (store) => {
    historyStore = store;
    const records = await store.list();
    const changed = HistoryLib.recoverOnLoad(records);
    for (const record of changed) {
      // 草稿里的音频统计只更新到最后一次写草稿；按实际写入的分块重新统计
      if (record.interrupted) {
        const stats = await store.audioStats(record.id).catch(() => []);
        record.audio.takes = stats.map((stat) => {
          const old = record.audio.takes.find((take) => take.take === stat.take) || {};
          return { ...stat, durationMs: Math.max(old.durationMs || 0, stat.chunks * (TUNING.audioChunkMs || AUDIO_CHUNK_MS)), complete: false };
        });
      }
      await store.put(record).catch(() => {});
    }
    const interrupted = changed.filter((record) => record.interrupted && record.status === "pending").length;
    // 存储不可用（store.kind === "memory"）不在启动时弹提示，保存对话框和“最近记录”里会明确写出
    if (interrupted) toast(t(`发现 ${interrupted} 条中断的录音，已保留在“最近记录”，请选择保存方式`, `${interrupted} interrupted recording(s) kept in Recent sessions; choose what to keep.`));
    else if (store.migrated) toast(t(`已把 ${store.migrated} 条旧记录迁移到新的历史记录`, `Migrated ${store.migrated} older sessions`));
    updateHistoryBadge(records);
    return store;
  }).catch((error) => {
    toast(t(`历史记录不可用：${error?.message || error}`, `History unavailable: ${error?.message || error}`));
    return null;
  });
  return historyReady;
}

function queueHistoryWrite(task) {
  const run = historyWrites.then(task, task);
  historyWrites = run.catch(() => {});
  return run;
}

function updateHistoryBadge(records) {
  const pending = records.filter((record) => record.status === "pending").length;
  const badge = $("#historyBadge");
  if (!badge) return;
  badge.hidden = !pending;
  badge.textContent = String(pending);
  badge.title = t(`${pending} 条记录待选择保存方式`, `${pending} session(s) need a save choice`);
}

function refreshHistoryBadge() {
  historyStore?.list().then(updateHistoryBadge).catch(() => {});
}

function sceneName(value) {
  return { meeting: t("会议", "Meeting"), class: t("课堂", "Lecture"), interview: t("访谈", "Interview") }[value] || t("会议", "Meeting");
}

function sessionTitle(createdAt = sessionCreatedAt, sceneValue = scene) {
  const date = new Date(createdAt);
  const when = date.toLocaleString(uiLanguage === "zh" ? "zh-CN" : "en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return `${when} · ${sceneName(sceneValue)}`;
}

function displayTitle(record) {
  return record.title || sessionTitle(record.createdAt, record.scene);
}

// Sessions saved before the structured summary existed stored { state, text }.
function normalizeStoredSummary(summary) {
  if (!summary) return null;
  if (summary.state !== undefined && "data" in summary) return summary.state === "done" ? normalizeStoredSummary(summary.data) : null;
  if (Array.isArray(summary.key_points)) return summary;
  if (summary.text) return { title: "", summary: summary.text, key_points: [], decisions: [], action_items: [], open_questions: [] };
  return null;
}

function summaryPlainText(summary) {
  return AI.summaryToText(normalizeStoredSummary(summary));
}

function currentSummaryRecord() {
  const state = summaryState === "idle" ? "none" : summaryState;
  return { state, data: state === "done" ? lastSummary : null, error: state === "failed" ? lastSummaryError : "", updatedAt: Date.now() };
}

function snapshotSession() {
  return {
    id: sessionId,
    title: sessionTitleText,
    createdAt: sessionCreatedAt,
    updatedAt: Date.now(),
    scene,
    sourceLang: $("#sourceLang").value,
    targetLang: translationOn() ? $("#targetLang").value : "off",
    speakerNames,
    speakerCount,
    duration: currentElapsedSeconds(),
    summary: summaryState === "done" ? lastSummary : null,
    lines: lines.map(({ id, time, at, text, translation, speaker, starred, edited }) => ({ id, time, at, text, translation, speaker, starred, edited })),
  };
}

/** 当前会话 → 存储记录。status/keep 由调用方决定 */
// 注意：快照必须在排队写入之前同步取好，否则写入执行时全局状态可能已经切到下一个会话
function takeSnapshot() {
  return { snap: snapshotSession(), summary: currentSummaryRecord() };
}

function sessionRecord(status, keep, previous = null, taken = takeSnapshot()) {
  const { snap, summary } = taken;
  const keepNotes = status !== "saved" || keep.notes;
  return {
    ...(previous || {}),
    ...snap,
    status,
    keep,
    lines: keepNotes ? snap.lines : [],
    summary: keepNotes ? summary : { state: "none" },
    audio: previous?.audio || { takes: [] },
    interrupted: false,
  };
}

/** 自动保存：录音中写草稿；已保存“纪要”的会话同步后续校对；其它情况不写 */
function saveCurrentSession() {
  window.clearTimeout(autosaveTimer);
  if (!historyStore || isDemoSession) return Promise.resolve();
  if (recording) return writeDraft("recording");
  if (sessionPersist === "draft" && (lines.length || sessionAudio.takes.length)) return writeDraft("pending");
  if (sessionPersist === "saved" && sessionKeep.notes && lines.length) {
    const id = sessionId;
    const taken = takeSnapshot();
    return queueHistoryWrite(async () => {
      const previous = await historyStore.get(id);
      if (!previous || previous.status !== "saved") return;
      await historyStore.put({ ...sessionRecord("saved", previous.keep, previous, taken), title: previous.title });
    }).catch(reportStorageError);
  }
  return Promise.resolve();
}

function writeDraft(status) {
  if (!historyStore || isDemoSession) return Promise.resolve();
  const id = sessionId;
  const taken = takeSnapshot();
  const titleText = sessionTitleText;
  const audioTakes = sessionAudio.takes.map((take) => ({ ...take }));
  return queueHistoryWrite(async () => {
    const previous = await historyStore.get(id);
    const keep = previous?.keep || sessionKeep;
    const record = sessionRecord(status, keep, previous, taken);
    record.title = previous?.title || titleText;
    record.audio = { takes: await audioTakesFor(id, previous, audioTakes) };
    await historyStore.put(record);
    if (sessionId === id && sessionPersist !== "saved") sessionPersist = "draft";
    if (sessionId === id && status === "recording") sessionPersist = "draft";
  }).catch(reportStorageError);
}

/** 合并存储里的分块统计与内存里的时长/完整性信息 */
async function audioTakesFor(id, previous, memoryTakes = id === sessionId ? sessionAudio.takes : []) {
  const stats = historyStore ? await historyStore.audioStats(id).catch(() => []) : [];
  const known = new Map((previous?.audio?.takes || []).map((take) => [take.take, take]));
  const memory = new Map(memoryTakes.map((take) => [take.take, take]));
  const takes = new Set([...stats.map((s) => s.take), ...memory.keys()]);
  return [...takes].sort((a, b) => a - b).map((number) => {
    const stat = stats.find((s) => s.take === number) || { bytes: 0, chunks: 0 };
    const mem = memory.get(number);
    const old = known.get(number) || {};
    return {
      take: number,
      mime: mem?.mime || stat.mime || old.mime || "audio/webm",
      bytes: stat.bytes,
      chunks: stat.chunks,
      durationMs: mem?.durationMs || old.durationMs || 0,
      complete: mem ? !mem.recording && !mem.writeFailed : old.complete !== false,
    };
  });
}

let lastStorageToast = 0;
function reportStorageError(error) {
  if (Date.now() - lastStorageToast < 8000) return;
  lastStorageToast = Date.now();
  toast(error?.quota
    ? t("浏览器存储空间不足：记录暂存在本页，请导出或在“最近记录”里删除旧录音后重试", "Browser storage is full. The session is kept on this page; export it or delete old recordings and retry.")
    : t(`保存记录失败：${error?.message || error}`, `Could not save: ${error?.message || error}`));
}

function scheduleAutosave() {
  window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(saveCurrentSession, 1500);
}

// --- Original audio capture -------------------------------------------------

const AUDIO_CHUNK_MS = 4000;

function audioRecordingType() {
  if (!window.MediaRecorder) return "";
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) || "";
}

/** 录音开始时同时录一份完整原音频；每 4 秒写一块到存储，崩溃时已写部分仍在 */
function startAudioCapture(stream) {
  audioCapture = null;
  if (isDemoSession || !stream || !window.MediaRecorder) return;
  const existing = Math.max(-1, ...sessionAudio.takes.map((take) => take.take), ...(sessionAudio.storedTakes || []));
  const take = { take: existing + 1, mime: audioRecordingType() || "audio/webm", chunks: [], bytes: 0, startedAt: Date.now(), durationMs: 0, recording: true, writeFailed: false };
  let recorder;
  try {
    recorder = new MediaRecorder(stream, { ...(audioRecordingType() ? { mimeType: audioRecordingType() } : {}), audioBitsPerSecond: 48000 });
  } catch {
    return;
  }
  take.mime = recorder.mimeType || take.mime;
  recorder.__yuliuSessionAudio = true; // 与分段识别用的录音器区分（测试也靠它区分）
  const id = sessionId;
  let seq = 0;
  let writes = Promise.resolve();
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.ondataavailable = (event) => {
    if (!event.data?.size) return;
    const blob = event.data;
    const index = seq++;
    take.chunks.push(blob);
    take.bytes += blob.size;
    take.durationMs = Date.now() - take.startedAt;
    if (!historyStore || take.writeFailed) return;
    writes = writes.then(() => historyStore.appendAudioChunk({ sessionId: id, take: take.take, seq: index, blob, mime: take.mime })).catch((error) => {
      take.writeFailed = true;
      toast(error?.quota
        ? t("存储空间不足：原音频无法继续写入浏览器存储，录音仍在内存中，结束后可直接下载", "Storage is full: audio is no longer written to browser storage. It is kept in memory; download it after stopping.")
        : t("原音频写入失败，结束后请直接下载", "Could not store audio; download it after stopping."));
    });
  };
  recorder.onerror = () => { take.writeFailed = true; };
  try {
    recorder.start(TUNING.audioChunkMs || AUDIO_CHUNK_MS);
  } catch {
    return;
  }
  sessionAudio.takes.push(take);
  audioCapture = { recorder, take, stopped, flush: () => writes };
}

async function stopAudioCapture() {
  const capture = audioCapture;
  audioCapture = null;
  if (!capture) return;
  if (capture.recorder.state !== "inactive") {
    try { capture.recorder.stop(); } catch { /* already stopped */ }
    await Promise.race([capture.stopped, sleep(3000)]);
  }
  await capture.flush();
  capture.take.recording = false;
  capture.take.durationMs = Date.now() - capture.take.startedAt;
}

function takeBlob(take) {
  return new Blob(take.chunks, { type: take.mime });
}

function audioExtension(mime) {
  if (/mp4|m4a|aac/.test(mime)) return "m4a";
  if (/ogg/.test(mime)) return "ogg";
  if (/wav/.test(mime)) return "wav";
  return "webm";
}

function audioFileName(record, take, count) {
  const base = fileName(record, "x").replace(/\.x$/, "");
  return `${base}${count > 1 ? `-${take.take + 1}` : ""}.${audioExtension(take.mime || "")}`;
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/** 重新写入内存里的音频（之前因空间不足失败时，用户清理空间后可重试） */
async function rewriteAudioFromMemory(takes, id) {
  for (const take of takes) {
    if (!take.writeFailed) continue;
    for (const [seq, blob] of take.chunks.entries()) await historyStore.appendAudioChunk({ sessionId: id, take: take.take, seq, blob, mime: take.mime });
    take.writeFailed = false;
  }
}

// --- Save dialog ------------------------------------------------------------

let saveTargetId = "";
let saveInFlight = false;

function readSaveChoice() {
  try {
    const value = JSON.parse(readPref("yuliu:saveChoice", "") || "null");
    if (value && typeof value === "object") return { notes: Boolean(value.notes), audio: Boolean(value.audio) };
  } catch { /* ignore */ }
  return { notes: true, audio: false };
}

/** 录音结束（或打开一条“待选择”记录）时弹出：纪要与原音频分别勾选 */
async function openSaveDialog(targetId = sessionId) {
  saveTargetId = targetId;
  const record = historyStore ? await historyStore.get(targetId) : null;
  const isCurrent = targetId === sessionId;
  const choice = record && (record.keep.notes || record.keep.audio) ? record.keep : readSaveChoice();
  $("#saveNotes").checked = choice.notes;
  $("#saveAudio").checked = choice.audio;
  $("#saveTitle").value = record?.title || (isCurrent ? sessionTitleText : "") || (isCurrent && summaryState === "done" && lastSummary?.title) || "";
  $("#saveTitle").placeholder = record ? displayTitle(record) : sessionTitle();
  $("#saveDialog").dataset.target = targetId;
  $("#saveDialog").hidden = false;
  await updateSaveDialog();
  $("#saveConfirm").focus();
}

function closeSaveDialog() {
  $("#saveDialog").hidden = true;
  saveTargetId = "";
}

async function updateSaveDialog() {
  if ($("#saveDialog").hidden || !saveTargetId) return;
  const id = saveTargetId;
  const isCurrent = id === sessionId;
  const record = historyStore ? await historyStore.get(id) : null;
  if (id !== saveTargetId) return;
  const lineCount = isCurrent ? lines.length : (record?.lines.length || 0);
  const summary = isCurrent ? currentSummaryRecord() : (record?.summary || { state: "none" });
  const notesCopy = {
    done: t("AI 纪要已生成", "AI summary ready"),
    working: t("AI 纪要生成中…保存后会自动补上", "Summarizing… it will be added once ready"),
    nomodel: t("未连接文本模型，暂无 AI 纪要：只会保存逐字稿，之后可在“最近记录”里生成纪要", "No text model connected: only the transcript is saved; generate the summary later from Recent sessions"),
    failed: t(`AI 纪要生成失败${summary.error ? `（${summary.error}）` : ""}：会保存逐字稿，之后可重试生成`, `Summary failed${summary.error ? ` (${summary.error})` : ""}: the transcript is saved and you can retry later`),
    none: t("尚未生成 AI 纪要：会保存逐字稿，之后可生成", "No AI summary yet: the transcript is saved; generate it later"),
  }[summary.state] || "";
  $("#saveNotesInfo").textContent = lineCount ? `${t(`逐字稿 ${lineCount} 段`, `${lineCount} transcript segments`)} · ${notesCopy}` : t("没有识别到文字", "No transcript text");
  $("#saveNotes").disabled = !lineCount;
  if (!lineCount) $("#saveNotes").checked = false;

  const takes = isCurrent ? await audioTakesFor(id, record) : (record?.audio.takes || []);
  const memoryTakes = isCurrent ? sessionAudio.takes : [];
  const bytes = Math.max(takes.reduce((sum, take) => sum + take.bytes, 0), memoryTakes.reduce((sum, take) => sum + take.bytes, 0));
  const failed = memoryTakes.some((take) => take.writeFailed);
  const incomplete = !isCurrent && takes.some((take) => !take.complete);
  const duration = Math.round(Math.max(...takes.map((take) => take.durationMs), ...memoryTakes.map((take) => take.durationMs), 0) / 1000);
  let audioInfo = bytes ? `${HistoryLib.formatBytes(bytes)}${takes.length > 1 ? ` · ${t(`${takes.length} 段录音`, `${takes.length} takes`)}` : ""}${duration ? ` · ${formatClock(duration)}` : ""}` : t("本次没有录到原音频（演示模式或浏览器不支持录音）", "No audio was captured (demo mode or recording unsupported)");
  if (failed) audioInfo += ` · ${t("⚠ 空间不足，未完整写入存储；保存时会重试，也可先下载", "⚠ not fully stored (storage full); saving retries, or download first")}`;
  if (incomplete) audioInfo += ` · ${t("录音中断，只保留到中断前已写入的部分", "interrupted: only the part written before the interruption is kept")}`;
  $("#saveAudioInfo").textContent = audioInfo;
  $("#saveAudio").disabled = !bytes;
  if (!bytes) $("#saveAudio").checked = false;
  $("#saveAudioDownload").hidden = !(isCurrent && memoryTakes.some((take) => take.bytes));

  const estimate = await HistoryLib.estimate();
  const where = historyStore?.kind === "memory"
    ? t("⚠ 浏览器存储不可用：只保存在本页内存，刷新即丢失", "⚠ Browser storage unavailable: kept in this page's memory only")
    : t("保存位置：本浏览器的 IndexedDB（当前网站专用，不上传服务器）。清除浏览器网站数据会一并删除。", "Saved in this browser's IndexedDB for this site only; nothing is uploaded. Clearing site data deletes it.");
  $("#saveWhere").textContent = estimate ? `${where} ${t(`已用 ${HistoryLib.formatBytes(estimate.usage)}，约可用 ${HistoryLib.formatBytes(estimate.available)}`, `Used ${HistoryLib.formatBytes(estimate.usage)}, about ${HistoryLib.formatBytes(estimate.available)} free`)}` : where;
  syncSaveButtons();
}

function syncSaveButtons() {
  const any = $("#saveNotes").checked || $("#saveAudio").checked;
  $("#saveConfirm").disabled = saveInFlight || !any;
  $("#saveConfirm").textContent = saveInFlight ? t("正在保存…", "Saving…") : t("保存所选", "Save selected");
  $("#saveDiscard").disabled = saveInFlight;
}

async function confirmSave() {
  if (saveInFlight || !saveTargetId) return; // 连点“保存”只写一次
  const keep = { notes: $("#saveNotes").checked, audio: $("#saveAudio").checked };
  if (!keep.notes && !keep.audio) return;
  saveInFlight = true;
  syncSaveButtons();
  const id = saveTargetId;
  const title = $("#saveTitle").value.trim();
  try {
    await applySaveChoice(id, keep, title);
    writePref("yuliu:saveChoice", JSON.stringify(keep));
    closeSaveDialog();
    toast(keep.notes && keep.audio ? t("纪要和原音频已保存到本浏览器，可在“最近记录”查看", "Notes and audio saved in this browser (Recent sessions)") : keep.notes ? t("纪要已保存到本浏览器，可在“最近记录”查看", "Notes saved in this browser (Recent sessions)") : t("原音频已保存到本浏览器，可在“最近记录”查看", "Audio saved in this browser (Recent sessions)"));
  } catch (error) {
    $("#saveError").hidden = false;
    $("#saveError").textContent = error?.quota
      ? t("保存失败：浏览器存储空间不足。可先“下载原音频”或导出文字，或在“最近记录”里删除旧录音后再点保存重试（数据仍在本页）。", "Save failed: storage is full. Download the audio or export the text, or delete old recordings and retry (data is still on this page).")
      : t(`保存失败：${error?.message || error}。数据仍在本页，可重试。`, `Save failed: ${error?.message || error}. Data is still on this page; retry.`);
  } finally {
    saveInFlight = false;
    syncSaveButtons();
    refreshHistoryAfterChange();
  }
}

async function applySaveChoice(id, keep, title) {
  await historyWrites; // 等草稿写完，避免旧草稿覆盖保存结果
  const isCurrent = id === sessionId;
  const taken = isCurrent ? takeSnapshot() : null;
  const memoryTakes = isCurrent ? sessionAudio.takes : [];
  await queueHistoryWrite(async () => {
    const previous = await historyStore.get(id);
    if (isCurrent && keep.audio) await rewriteAudioFromMemory(memoryTakes, id);
    let record;
    if (isCurrent) {
      record = sessionRecord("saved", keep, previous, taken);
    } else {
      if (!previous) throw new Error(t("记录已不存在", "Session no longer exists"));
      record = { ...previous, status: "saved", keep, interrupted: previous.interrupted };
      if (!keep.notes) { record.lines = []; record.summary = { state: "none" }; }
    }
    record.title = title || previous?.title || "";
    if (keep.audio) {
      record.audio = { takes: await audioTakesFor(id, previous, memoryTakes) };
    } else {
      await historyStore.deleteAudio(id);
      record.audio = { takes: [] };
    }
    await historyStore.put(record);
  });
  if (isCurrent) {
    sessionPersist = "saved";
    sessionKeep = keep;
    sessionDecided = true;
    sessionTitleText = title || sessionTitleText;
    if (!keep.audio) sessionAudio = { takes: [] };
  }
}

async function discardFromDialog() {
  if (saveInFlight || !saveTargetId) return;
  const id = saveTargetId;
  if (!confirmByRepeat(`discard:${id}`, t("再次点击“不保存”：将删除这次的逐字稿草稿和原音频（页面上的文字保留到新建记录前）", "Click again: the stored draft and audio will be deleted (on-screen text stays until a new session)"))) return;
  await historyWrites;
  await queueHistoryWrite(() => historyStore.delete(id)).catch(reportStorageError);
  if (id === sessionId) {
    sessionPersist = "none";
    sessionKeep = { notes: false, audio: false };
    sessionDecided = true;
    sessionAudio = { takes: [] };
  }
  closeSaveDialog();
  toast(t("未保存：草稿和原音频已删除", "Not saved: draft and audio deleted"));
  refreshHistoryAfterChange();
}

function laterFromDialog() {
  closeSaveDialog();
  toast(t("已暂存为“待选择”，可在“最近记录”里决定是否保存", "Kept as pending; decide later in Recent sessions"));
  refreshHistoryBadge();
}

$("#saveNotes").onchange = syncSaveButtons;
$("#saveAudio").onchange = syncSaveButtons;
$("#saveConfirm").onclick = confirmSave;
$("#saveDiscard").onclick = discardFromDialog;
$("#saveLater").onclick = laterFromDialog;
$("#saveAudioDownload").onclick = () => {
  const record = { createdAt: sessionCreatedAt };
  sessionAudio.takes.filter((take) => take.bytes).forEach((take) => downloadBlob(takeBlob(take), audioFileName(record, take, sessionAudio.takes.length)));
};

// --- Session lifecycle ------------------------------------------------------

function resetTranscriptView() {
  $("#transcript").innerHTML = emptyStateHtml;
  $("#chips").innerHTML = initialChipsHtml;
  applyUiLanguage();
}

function hasUndecidedContent() {
  return !isDemoSession && !sessionDecided && sessionPersist === "none" && lines.length > 0;
}

/** Starts a blank session. Returns false if the user still has to confirm discarding unsaved text. */
function startNewSession({ force = false } = {}) {
  if (recording) { toast(t("请先结束当前录音", "Stop the current recording first")); return false; }
  if (!force && hasUndecidedContent() && !confirmByRepeat("new", t("当前内容尚未保存，再次点击将清空（可先点“导出”）", "This session is not saved. Click again to discard it (export first if needed)."))) return false;
  if (sessionPersist !== "none") saveCurrentSession();
  if (!$("#saveDialog").hidden && saveTargetId === sessionId) closeSaveDialog();
  resetTranscript();
  sessionId = newSessionId();
  sessionCreatedAt = Date.now();
  isDemoSession = false;
  speakerNames = {};
  sessionPersist = "none";
  sessionKeep = { notes: false, audio: false };
  sessionDecided = false;
  sessionTitleText = "";
  sessionAudio = { takes: [] };
  $("#timer").textContent = "00:00";
  rebuildSpeakerButtons(2);
  resetTranscriptView();
  updateSide();
  return true;
}

async function loadSession(id) {
  if (recording) return toast(t("请先结束当前录音", "Stop the current recording first"));
  await historyReady;
  const session = await historyStore?.get(id);
  if (!session) return toast(t("找不到这条记录", "Session not found"));
  if (!session.lines.length) return toast(t("这条记录只保存了原音频，没有文字可载入", "This session has audio only; there is no text to load"));
  if (session.id !== sessionId && !startNewSession()) return;
  resetTranscript();
  sessionId = session.id;
  sessionCreatedAt = session.createdAt;
  isDemoSession = false;
  sessionPersist = session.status === "saved" ? "saved" : "draft";
  sessionKeep = session.keep;
  sessionDecided = session.status === "saved";
  sessionTitleText = session.title || "";
  sessionAudio = { takes: [], storedTakes: session.audio.takes.map((take) => take.take) };
  scene = session.scene || "meeting";
  $("#sceneSelect").value = scene;
  if (session.sourceLang) $("#sourceLang").value = session.sourceLang;
  if (session.targetLang) {
    if (session.targetLang !== "off") lastTargetLang = session.targetLang;
    setTranslation(session.targetLang !== "off", { save: false });
    if (session.targetLang !== "off") $("#targetLang").value = session.targetLang;
  }
  speakerNames = session.speakerNames || {};
  lines = session.lines.map((line, index) => ({ ...line, id: String(line.id || `h${index}`), at: line.at ?? secondsFromStamp(line.time) }));
  elapsedOffset = (session.duration || 0) * 1000;
  rebuildSpeakerButtons(Math.max(2, session.speakerCount || 2, ...lines.map((line) => line.speaker)));
  render();
  $("#transcript").scrollTop = 0;
  $("#timer").textContent = formatClock(session.duration || 0);
  $("#statusText").textContent = t("已打开历史记录", "Session opened");
  $("#statusSub").textContent = t(`共 ${lines.length} 段 · 点击“继续录音”可接着记录`, `${lines.length} segments · press Record again to continue`);
  $("#recordLabel").textContent = t("继续录音", "Record again");
  lastSummary = session.summary.state === "done" ? normalizeStoredSummary(session.summary.data) : null;
  lastSummaryError = session.summary.error || "";
  restoreSummary(lastSummary ? "done" : (session.summary.state === "failed" ? "failed" : "none"));
  closeHistory();
}

// --- Summary retry for stored sessions -------------------------------------

async function retrySummaryFor(id) {
  if (summaryRetrying.has(id)) return;
  if (id === sessionId && lines.length) {
    summarize();
    renderHistoryDetail(id);
    return;
  }
  const record = await historyStore.get(id);
  if (!record?.lines.length) return toast(t("这条记录没有逐字稿，无法生成纪要", "No transcript to summarize"));
  const textConfig = { ...textModelConfig(), summaryInstruction: "" };
  if (!AI.canUseTextModel(textConfig)) {
    const needsKey = textConfig.endpoint && textConfig.model && !textConfig.key;
    toast(needsKey
      ? t(`请在“模型设置”里重新填写 ${providers[config.provider]?.name || ""} API Key 后重试（为安全起见 Key 不会保存，刷新后需重填）`, `Re-enter the ${providers[config.provider]?.name || ""} API key in Model settings and retry (keys are never stored, so they are cleared on reload)`)
      : t("还没有连接文本模型：请在“模型设置”里选择 Ollama（本机免费）或其它文本模型后重试", "No text model: pick Ollama (local, free) or another text model in Model settings, then retry"));
    closeHistory();
    updateSpeechSupport();
    window.YuliuLocalModelsUI?.refresh();
    $("#modal").classList.add("open");
    return;
  }
  summaryRetrying.add(id);
  await historyStore.patch(id, (current) => ({ ...current, summary: { state: "working", data: null, error: "" } })).catch(reportStorageError);
  renderHistoryDetail(id);
  let summary = null;
  let error = "";
  try {
    summary = await summarizer.summarize(textConfig, record.lines);
  } catch (caught) {
    error = caught?.message || String(caught);
  }
  summaryRetrying.delete(id);
  await historyStore.patch(id, (current) => ({ ...current, summary: summary ? { state: "done", data: summary, error: "", updatedAt: Date.now() } : { state: "failed", data: null, error: error || t("模型没有返回内容", "The model returned nothing"), updatedAt: Date.now() } })).catch(reportStorageError);
  toast(summary ? t("纪要已生成并保存", "Summary generated and saved") : t(`纪要生成失败：${error || "模型没有返回内容"}；逐字稿仍保留，可再次重试`, `Summary failed: ${error || "empty response"}; transcript kept, retry anytime`));
  refreshHistoryAfterChange();
}

/** 当前会话纪要完成/失败后，同步到存储（草稿或已保存纪要的记录） */
function persistSummaryState() {
  if (!historyStore || isDemoSession) return;
  if (sessionPersist === "draft" || (sessionPersist === "saved" && sessionKeep.notes)) {
    const id = sessionId;
    const summary = currentSummaryRecord();
    queueHistoryWrite(() => historyStore.patch(id, (current) => (current.status === "saved" && !current.keep.notes ? current : { ...current, summary }))).catch(reportStorageError).then(() => {
      updateSaveDialog();
      if (!$("#historyDrawer").hidden) refreshHistoryAfterChange();
    });
  } else {
    updateSaveDialog();
  }
}

// --- History drawer ---------------------------------------------------------

function kindLabel(kind) {
  return { notes: t("纪要", "Notes"), audio: t("原音频", "Audio"), both: t("纪要 + 原音频", "Notes + audio"), pending: t("待选择保存方式", "Needs a choice") }[kind];
}

function summaryBadge(record) {
  if (!record.keep.notes && record.status === "saved") return "";
  return {
    done: "",
    working: t("纪要生成中", "summarizing"),
    failed: t("纪要失败·可重试", "summary failed · retry"),
    nomodel: t("仅逐字稿·未生成纪要", "transcript only · no summary"),
    none: t("仅逐字稿·未生成纪要", "transcript only · no summary"),
  }[record.summary.state] || "";
}

function formatDateTime(value) {
  return new Date(value).toLocaleString(uiLanguage === "zh" ? "zh-CN" : "en-US", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function revokeObjectUrls() {
  objectUrls.forEach((url) => URL.revokeObjectURL(url));
  objectUrls.clear();
}

async function renderHistory() {
  await historyReady;
  revokeObjectUrls();
  historyDetailId = "";
  $("#historyDetail").hidden = true;
  $("#historyListView").hidden = false;
  const listEl = $("#historyList");
  if (!historyStore) {
    listEl.innerHTML = `<div class="history-empty">${t("浏览器存储不可用，历史记录无法使用。", "Browser storage is unavailable.")}</div>`;
    return;
  }
  const all = await historyStore.list();
  updateHistoryBadge(all);
  const list = HistoryLib.filterRecords(all, historyFilter);
  const totalBytes = all.reduce((sum, record) => sum + (record.keep.audio || record.status !== "saved" ? record.audio.bytes : 0), 0);
  const estimate = await HistoryLib.estimate();
  $("#historyStorage").textContent = historyStore.kind === "memory"
    ? t("⚠ 浏览器存储不可用：记录只在本页内存中，刷新即丢失。", "⚠ Browser storage unavailable: sessions live in this page only.")
    : `${t("保存位置：本浏览器 IndexedDB（当前网站专用，不上传）", "Stored in this browser's IndexedDB (this site only, never uploaded)")} · ${t(`${all.length} 条，原音频 ${HistoryLib.formatBytes(totalBytes)}`, `${all.length} sessions, audio ${HistoryLib.formatBytes(totalBytes)}`)}${estimate ? ` · ${t(`约可用 ${HistoryLib.formatBytes(estimate.available)}`, `about ${HistoryLib.formatBytes(estimate.available)} free`)}${estimate.persisted ? "" : t("（浏览器空间紧张时可能被清理）", " (may be evicted when the browser is low on space)")}` : ""}`;
  $("#historyPersist").hidden = !estimate || estimate.persisted || historyStore.kind === "memory";
  if (!list.length) {
    listEl.innerHTML = `<div class="history-empty">${all.length ? t("没有匹配的记录。", "No matching sessions.") : t("还没有记录。每次录音结束后可选择保存纪要、原音频或都保存。", "No sessions yet. After each recording you choose to keep the notes, the audio, or both.")}</div>`;
    return;
  }
  listEl.innerHTML = list.map((record) => {
    const kind = HistoryLib.recordKind(record);
    const preview = record.summary.state === "done" ? (record.summary.data?.summary || record.summary.data?.key_points?.[0] || "") : (record.lines[0]?.text || "");
    const badge = summaryBadge(record);
    return `<div class="history-item${record.id === sessionId ? " current" : ""}${kind === "pending" ? " pending" : ""}" data-id="${escapeHtml(record.id)}">
      <button type="button" class="history-open" data-history="detail"><strong>${escapeHtml(displayTitle(record))}</strong>
      <span class="meta">${escapeHtml(formatDateTime(record.createdAt))} · ${formatClock(record.duration || 0)}${record.lines.length ? ` · ${t(`${record.lines.length} 段`, `${record.lines.length} segments`)}` : ""}${record.id === sessionId ? ` · ${t("当前", "current")}` : ""}</span>
      <span class="tags"><span class="tag kind-${kind}">${kindLabel(kind)}</span>${HistoryLib.hasPlayableAudio(record) ? `<span class="tag">▶ ${HistoryLib.formatBytes(record.audio.bytes)}</span>` : ""}${badge ? `<span class="tag warn">${badge}</span>` : ""}${record.interrupted ? `<span class="tag warn">${t("录音中断", "interrupted")}</span>` : ""}</span>
      ${preview ? `<span class="preview">${escapeHtml(preview)}</span>` : ""}</button>
    </div>`;
  }).join("");
}

async function renderHistoryDetail(id) {
  await historyReady;
  const record = await historyStore?.get(id);
  if (!record) { toast(t("找不到这条记录", "Session not found")); return renderHistory(); }
  revokeObjectUrls();
  historyDetailId = id;
  $("#historyListView").hidden = true;
  const box = $("#historyDetail");
  box.hidden = false;
  const kind = HistoryLib.recordKind(record);
  const summaryHtml = (() => {
    if (record.status === "saved" && !record.keep.notes) return `<p class="muted">${t("这条记录只保存了原音频，没有保存纪要和逐字稿。", "Audio only: no notes or transcript were kept.")}</p>`;
    const state = summaryRetrying.has(id) ? "working" : record.summary.state;
    if (state === "done") return `<h4>${escapeHtml(record.summary.data?.title || t("AI 纪要", "AI summary"))}</h4><div class="summary-rich">${renderSummary(normalizeStoredSummary(record.summary.data))}</div>`;
    const copy = {
      working: t("纪要生成中…", "Summarizing…"),
      failed: t(`纪要生成失败${record.summary.error ? `：${record.summary.error}` : ""}。逐字稿已保留，可重试。`, `Summary failed${record.summary.error ? `: ${record.summary.error}` : ""}. The transcript is kept; retry anytime.`),
      nomodel: t("没有 AI 纪要（录音时未连接文本模型）。下面是逐字稿，不是纪要。", "No AI summary (no text model was connected). Below is the transcript, not a summary."),
      none: t("还没有 AI 纪要。下面是逐字稿，不是纪要。", "No AI summary yet. Below is the transcript, not a summary."),
    }[state];
    return `<p class="muted${state === "failed" ? " warn" : ""}">${escapeHtml(copy || "")}</p>${state !== "working" && record.lines.length ? `<button type="button" class="tool" data-detail="summarize">${state === "failed" ? t("重试生成纪要", "Retry summary") : t("生成纪要", "Generate summary")}</button>` : ""}`;
  })();
  const takes = record.audio.takes.filter((take) => take.bytes > 0);
  const audioHtml = HistoryLib.hasPlayableAudio(record) || (record.status !== "saved" && takes.length)
    ? `<div class="audio-takes">${takes.map((take) => `<div class="audio-take" data-take="${take.take}"><span>${takes.length > 1 ? t(`第 ${take.take + 1} 段`, `Take ${take.take + 1}`) : t("原音频", "Audio")} · ${HistoryLib.formatBytes(take.bytes)}${take.durationMs ? ` · ${formatClock(Math.round(take.durationMs / 1000))}` : ""}${take.complete ? "" : ` · ${t("中断前部分", "partial")}`}</span><audio controls preload="metadata"></audio><button type="button" class="tool" data-detail="download-audio" data-take="${take.take}">${t("下载", "Download")}</button></div>`).join("")}</div>${record.status !== "saved" ? `<p class="muted">${t("这是录音草稿，尚未确认保存。", "This is an unconfirmed draft.")}</p>` : ""}`
    : `<p class="muted">${t("未保存原音频，无法回放。", "Audio was not kept, so there is nothing to play.")}</p>`;
  const transcriptHtml = record.lines.length
    ? `<div class="detail-lines">${record.lines.slice(0, 200).map((line) => `<p><span>${escapeHtml(line.time || "")}</span> <b>${escapeHtml(sessionLabelFor(record, line.speaker))}</b> ${escapeHtml(line.text || "")}${line.translation ? `<br><i>${escapeHtml(line.translation)}</i>` : ""}</p>`).join("")}${record.lines.length > 200 ? `<p class="muted">${t(`…共 ${record.lines.length} 段，完整内容请载入工作区或导出`, `…${record.lines.length} segments in total; load or export for all`)}</p>` : ""}</div>`
    : "";
  box.innerHTML = `
    <button type="button" class="link-btn" data-detail="back">← ${t("返回列表", "Back to list")}</button>
    <div class="detail-title"><h3 id="detailTitle">${escapeHtml(displayTitle(record))}</h3><button type="button" class="tool" data-detail="rename">${t("改名", "Rename")}</button></div>
    <div class="meta">${escapeHtml(formatDateTime(record.createdAt))} · ${formatClock(record.duration || 0)} · <span class="tag kind-${kind}">${kindLabel(kind)}</span>${record.interrupted ? ` · <span class="tag warn">${t("录音中断后恢复", "recovered after interruption")}</span>` : ""}</div>
    <div class="meta">${t("保存位置：本浏览器 IndexedDB · 最后更新", "Stored in this browser's IndexedDB · updated")} ${escapeHtml(formatDateTime(record.updatedAt))}</div>
    ${record.status !== "saved" ? `<div class="detail-actions"><button type="button" class="primary-sm" data-detail="choose">${t("选择保存方式", "Choose what to keep")}</button><button type="button" class="tool danger" data-detail="delete">${t("丢弃", "Discard")}</button></div>` : ""}
    <section><h4 class="sec">${t("纪要", "Notes")}</h4>${summaryHtml}</section>
    <section><h4 class="sec">${t("原音频", "Audio")}</h4>${audioHtml}</section>
    ${transcriptHtml ? `<section><h4 class="sec">${t("逐字稿", "Transcript")}</h4>${transcriptHtml}</section>` : ""}
    <div class="detail-actions">
      ${record.lines.length ? `<button type="button" class="tool" data-detail="load">${t("载入工作区", "Open in workspace")}</button><button type="button" class="tool" data-detail="export" data-format="md">${t("导出 Markdown", "Export Markdown")}</button><button type="button" class="tool" data-detail="export" data-format="txt">TXT</button><button type="button" class="tool" data-detail="export" data-format="srt">SRT</button>` : ""}
      ${record.status === "saved" ? `<button type="button" class="tool danger" data-detail="delete">${t("删除", "Delete")}</button>` : ""}
    </div>`;
  if (takes.length) {
    const stored = await historyStore.getAudio(id);
    box.querySelectorAll(".audio-take").forEach((row) => {
      const take = stored.find((item) => String(item.take) === row.dataset.take);
      if (!take?.blob) return;
      const url = URL.createObjectURL(take.blob);
      objectUrls.add(url);
      const audio = row.querySelector("audio");
      fixWebmDuration(audio);
      audio.src = url;
    });
  }
}

/** Chrome 的 MediaRecorder 生成的 webm 没有时长信息（duration=Infinity，进度条拖不动），跳到末尾让浏览器算出时长 */
function fixWebmDuration(audio) {
  audio.addEventListener("loadedmetadata", () => {
    if (audio.duration !== Infinity) return;
    const reset = () => {
      if (audio.duration === Infinity) return;
      audio.removeEventListener("durationchange", reset);
      audio.currentTime = 0;
    };
    audio.addEventListener("durationchange", reset);
    audio.currentTime = 1e101;
  }, { once: true });
}

function renameRecord(id) {
  const title = $("#detailTitle");
  if (!title || title.querySelector("input")) return;
  const input = document.createElement("input");
  input.className = "rename-input";
  input.maxLength = 120;
  input.value = title.textContent;
  title.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (commit && value) {
      await queueHistoryWrite(() => historyStore.patch(id, { title: value })).catch(reportStorageError);
      if (id === sessionId) sessionTitleText = value;
      toast(t("已改名", "Renamed"));
    }
    renderHistoryDetail(id);
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); finish(true); }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

function exportableSession(record) {
  return { ...record, summary: record.summary?.state === "done" ? record.summary.data : null, summaryState: record.summary?.state };
}

async function deleteRecord(id) {
  await historyWrites;
  await queueHistoryWrite(() => historyStore.delete(id)).catch(reportStorageError);
  if (id === sessionId) {
    sessionPersist = "none";
    sessionKeep = { notes: false, audio: false };
    sessionDecided = true;
    sessionAudio = { takes: [] };
  }
  toast(t("已删除（纪要与原音频一并删除）", "Deleted (notes and audio)"));
  renderHistory();
}

$("#historyDetail").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-detail]");
  if (!button) return;
  const id = historyDetailId;
  const action = button.dataset.detail;
  if (action === "back") return renderHistory();
  if (action === "rename") return renameRecord(id);
  if (action === "summarize") return retrySummaryFor(id);
  if (action === "load") return loadSession(id);
  if (action === "choose") { closeHistory(); return openSaveDialog(id); }
  if (action === "delete") {
    if (confirmByRepeat(`delete:${id}`, t("再次点击确认删除：纪要、逐字稿和原音频都会删除", "Click again to delete notes, transcript and audio"))) await deleteRecord(id);
    return;
  }
  const record = await historyStore.get(id);
  if (!record) return;
  if (action === "export") {
    const session = exportableSession(record);
    const format = button.dataset.format;
    if (format === "md") download(buildMarkdown(session), fileName(session, "md"), "text/markdown");
    if (format === "txt") download(buildPlainText(session), fileName(session, "txt"), "text/plain");
    if (format === "srt") download(buildSrt(session), fileName(session, "srt"), "application/x-subrip");
    toast(t("已导出", "Exported"));
  }
  if (action === "download-audio") {
    const takes = await historyStore.getAudio(id);
    const take = takes.find((item) => String(item.take) === button.dataset.take);
    if (take?.blob) downloadBlob(take.blob, audioFileName(record, take, takes.length));
  }
});

function refreshHistoryAfterChange() {
  refreshHistoryBadge();
  if ($("#historyDrawer").hidden) return;
  if (historyDetailId) renderHistoryDetail(historyDetailId);
  else renderHistory();
}

function openHistory() {
  saveCurrentSession();
  $("#historyDrawer").hidden = false;
  renderHistory();
  $("#historyClose").focus();
}

function closeHistory() {
  $("#historyDrawer").hidden = true;
  revokeObjectUrls();
  historyDetailId = "";
}

$("#historyClose").onclick = closeHistory;
$("#historyDrawer").onclick = (event) => { if (event.target.id === "historyDrawer") closeHistory(); };
$("#historyNew").onclick = () => { if (startNewSession()) { closeHistory(); toast(t("已新建记录", "New session started")); } };
$("#newSessionBtn").onclick = () => { if (startNewSession()) toast(t("已新建记录", "New session started")); };
$("#historyList").onclick = (event) => {
  const button = event.target.closest("[data-history]");
  const item = event.target.closest(".history-item");
  if (button && item) renderHistoryDetail(item.dataset.id);
};
let historySearchTimer = null;
$("#historySearch").addEventListener("input", (event) => {
  historyFilter.query = event.target.value;
  window.clearTimeout(historySearchTimer);
  historySearchTimer = window.setTimeout(renderHistory, 150);
});
$("#historyKind").onchange = (event) => { historyFilter.kind = event.target.value; renderHistory(); };
$("#historyPersist").onclick = async () => {
  const granted = await navigator.storage?.persist?.().catch(() => false);
  toast(granted ? t("已申请持久存储：浏览器空间紧张时不会自动清理这些记录", "Persistent storage granted") : t("浏览器未批准持久存储（通常需要先收藏或常用本站）", "The browser declined persistent storage"));
  renderHistory();
};
$("#historyClear").onclick = async () => {
  await historyReady;
  if (!historyStore || !(await historyStore.list()).length) return;
  if (!confirmByRepeat("clear", t("再次点击将永久删除全部记录（含原音频）", "Click again to permanently delete all sessions and audio"))) return;
  await historyWrites;
  await queueHistoryWrite(() => historyStore.clear()).catch(reportStorageError);
  sessionPersist = "none";
  sessionDecided = lines.length > 0;
  sessionAudio = { takes: [] };
  renderHistory();
  toast(t("已清空全部记录", "All sessions deleted"));
};

// --- Export ----------------------------------------------------------------

function sessionLabelFor(session, speaker) {
  if (session.speakerNames?.[speaker]) return session.speakerNames[speaker];
  const preset = scenePresets[session.scene]?.[speaker];
  return preset ? t(...preset) : `${t("说话人", "Speaker")} ${speaker}`;
}

function buildPlainText(session) {
  const transcript = session.lines.map((line) => `[${line.time}] ${line.starred ? "★ " : ""}${sessionLabelFor(session, line.speaker)}：${line.text}${line.translation ? `\n    ${line.translation}` : ""}`).join("\n\n");
  const summary = summaryPlainText(session.summary);
  return summary ? `${summary}\n\n———\n\n${transcript}` : transcript;
}

function buildMarkdown(session) {
  const starred = session.lines.filter((line) => line.starred);
  const speakers = Array.from(new Set(session.lines.map((line) => line.speaker))).map((speaker) => sessionLabelFor(session, speaker));
  const parts = [
    `# ${session.title || sessionTitle(session.createdAt, session.scene)}`,
    "",
    `- ${t("时长", "Duration")}：${formatClock(session.duration || 0)}`,
    `- ${t("发言人", "Speakers")}：${speakers.join("、")}`,
    `- ${t("导出时间", "Exported")}：${new Date().toLocaleString(uiLanguage === "zh" ? "zh-CN" : "en-US")}`,
  ];
  const summary = summaryPlainText(session.summary);
  if (summary) parts.push("", `## ${t("摘要", "Summary")}`, "", summary);
  else parts.push("", `> ${t("未生成 AI 纪要，以下为逐字稿。", "No AI summary was generated; the transcript follows.")}`);
  if (starred.length) parts.push("", `## ${t("重点标记", "Key moments")}`, "", ...starred.map((line) => `- **${line.time}** ${sessionLabelFor(session, line.speaker)}：${line.text}`));
  parts.push("", `## ${t("完整转写", "Full transcript")}`, "");
  session.lines.forEach((line) => {
    parts.push(`**${line.time} · ${sessionLabelFor(session, line.speaker)}**${line.starred ? " ★" : ""}  `, line.text);
    if (line.translation) parts.push(`> ${line.translation}`);
    parts.push("");
  });
  return parts.join("\n");
}

function buildSrt(session) {
  const stampSrt = (seconds) => `${formatClock(seconds, true)},${String(Math.round((seconds % 1) * 1000)).padStart(3, "0")}`;
  return session.lines.map((line, index) => {
    const start = line.at ?? secondsFromStamp(line.time);
    const next = session.lines[index + 1];
    const nextStart = next ? (next.at ?? secondsFromStamp(next.time)) : start + 4;
    const end = Math.max(start + 1, Math.min(nextStart, start + 8));
    return `${index + 1}\n${stampSrt(start)} --> ${stampSrt(end)}\n${line.text}${line.translation ? `\n${line.translation}` : ""}\n`;
  }).join("\n");
}

function fileName(session, extension) {
  const date = new Date(session.createdAt);
  const pad = (number) => String(number).padStart(2, "0");
  return `yuliu-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}.${extension}`;
}

function download(content, name, type) {
  const url = URL.createObjectURL(new Blob([content], { type: `${type};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportTranscript(format) {
  closeExportMenu();
  if (!lines.length) return toast(t("还没有可导出的内容", "Nothing to export yet"));
  const session = snapshotSession();
  if (format === "copy") {
    try {
      await navigator.clipboard.writeText(buildPlainText(session));
      toast(t("转写内容已复制", "Transcript copied"));
    } catch {
      toast(t("复制失败，请改用导出", "Copy failed. Use export instead."));
    }
    return;
  }
  if (format === "md") download(buildMarkdown(session), fileName(session, "md"), "text/markdown");
  if (format === "txt") download(buildPlainText(session), fileName(session, "txt"), "text/plain");
  if (format === "srt") download(buildSrt(session), fileName(session, "srt"), "application/x-subrip");
  toast(t("已导出", "Exported"));
}

function closeExportMenu() {
  $("#exportMenu").hidden = true;
  $("#exportBtn").setAttribute("aria-expanded", "false");
}

$("#exportBtn").onclick = (event) => {
  event.stopPropagation();
  const open = $("#exportMenu").hidden;
  $("#exportMenu").hidden = !open;
  $("#exportBtn").setAttribute("aria-expanded", String(open));
  if (open) $("#exportMenu button")?.focus();
};
$("#exportMenu").onclick = (event) => {
  const button = event.target.closest("[data-export]");
  if (button) exportTranscript(button.dataset.export);
};
document.addEventListener("click", (event) => { if (!event.target.closest(".menu-wrap")) closeExportMenu(); });

// --- Caption (projection) mode ---------------------------------------------

function renderCaptions(interim = "") {
  const recent = lines.slice(interim ? -1 : -2);
  const items = recent.map((line, index) => `<div class="cap${!interim && index === recent.length - 1 ? " latest" : ""}"><div class="who">${escapeHtml(speakerLabel(line.speaker))}</div>${viewMode !== "translation" ? `<div class="src">${escapeHtml(line.text)}</div>` : ""}${line.translation && viewMode !== "source" ? `<div class="tr">${escapeHtml(line.translation)}</div>` : ""}</div>`);
  if (interim) items.push(`<div class="cap live"><div class="who">${escapeHtml(speakerLabel(activeSpeaker))}</div><div class="src">${escapeHtml(interim)}</div></div>`);
  $("#captionStage").innerHTML = items.join("") || `<div class="cap-empty">${t("开始录音后，字幕会以大字显示在这里", "Captions will appear here in large type once recording starts")}</div>`;
}

function openCaptions() {
  $("#captionView").hidden = false;
  renderCaptions(interimText);
  $("#captionView").requestFullscreen?.().catch(() => {});
}

function closeCaptions() {
  $("#captionView").hidden = true;
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

$("#captionBtn").onclick = openCaptions;
$("#captionExit").onclick = closeCaptions;
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && !$("#captionView").hidden) $("#captionView").hidden = true;
});

// --- Keyboard shortcuts ----------------------------------------------------

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!$("#captionView").hidden) return closeCaptions();
    if (!$("#saveDialog").hidden) return laterFromDialog();
    if (!$("#historyDrawer").hidden) return closeHistory();
    if (!$("#exportMenu").hidden) return closeExportMenu();
    if ($("#modal").classList.contains("open")) return $("#modal").classList.remove("open");
  }
  const target = event.target;
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  if (target.closest?.("input, textarea, select, [contenteditable=true]")) return;
  if ($("#modal").classList.contains("open") || !$("#historyDrawer").hidden || !$("#saveDialog").hidden) return;
  if (/^[1-9]$/.test(event.key) && Number(event.key) <= speakerCount) { selectSpeaker(Number(event.key)); return; }
  const key = event.key.toLowerCase();
  if (key === "m") markLatest();
  if (key === "c") { if ($("#captionView").hidden) openCaptions(); else closeCaptions(); }
  if (key === "/") { event.preventDefault(); $("#searchInput").focus(); }
});

$(".speakerbar").addEventListener("dblclick", (event) => {
  const button = event.target.closest("[data-speaker]");
  if (button && !button.querySelector("input")) renameSpeaker(button);
});
$("#markBtn").onclick = markLatest;

// Keep work safe across reloads and accidental tab closes.
window.addEventListener("pagehide", saveCurrentSession);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveCurrentSession(); });
window.addEventListener("beforeunload", (event) => {
  if (recording || hasUndecidedContent()) {
    event.preventDefault();
    event.returnValue = "";
  }
});

$("#resummarizeBtn").onclick = () => { if (!recording && lines.length) summarize(); };
applyView();

$("#recordBtn").onclick = toggleRecord;
$("#demoBtn").onclick = runDemo;
$("#testMicBtn").onclick = testMicrophone;
$("#uiLangBtn").onclick = () => { uiLanguage = uiLanguage === "zh" ? "en" : "zh"; applyUiLanguage(); render(); };
document.querySelectorAll("[data-speaker]").forEach((button) => { button.onclick = () => selectSpeaker(Number(button.dataset.speaker)); });
$("#addSpeaker").onclick = () => {
  speakerCount += 1;
  const number = speakerCount; // capture: speakerCount keeps changing as more speakers are added
  const button = document.createElement("button");
  button.className = "speakerbtn";
  button.dataset.speaker = number;
  button.textContent = speakerLabel(number);
  button.onclick = () => selectSpeaker(number);
  $("#addSpeaker").before(button);
  selectSpeaker(number);
};
document.querySelectorAll(".provider-card").forEach((button) => { button.onclick = () => chooseProvider(button.dataset.provider); });
$("#speechProvider").onchange = (event) => chooseSpeechProvider(event.target.value);
$("#speechMode").onchange = () => { updateSpeechSupport(); window.YuliuLocalModelsUI?.refresh(); };
if ($("#serverDiagnoseBtn")) $("#serverDiagnoseBtn").onclick = () => diagnoseServer();
if ($("#audioSource")) $("#audioSource").onchange = updateAudioSource;
if ($("#translateToggle")) {
  $("#translateToggle").onchange = onTranslateToggle;
  $("#targetLang").addEventListener("change", () => {
    if ($("#targetLang").value !== "off") lastTargetLang = $("#targetLang").value;
    syncTranslateToggle();
  });
  setTranslation(readPref("yuliu:translate", "1") === "1", { save: false });
}
if ($("#simplifiedToggle")) {
  $("#simplifiedToggle").checked = readPref("yuliu:simplified", "1") === "1";
  $("#simplifiedToggle").onchange = (event) => writePref("yuliu:simplified", event.target.checked ? "1" : "0");
}
chooseProvider("deepseek");
chooseSpeechProvider("openai");
restoreSettings();
updateSpeechSupport();
applyUiLanguage();
refreshMicrophones();
if (navigator.mediaDevices) navigator.mediaDevices.ondevicechange = refreshMicrophones;
$("#settingsBtn").onclick = () => { updateSpeechSupport(); window.YuliuLocalModelsUI?.refresh(); $("#modal").classList.add("open"); };
$("#cancelBtn").onclick = () => $("#modal").classList.remove("open");
$("#modal").onclick = (event) => { if (event.target.id === "modal") event.currentTarget.classList.remove("open"); };
$("#saveBtn").onclick = saveSettings;
$("#copyBtn").onclick = () => exportTranscript("copy");
$("#historyBtn").onclick = openHistory;
initHistory();

if (!supportsNativeRecognition()) {
  $("#statusSub").textContent = t("当前浏览器需在模型设置中下载本地模型或配置云端语音识别", "Download a local model or configure cloud speech in Model settings");
}

if (document.modelContext?.registerTool) {
  document.modelContext.registerTool({
    name: "start_demo_transcription",
    title: "开始演示转写",
    description: "在页面中开始一段中英文实时转写演示。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, untrustedContentHint: false },
    execute: () => { runDemo(); return { status: "started" }; },
  }).catch(() => {});
}
