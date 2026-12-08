"use strict";

const maxInstructionLength = 300;
const maxSiteFieldBytes = 12 * 1024;
const draftKey = "agent-cms.site.demo.v2";
const legacyKey = "agent-cms.town-board.demo.v1";
const home = "home";
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const fragmentPattern = /^\p{L}[\p{L}\p{M}\p{N}_:-]{0,79}$/u;
const photoPath = "assets/library.webp";
const photoUrl = new URL(photoPath, window.location.href);
const canLoadPhoto = /^https?:$/.test(photoUrl.protocol) && photoUrl.origin === window.location.origin;
const compactLayout = window.matchMedia("(max-width: 960px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const encoder = new TextEncoder();

const allowedTags = new Set((
  "a address article aside b bdi bdo blockquote br caption code dd del details dfn div dl dt em " +
  "figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img kbd li main mark nav ol p picture " +
  "pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr"
).split(" "));
const commonAttributes = new Set(["class", "title", "lang", "dir", "role"]);
const tagAttributes = {
  img: ["alt", "width", "height", "loading"],
  time: ["datetime"],
  ol: ["start", "reversed"],
  li: ["value"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
  details: ["open"],
};
const previewBaseStyles = `
  html { color-scheme: light; font-family: "Hiragino Sans", "Yu Gothic", YuGothic, Meiryo, system-ui, sans-serif; }
  body { margin: 0; line-height: 1.6; overflow-wrap: break-word; }
  *, *::before, *::after { box-sizing: border-box; }
  img { max-width: 100%; height: auto; }
  :focus-visible { outline: 3px solid currentColor; outline-offset: 2px; }
`;

const form = document.getElementById("edit-form");
const instruction = document.getElementById("instruction");
const instructionGuide = document.getElementById("instruction-guide");
const sendButton = document.getElementById("send");
const resetButton = document.getElementById("reset");
const characterCount = document.getElementById("character-count");
const statusMessage = document.getElementById("status");
const preview = document.getElementById("preview");
const previewHeading = document.getElementById("preview-label");
const editJump = document.getElementById("edit-jump");
const previewControls = document.getElementById("preview-controls");
const comparison = document.getElementById("comparison");
const beforeButton = document.getElementById("show-before");
const afterButton = document.getElementById("show-after");
const pagePicker = document.getElementById("page-picker");
const pageSelect = document.getElementById("page-select");
const frame = document.getElementById("preview-frame");

let starter;
let currentSite;
let previousSite;
let preferredPage = home;
let hasUpdated = false;
let showingOriginal = false;
let isSending = false;
let frameDocument;
let styledSite;

function unicodeLength(value) {
  return Array.from(value).length;
}

function isText(value, minimum, maximum) {
  if (typeof value !== "string" || value.length > maximum * 2) {
    return false;
  }
  const length = unicodeLength(value);
  return length >= minimum && length <= maximum;
}

function isSiteField(value) {
  return typeof value === "string" && value.length <= maxSiteFieldBytes && encoder.encode(value).length <= maxSiteFieldBytes;
}

function isSlug(value) {
  return typeof value === "string" && value.length <= 40 && slugPattern.test(value);
}

function readSite(site) {
  if (!site || !isText(site.name, 1, 60) || !isSiteField(site.css) ||
      !Array.isArray(site.pages) || site.pages.length < 1 || site.pages.length > 4) {
    return null;
  }
  const pages = [];
  const slugs = new Set();
  for (const page of site.pages) {
    if (!page || !isSlug(page.slug) || slugs.has(page.slug) ||
        !isText(page.title, 1, 120) || !isSiteField(page.html) || !page.html.trim()) {
      return null;
    }
    slugs.add(page.slug);
    pages.push({ slug: page.slug, title: page.title, html: page.html });
  }
  return slugs.has(home) ? { name: site.name, css: site.css, pages } : null;
}

function escapeHtml(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

function legacyTextColor(accent) {
  const channels = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(accent.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  return luminance > 0.179 ? "#171b19" : "#ffffff";
}

function migrateBoard(board) {
  if (!board || !isText(board.name, 1, 60) || !isText(board.title, 1, 120) ||
      !isText(board.intro, 0, 300) || typeof board.accent !== "string" ||
      !/^#[0-9a-f]{6}$/i.test(board.accent) || !["list", "cards"].includes(board.layout) ||
      !Array.isArray(board.notices) || board.notices.length < 1 || board.notices.length > 6) {
    return null;
  }
  const notices = [];
  for (const notice of board.notices) {
    if (!notice || !isText(notice.heading, 1, 80) || !isText(notice.body, 1, 220) ||
        typeof notice.highlighted !== "boolean") {
      return null;
    }
    notices.push(
      `<li class="notice${notice.highlighted ? " important" : ""}">` +
      `${notice.highlighted ? "<strong>重要</strong>" : ""}` +
      `<h2>${escapeHtml(notice.heading)}</h2><p>${escapeHtml(notice.body)}</p></li>`
    );
  }
  const css = `
    body { color: #24382f; background: #f6f8f3; }
    .board-header { padding: clamp(20px, 5vw, 42px); background: ${board.accent}; color: ${legacyTextColor(board.accent)}; }
    .board-header h1 { margin: 0.2em 0; font-size: clamp(1.6rem, 4.2vw, 2.65rem); line-height: 1.3; }
    p { margin: 0; white-space: pre-line; }
    .notices { margin: 0; display: grid; gap: 12px; padding: clamp(12px, 4vw, 28px); list-style: none; }
    .cards { grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); }
    .notice { padding: 12px 15px; border: 1px solid #d5e2d9; border-radius: 7px; background: #fff; }
    .notice h2 { margin: 0 0 4px; font-size: 1.1rem; }
    .important { border-inline-start: 4px solid ${board.accent}; }
    .important strong { color: #285543; font-size: 0.85rem; }
  `;
  const html = `<header class="board-header"><p>${escapeHtml(board.name)}</p><h1>${escapeHtml(board.title)}</h1>` +
    `<p>${escapeHtml(board.intro)}</p></header><main><ul class="notices ${board.layout}">${notices.join("")}</ul></main>`;
  return readSite({ name: board.name, css, pages: [{ slug: home, title: board.title, html }] });
}

function readStored(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key));
  } catch {
    return null;
  }
}

function restoreDraft() {
  const saved = readStored(draftKey);
  const legacy = readStored(legacyKey);
  const storedSite = saved?.hasUpdated === true ? readSite(saved.site) : null;
  const legacySite = !saved && legacy?.hasUpdated === true ? migrateBoard(legacy.site) : null;
  currentSite = storedSite ?? legacySite ?? starter.original;
  previousSite = (storedSite && readSite(saved.previousSite)) || starter.original;
  hasUpdated = Boolean(storedSite || legacySite);
  preferredPage = isSlug(saved?.page) ? saved.page : home;
  if (!currentSite.pages.some(({ slug }) => slug === preferredPage) &&
      !previousSite.pages.some(({ slug }) => slug === preferredPage)) {
    preferredPage = home;
  }
  showingOriginal = hasUpdated && saved?.showingOriginal === true;
  if (typeof saved?.instruction === "string") {
    instruction.value = saved.instruction;
  } else if (!saved && typeof legacy?.instruction === "string") {
    instruction.value = legacy.instruction;
  } else {
    instruction.value = starter.instruction;
  }
}

function saveDraft() {
  try {
    sessionStorage.setItem(draftKey, JSON.stringify({
      site: currentSite,
      previousSite,
      hasUpdated,
      page: preferredPage,
      showingOriginal,
      instruction: instruction.value,
    }));
  } catch {
    // Editing remains available if the browser prevents session storage.
  }
}

function hasUnsafeCssValue(value) {
  return value.includes("\\") || /(?:url|image(?:-set)?|src|cross-fade|element|paint|expression)\s*\(/i.test(value);
}

function safeCssDeclarations(style) {
  if (!hasUnsafeCssValue(style.cssText)) {
    return style.cssText;
  }
  for (const property of Array.from(style)) {
    if (hasUnsafeCssValue(style.getPropertyValue(property))) {
      style.removeProperty(property);
    }
  }
  // CSSOM can only serialize a pending var() substitution on its original shorthand.
  return hasUnsafeCssValue(style.cssText) ? "" : style.cssText;
}

function safeCssRules(rules, depth = 0) {
  if (depth > 24) {
    return "";
  }
  const serialized = [];
  for (const rule of Array.from(rules)) {
    if (rule.type === CSSRule.STYLE_RULE) {
      const declarations = safeCssDeclarations(rule.style);
      const nested = rule.cssRules ? safeCssRules(rule.cssRules, depth + 1) : "";
      serialized.push(`${rule.selectorText} { ${declarations} ${nested} }`);
    } else if (rule.type === CSSRule.MEDIA_RULE || rule.type === CSSRule.SUPPORTS_RULE) {
      const atRule = rule.type === CSSRule.MEDIA_RULE ? "@media" : "@supports";
      serialized.push(`${atRule} ${rule.conditionText} { ${safeCssRules(rule.cssRules, depth + 1)} }`);
    }
  }
  return serialized.join("\n");
}

function safeStyles(css) {
  if (/[\\\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(css)) {
    return "";
  }
  try {
    // Constructed stylesheets are detached and do not load @import rules.
    const parsed = new CSSStyleSheet();
    parsed.replaceSync(css);
    return safeCssRules(parsed.cssRules);
  } catch {
    return "";
  }
}

function activeSite() {
  return showingOriginal ? previousSite : currentSite;
}

function activePage(site) {
  return site.pages.find(({ slug }) => slug === preferredPage) ?? site.pages.find(({ slug }) => slug === home);
}

function internalLink(value, page, site, label) {
  if (!value || value === "#") {
    // Drafts saved before return links were normalized can contain just the caption.
    if (page.slug !== home && /(?:トップ|ホーム|予定表|カレンダー|一覧|目次).{0,6}(?:戻る|もどる)|^[←↩‹«\s]*(?:戻る|もどる)$/u.test(label.trim())) {
      return { slug: home, id: "" };
    }
    return null;
  }
  if (value.startsWith("#")) {
    const id = value.slice(1);
    return fragmentPattern.test(id) ? { slug: page.slug, id } : null;
  }
  const match = /^([a-z][a-z0-9-]*)\.html(?:#([^#]+))?$/u.exec(value);
  if (match && (!match[2] || fragmentPattern.test(match[2])) && site.pages.some(({ slug }) => slug === match[1])) {
    return { slug: match[1], id: match[2] ?? "" };
  }
  return null;
}

function focusInsideFrame(element) {
  if (!element) {
    return;
  }
  if (element.tabIndex < 0) {
    element.setAttribute("tabindex", "-1");
  }
  element.focus({ preventScroll: true });
}

function visitLink(link, currentPage) {
  preferredPage = link.slug;
  if (link.slug !== currentPage.slug) {
    renderPreview();
  }
  saveDraft();
  if (link.id) {
    const destination = frameDocument.getElementById(link.id);
    if (destination) {
      destination.scrollIntoView({ block: "nearest", inline: "nearest" });
      focusInsideFrame(destination);
      return;
    }
  }
  frame.contentWindow.scrollTo(0, 0);
  focusInsideFrame(frameDocument.querySelector("h1, main"));
}

function copyAttributes(source, target) {
  for (const { name, value } of source.attributes) {
    if (commonAttributes.has(name) || /^aria-[a-z]+(?:-[a-z]+)*$/.test(name) ||
        (name === "id" && fragmentPattern.test(value)) || tagAttributes[target.localName]?.includes(name)) {
      target.setAttribute(name, value);
    }
  }
}

function copyPreviewChildren(source, target, context, depth = 0) {
  if (depth > 128) {
    return;
  }
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      target.append(frameDocument.createTextNode(node.data));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
        !allowedTags.has(node.localName)) {
      continue;
    }
    const element = frameDocument.createElement(node.localName);
    copyAttributes(node, element);
    if (node.localName === "img") {
      if (!canLoadPhoto || node.getAttribute("src") !== photoPath || !node.hasAttribute("alt")) {
        continue;
      }
      element.src = photoUrl.href;
    }
    if (node.localName === "a") {
      const link = internalLink(node.getAttribute("href"), context.page, context.site, node.textContent);
      if (link) {
        // Real URL navigation stays inside the fixed about:srcdoc document.
        element.href = `about:srcdoc#${encodeURIComponent(link.id || link.slug)}`;
        element.addEventListener("click", (event) => {
          event.preventDefault();
          visitLink(link, context.page);
        });
        element.addEventListener("auxclick", (event) => event.preventDefault());
      }
    }
    copyPreviewChildren(node, element, context, depth + 1);
    target.append(element);
  }
}

function renderPreview() {
  if (!frameDocument || !starter) {
    return;
  }
  const site = activeSite();
  const page = activePage(site);
  const pageChanged = frameDocument.body.dataset.page !== page.slug;
  if (styledSite !== site) {
    frameDocument.getElementById("site-styles").textContent = previewBaseStyles + safeStyles(site.css);
    styledSite = site;
  }
  const template = document.createElement("template");
  template.innerHTML = page.html;
  const content = frameDocument.createDocumentFragment();
  copyPreviewChildren(template.content, content, { page, site });
  frameDocument.title = page.title;
  frameDocument.body.dataset.page = page.slug;
  frameDocument.body.replaceChildren(content);
  if (pageChanged) {
    frame.contentWindow.scrollTo(0, 0);
  }

  frame.title = `${page.title}のプレビュー`;
  const canPickPage = site.pages.length > 1;
  pagePicker.hidden = !canPickPage;
  if (canPickPage) {
    pageSelect.replaceChildren(...site.pages.map(({ title, slug }) => new Option(title, slug)));
    pageSelect.value = page.slug;
  }
  comparison.hidden = !hasUpdated;
  previewControls.hidden = !canPickPage && !hasUpdated;
  beforeButton.setAttribute("aria-pressed", String(showingOriginal));
  afterButton.setAttribute("aria-pressed", String(!showingOriginal));
  editJump.hidden = !hasUpdated;
  preview.removeAttribute("aria-busy");
}

function initializeFrame() {
  const imageSource = canLoadPhoto ? `${photoUrl.origin}${photoUrl.pathname}` : "'none'";
  const policy = [
    "default-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${imageSource}`,
  ].join("; ");
  frame.addEventListener("load", () => {
    const loaded = frame.contentDocument;
    if (loaded?.URL === "about:srcdoc" && loaded.getElementById("site-styles")) {
      frameDocument = loaded;
      styledSite = null;
      renderPreview();
    }
  });
  frame.srcdoc = `<!doctype html><html lang="ja"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>見本サイト</title><style id="site-styles"></style></head><body></body></html>`;
}

function updateForm() {
  const length = unicodeLength(instruction.value);
  const overLimit = length > maxInstructionLength;
  characterCount.textContent = `${length} / ${maxInstructionLength}文字`;
  characterCount.classList.toggle("is-over-limit", overLimit);
  instruction.setAttribute("aria-invalid", String(overLimit));
  instruction.disabled = !starter;
  instruction.readOnly = isSending;
  resetButton.disabled = !starter || isSending;
  sendButton.disabled = !starter || isSending || overLimit || !instruction.value.trim();
  sendButton.textContent = isSending ? "変更中…" : "変更する";
  instructionGuide.textContent = hasUpdated
    ? "表示中のページを見ながら、続けて指示を出せます。"
    : "そのまま送るか、好きな指示に書き換えられます。";
  instruction.placeholder = hasUpdated ? "次にどこを変えますか？" : "";
}

function setStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle("status-error", isError);
}

async function loadStarter() {
  try {
    const response = await fetch("./starter.json", { headers: { Accept: "application/json" } });
    if (!response.ok) {
      throw new Error("Starter request failed");
    }
    const data = await response.json();
    const original = readSite(data?.original);
    if (!original || !isText(data?.instruction, 1, maxInstructionLength)) {
      throw new Error("Invalid starter");
    }
    starter = { instruction: data.instruction, original };
    restoreDraft();
    saveDraft();
    renderPreview();
    updateForm();
  } catch {
    preview.removeAttribute("aria-busy");
    setStatus("見本サイトを読み込めませんでした。ページを再読み込みしてください。", true);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sendButton.disabled) {
    return;
  }
  const displayedPage = activePage(activeSite()).slug;
  const requestedPage = currentSite.pages.some(({ slug }) => slug === displayedPage) ? displayedPage : home;
  if (document.activeElement === instruction && compactLayout.matches) {
    instruction.blur();
  }
  isSending = true;
  updateForm();
  setStatus("サイトを変更しています…");

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 55000);
  try {
    const response = await fetch("./compose.php", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ instruction: instruction.value.trim(), site: currentSite, page: requestedPage }),
      signal: controller.signal,
    });
    const result = await response.json();
    if (!response.ok || typeof result?.error === "string") {
      setStatus(result?.error || "変更できませんでした。もう一度送信してください。", true);
      return;
    }
    const site = readSite(result?.site);
    if (!site || !["sample", "openai"].includes(result?.source)) {
      setStatus("変更結果を表示できませんでした。もう一度送信してください。", true);
      return;
    }
    if (JSON.stringify(site) === JSON.stringify(currentSite)) {
      setStatus("プレビューは同じです。変えたい箇所や見せ方を指定できます。");
      return;
    }

    previousSite = currentSite;
    currentSite = site;
    preferredPage = activePage(currentSite).slug;
    hasUpdated = true;
    showingOriginal = false;
    instruction.value = "";
    saveDraft();
    renderPreview();
    setStatus("変更を反映しました。");
    if (compactLayout.matches) {
      previewHeading.focus({ preventScroll: true });
      preview.scrollIntoView({ block: "start", behavior: reducedMotion.matches ? "auto" : "smooth" });
    }
  } catch {
    setStatus("変更できませんでした。通信を確認して、もう一度送信してください。", true);
  } finally {
    window.clearTimeout(timeout);
    isSending = false;
    updateForm();
  }
});

instruction.addEventListener("input", () => {
  updateForm();
  saveDraft();
  setStatus("");
});

resetButton.addEventListener("click", () => {
  currentSite = starter.original;
  previousSite = starter.original;
  preferredPage = home;
  hasUpdated = false;
  showingOriginal = false;
  instruction.value = starter.instruction;
  saveDraft();
  renderPreview();
  frame.contentWindow.scrollTo(0, 0);
  updateForm();
  setStatus("最初の状態に戻しました。");
});

beforeButton.addEventListener("click", () => {
  if (!showingOriginal) {
    showingOriginal = true;
    saveDraft();
    renderPreview();
  }
});

afterButton.addEventListener("click", () => {
  if (showingOriginal) {
    showingOriginal = false;
    saveDraft();
    renderPreview();
  }
});

pageSelect.addEventListener("change", () => {
  preferredPage = pageSelect.value;
  saveDraft();
  renderPreview();
});

editJump.addEventListener("click", () => instruction.focus());

initializeFrame();
loadStarter();
