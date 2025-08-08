// background.js (LM Studio版)

console.log("[BG] loaded");

chrome.runtime.onInstalled.addListener(() => {
  console.log("[BG] onInstalled");
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  try {
    if (!msg || !msg.type) {
      sendResponse({ ok: false, error: "NO_TYPE" });
      return true;
    }
    if (msg.type === "PING") {
      sendResponse({ ok: true, pong: true, time: Date.now() });
      return true;
    }
    if (msg.type === "GET_SETTINGS") {
      getCfg().then((cfg) => sendResponse({ ok: true, cfg }))
              .catch(e => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    if (msg.type === "LLM_RESTRUCTURE") {
      handleRestructure(msg.payload).then(sendResponse)
        .catch(e => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    sendResponse({ ok: false, error: "UNKNOWN_TYPE" });
    return true;
  } catch (e) {
    sendResponse({ ok: false, error: String(e) });
    return true;
  }
});

// 永続ポート（content.js が connect する場合用）
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "llm") return;
  console.log("[BG] port connected");
  port.onDisconnect.addListener(() => console.log("[BG] port disconnected"));
  port.onMessage.addListener(async (msg) => {
    try {
      if (msg.type === "PING") {
        port.postMessage({ ok: true, pong: true, time: Date.now() });
      } else if (msg.type === "RESTRUCT") {
        console.log("[BG] RESTRUCT start");
        const res = await handleRestructure(msg.payload);
        console.log("[BG] RESTRUCT done:", res?.ok);
        port.postMessage(res);
      } else {
        port.postMessage({ ok: false, error: "UNKNOWN_TYPE" });
      }
    } catch (e) {
      console.warn("[BG] onConnect error", e);
      port.postMessage({ ok: false, error: String(e) });
    }
  });
});

async function handleRestructure({ tokenizedText }) {
  const cfg = await getCfg();

  const systemPrompt = [
    "You are a web copy editor that restructures one content block into clean, readable HTML.",
    "Hard constraints:",
    "- Use ONLY these tags: p, h1, h2, h3, h4, ul, ol, li, blockquote, figure, figcaption, time, strong, em, small, hr",
    "- Do NOT output <a> or <img>. Instead, keep the link/image placeholders EXACTLY as they appear: [LINK_#### text=\"...\"], [IMG_#### alt=\"...\"].",
    "- Keep placeholders’ count and order unchanged.",
    "- Keep the original language of the text (do NOT translate). Preserve entities and numbers. Soften unsupported assertions.",
    "- Keep overall length within ±15%. Improve hierarchy and readability without inventing facts.",
    "- Output ONLY the sanitized HTML inside <STRICT_HTML>…</STRICT_HTML>. No CSS/JS, no comments."
  ].join("\n");

  const userBase = [
    "Restructure the following content block into readable HTML using only the allowed tags.",
    "Keep all placeholders as-is and in the same order: [LINK_#### text=\"…\"], [IMG_#### alt=\"…\"].",
    "",
    "Content block (tokenized):",
    tokenizedText
  ].join("\n");

  // 1st try
  let html = await callChat(await getCfg(), [
    { role: "system", content: systemPrompt },
    { role: "user", content: userBase }
  ]);

  // Fallback
  if (!html) {
    const fewShot = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "Example: Make a one-line block more readable while keeping placeholders." },
      { role: "assistant", content: "<STRICT_HTML><p>See details via [LINK_0001 text=\"official statement\"]. The chart follows: [IMG_0002 alt=\"sales by quarter\"].</p></STRICT_HTML>" },
      { role: "user", content: userBase }
    ];
    html = await callChat(await getCfg(), fewShot);
  }

  if (!html) return { ok: false, error: "NO_STRICT_HTML" };
  return { ok: true, html };
}

function getCfg() {
  const defaults = {
    // ★ LM Studio の OpenAI互換API
    endpoint: "http://127.0.0.1:1234/v1/chat/completions",
    model: "model-identifier", // ← /v1/models で確認した id を入れる
    apiKey: "",                // 空でOK。設定したい場合のみ入力
    temperature: 0,
    top_p: 1,
    max_tokens: 2048
  };
  return new Promise((resolve) => {
    chrome.storage.sync.get(defaults, (cfg) => resolve(cfg));
  });
}

async function callChat(cfg, messages) {
  try {
    const body = {
      model: cfg.model,
      temperature: cfg.temperature,
      top_p: cfg.top_p,
      max_tokens: cfg.max_tokens,
      messages
    };
    const headers = { "Content-Type": "application/json" };
    if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;

    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 120000); // 120s
    const resp = await fetch(cfg.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    clearTimeout(to);
    const data = await resp.json().catch(()=> ({}));
    const raw = data?.choices?.[0]?.message?.content ?? "";
    const m = raw?.match?.(/<STRICT_HTML>([\s\S]*?)<\/STRICT_HTML>/i);
    return m ? m[1].trim() : null;
  } catch (e) {
    console.warn("[BG] fetch error", e);
    return null;
  }
}
