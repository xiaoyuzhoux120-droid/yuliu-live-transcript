import { describe, expect, it, vi } from "vitest";
import { loadWorkspace } from "../helpers/workspace";

const FAKE_KEY = "sk-test-not-a-real-key";

describe("workspace boot", () => {
  it("loads without errors and shows the ready state", () => {
    const ws = loadWorkspace();
    expect(ws.$("#statusText")?.textContent).toBe("准备就绪");
    expect(ws.$("#recordLabel")?.textContent).toBe("开始录音");
    expect(ws.$("#providerBadge")?.textContent).toBe("模型设置");
    expect(ws.errors).toEqual([]);
  });

  it("asks for cloud setup when the browser has no Web Speech API (Firefox)", () => {
    const ws = loadWorkspace({ nativeSpeech: false });
    expect(ws.$("#statusSub")?.textContent).toContain("云端语音识别");
  });

  it("refuses to record on an insecure origin", async () => {
    const ws = loadWorkspace({ secure: false });
    ws.click("#recordBtn");
    await ws.flush();
    expect(ws.getUserMedia).not.toHaveBeenCalled();
    expect(ws.$("#toast")?.textContent).toContain("HTTPS");
  });
});

describe("rendering and XSS safety", () => {
  it("escapes recognised text and translations", async () => {
    const ws = loadWorkspace();
    await ws.run(`addLine('<img src=x onerror=alert(1)>', '<b>t</b>', 1, '00:01')`);
    const html = ws.$("#transcript")!.innerHTML;
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(ws.$("#transcript .translation")?.textContent).toBe("<b>t</b>");
  });

  it("ignores blank results", async () => {
    const ws = loadWorkspace();
    await ws.run(`addLine('   ')`);
    expect(ws.lines()).toHaveLength(0);
  });

  it("cycles a line's speaker through the configured speakers", async () => {
    const ws = loadWorkspace();
    await ws.run(`addLine('hello', 'x', 2, '00:00')`);
    ws.run("cycleSpeaker(0)");
    expect(ws.lines()[0].speaker).toBe(1);
    ws.run("cycleSpeaker(0)");
    expect(ws.lines()[0].speaker).toBe(2);
  });

  it("toggles UI language without losing transcript content", async () => {
    const ws = loadWorkspace();
    await ws.run(`addLine('你好', 'Hello', 1, '00:00')`);
    ws.click("#uiLangBtn");
    expect(ws.window.document.documentElement.lang).toBe("en");
    expect(ws.$(".speaker-badge")?.textContent).toBe("Speaker 1");
    expect(ws.$(".words")?.textContent).toBe("你好");
  });
});

describe("speakers", () => {
  it("adds speakers and selects the new one", () => {
    const ws = loadWorkspace();
    ws.click("#addSpeaker");
    expect(ws.run("activeSpeaker")).toBe(3);
    expect(ws.window.document.querySelectorAll("[data-speaker]")).toHaveLength(3);
  });

  // Regression: the handler used to close over the mutable `speakerCount`,
  // so after adding speakers 3 and 4, clicking "说话人 3" selected speaker 4.
  it("selects the right speaker after adding several", () => {
    const ws = loadWorkspace();
    ws.click("#addSpeaker");
    ws.click("#addSpeaker");
    (ws.window.document.querySelector('[data-speaker="3"]') as HTMLElement).click();
    expect(ws.run("activeSpeaker")).toBe(3);
  });
});

describe("browser (Web Speech) recognition", () => {
  it("streams interim text and commits final results", async () => {
    const ws = loadWorkspace();
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    expect(ws.run("recognitionMode")).toBe("browser");
    const rec = ws.recognitions[0];
    expect(rec.lang).toBe("zh-CN");
    expect(rec.started).toBe(1);

    rec.emit([{ text: "我们今天", final: false }]);
    expect(ws.$("#transcript .interim .words")?.textContent).toBe("我们今天");
    rec.emit([{ text: "我们今天开会。", final: true }]);
    expect(ws.lines().map((l) => l.text)).toEqual(["我们今天开会。"]);
    expect(ws.$("#transcript .interim")).toBeNull();
  });

  it("restarts recognition when the browser ends the session mid-recording", async () => {
    const ws = loadWorkspace();
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    ws.recognitions[0].onend?.();
    // restarted after a short back-off so a failing engine cannot spin in a hot loop
    await vi.waitFor(() => expect(ws.recognitions[0].started).toBe(2));
  });

  it("stops recording and releases the microphone on a fatal error", async () => {
    const ws = loadWorkspace();
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    ws.recognitions[0].onerror?.({ error: "not-allowed" });
    await ws.flush(); await ws.flush();
    expect(ws.run("recording")).toBe(false);
    expect(ws.tracksStopped.count).toBe(1);
  });

  it("ignores benign no-speech errors", async () => {
    const ws = loadWorkspace();
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    ws.recognitions[0].onerror?.({ error: "no-speech" });
    expect(ws.run("recording")).toBe(true);
  });
});

describe("cloud recognition (mocked /api/transcribe)", () => {
  function cloudWorkspace(fetchImpl?: typeof fetch) {
    const ws = loadWorkspace({
      nativeSpeech: false,
      fetch: fetchImpl ?? (async (url) => new Response(JSON.stringify(String(url).includes("/api/transcribe") ? { text: "segment text" } : {}), { status: 200 })),
    });
    ws.setValue("#speechMode", "cloud");
    ws.setValue("#speechKey", FAKE_KEY);
    ws.click("#saveBtn");
    return ws;
  }

  it("requires a speech key before recording", async () => {
    const ws = loadWorkspace({ nativeSpeech: false });
    ws.click("#recordBtn");
    await ws.flush();
    expect(ws.getUserMedia).not.toHaveBeenCalled();
    expect(ws.$("#modal")?.classList.contains("open")).toBe(true);
  });

  it("uploads each segment to the same-origin proxy with the key in a header", async () => {
    const ws = cloudWorkspace();
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    expect(ws.run("recognitionMode")).toBe("cloud");
    ws.recorders[0].stop(); // simulate a segment boundary (pause detected or max length)
    await vi.waitFor(() => expect(ws.lines()).toHaveLength(1));
    const [url, init] = ws.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/transcribe");
    expect((init.headers as Record<string, string>)["x-transcription-api-key"]).toBe(FAKE_KEY);
    const form = init.body as FormData;
    expect(form.get("provider")).toBe("openai");
    expect(form.get("language")).toBe("auto"); // 默认“自动识别（中英混合）”
    expect([...form.values()].some((v) => String(v).includes(FAKE_KEY))).toBe(false);
    // next segment started immediately (the whole-session audio recorder for history is separate)
    expect(ws.recorders.filter((r) => !(r as { __yuliuSessionAudio?: boolean }).__yuliuSessionAudio)).toHaveLength(2);
  });

  it("drains the final segment on stop and then releases the mic", async () => {
    const ws = cloudWorkspace();
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    await ws.run("stopRecording()");
    expect(ws.lines()).toHaveLength(1);
    expect(ws.tracksStopped.count).toBe(1);
    expect(ws.$("#statusText")?.textContent).toBe("转写已完成");
  });

  it("surfaces upstream errors and stops uploading further segments", async () => {
    const ws = cloudWorkspace(async () => new Response(JSON.stringify({ error: "Incorrect API key" }), { status: 401 }));
    ws.click("#recordBtn");
    await ws.flush(); await ws.flush();
    ws.recorders[0].stop();
    // A 401 is a configuration error: recording stops (mic released) and nothing else is uploaded.
    await vi.waitFor(() => expect(ws.$("#statusSub")?.textContent).toBe("Incorrect API key"));
    expect(ws.run("recording")).toBe(false);
    expect(ws.tracksStopped.count).toBe(1);
    expect(ws.fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("local speech server outage (mocked)", () => {
  // 真实链路复现见 docs/evidence/real-long-session.json：识别上游断开 15 秒，修复前第 3 段失败就停止录音。
  function outageWorkspace() {
    const ws = loadWorkspace({ nativeSpeech: false, localAsr: true });
    const asr = ws.run<Record<string, unknown>>("LocalASR");
    expect(asr).toBeTruthy();
    const state = { down: true, calls: 0 };
    asr.decodeToPcm = async () => new Float32Array(16000);
    asr.transcribeWithLocalServer = async () => {
      state.calls += 1;
      if (state.down) throw Object.assign(new Error("连不上语音识别服务"), { code: "unreachable", retriable: false });
      return "服务恢复后的字幕";
    };
    ws.run("localStorage.setItem('yuliu:simplified', '0'); segmentEngine = 'localserver'; recording = true; speechConfig.failed = false; localOutage = null");
    return { ws, state };
  }
  const segment = (ws: ReturnType<typeof loadWorkspace>) => ws.run<Promise<void>>("transcribeAudio(new Blob([new Uint8Array(4096)], { type: 'audio/webm' }), '00:10')");

  it("keeps recording through an upstream outage and resumes captions when it is back", async () => {
    const { ws, state } = outageWorkspace();
    for (let i = 0; i < 5; i += 1) await segment(ws); // 超过 maxCloudFailures（3）
    expect(ws.run("speechConfig.failed")).toBe(false);
    expect(ws.run("recording")).toBe(true);
    expect(ws.$("#statusSub")?.textContent).toMatch(/已跳过 5 段/);
    state.down = false;
    await segment(ws);
    expect(ws.lines().map((l) => l.text)).toEqual(["服务恢复后的字幕"]);
    expect(ws.run("localOutage")).toBe(null);
    expect(ws.$("#toast")?.textContent).toMatch(/已恢复.*跳过了 5 段/);
  });

  it("still stops on a configuration error from the local server", async () => {
    const { ws } = outageWorkspace();
    const asr = ws.run<Record<string, unknown>>("LocalASR");
    asr.transcribeWithLocalServer = async () => { throw Object.assign(new Error("地址不是本机"), { code: "invalid-url", fatal: true }); };
    await segment(ws);
    expect(ws.run("speechConfig.failed")).toBe(true);
  });
});

describe("translation & summary model calls (mocked)", () => {
  // Requests come from ai-engine.js; its summary system prompt is the "会议纪要" one.
  // Quality mode translates each line right away (economy mode batches for up to 6 s).
  function withTextModel(provider: string, key = FAKE_KEY, mode = "quality") {
    const ws = loadWorkspace({
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const isSummary = body.messages[0].content.includes("会议纪要");
        return new Response(JSON.stringify({ choices: [{ message: { content: isSummary ? "摘要：发布计划确认" : " Hello " } }] }), { status: 200 });
      },
    });
    (ws.window.document.querySelector(`[data-provider="${provider}"]`) as HTMLElement).click();
    ws.setValue("#apiKey", key);
    ws.setValue("#aiMode", mode);
    ws.click("#saveBtn");
    return ws;
  }

  it("translates each committed line via the configured endpoint", async () => {
    const ws = withTextModel("deepseek");
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    await vi.waitFor(() => expect(ws.lines()[0].translation).toBe("Hello"));
    const [url, init] = ws.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_KEY}`);
    // DeepSeek reasoning is switched off for translation to save tokens.
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "deepseek-flash", temperature: 0.2, thinking: { type: "disabled" } });
  });

  it("batches several lines into one request in economy mode", async () => {
    const ws = withTextModel("deepseek", FAKE_KEY, "economy");
    await ws.run(`addLine('第一句', '', 1, '00:00'); addLine('第二句', '', 1, '00:01')`);
    expect(ws.fetchMock).not.toHaveBeenCalled(); // waiting for the batch window
    await ws.run("translator.flush()");
    // One request carries both lines (the mock answers plain text, so the engine then falls back per line).
    const first = JSON.parse(String((ws.fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(JSON.parse(first.messages[1].content).items).toEqual(["第一句", "第二句"]);
  });

  it("skips translation when target language is off", async () => {
    const ws = withTextModel("deepseek");
    ws.setValue("#targetLang", "off");
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    expect(ws.fetchMock).not.toHaveBeenCalled();
  });

  it("sends no translation request while the translate switch is off, and remembers the choice", async () => {
    const ws = withTextModel("deepseek");
    ws.click("#translateToggle"); // checkbox click toggles it off and fires change
    expect((ws.$("#translateToggle") as HTMLInputElement).checked).toBe(false);
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    await ws.flush();
    expect(ws.fetchMock).not.toHaveBeenCalled();
    expect(ws.run(`readPref("yuliu:translate", "1")`)).toBe("0");
  });

  it("asks Ollama to skip thinking so qwen3 returns a translation", async () => {
    const ws = withTextModel("ollama", "");
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    await vi.waitFor(() => expect(ws.fetchMock).toHaveBeenCalled());
    const [, init] = ws.fetchMock.mock.calls[0] as [string, RequestInit & { targetAddressSpace?: string }];
    expect(JSON.parse(String(init.body)).reasoning_effort).toBe("none");
    expect(init.targetAddressSpace).toBe("loopback");
  });

  it("keeps the original transcript when the model call fails", async () => {
    const ws = loadWorkspace({ fetch: async () => new Response("nope", { status: 500 }) });
    ws.setValue("#apiKey", FAKE_KEY);
    ws.setValue("#aiMode", "quality");
    ws.click("#saveBtn");
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    // 5xx is retried twice with back-off before giving up
    await vi.waitFor(() => expect(ws.$("#toast")?.textContent).toContain("已保留原始转写"), { timeout: 6000 });
    expect(ws.lines()[0]).toMatchObject({ text: "你好", translation: "" });
  });

  it("turns translation off after repeated failures and stops calling the model", async () => {
    const ws = loadWorkspace({ fetch: async () => new Response("nope", { status: 401 }) });
    ws.setValue("#apiKey", FAKE_KEY);
    ws.setValue("#aiMode", "quality");
    ws.click("#saveBtn");
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    await vi.waitFor(() => expect(ws.$("#toast")?.textContent).toContain("已自动关闭翻译"));
    expect((ws.$("#translateToggle") as HTMLInputElement).checked).toBe(false);
    const calls = ws.fetchMock.mock.calls.length;
    await ws.run(`addLine('第二句', '', 1, '00:01')`);
    await ws.flush();
    expect(ws.fetchMock.mock.calls.length).toBe(calls);
    expect(ws.lines()[1]).toMatchObject({ text: "第二句", translation: "" });
  });

  it("generates a summary after recording stops", async () => {
    const ws = withTextModel("deepseek");
    ws.run(`recording = true; recognitionMode = 'demo'`);
    await ws.run(`addLine('我们确认发布计划', 'x', 1, '00:00')`);
    await ws.run("stopRecording()");
    expect(ws.$("#summaryTitle")?.textContent).toBe("本次会话摘要");
    expect(ws.$("#summaryText")?.textContent).toBe("摘要：发布计划确认");
    expect(ws.$("#chips")?.textContent).toContain("1 位说话人");
  });

  it("does not send an Authorization header to keyless Ollama", async () => {
    const ws = withTextModel("ollama", "");
    ws.run(`recording = true; recognitionMode = 'demo'`);
    await ws.run(`addLine('hi', 'x', 1, '00:00')`);
    await ws.run("stopRecording()");
    const [url, init] = ws.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:11434/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  // Regression: addLine() used to gate translation on `config.key`, so keyless
  // Ollama summarised but never translated.
  it("translates with keyless Ollama", async () => {
    const ws = withTextModel("ollama", "");
    await ws.run(`addLine('你好', '', 1, '00:00')`);
    await vi.waitFor(() => expect(ws.lines()[0].translation).toBe("Hello"));
  });
});

describe("settings validation", () => {
  it("requires a speech key when cloud mode is chosen", () => {
    const ws = loadWorkspace();
    ws.setValue("#speechMode", "cloud");
    ws.click("#saveBtn");
    expect(ws.$("#modal")?.classList.contains("open")).toBe(false); // modal was never opened
    expect(ws.$("#toast")?.textContent).toContain("语音 API Key");
  });

  it("never persists keys to web storage", () => {
    const ws = loadWorkspace();
    ws.setValue("#speechKey", FAKE_KEY);
    ws.setValue("#apiKey", FAKE_KEY);
    ws.click("#saveBtn");
    const storage = JSON.stringify({ ...ws.window.localStorage }) + JSON.stringify({ ...ws.window.sessionStorage }) + ws.window.document.cookie;
    expect(storage).not.toContain(FAKE_KEY);
  });

  it("copies transcript with speaker labels and translations", async () => {
    const ws = loadWorkspace();
    await ws.run(`addLine('你好', 'Hello', 2, '00:00')`);
    ws.click("#copyBtn");
    await ws.flush();
    expect((ws.window.navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("[00:00] 说话人 2：你好\n    Hello");
  });
});
