// 历史记录存储（public/history-store.js）单元测试：用 fake-indexeddb 跑真实的 IndexedDB 逻辑，不依赖浏览器
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";

await import("../public/history-store.js");
const H = globalThis.YuliuHistory;

function fakeLocalStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
}

async function freshStore(options = {}) {
  return H.openStore({ indexedDB: new IDBFactory(), localStorage: fakeLocalStorage(), ...options });
}

const line = (text, extra = {}) => ({ id: text, time: "00:01", at: 1, text, translation: "", speaker: 1, ...extra });

test("记录增删改查：按创建时间倒序，patch 对已删除记录返回 null", async () => {
  const store = await freshStore();
  assert.equal(store.kind, "indexeddb");
  await store.put({ id: "a", createdAt: 1, status: "saved", keep: { notes: true }, lines: [line("早")] });
  await store.put({ id: "b", createdAt: 2, status: "saved", keep: { audio: true } });
  assert.deepEqual((await store.list()).map((r) => r.id), ["b", "a"]);
  const renamed = await store.patch("a", { title: "周会" });
  assert.equal(renamed.title, "周会");
  assert.equal((await store.get("a")).title, "周会");
  await store.delete("a");
  assert.equal(await store.get("a"), null);
  assert.equal(await store.patch("a", { title: "x" }), null, "迟到的写入不能把已删除记录复活");
});

test("原音频分块：按 take/seq 组装，删除记录时连同音频一起删", async () => {
  const store = await freshStore();
  await store.put({ id: "s", createdAt: 1, status: "recording" });
  // 乱序写入，组装时按 seq 排序
  await store.appendAudioChunk({ sessionId: "s", take: 0, seq: 1, blob: new Blob(["BB"]), mime: "audio/webm" });
  await store.appendAudioChunk({ sessionId: "s", take: 0, seq: 0, blob: new Blob(["AAA"]), mime: "audio/webm" });
  await store.appendAudioChunk({ sessionId: "s", take: 1, seq: 0, blob: new Blob(["C"]), mime: "audio/webm" });
  await store.appendAudioChunk({ sessionId: "other", take: 0, seq: 0, blob: new Blob(["Z"]), mime: "audio/webm" });
  const takes = await store.getAudio("s");
  assert.equal(takes.length, 2);
  assert.equal(await takes[0].blob.text(), "AAABB");
  assert.equal(takes[0].bytes, 5);
  assert.equal(await takes[1].blob.text(), "C");
  assert.deepEqual((await store.audioStats("s")).map((t) => [t.take, t.bytes, t.chunks]), [[0, 5, 2], [1, 1, 1]]);
  // 重复写同一块（重试）不会重复计数
  await store.appendAudioChunk({ sessionId: "s", take: 1, seq: 0, blob: new Blob(["C"]), mime: "audio/webm" });
  assert.equal((await store.audioStats("s"))[1].chunks, 1);
  await store.deleteAudio("s");
  assert.deepEqual(await store.audioStats("s"), []);
  assert.equal((await store.audioStats("other")).length, 1, "只删本记录的音频");
  await store.appendAudioChunk({ sessionId: "s", take: 0, seq: 0, blob: new Blob(["A"]), mime: "audio/webm" });
  await store.delete("s");
  assert.deepEqual(await store.audioStats("s"), []);
});

test("类型只看用户的保存选择；逐字稿不算纪要；没保存音频就不可回放", () => {
  const rec = (status, keep, extra = {}) => H.normalizeRecord({ id: "x", status, keep, ...extra });
  assert.equal(H.recordKind(rec("saved", { notes: true, audio: false })), "notes");
  assert.equal(H.recordKind(rec("saved", { notes: false, audio: true })), "audio");
  assert.equal(H.recordKind(rec("saved", { notes: true, audio: true })), "both");
  assert.equal(H.recordKind(rec("pending", { notes: true, audio: true })), "pending");
  const notesOnly = rec("saved", { notes: true, audio: false }, { lines: [line("你好")], summary: { state: "nomodel" }, audio: { takes: [{ take: 0, bytes: 99 }] } });
  assert.equal(H.hasSummary(notesOnly), false, "没有 AI 纪要时不能当成有纪要");
  assert.equal(H.hasPlayableAudio(notesOnly), false, "没选保存音频就不可回放");
  const both = rec("saved", { notes: true, audio: true }, { audio: { takes: [{ take: 0, bytes: 99 }] }, summary: { state: "done", data: { title: "t", summary: "s" } } });
  assert.equal(H.hasPlayableAudio(both), true);
  assert.equal(H.hasSummary(both), true);
  assert.equal(both.audio.bytes, 99);
});

test("搜索覆盖标题、纪要、逐字稿、译文与说话人名；多个词需全部命中；可按类型筛选", () => {
  const records = [
    H.normalizeRecord({ id: "1", title: "产品周会", status: "saved", keep: { notes: true }, lines: [line("讨论 Kubernetes 迁移", { translation: "Discuss migration" })], speakerNames: { 1: "Alice" } }),
    H.normalizeRecord({ id: "2", title: "客户访谈", status: "saved", keep: { notes: true, audio: true }, summary: { state: "done", data: { summary: "预算确认", key_points: ["上线时间"], action_items: [{ task: "发合同", owner: "Bob" }] } } }),
    H.normalizeRecord({ id: "3", title: "录音", status: "saved", keep: { audio: true } }),
    H.normalizeRecord({ id: "4", title: "中断", status: "pending", keep: {} }),
  ];
  const ids = (q, kind) => H.filterRecords(records, { query: q, kind }).map((r) => r.id);
  assert.deepEqual(ids("kubernetes"), ["1"]);
  assert.deepEqual(ids("migration"), ["1"]);
  assert.deepEqual(ids("alice"), ["1"]);
  assert.deepEqual(ids("合同"), ["2"]);
  assert.deepEqual(ids("bob 预算"), ["2"]);
  assert.deepEqual(ids("bob 迁移"), []);
  assert.deepEqual(ids("", "audio"), ["3"]);
  assert.deepEqual(ids("", "both"), ["2"]);
  assert.deepEqual(ids("", "pending"), ["4"]);
  assert.deepEqual(ids("", "all").length, 4);
});

test("重新打开页面：录音中的草稿标为“中断、待选择”，生成中的纪要标为失败可重试", async () => {
  const store = await freshStore();
  await store.put({ id: "r", createdAt: 1, status: "recording", lines: [line("说到一半")], audio: { takes: [{ take: 0, bytes: 10, complete: true }] } });
  await store.put({ id: "w", createdAt: 2, status: "saved", keep: { notes: true }, summary: { state: "working" } });
  await store.put({ id: "ok", createdAt: 3, status: "saved", keep: { notes: true }, summary: { state: "done", data: { summary: "x" } } });
  const records = await store.list();
  const changed = H.recoverOnLoad(records);
  assert.deepEqual(changed.map((r) => r.id).sort(), ["r", "w"]);
  for (const record of changed) await store.put(record);
  const r = await store.get("r");
  assert.equal(r.status, "pending");
  assert.equal(r.interrupted, true);
  assert.equal(r.audio.takes[0].complete, false);
  assert.equal(r.lines.length, 1, "中断前的逐字稿保留");
  const w = await store.get("w");
  assert.equal(w.summary.state, "failed");
  assert.match(w.summary.error, /尚未生成完成/);
});

test("旧版 localStorage 文字记录迁移到 IndexedDB，迁移后删除旧键，重复打开不重复迁移", async () => {
  const legacy = [
    { id: "old1", createdAt: 5, scene: "meeting", duration: 30, lines: [line("旧记录")], summary: { title: "旧", summary: "旧纪要", key_points: [], decisions: [], action_items: [], open_questions: [] } },
    { id: "old2", createdAt: 6, lines: [line("没有纪要")], summary: null },
    { id: "bad" },
  ];
  const ls = fakeLocalStorage({ [H.LEGACY_KEY]: JSON.stringify(legacy) });
  const idb = new IDBFactory();
  const store = await H.openStore({ indexedDB: idb, localStorage: ls });
  assert.equal(store.migrated, 2);
  assert.equal(ls.getItem(H.LEGACY_KEY), null);
  const old1 = await store.get("old1");
  assert.equal(H.recordKind(old1), "notes");
  assert.equal(old1.summary.state, "done");
  assert.equal((await store.get("old2")).summary.state, "none", "旧记录没有纪要就不标成有纪要");
  ls.setItem(H.LEGACY_KEY, JSON.stringify(legacy));
  const again = await H.openStore({ indexedDB: idb, localStorage: ls });
  assert.equal(again.migrated, 0);
});

test("IndexedDB 打不开时退回内存存储并给出原因", async () => {
  const broken = { open() { throw new Error("SecurityError: blocked"); } };
  const store = await H.openStore({ indexedDB: broken, localStorage: fakeLocalStorage() });
  assert.equal(store.kind, "memory");
  assert.match(store.fallbackReason, /blocked/);
  await store.put({ id: "m", createdAt: 1, status: "saved", keep: { notes: true } });
  await store.appendAudioChunk({ sessionId: "m", take: 0, seq: 0, blob: new Blob(["x"]), mime: "audio/webm" });
  assert.equal((await store.getAudio("m"))[0].bytes, 1);
  const none = await H.openStore({ indexedDB: null, localStorage: null });
  assert.equal(none.kind, "memory");
});

test("存储空间不足：写入失败抛出带 quota 标记的 StorageError，记录与已写音频不受影响", async () => {
  const store = await freshStore();
  await store.put({ id: "q", createdAt: 1, status: "recording" });
  await store.appendAudioChunk({ sessionId: "q", take: 0, seq: 0, blob: new Blob(["ok"]), mime: "audio/webm" });
  const realTransaction = store.db.transaction.bind(store.db);
  store.db.transaction = (names, mode) => {
    if (mode === "readwrite") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    return realTransaction(names, mode);
  };
  await assert.rejects(store.appendAudioChunk({ sessionId: "q", take: 0, seq: 1, blob: new Blob(["more"]), mime: "audio/webm" }), (error) => error instanceof H.StorageError && error.quota && /存储空间不足/.test(error.message));
  await assert.rejects(store.put({ id: "q", createdAt: 1, status: "saved", keep: { notes: true } }), (error) => error.quota);
  store.db.transaction = realTransaction;
  assert.equal((await store.get("q")).status, "recording");
  assert.equal((await store.audioStats("q"))[0].bytes, 2);
  assert.equal(H.isQuotaError({ name: "QuotaExceededError" }), true);
  assert.equal(H.isQuotaError({ name: "AbortError", inner: { name: "QuotaExceededError" } }), true);
  assert.equal(H.isQuotaError(new Error("network")), false);
});

test("formatBytes", () => {
  assert.equal(H.formatBytes(512), "512 B");
  assert.equal(H.formatBytes(2048), "2.0 KB");
  assert.equal(H.formatBytes(5 * 1024 * 1024), "5.0 MB");
});
