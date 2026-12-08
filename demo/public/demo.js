"use strict";

const maxInstructionLength = 300;
const draftKey = "agent-cms.town-board.demo.v1";
const form = document.getElementById("edit-form");
const instruction = document.getElementById("instruction");
const instructionGuide = document.getElementById("instruction-guide");
const sendButton = document.getElementById("send");
const resetButton = document.getElementById("reset");
const characterCount = document.getElementById("character-count");
const statusMessage = document.getElementById("status");
const comparison = document.getElementById("comparison");
const beforeButton = document.getElementById("show-before");
const afterButton = document.getElementById("show-after");
const board = document.getElementById("board");
const boardName = document.getElementById("board-name");
const boardTitle = document.getElementById("board-title");
const boardIntro = document.getElementById("board-intro");
const notices = document.getElementById("notices");

let sample;
let currentSite;
let hasUpdated = false;
let showingOriginal = false;
let isSending = false;

function unicodeLength(value) {
  return Array.from(value).length;
}

function isText(value, minimum, maximum) {
  if (typeof value !== "string") {
    return false;
  }
  const length = unicodeLength(value);
  return length >= minimum && length <= maximum;
}

function readSite(site) {
  if (!site || !isText(site.name, 1, 60) || !isText(site.title, 1, 120) || !isText(site.intro, 0, 300)) {
    return null;
  }
  if (typeof site.accent !== "string" || !/^#[0-9a-f]{6}$/i.test(site.accent)) {
    return null;
  }
  if (site.layout !== "list" && site.layout !== "cards") {
    return null;
  }
  if (!Array.isArray(site.notices) || site.notices.length < 1 || site.notices.length > 6) {
    return null;
  }
  const validNotices = site.notices.every((notice) =>
    notice && isText(notice.heading, 1, 80) && isText(notice.body, 1, 220) && typeof notice.highlighted === "boolean"
  );
  if (!validNotices) {
    return null;
  }
  return {
    name: site.name,
    title: site.title,
    intro: site.intro,
    accent: site.accent.toLowerCase(),
    layout: site.layout,
    notices: site.notices.map(({ heading, body, highlighted }) => ({ heading, body, highlighted })),
  };
}

function readDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey));
    if (!draft || typeof draft.hasUpdated !== "boolean" || typeof draft.instruction !== "string") {
      return null;
    }
    const site = readSite(draft.site);
    return site ? { site, hasUpdated: draft.hasUpdated, instruction: draft.instruction } : null;
  } catch {
    return null;
  }
}

function saveDraft() {
  try {
    sessionStorage.setItem(draftKey, JSON.stringify({ site: currentSite, hasUpdated, instruction: instruction.value }));
  } catch {
    // Editing remains available if the browser prevents session storage.
  }
}

function textColor(accent) {
  const channels = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(accent.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  return luminance > 0.179 ? "#000000" : "#ffffff";
}

function renderBoard() {
  const site = showingOriginal ? sample.original : currentSite;
  boardName.textContent = site.name;
  boardTitle.textContent = site.title;
  boardIntro.textContent = site.intro;
  board.style.setProperty("--board-accent", site.accent);
  board.style.setProperty("--board-on-accent", textColor(site.accent));
  notices.dataset.layout = site.layout;
  notices.replaceChildren(...site.notices.map((notice) => {
    const item = document.createElement("li");
    item.className = "notice";
    if (notice.highlighted) {
      item.classList.add("is-highlighted");
      const label = document.createElement("span");
      label.className = "notice-label";
      label.textContent = "重要";
      item.append(label);
    }
    const heading = document.createElement("h4");
    heading.textContent = notice.heading;
    const body = document.createElement("p");
    body.textContent = notice.body;
    item.append(heading, body);
    return item;
  }));
  comparison.hidden = !hasUpdated;
  beforeButton.setAttribute("aria-pressed", String(showingOriginal));
  afterButton.setAttribute("aria-pressed", String(!showingOriginal));
  board.removeAttribute("aria-busy");
}

function updateForm() {
  const length = unicodeLength(instruction.value);
  const overLimit = length > maxInstructionLength;
  characterCount.textContent = `${length} / ${maxInstructionLength}文字`;
  characterCount.classList.toggle("is-over-limit", overLimit);
  instruction.setAttribute("aria-invalid", String(overLimit));
  instruction.disabled = !sample;
  instruction.readOnly = isSending;
  resetButton.disabled = !sample || isSending;
  sendButton.disabled = !sample || isSending || overLimit || !instruction.value.trim();
  sendButton.textContent = isSending ? "送信中…" : "送信";
  instructionGuide.textContent = hasUpdated
    ? "更新した掲示板に、続けて指示を出せます。"
    : "入力済みの指示をそのまま送信できます。";
  instruction.placeholder = hasUpdated ? "次にどこを変えますか？" : "";
}

function setStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle("status-error", isError);
}

async function loadSample() {
  try {
    const response = await fetch("./sample.json");
    if (!response.ok) {
      throw new Error("Sample request failed");
    }
    const data = await response.json();
    const original = readSite(data.original);
    if (!original || !isText(data.instruction, 1, maxInstructionLength)) {
      throw new Error("Invalid sample");
    }
    sample = { instruction: data.instruction, original };
    const draft = readDraft();
    currentSite = draft?.site ?? sample.original;
    hasUpdated = draft?.hasUpdated ?? false;
    instruction.value = draft?.instruction ?? sample.instruction;
    renderBoard();
    updateForm();
  } catch {
    board.removeAttribute("aria-busy");
    setStatus("掲示板を読み込めませんでした。ページを再読み込みしてください。", true);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sendButton.disabled) {
    return;
  }
  isSending = true;
  updateForm();
  setStatus("掲示板を更新しています…");

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 45000);
  let updated = false;
  try {
    const response = await fetch("./edit.php", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ instruction: instruction.value.trim(), site: currentSite }),
      signal: controller.signal,
    });
    const result = await response.json();
    if (!response.ok || typeof result?.error === "string") {
      if (typeof result?.error === "string" && result.error.trim()) {
        setStatus(result.error, true);
      } else {
        setStatus("更新できませんでした。もう一度送信してください。", true);
      }
      return;
    }
    const site = readSite(result?.site);
    if (!site || (result.source !== "sample" && result.source !== "openai")) {
      setStatus("更新結果を表示できませんでした。もう一度送信してください。", true);
      return;
    }
    if (JSON.stringify(site) === JSON.stringify(currentSite)) {
      setStatus("掲示板の表示は同じです。変えたい文章や色を具体的に書いてみてください。");
      return;
    }
    currentSite = site;
    hasUpdated = true;
    showingOriginal = false;
    instruction.value = "";
    saveDraft();
    renderBoard();
    setStatus("変更を反映しました。");
    updated = true;
  } catch {
    setStatus("更新できませんでした。通信を確認して、もう一度送信してください。", true);
  } finally {
    window.clearTimeout(timeout);
    isSending = false;
    updateForm();
    if (updated) {
      instruction.focus({ preventScroll: true });
    }
  }
});

instruction.addEventListener("input", () => {
  updateForm();
  saveDraft();
  setStatus("");
});

resetButton.addEventListener("click", () => {
  currentSite = sample.original;
  hasUpdated = false;
  showingOriginal = false;
  instruction.value = sample.instruction;
  saveDraft();
  renderBoard();
  updateForm();
  setStatus("最初の掲示板に戻しました。");
  instruction.focus({ preventScroll: true });
});

beforeButton.addEventListener("click", () => {
  showingOriginal = true;
  renderBoard();
});

afterButton.addEventListener("click", () => {
  showingOriginal = false;
  renderBoard();
});

loadSample();
