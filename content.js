// content.js (direct-fetch + auto-detect)

const DEBUG = true;
const BYPASS_PLACEHOLDER_CHECK = true; // 安定後は false 推奨
const TEXTLEN_THRESHOLD = 60;
let __llmPort = null;

function getPort() {
  if (__llmPort && __llmPort.name === "llm") return __llmPort;
  __llmPort = chrome.runtime.connect({ name: "llm" });
  __llmPort.onDisconnect.addListener(() => { __llmPort = null; });
  return __llmPort;
}

// PINGでBG存活を確認（最大 5 回）
async function ensurePort(retries = 5, waitMs = 400) {
  for (let i = 0; i < retries; i++) {
    const port = getPort();
    const ok = await new Promise((resolve) => {
      let done = false;
      const onMessage = (msg) => { done = true; port.onMessage.removeListener(onMessage); resolve(!!msg?.pong); };
      port.onMessage.addListener(onMessage);
      port.postMessage({ type: "PING" });
      setTimeout(() => { if (!done) { try { port.onMessage.removeListener(onMessage); } catch{}; resolve(false); }}, 1500);
    });
    if (ok) return true;
    await new Promise(r => setTimeout(r, waitMs));
  }
  return false;
}

// BGへリクエスト（タイムアウト 120 秒）
async function requestBG(type, payload, timeoutMs = 120000) {
  const alive = await ensurePort();
  if (!alive) return null;
  return new Promise((resolve) => {
    const port = getPort();
    const onMessage = (msg) => { resolve(msg); port.onMessage.removeListener(onMessage); };
    port.onMessage.addListener(onMessage);
    port.postMessage({ type, payload });
    setTimeout(() => { try { port.onMessage.removeListener(onMessage); } catch{}; resolve(null); }, timeoutMs);
  });
}


const BLOCK_SELECTORS = [
  "article","main","[role='main']","#content","#main",".main",
  ".post-content",".article-body",".entry-content",".content",".content__body"
];
const EXCLUDE_SELECTOR = "form, input, textarea, button, video, audio, canvas, iframe, code, pre, table";
const ALLOWED_TAGS = new Set(["P","H1","H2","H3","H4","UL","OL","LI","BLOCKQUOTE","FIGURE","FIGCAPTION","TIME","STRONG","EM","SMALL","HR"]);

function log(...a){ if(DEBUG) console.log("[LLM-RESTRUCT]", ...a); }

// ---- Twitter/X 専用プロファイル ----
const IS_TW = /(^|\.)twitter\.com$|(^|\.)x\.com$/.test(location.hostname);

// 既存の定義より後に上書きされるよう、IS_TW を見て調整
if (IS_TW) {
  console.log("[LLM-RESTRUCT] customizing for twitter");
  // ツイート本文のみに限定
  // 例: <article> 内の div[data-testid="tweetText"]
  window.BLOCK_SELECTORS = ["article div[data-testid='tweetText']"];
  // しきい値は短め（短文ツイートも対象）
  window.TEXTLEN_THRESHOLD = 10;
  // プレースホルダ不一致は適用しない（リンク/画像を壊さない）
  window.BYPASS_PLACEHOLDER_CHECK = false;
}
//////////////////////////////////////////////////////////////////


init();

async function init(){
  log("init");
  await processAllOnce();

  const mo = new MutationObserver(async (muts)=>{
    for(const m of muts){
      m.addedNodes?.forEach(n=>{
        if(!(n instanceof HTMLElement)) return;
        if(shouldProcess(n)) processBlock(n);
        n.querySelectorAll?.(BLOCK_SELECTORS.join(","))?.forEach(el=>{
          if(shouldProcess(el)) processBlock(el);
        });
      });
    }
  });
  mo.observe(document.documentElement,{subtree:true,childList:true});

  // 手動トリガ
  window.__llmRestructureRescan = processAllOnce;
  window.__llmRestructureForce = (sel="article")=>{
    document.querySelectorAll(sel).forEach(el=>processBlock(el,true));
  };
  log("ready. Commands: __llmRestructureRescan(), __llmRestructureForce('selector')");
}

async function processAllOnce(){
  let nodes = [...document.querySelectorAll(BLOCK_SELECTORS.join(","))];
  log("scan blocks:", nodes.length);

  // ヒットしなければ自動検出（最大テキスト量の要素を拾う）
  if(nodes.length === 0){
    const auto = findBiggestTextContainer();
    if(auto) nodes = [auto], log("auto-detected block:", auto.tagName, auto.className||auto.id||"");
  }

  nodes.forEach(el=>{ if(shouldProcess(el)) processBlock(el); });
}







function sendMessageSafe(msg){
  return new Promise((resolve)=>{
    chrome.runtime.sendMessage(msg,(resp)=>{
      if(chrome.runtime.lastError){
        console.warn("sendMessage error:", chrome.runtime.lastError.message);
        resolve(null);
      } else resolve(resp);
    });
  });
}



function shouldProcess(root){
  if(!(root instanceof HTMLElement)) return false;
  if(root.closest(EXCLUDE_SELECTOR)) return false;
  if(root.dataset.llmRestructured==="1") return false;
  const txt = root.innerText?.trim() || "";
  if(txt.length < TEXTLEN_THRESHOLD) { DEBUG && root.setAttribute("data-skip","short"); return false; }
  return true;
}

function findBiggestTextContainer(){
  // 深すぎるノードを避ける・可視要素のみ
  const candidates = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(el){
      const style = getComputedStyle(el);
      if(style.display === "none" || style.visibility === "hidden") return NodeFilter.FILTER_REJECT;
      if(el.matches(EXCLUDE_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  let n;
  while((n=walker.nextNode())){
    // 広告やヘッダーっぽいものは軽く除外
    const name = (n.id+" "+n.className).toLowerCase();
    if(/header|nav|footer|aside|menu|comment|advert|promo|sidebar/.test(name)) continue;
    const len = (n.innerText||"").trim().length;
    if(len >= TEXTLEN_THRESHOLD) candidates.push({el:n, len});
  }
  candidates.sort((a,b)=>b.len - a.len);
  return candidates[0]?.el || null;
}

function highlight(el, color="#5b9"){
  el.style.outline = `2px solid ${color}`;
  el.style.outlineOffset = "2px";
}

async function getCfg(){
  const defaults = {
    endpoint: "http://127.0.0.1:1234/v1/chat/completions",
    model: "gpt-oss:20b",
    temperature: 0,
    top_p: 1,
    max_tokens: 2048
  };
  return new Promise(res=> chrome.storage.sync.get(defaults, cfg=> res(cfg)));
}

async function callLLMDirect(tokenizedText){
  const cfg = await getCfg();

  const systemPrompt = [
    "You are a web copy editor that restructures one content block into clean, readable HTML.",
    "Hard constraints:",
    "- Use ONLY these tags: p, h1, h2, h3, h4, ul, ol, li, blockquote, figure, figcaption, time, strong, em, small, hr",
    "- Do NOT output <a> or <img>. Instead, keep the link/image placeholders EXACTLY as they appear: [LINK_#### text=\"...\"], [IMG_#### alt=\"...\"].",
    "- Keep placeholders’ count and order unchanged.",
    "- Keep the original language of the text (do NOT translate). Preserve entities and numbers. Soften unsupported assertions.",
    "- Keep overall length within ±15%. Improve hierarchy and readability (headings, lists, paragraphs) without inventing facts.",
    "- Output ONLY the sanitized HTML inside <STRICT_HTML>…</STRICT_HTML>. No CSS/JS, no comments."
  ].join("\n");

  const userBase = [
    "Restructure the following content block into readable HTML using only the allowed tags.",
    "Keep all placeholders as-is and in the same order: [LINK_#### text=\"…\"], [IMG_#### alt=\"…\"].",
    "",
    "Content block (tokenized):",
    tokenizedText
  ].join("\n");

  const body = {
    model: cfg.model,
    temperature: cfg.temperature,
    top_p: cfg.top_p,
    max_tokens: cfg.max_tokens,
    messages: [
      { role:"system", content: systemPrompt },
      { role:"user", content: userBase }
    ]
  };

  try{
    const r = await fetch(cfg.endpoint, {
      method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify(body)
    });
    const j = await r.json();
    const raw = j?.choices?.[0]?.message?.content || "";
    const m = raw.match(/<STRICT_HTML>([\s\S]*?)<\/STRICT_HTML>/i);
    if(m) return m[1].trim();

    // few-shot fallback
    const fallback = {
      ...body,
      messages: [
        { role:"system", content: systemPrompt },
        { role:"user", content: "Example: Make a one-line block more readable while keeping placeholders." },
        { role:"assistant", content: "<STRICT_HTML><p>See details via [LINK_0001 text=\"official statement\"]. The chart follows: [IMG_0002 alt=\"sales by quarter\"].</p></STRICT_HTML>" },
        { role:"user", content: userBase }
      ]
    };
    const r2 = await fetch(cfg.endpoint, {
      method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify(fallback)
    });
    const j2 = await r2.json();
    const raw2 = j2?.choices?.[0]?.message?.content || "";
    const m2 = raw2.match(/<STRICT_HTML>([\s\S]*?)<\/STRICT_HTML>/i);
    return m2 ? m2[1].trim() : null;
  }catch(e){
    log("LLM fetch error:", e);
    return null;
  }
}

async function processBlock(root, forced=false){
  root.dataset.llmRestructured = "1";
  highlight(root, forced ? "#f90" : "#5b9");
  const prevOpacity = root.style.opacity;
  root.style.opacity = "0.85";

  try{
    const { tokenizedText, linkMap, imgMap, placeholderOrder } = tokenizeBlock(root);
    if(!tokenizedText){ log("EMPTY_TOKENIZED"); return; }
    log("tokenized len:", tokenizedText.length, "links:", linkMap.length, "imgs:", imgMap.length);

    const llmResp = await requestBG("RESTRUCT", { tokenizedText });
    if (!llmResp || !llmResp.ok) { log("LLM_FAIL:", llmResp?.error); return; }
    const html = llmResp.html;

    const cleanFrag = sanitizeHTML(html);
    const outOrder = extractPlaceholdersFromFragment(cleanFrag);
    const orderOK = sameOrder(placeholderOrder, outOrder);
    log("placeholders in/out:", placeholderOrder, outOrder, "OK?", orderOK);
    if(!orderOK && !BYPASS_PLACEHOLDER_CHECK){ log("PLACEHOLDER_MISMATCH -> skip"); return; }

    rehydratePlaceholders(cleanFrag, linkMap, imgMap);
    replaceChildren(root, cleanFrag);
    log("applied");
    highlight(root, "#3cf");
  }catch(e){
    log("exception:", e);
  }finally{
    root.style.opacity = prevOpacity || "";
  }
}

// ------- 以下、tokenize / sanitize / rehydrate / replace は前回と同じ --------

function tokenizeBlock(root){
  const clone = root.cloneNode(true);
  clone.querySelectorAll(EXCLUDE_SELECTOR).forEach(el=> el.setAttribute("data-keep","1"));

  const linkMap=[], imgMap=[];
  let linkCount=0, imgCount=0;

  clone.querySelectorAll("a[href]").forEach(a=>{
    const id = `LINK_${String(++linkCount).padStart(4,"0")}`;
    linkMap.push({ id, href:a.getAttribute("href"), text:a.textContent||"" });
    const token = document.createTextNode(`[${id} text="${(a.textContent||"").replace(/"/g,'\\"')}"]`);
    a.replaceWith(token);
  });

  clone.querySelectorAll("img[src]").forEach(img=>{
    const id = `IMG_${String(++imgCount).padStart(4,"0")}`;
    imgMap.push({
      id,
      src: img.getAttribute("src"),
      srcset: img.getAttribute("srcset")||"",
      sizes: img.getAttribute("sizes")||"",
      alt: img.getAttribute("alt")||""
    });
    const token = document.createTextNode(`[${id} alt="${(img.getAttribute("alt")||"").replace(/"/g,'\\"')}"]`);
    img.replaceWith(token);
  });

  const tokenizedText = clone.innerText?.trim() || "";
  const placeholderOrder = extractPlaceholdersFromText(tokenizedText);
  return { tokenizedText, linkMap, imgMap, placeholderOrder };
}

function sanitizeHTML(html){
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${html}</div>`, "text/html");
  const container = doc.body.firstChild;
  function cleanse(node){
    if(node.nodeType===Node.TEXT_NODE) return node.cloneNode();
    if(node.nodeType!==Node.ELEMENT_NODE) return document.createTextNode("");
    const tag = node.tagName;
    if(!ALLOWED_TAGS.has(tag)){
      const frag = document.createDocumentFragment();
      node.childNodes.forEach(ch=> frag.appendChild(cleanse(ch)));
      return frag;
    }
    const allowedAttrs = tag==="TIME" ? new Set(["datetime"]) : new Set();
    const el = document.createElement(tag.toLowerCase());
    [...node.attributes].forEach(a=>{ if(allowedAttrs.has(a.name)) el.setAttribute(a.name,a.value); });
    node.childNodes.forEach(ch=> el.appendChild(cleanse(ch)));
    return el;
  }
  const outFrag = document.createDocumentFragment();
  container?.childNodes.forEach(n=> outFrag.appendChild(cleanse(n)));
  return outFrag;
}

function extractPlaceholdersFromFragment(frag){
  const order=[];
  const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
  let n;
  while((n=walker.nextNode())){
    const text = n.nodeValue||"";
    const ids = matchAllPlaceholders(text);
    if(ids.length) order.push(...ids);
  }
  return order;
}
function extractPlaceholdersFromText(text){ return matchAllPlaceholders(text); }
function matchAllPlaceholders(text){
  const ids=[]; const re=/\[(LINK|IMG)_(\d{4})\s+(text|alt)="[^"]*"\]/g;
  let m; while((m=re.exec(text))!==null){ ids.push(`${m[1]}_${m[2]}`); }
  return ids;
}
function sameOrder(a,b){
  if(a.length!==b.length) return false;
  for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return false;
  return true;
}
function rehydratePlaceholders(frag, linkMap, imgMap){
  const linkIndex=Object.create(null); linkMap.forEach(l=>linkIndex[l.id]=l);
  const imgIndex=Object.create(null); imgMap.forEach(im=>imgIndex[im.id]=im);
  const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
  const reps=[]; let n;
  while((n=walker.nextNode())){
    const text=n.nodeValue||""; const parts=[]; let last=0;
    const re=/\[(LINK|IMG)_(\d{4})\s+(text|alt)="([^"]*)"\]/g;
    let m; while((m=re.exec(text))!==null){
      const before = text.slice(last, m.index); if(before) parts.push(before);
      const kind=m[1], id=`${m[1]}_${m[2]}`, label=m[4]||"";
      if(kind==="LINK"){
        const meta=linkIndex[id]; const a=document.createElement("a");
        a.textContent = label || meta?.text || ""; a.href = meta?.href || "#";
        a.rel="noopener noreferrer"; a.referrerPolicy="no-referrer"; parts.push(a);
      }else{
        const meta=imgIndex[id]; const fig=document.createElement("figure"); const img=document.createElement("img");
        if(meta?.src) img.src=meta.src;
        if(meta?.srcset) img.setAttribute("srcset", meta.srcset);
        if(meta?.sizes) img.setAttribute("sizes", meta.sizes);
        img.alt = label || meta?.alt || ""; img.loading="lazy"; img.decoding="async";
        fig.appendChild(img); if(label){ const cap=document.createElement("figcaption"); cap.textContent=label; fig.appendChild(cap); }
        parts.push(fig);
      }
      last = m.index + m[0].length;
    }
    const tail=text.slice(last); if(tail) parts.push(tail);
    if(parts.length) reps.push({ node:n, parts });
  }
  for(const r of reps){
    const parent=r.node.parentNode; const fragOut=document.createDocumentFragment();
    r.parts.forEach(p=>{ if(typeof p==="string") fragOut.appendChild(document.createTextNode(p)); else fragOut.appendChild(p); });
    parent.replaceChild(fragOut, r.node);
  }
}
function replaceChildren(target, frag){
  const keepNodes=[]; target.querySelectorAll("[data-keep='1']").forEach(el=> keepNodes.push({ path:getPath(target,el), node:el }));
  while(target.firstChild) target.removeChild(target.firstChild);
  target.appendChild(frag);
  keepNodes.forEach(({path,node})=>{
    const anchor = locateByPath(target, path) || target;
    anchor.appendChild(node);
  });
}
function getPath(root,el){
  const path=[]; let cur=el;
  while(cur && cur!==root){
    const parent=cur.parentNode; if(!parent) break;
    const idx=Array.prototype.indexOf.call(parent.childNodes, cur);
    path.push(idx); cur=parent;
  }
  return path.reverse();
}
function locateByPath(root, path){
  let cur=root;
  for(const idx of path){
    if(!cur || !cur.childNodes || !cur.childNodes[idx]) return null;
    cur = cur.childNodes[idx];
  }
  return cur;
}
