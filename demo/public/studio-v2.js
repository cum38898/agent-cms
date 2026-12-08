"use strict";

const maxInstructionLength = 3000;
const maxPages = 40;
const maxSiteFieldBytes = 12 * 1024;
const draftKey = "agent-cms.site.demo.v2";
const legacyKey = "agent-cms.town-board.demo.v1";
const home = "home";
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fragmentPattern = /^\p{L}[\p{L}\p{M}\p{N}_:-]{0,79}$/u;
const photoPath = "assets/library.webp";
const photoUrl = new URL(photoPath, window.location.href);
const imageEndpoint = new URL("image.php", window.location.href);
const generatedImagePattern = /^image\.php\?id=([0-9a-f]{64})$/;
const canLoadPreviewImages = /^https?:$/.test(window.location.protocol) &&
  [photoUrl, imageEndpoint].every(({ origin }) => origin === window.location.origin);
const imagePendingKey = `${draftKey}.image-pending.`;
const imageRequestTimeout = 125000;
const maxImageRetrySeconds = 3600;
const maxImageRequests = 2;
const compactLayout = window.matchMedia("(max-width: 960px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const encoder = new TextEncoder();
const svgNamespace = "http://www.w3.org/2000/svg";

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
  img, svg { max-width: 100%; height: auto; }
  img[data-cms-image-placeholder] {
    min-width: min(8rem, 100%);
    min-height: 3rem;
    background: #e9eee7;
    color: #395645;
  }
  :focus-visible { outline: 3px solid currentColor; outline-offset: 2px; }
`;

const form = document.getElementById("edit-form");
const instruction = document.getElementById("instruction");
const instructionGuide = document.getElementById("instruction-guide");
const sendButton = document.getElementById("send");
const resetButton = document.getElementById("reset");
const blankButton = document.getElementById("blank-mode");
const blankPreview = document.getElementById("blank-preview");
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
const imageStatus = document.getElementById("image-status");
const retryImages = document.getElementById("retry-images");

let starter;
let artworkTags;
let artworkAttrs;
let currentSite;
let previousSite;
let preferredPage = home;
let hasUpdated = false;
let showingOriginal = false;
let startingBlank = false;
let retryTarget = null;
let isSending = false;
let frameDocument;
let styledSite;
let shownImages = new Map();
const imageJobs = new Map();
let activeImageRequests = 0;
let imageTimer;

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
      !Array.isArray(site.pages) || site.pages.length < 1 || site.pages.length > maxPages) {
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
  startingBlank = Boolean(blankButton) && saved?.startingBlank === true;
  const pending = saved?.retryTarget;
  if (pending && typeof pending.instruction === "string" && typeof pending.blank === "boolean" && isSlug(pending.page)) {
    retryTarget = pending;
  }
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
      startingBlank,
      retryTarget,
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

function copyArtwork(node, depth = 0) {
  const tag = artworkTags.get(node.localName.toLowerCase());
  if (node.namespaceURI !== svgNamespace || !tag || depth > 32) {
    return null;
  }
  const element = frameDocument.createElementNS(svgNamespace, tag);
  for (const attr of node.attributes) {
    const rule = artworkAttrs.get(attr.name.toLowerCase());
    if (!attr.namespaceURI && rule && rule.pattern.test(attr.value)) {
      element.setAttribute(rule.name, attr.value);
    }
  }
  const hasText = ["title", "desc", "text", "tspan"].includes(tag);
  for (const child of node.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const drawing = copyArtwork(child, depth + 1);
      if (drawing) element.append(drawing);
    } else if (hasText && child.nodeType === Node.TEXT_NODE) {
      element.append(frameDocument.createTextNode(child.data));
    }
  }
  return element;
}

function imageUrl(id) {
  const url = new URL(imageEndpoint);
  url.searchParams.set("id", id);
  return url.href;
}

function readImagePendingUntil(id) {
  try {
    const deadline = Number(sessionStorage.getItem(imagePendingKey + id)) || 0;
    return Math.min(deadline, Date.now() + maxImageRetrySeconds * 1000);
  } catch {
    return 0;
  }
}

function setImagePendingUntil(id, job, deadline) {
  job.pendingUntil = deadline;
  try {
    if (deadline) {
      sessionStorage.setItem(imagePendingKey + id, String(deadline));
    } else {
      sessionStorage.removeItem(imagePendingKey + id);
    }
  } catch {
    // Requests can still be tracked for the lifetime of the current page.
  }
}

function copyImage(source, element, images) {
  const path = source.getAttribute("src");
  if (!canLoadPreviewImages || !source.hasAttribute("alt")) return false;
  element.referrerPolicy = "no-referrer";
  if (path === photoPath) {
    element.src = photoUrl.href;
    return true;
  }
  const match = generatedImagePattern.exec(path);
  if (!match || match[0] !== path) return false;

  const id = match[1];
  if (!images.has(id)) images.set(id, []);
  images.get(id).push(element);
  element.dataset.cmsImagePlaceholder = "";
  element.addEventListener("load", () => delete element.dataset.cmsImagePlaceholder);
  element.addEventListener("error", () => {
    const job = imageJobs.get(id);
    if (job?.state === "ready" && shownImages.get(id)?.includes(element)) {
      finishImageJob(id, job, "failed");
      updateImageNodes(id);
      updateImageStatus();
    }
  });
  return true;
}

function updateImageNodes(id) {
  const ready = imageJobs.get(id).state === "ready";
  for (const element of shownImages.get(id) ?? []) {
    if (ready) {
      if (!element.hasAttribute("src")) element.src = imageUrl(id);
    } else {
      element.dataset.cmsImagePlaceholder = "";
      element.removeAttribute("src");
    }
  }
}

function updateImageStatus() {
  const states = Array.from(shownImages.keys(), (id) => imageJobs.get(id).state);
  const failed = states.includes("failed");
  const expired = states.includes("expired");
  const refused = states.includes("refused");
  const pending = states.includes("loading") || states.includes("waiting");
  const message = [
    failed ? "画像を表示できませんでした。" : "",
    expired ? "画像の保存期限が切れました。" : "",
    refused ? "この内容の画像は作れませんでした。別の題材や表現を指示してください。" : "",
    pending ? "画像を準備しています…" : "",
  ].join("");
  if (imageStatus.textContent !== message) imageStatus.textContent = message;
  retryImages.hidden = !failed;
}

function finishImageJob(id, job, state) {
  setImagePendingUntil(id, job, 0);
  job.state = state;
}

function imageErrorState(status) {
  if (status === 422) return "refused";
  return [404, 410].includes(status) ? "expired" : "failed";
}

function waitForImage(job, delay) {
  job.retryAt = Date.now() + delay;
  job.state = "waiting";
}

function imageRetryDelay(response) {
  const seconds = Number(response.headers.get("Retry-After")) || 2;
  return Math.max(1, Math.min(maxImageRetrySeconds, seconds)) * 1000;
}

async function fetchImageStatus(url, method) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), method === "HEAD" ? 10000 : imageRequestTimeout);
  try {
    const options = { method, cache: "no-store", redirect: "error", signal: controller.signal };
    if (method === "POST") {
      options.headers = { "Content-Type": "application/json", Accept: "application/json" };
      options.body = "{}";
    }
    const response = await fetch(url, options);
    const data = method === "POST" && [200, 202].includes(response.status) ? await response.json().catch(() => null) : null;
    return { response, data };
  } finally {
    window.clearTimeout(timeout);
  }
}

async function loadPreviewImage(id, job) {
  const url = imageUrl(id);
  try {
    const { response: head } = await fetchImageStatus(url, "HEAD");
    if (head.status === 200) {
      finishImageJob(id, job, "ready");
      return;
    }
    if (head.status !== 202) {
      finishImageJob(id, job, imageErrorState(head.status));
      return;
    }

    const remaining = job.pendingUntil - Date.now();
    if (remaining > 0) {
      waitForImage(job, Math.min(remaining, imageRetryDelay(head)));
      return;
    }
    if (job.attempts >= 2) {
      finishImageJob(id, job, "failed");
      return;
    }
    if (!shownImages.has(id)) {
      waitForImage(job, 0);
      return;
    }

    job.attempts += 1;
    setImagePendingUntil(id, job, Date.now() + imageRequestTimeout);
    const { response, data } = await fetchImageStatus(url, "POST");
    if (response.status === 202) {
      const delay = imageRetryDelay(response);
      if (data?.status === "retrying") {
        job.attempts -= 1;
        setImagePendingUntil(id, job, Date.now() + delay);
      }
      waitForImage(job, delay);
    } else {
      const state = response.status === 200 && data?.status === "ready" ? "ready"
        : imageErrorState(response.status);
      finishImageJob(id, job, state);
    }
  } catch {
    if (job.retriedConnection) {
      finishImageJob(id, job, "failed");
    } else {
      job.retriedConnection = true;
      waitForImage(job, 1000);
    }
  }
}

function runImageQueue() {
  window.clearTimeout(imageTimer);
  const now = Date.now();
  let nextCheck = Infinity;
  for (const id of shownImages.keys()) {
    if (activeImageRequests >= maxImageRequests) break;
    const job = imageJobs.get(id);
    if (job.state !== "waiting") continue;
    if (job.retryAt > now) {
      nextCheck = Math.min(nextCheck, job.retryAt);
      continue;
    }
    job.state = "loading";
    activeImageRequests += 1;
    void loadPreviewImage(id, job).finally(() => {
      activeImageRequests -= 1;
      updateImageNodes(id);
      runImageQueue();
    });
  }
  if (activeImageRequests < maxImageRequests && nextCheck < Infinity) {
    imageTimer = window.setTimeout(runImageQueue, Math.max(0, nextCheck - Date.now()));
  }
  updateImageStatus();
}

function showImages(images) {
  shownImages = images;
  for (const id of images.keys()) {
    if (!imageJobs.has(id)) {
      imageJobs.set(id, { state: "waiting", retryAt: 0, attempts: 0, pendingUntil: readImagePendingUntil(id) });
    }
    updateImageNodes(id);
  }
  runImageQueue();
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
    if (node.nodeType === Node.ELEMENT_NODE && node.namespaceURI === svgNamespace && node.localName === "svg") {
      const drawing = copyArtwork(node);
      if (drawing) target.append(drawing);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
        !allowedTags.has(node.localName)) {
      continue;
    }
    const element = frameDocument.createElement(node.localName);
    copyAttributes(node, element);
    if (node.localName === "img" && !copyImage(node, element, context.images)) continue;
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
  if (!starter) {
    return;
  }
  if (blankPreview) blankPreview.hidden = !startingBlank;
  frame.hidden = startingBlank;
  if (startingBlank) {
    showImages(new Map());
    previewControls.hidden = true;
    editJump.hidden = true;
    preview.removeAttribute("aria-busy");
    return;
  }
  if (!frameDocument) return;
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
  const images = new Map();
  copyPreviewChildren(template.content, content, { page, site, images });
  frameDocument.title = page.title;
  frameDocument.body.dataset.page = page.slug;
  frameDocument.body.replaceChildren(content);
  showImages(images);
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
  const imageSource = canLoadPreviewImages ? `${photoUrl.href} ${imageEndpoint.href}` : "'none'";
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
  if (blankButton) {
    blankButton.disabled = !starter || isSending;
    blankButton.setAttribute("aria-pressed", String(startingBlank));
    blankButton.textContent = startingBlank ? (hasUpdated ? "編集に戻る" : "見本に戻る") : "白紙から作る";
  }
  sendButton.disabled = !starter || isSending || overLimit || !instruction.value.trim();
  sendButton.textContent = isSending ? "作業中…" : startingBlank ? "作る" : "変更する";
  instructionGuide.textContent = startingBlank ? "作りたいサイトを自由に書いてください。" : hasUpdated
    ? "表示中のページを見ながら、続けて指示を出せます。"
    : "そのまま送るか、好きな指示に書き換えられます。";
  instruction.placeholder = startingBlank ? "どんなサイトを作りますか？" : hasUpdated ? "次にどこを変えますか？" : "";
}

function setStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle("status-error", isError);
}

async function loadStarter() {
  try {
    const [data, artwork] = await Promise.all(["./starter.json", "./artwork.json"].map(async (path) => {
      const response = await fetch(path, { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error("Demo resource unavailable");
      return response.json();
    }));
    artworkTags = new Map(artwork.elements.map((name) => [name.toLowerCase(), name]));
    artworkAttrs = new Map(Object.entries(artwork.attributes).map(([name, kind]) => [
      name.toLowerCase(), { name, pattern: new RegExp("^(?:" + artwork.patterns[kind] + ")$", "u") },
    ]));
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

async function sendEdit(payload) {
  const deadline = Date.now() + 125000;
  let retriedConnection = false;
  const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), Math.min(65000, deadline - Date.now()));
    let response;
    let result;
    try {
      response = await fetch("./compose.php", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: payload,
        signal: controller.signal,
      });
      result = await response.json();
    } catch {
      if (retriedConnection) break;
      retriedConnection = true;
      setStatus("通信が途切れました。同じ指示の結果を確認しています…");
      await wait(1000);
      continue;
    } finally {
      window.clearTimeout(timeout);
    }
    if (response.status === 409 && response.headers.has("Retry-After")) {
      const seconds = Number(response.headers.get("Retry-After")) || 2;
      setStatus("同じ指示の結果を待っています…");
      await wait(Math.max(1, Math.min(5, seconds)) * 1000);
      continue;
    }
    if (!response.ok || typeof result?.error === "string") {
      throw new Error(result?.error || "変更できませんでした。もう一度送信してください。");
    }
    return result;
  }
  throw new Error("結果を受け取れませんでした。同じ指示をもう一度送れます。");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sendButton.disabled) {
    return;
  }
  const text = instruction.value.trim();
  const displayedPage = startingBlank ? home : activePage(activeSite()).slug;
  const sameAttempt = retryTarget?.instruction === text && retryTarget.blank === startingBlank;
  const selected = sameAttempt ? retryTarget.page : displayedPage;
  const requestedPage = !startingBlank && currentSite.pages.some(({ slug }) => slug === selected) ? selected : home;
  const requestId = sameAttempt && requestIdPattern.test(retryTarget.requestId)
    ? retryTarget.requestId : globalThis.crypto?.randomUUID?.();
  retryTarget = { instruction: text, page: requestedPage, blank: startingBlank, requestId };
  saveDraft();
  if (document.activeElement === instruction && compactLayout.matches) {
    instruction.blur();
  }
  isSending = true;
  updateForm();
  setStatus(startingBlank ? "サイトを作っています…" : "サイトを変更しています…");
  try {
    const payload = { instruction: text, site: startingBlank ? null : currentSite, page: requestedPage, requestId };
    const result = await sendEdit(JSON.stringify(payload));
    if (result?.source === "unchanged") {
      retryTarget = null;
      saveDraft();
      setStatus("サイトの内容は同じです。変えたいところを指示できます。");
      return;
    }
    const site = readSite(result?.site);
    if (!site || !["sample", "openai"].includes(result?.source)) {
      setStatus("変更結果を表示できませんでした。もう一度送信してください。", true);
      return;
    }
    if (JSON.stringify(site) === JSON.stringify(currentSite)) {
      retryTarget = null;
      saveDraft();
      setStatus("プレビューは同じです。変えたい箇所や見せ方を指定できます。");
      return;
    }

    previousSite = currentSite;
    currentSite = site;
    preferredPage = startingBlank || result.operation === "create" ? home : activePage(currentSite).slug;
    hasUpdated = true;
    showingOriginal = false;
    startingBlank = false;
    retryTarget = null;
    instruction.value = "";
    saveDraft();
    renderPreview();
    setStatus("変更を反映しました。");
    if (compactLayout.matches) {
      previewHeading.focus({ preventScroll: true });
      preview.scrollIntoView({ block: "start", behavior: reducedMotion.matches ? "auto" : "smooth" });
    }
  } catch (error) {
    setStatus(error.message || "変更できませんでした。同じ指示をもう一度送れます。", true);
  } finally {
    isSending = false;
    updateForm();
  }
});

instruction.addEventListener("input", () => {
  if (retryTarget?.instruction !== instruction.value.trim()) retryTarget = null;
  updateForm();
  saveDraft();
  setStatus("");
});

blankButton?.addEventListener("click", () => {
  startingBlank = !startingBlank;
  retryTarget = null;
  if (startingBlank && instruction.value === starter.instruction) instruction.value = "";
  if (!startingBlank && !hasUpdated && !instruction.value) instruction.value = starter.instruction;
  saveDraft();
  renderPreview();
  updateForm();
  setStatus("");
  instruction.focus();
});

resetButton.addEventListener("click", () => {
  currentSite = starter.original;
  previousSite = starter.original;
  preferredPage = home;
  hasUpdated = false;
  showingOriginal = false;
  startingBlank = false;
  retryTarget = null;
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

retryImages.addEventListener("click", () => {
  for (const id of shownImages.keys()) {
    const job = imageJobs.get(id);
    if (job.state === "failed") {
      job.attempts = 0;
      job.retriedConnection = false;
      waitForImage(job, 0);
    }
  }
  previewHeading.focus({ preventScroll: true });
  runImageQueue();
});

editJump.addEventListener("click", () => instruction.focus());

initializeFrame();
loadStarter();
