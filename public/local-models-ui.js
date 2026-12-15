// 语流 · 本地模型管理面板（设置弹窗里的“本地模型”）
// 列出可选模型、下载进度、已占用空间、删除、申请持久化存储。
// 依赖 transcript.js 的全局：$, t, toast, speechConfig, localEngine, localModelsCached, LocalASR,
// updateSpeechSupport, updateProviderBadge, recording。本文件在 transcript.js 之后加载。
"use strict";

(function () {
  if (!window.YuliuLocalASR || !document.querySelector("#localModels")) return;
  const L = window.YuliuLocalASR;
  const list = $("#localModels");
  const state = {
    cached: new Map(), // id → { bytes, files }
    downloading: "", // 正在下载的模型 id
    progress: 0,
    progressText: "",
    refreshing: null,
    errors: new Map(), // id → classifyDownloadError() 的结果，显示在该模型行里，直到重试或删除
  };

  function selectedModel() {
    return $("#localModel").value || speechConfig.localModel;
  }

  function render() {
    const selected = selectedModel();
    list.innerHTML = "";
    for (const model of L.MODELS) {
      const cached = state.cached.get(model.id);
      const complete = Boolean(cached) && L.isModelComplete(model.id);
      const downloading = state.downloading === model.id;
      const row = document.createElement("div");
      row.className = `local-model${model.id === selected ? " selected" : ""}`;
      row.dataset.model = model.id;

      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "localModelChoice";
      radio.checked = model.id === selected;
      radio.setAttribute("aria-label", model.name);

      const name = document.createElement("span");
      name.className = "lm-name";
      name.textContent = `${model.name}${model.recommended ? t(" · 推荐", " · recommended") : ""}`;

      const note = document.createElement("span");
      note.className = "lm-note";
      const size = cached ? L.formatBytes(cached.bytes) : t(`约 ${model.approxMB} MB`, `~${model.approxMB} MB`);
      note.textContent = `${size} · ${model.note}`;

      const actions = document.createElement("span");
      actions.className = "lm-actions";
      const status = document.createElement("span");
      const failure = !downloading && !complete ? state.errors.get(model.id) : null;
      status.className = `lm-state${complete ? " ok" : failure ? " err" : ""}`;
      status.textContent = downloading ? state.progressText : (complete ? t("已下载", "Downloaded") : failure ? (failure.code === "cancelled" ? t("已取消", "Cancelled") : t("下载失败", "Failed")) : cached ? t("未下载完", "Incomplete") : t("未下载", "Not downloaded"));
      actions.append(status);

      if (downloading) {
        actions.append(button(t("取消", "Cancel"), "", () => cancelDownload()));
      } else if (complete) {
        actions.append(button(t("删除", "Delete"), "danger", () => removeModel(model)));
      } else if (cached) {
        const resume = button(t("继续下载", "Resume"), "primary-lite", () => downloadModel(model));
        resume.disabled = Boolean(state.downloading);
        actions.append(resume, button(t("删除", "Delete"), "danger", () => removeModel(model)));
      } else {
        const download = button(t("下载", "Download"), "primary-lite", () => downloadModel(model));
        download.disabled = Boolean(state.downloading);
        actions.append(download);
      }

      row.append(radio, name, actions, note);
      if (failure) {
        const error = document.createElement("div");
        error.className = "lm-error";
        error.setAttribute("role", "alert");
        error.textContent = failure.message;
        if (failure.switchHost) {
          const other = Object.values(L.MODEL_HOSTS).find((host) => host.url !== $("#localHost").value);
          if (other) {
            const swap = button(t(`改用 ${other.name} 重试`, `Retry via ${other.name}`), "primary-lite", () => {
              $("#localHost").value = other.url;
              speechConfig.localHost = other.url;
              downloadModel(model);
            });
            swap.disabled = Boolean(state.downloading);
            swap.style.marginLeft = "8px";
            error.append(swap);
          }
        }
        row.append(error);
      }
      if (downloading) {
        const bar = document.createElement("div");
        bar.className = "lm-progress";
        bar.setAttribute("role", "progressbar");
        bar.setAttribute("aria-valuemin", "0");
        bar.setAttribute("aria-valuemax", "100");
        bar.setAttribute("aria-valuenow", String(Math.round(state.progress * 100)));
        const fill = document.createElement("i");
        fill.style.width = `${Math.round(state.progress * 100)}%`;
        bar.append(fill);
        row.append(bar);
      }
      row.addEventListener("click", (event) => {
        if (event.target.closest("button")) return;
        $("#localModel").value = model.id;
        render();
      });
      list.append(row);
    }
  }

  function button(label, className, onClick) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    if (className) element.className = className;
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return element;
  }

  async function refreshStorage() {
    const info = await L.storageInfo();
    const used = state.cached.size ? [...state.cached.values()].reduce((sum, item) => sum + item.bytes, 0) : 0;
    const quota = info.quota ? t(`，浏览器可用空间约 ${L.formatBytes(info.quota - info.usage)}`, `, ~${L.formatBytes(info.quota - info.usage)} free for this site`) : "";
    $("#localStorageInfo").textContent = t(`模型共占用 ${L.formatBytes(used)}${quota}`, `Models use ${L.formatBytes(used)}${quota}`);
    $("#persistBtn").hidden = info.persisted || !navigator.storage?.persist;
  }

  async function refresh() {
    if (state.refreshing) return state.refreshing;
    state.refreshing = (async () => {
      try {
        state.cached = await L.listCachedModels();
      } catch {
        state.cached = new Map();
      }
      // 只把“完整”的模型当作可用：正在下载的那个不算
      localModelsCached.clear();
      for (const id of state.cached.keys()) if (id !== state.downloading && L.isModelComplete(id)) localModelsCached.add(id);
      render();
      await refreshStorage();
      updateProviderBadge();
    })();
    try {
      await state.refreshing;
    } finally {
      state.refreshing = null;
    }
  }

  async function downloadModel(model) {
    if (state.downloading) return;
    if (model.webgpuOnly && !(await L.hasWebGPU())) {
      toast(t("这个模型需要 WebGPU，当前浏览器或显卡不支持", "This model needs WebGPU, which this browser or GPU lacks"));
      return;
    }
    state.downloading = model.id;
    state.errors.delete(model.id);
    state.progress = 0;
    state.progressText = t("准备下载…", "Starting…");
    $("#localModel").value = model.id;
    render();
    // 几百 MB 的模型：先申请持久化，降低被浏览器清理的概率（失败也不影响下载）
    L.requestPersistentStorage();
    try {
      const host = $("#localHost").value;
      const { device } = await localEngine.load(model.id, {
        host,
        onProgress: (snapshot) => {
          state.progress = snapshot.ratio;
          state.progressText = snapshot.total
            ? `${Math.round(snapshot.ratio * 100)}% · ${L.formatBytes(snapshot.loaded)} / ${L.formatBytes(snapshot.total)}`
            : t("连接中…", "Connecting…");
          const fill = list.querySelector(`[data-model="${CSS.escape(model.id)}"] .lm-progress i`);
          const status = list.querySelector(`[data-model="${CSS.escape(model.id)}"] .lm-state`);
          if (fill) {
            fill.style.width = `${Math.round(state.progress * 100)}%`;
            fill.parentElement.setAttribute("aria-valuenow", String(Math.round(state.progress * 100))); // 读屏软件读的是这个值
          }
          if (status) status.textContent = state.progressText;
        },
      });
      speechConfig.localHost = host;
      speechConfig.localModel = model.id; // 下载即选用，免得用户还要再点保存
      if (typeof persistSettings === "function") persistSettings(); // 同时记住选择，刷新后仍是这个模型
      toast(t(`${model.name} 已下载，可离线使用（${device === "webgpu" ? "WebGPU 加速" : "CPU"}）`, `${model.name} downloaded and ready offline (${device === "webgpu" ? "WebGPU" : "CPU"})`));
    } catch (error) {
      // 失败原因留在模型行里（不只是一闪而过的提示），并给出“继续下载 / 换下载源”
      const failure = L.classifyDownloadError(error);
      state.errors.set(model.id, failure);
      toast(failure.code === "cancelled" ? t("已取消下载，已下完的文件会保留", "Download cancelled; finished files are kept") : t(failure.message, `Download failed (${failure.code}). See the model list for details.`));
    } finally {
      state.downloading = "";
      await refresh();
      updateSpeechSupport();
    }
  }

  function cancelDownload() {
    localEngine.cancel(); // 结束 Worker；未完成的文件不会写入缓存
  }

  async function removeModel(model) {
    if (typeof recording !== "undefined" && recording && speechConfig.localModel === model.id) {
      toast(t("正在用这个模型录音，请先结束录音", "This model is in use. Stop recording first."));
      return;
    }
    if (localEngine.modelId === model.id) localEngine.cancel();
    const removed = await L.deleteCachedModel(model.id);
    state.errors.delete(model.id);
    toast(removed ? t(`已删除 ${model.name}，释放 ${L.formatBytes(state.cached.get(model.id)?.bytes || 0)}`, `Deleted ${model.name}`) : t("没有找到可删除的文件", "Nothing to delete"));
    await refresh();
    updateSpeechSupport();
  }

  $("#persistBtn").addEventListener("click", async () => {
    const granted = await L.requestPersistentStorage();
    toast(granted ? t("已开启持久存储，浏览器不会自动清理模型", "Persistent storage on; models will not be evicted") : t("浏览器未同意持久存储（常见于未收藏/不常访问的网站），模型仍可使用", "The browser declined persistent storage; models still work"));
    refreshStorage();
  });
  $("#localHost").addEventListener("change", () => { speechConfig.localHost = $("#localHost").value; });

  window.YuliuLocalModelsUI = { refresh, render, state };
  $("#localModel").value = speechConfig.localModel;
  $("#localHost").value = speechConfig.localHost;
  refresh().then(() => updateSpeechSupport());
})();
