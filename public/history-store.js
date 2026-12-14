/*
 * 语流 · 历史记录存储（IndexedDB，无 DOM 依赖）
 *
 * 浏览器中挂载到 window.YuliuHistory；Node 中可 import 后配合 fake-indexeddb 测试。
 *
 * 为什么用 IndexedDB：原音频动辄几 MB 到几十 MB，localStorage 只有约 5 MB 且只能存字符串，
 * 塞进去会把其它记录挤掉。IndexedDB 可直接存 Blob（浏览器写到磁盘），配额按磁盘空间计算。
 *
 * 数据库 yuliu-history（版本 1）：
 *   sessions  keyPath "id"                    一条记录 = 一次会话（标题、逐字稿、纪要状态、保存选择、音频摘要信息）
 *   audio     keyPath ["sessionId","take","seq"]  原音频分块（录音时每隔几秒写一块，页面崩溃也不丢已写部分）
 *
 * 记录状态 status：
 *   recording  正在录音时的草稿（崩溃保护）
 *   pending    录音已结束（或中断后恢复），用户还没选择保存方式
 *   saved      用户已选择保存（keep.notes / keep.audio 至少一个为 true）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.YuliuHistory = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const DB_NAME = "yuliu-history";
  const DB_VERSION = 1;
  const SESSIONS = "sessions";
  const AUDIO = "audio";
  const LEGACY_KEY = "yuliu:sessions:v1";

  /* ------------------------------------------------------------ helpers -- */

  function isQuotaError(error) {
    if (!error) return false;
    const quotaNames = ["QuotaExceededError", "NS_ERROR_DOM_QUOTA_REACHED"];
    if (quotaNames.includes(error.name) || quotaNames.includes(error.inner?.name) || error.code === 22) return true;
    return /quota/i.test(error.message || "");
  }

  class StorageError extends Error {
    constructor(message, { cause, quota = false } = {}) {
      super(message);
      this.name = "StorageError";
      this.cause = cause;
      this.quota = quota || isQuotaError(cause);
    }
  }

  function promisify(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
      tx.onerror = () => reject(tx.error || new Error("transaction failed"));
    });
  }

  function wrap(error, what) {
    if (error instanceof StorageError) return error;
    const quota = isQuotaError(error);
    return new StorageError(quota ? `存储空间不足，${what}失败` : `${what}失败：${error?.message || error}`, { cause: error, quota });
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 ** 3).toFixed(2)} GB`;
  }

  /* ------------------------------------------------------ record model -- */

  const SUMMARY_STATES = ["none", "nomodel", "working", "done", "failed"];

  function normalizeRecord(input) {
    const record = { ...input };
    record.id = String(record.id || "");
    record.createdAt = Number(record.createdAt) || Date.now();
    record.updatedAt = Number(record.updatedAt) || record.createdAt;
    record.status = ["recording", "pending", "saved"].includes(record.status) ? record.status : "saved";
    record.keep = { notes: Boolean(record.keep?.notes), audio: Boolean(record.keep?.audio) };
    record.lines = Array.isArray(record.lines) ? record.lines : [];
    const summary = record.summary && typeof record.summary === "object" ? record.summary : {};
    record.summary = {
      state: SUMMARY_STATES.includes(summary.state) ? summary.state : (summary.data ? "done" : "none"),
      data: summary.data || null,
      error: summary.error || "",
      updatedAt: summary.updatedAt || 0,
    };
    const takes = Array.isArray(record.audio?.takes) ? record.audio.takes : [];
    record.audio = {
      takes: takes.map((take) => ({ take: Number(take.take) || 0, mime: take.mime || "audio/webm", bytes: Number(take.bytes) || 0, durationMs: Number(take.durationMs) || 0, complete: take.complete !== false, chunks: Number(take.chunks) || 0 })),
    };
    record.audio.bytes = record.audio.takes.reduce((sum, take) => sum + take.bytes, 0);
    record.title = String(record.title || "").slice(0, 120);
    return record;
  }

  /** 列表里的“类型”：只看用户的保存选择，不把逐字稿当纪要 */
  function recordKind(record) {
    if (record.status !== "saved") return "pending";
    if (record.keep.notes && record.keep.audio) return "both";
    if (record.keep.audio) return "audio";
    return "notes";
  }

  function hasPlayableAudio(record) {
    return Boolean(record.keep?.audio && record.audio?.takes?.some((take) => take.bytes > 0));
  }

  function hasSummary(record) {
    return record.summary?.state === "done" && Boolean(record.summary.data);
  }

  function summarySearchText(data) {
    if (!data) return "";
    const parts = [data.title, data.summary, ...(data.key_points || []), ...(data.decisions || []), ...(data.open_questions || []), ...(data.action_items || []).map((item) => (typeof item === "string" ? item : `${item.task || ""} ${item.owner || ""}`))];
    return parts.filter(Boolean).join("\n");
  }

  function matchesQuery(record, query) {
    const needle = String(query || "").trim().toLowerCase();
    if (!needle) return true;
    const haystack = [record.title, summarySearchText(record.summary?.data), ...(record.lines || []).map((line) => `${line.text || ""} ${line.translation || ""}`), ...Object.values(record.speakerNames || {})].join("\n").toLowerCase();
    return needle.split(/\s+/).every((word) => haystack.includes(word));
  }

  function filterRecords(records, { query = "", kind = "all" } = {}) {
    return records.filter((record) => (kind === "all" || recordKind(record) === kind) && matchesQuery(record, query));
  }

  /**
   * 页面重新打开时整理记录：上次还在录音的草稿 = 录音中断；纪要“生成中”= 页面关掉时没生成完。
   * 返回需要写回的记录（调用方负责持久化）。
   */
  function recoverOnLoad(records, now = Date.now()) {
    const changed = [];
    for (const record of records) {
      let dirty = false;
      if (record.status === "recording") {
        record.status = "pending";
        record.interrupted = true;
        record.audio.takes.forEach((take) => { take.complete = false; });
        dirty = true;
      }
      if (record.summary.state === "working") {
        record.summary.state = "failed";
        record.summary.error = "页面关闭或刷新时纪要尚未生成完成";
        dirty = true;
      }
      if (dirty) { record.updatedAt = now; changed.push(record); }
    }
    return changed;
  }

  /** 旧版 localStorage 记录（只有文字）→ 新记录：视为“已保存纪要/逐字稿”，没有音频 */
  function fromLegacy(item) {
    const summary = item.summary && (Array.isArray(item.summary.key_points) || item.summary.text)
      ? { state: "done", data: Array.isArray(item.summary.key_points) ? item.summary : { title: "", summary: item.summary.text, key_points: [], decisions: [], action_items: [], open_questions: [] } }
      : { state: "none" };
    return normalizeRecord({ ...item, status: "saved", keep: { notes: true, audio: false }, summary, audio: { takes: [] }, migratedFrom: "localStorage" });
  }

  /* ------------------------------------------------------- IDB backend -- */

  function openDatabase(idb, name = DB_NAME) {
    return new Promise((resolve, reject) => {
      let request;
      try {
        request = idb.open(name, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SESSIONS)) db.createObjectStore(SESSIONS, { keyPath: "id" }).createIndex("createdAt", "createdAt");
        if (!db.objectStoreNames.contains(AUDIO)) db.createObjectStore(AUDIO, { keyPath: ["sessionId", "take", "seq"] }).createIndex("sessionId", "sessionId");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("数据库被其它标签页占用，请关闭其它语流页面后重试"));
    });
  }

  class IdbStore {
    constructor(db) {
      this.db = db;
      this.kind = "indexeddb";
    }

    async list() {
      const tx = this.db.transaction(SESSIONS, "readonly");
      const all = await promisify(tx.objectStore(SESSIONS).getAll());
      return all.map(normalizeRecord).sort((a, b) => b.createdAt - a.createdAt);
    }

    async get(id) {
      const tx = this.db.transaction(SESSIONS, "readonly");
      const value = await promisify(tx.objectStore(SESSIONS).get(String(id)));
      return value ? normalizeRecord(value) : null;
    }

    async put(record) {
      const value = normalizeRecord({ ...record, updatedAt: Date.now() });
      if (!value.id) throw new StorageError("记录缺少 id");
      try {
        const tx = this.db.transaction(SESSIONS, "readwrite");
        const done = txDone(tx);
        tx.objectStore(SESSIONS).put(value);
        await done;
      } catch (error) {
        throw wrap(error, "保存记录");
      }
      return value;
    }

    /** 读-改-写；记录不存在时返回 null（例如用户已删除，迟到的纪要结果不应把它复活） */
    async patch(id, changes) {
      const current = await this.get(id);
      if (!current) return null;
      const next = typeof changes === "function" ? changes(current) : { ...current, ...changes };
      return this.put(next);
    }

    async delete(id) {
      try {
        const tx = this.db.transaction([SESSIONS, AUDIO], "readwrite");
        const done = txDone(tx);
        tx.objectStore(SESSIONS).delete(String(id));
        deleteAudioRows(tx, id);
        await done;
      } catch (error) {
        throw wrap(error, "删除记录");
      }
    }

    async clear() {
      const tx = this.db.transaction([SESSIONS, AUDIO], "readwrite");
      const done = txDone(tx);
      tx.objectStore(SESSIONS).clear();
      tx.objectStore(AUDIO).clear();
      await done;
    }

    async appendAudioChunk({ sessionId, take, seq, blob, mime }) {
      try {
        const tx = this.db.transaction(AUDIO, "readwrite");
        const done = txDone(tx);
        tx.objectStore(AUDIO).put({ sessionId: String(sessionId), take, seq, blob, mime, bytes: blob.size, at: Date.now() });
        await done;
      } catch (error) {
        throw wrap(error, "写入原音频");
      }
    }

    async deleteAudio(sessionId) {
      const tx = this.db.transaction(AUDIO, "readwrite");
      const done = txDone(tx);
      deleteAudioRows(tx, sessionId);
      await done;
    }

    /** 按录音段（take）组装原音频：[{ take, mime, blob, bytes, chunks }] */
    async getAudio(sessionId, BlobImpl = typeof Blob !== "undefined" ? Blob : null) {
      const tx = this.db.transaction(AUDIO, "readonly");
      const rows = await promisify(tx.objectStore(AUDIO).index("sessionId").getAll(String(sessionId)));
      return assembleTakes(rows, BlobImpl);
    }

    async audioStats(sessionId) {
      const tx = this.db.transaction(AUDIO, "readonly");
      const rows = await promisify(tx.objectStore(AUDIO).index("sessionId").getAll(String(sessionId)));
      return statsFromRows(rows);
    }
  }

  // 在同一事务的回调里删除，避免 await 之后事务已自动提交
  function deleteAudioRows(tx, sessionId) {
    const request = tx.objectStore(AUDIO).index("sessionId").openKeyCursor(String(sessionId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      tx.objectStore(AUDIO).delete(cursor.primaryKey);
      cursor.continue();
    };
  }

  function statsFromRows(rows) {
    const byTake = new Map();
    rows.forEach((row) => {
      const entry = byTake.get(row.take) || { take: row.take, mime: row.mime, bytes: 0, chunks: 0 };
      entry.bytes += row.bytes || row.blob?.size || 0;
      entry.chunks += 1;
      byTake.set(row.take, entry);
    });
    return [...byTake.values()].sort((a, b) => a.take - b.take);
  }

  function assembleTakes(rows, BlobImpl) {
    const byTake = new Map();
    rows.slice().sort((a, b) => a.take - b.take || a.seq - b.seq).forEach((row) => {
      if (!byTake.has(row.take)) byTake.set(row.take, { take: row.take, mime: row.mime, parts: [] });
      byTake.get(row.take).parts.push(row.blob);
    });
    return [...byTake.values()].map(({ take, mime, parts }) => {
      const blob = BlobImpl ? new BlobImpl(parts, { type: mime || "audio/webm" }) : null;
      return { take, mime, blob, bytes: parts.reduce((sum, part) => sum + (part?.size || 0), 0), chunks: parts.length };
    });
  }

  /* ---------------------------------------------------- memory backend -- */

  /** IndexedDB 不可用（如部分隐私模式）时的兜底：只在本页内存，刷新即丢失，界面会明确提示 */
  class MemoryStore {
    constructor() {
      this.kind = "memory";
      this.sessions = new Map();
      this.audio = [];
    }
    async list() { return [...this.sessions.values()].map((value) => normalizeRecord(structuredCloneSafe(value))).sort((a, b) => b.createdAt - a.createdAt); }
    async get(id) { const value = this.sessions.get(String(id)); return value ? normalizeRecord(structuredCloneSafe(value)) : null; }
    async put(record) { const value = normalizeRecord({ ...record, updatedAt: Date.now() }); this.sessions.set(value.id, structuredCloneSafe(value)); return value; }
    async patch(id, changes) { const current = await this.get(id); if (!current) return null; return this.put(typeof changes === "function" ? changes(current) : { ...current, ...changes }); }
    async delete(id) { this.sessions.delete(String(id)); this.audio = this.audio.filter((row) => row.sessionId !== String(id)); }
    async clear() { this.sessions.clear(); this.audio = []; }
    async appendAudioChunk({ sessionId, take, seq, blob, mime }) { this.audio = this.audio.filter((row) => !(row.sessionId === String(sessionId) && row.take === take && row.seq === seq)); this.audio.push({ sessionId: String(sessionId), take, seq, blob, mime, bytes: blob.size }); }
    async deleteAudio(sessionId) { this.audio = this.audio.filter((row) => row.sessionId !== String(sessionId)); }
    async getAudio(sessionId, BlobImpl = typeof Blob !== "undefined" ? Blob : null) { return assembleTakes(this.audio.filter((row) => row.sessionId === String(sessionId)), BlobImpl); }
    async audioStats(sessionId) { return statsFromRows(this.audio.filter((row) => row.sessionId === String(sessionId))); }
  }

  function structuredCloneSafe(value) {
    return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  }

  /* ------------------------------------------------------------- open -- */

  /**
   * 打开存储。IndexedDB 打不开时退回内存存储（store.kind === "memory"），并附上原因。
   * 同时把旧版 localStorage 文字记录迁移进来（迁移成功后才删除旧键）。
   */
  async function openStore({ indexedDB: idb = typeof indexedDB !== "undefined" ? indexedDB : null, localStorage: ls = typeof localStorage !== "undefined" ? localStorage : null, name = DB_NAME } = {}) {
    let store;
    let fallbackReason = "";
    if (idb) {
      try {
        store = new IdbStore(await openDatabase(idb, name));
      } catch (error) {
        fallbackReason = error?.message || String(error);
      }
    } else {
      fallbackReason = "浏览器不支持 IndexedDB";
    }
    if (!store) {
      store = new MemoryStore();
      store.fallbackReason = fallbackReason;
    }
    store.migrated = await migrateLegacy(store, ls);
    return store;
  }

  async function migrateLegacy(store, ls) {
    if (!ls || store.kind === "memory") return 0;
    let raw;
    try { raw = ls.getItem(LEGACY_KEY); } catch { return 0; }
    if (!raw) return 0;
    let list;
    try { list = JSON.parse(raw); } catch { return 0; }
    if (!Array.isArray(list)) return 0;
    let count = 0;
    for (const item of list) {
      if (!item?.id || !Array.isArray(item.lines)) continue;
      if (await store.get(item.id)) continue; // 已迁移过（上次迁移到一半）
      await store.put(fromLegacy(item));
      count += 1;
    }
    try { ls.removeItem(LEGACY_KEY); } catch { /* ignore */ }
    return count;
  }

  async function estimate(nav = typeof navigator !== "undefined" ? navigator : null) {
    try {
      const result = await nav?.storage?.estimate?.();
      if (!result) return null;
      const persisted = (await nav.storage.persisted?.()) || false;
      return { usage: result.usage || 0, quota: result.quota || 0, available: Math.max(0, (result.quota || 0) - (result.usage || 0)), persisted };
    } catch {
      return null;
    }
  }

  return {
    DB_NAME,
    LEGACY_KEY,
    StorageError,
    isQuotaError,
    formatBytes,
    normalizeRecord,
    recordKind,
    hasPlayableAudio,
    hasSummary,
    matchesQuery,
    filterRecords,
    recoverOnLoad,
    fromLegacy,
    openStore,
    estimate,
    MemoryStore,
  };
});
