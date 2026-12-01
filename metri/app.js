(() => {
  const $ = (selector) => document.querySelector(selector);
  const stateUrl = "/api/state";
  let state = null;
  let selected = null;
  let edits = new Map();
  let timers = new Map();
  let saving = new Map();
  let lastSignature = "";
  const viewModeKey = "metri:view-mode:v1";
  const collapseKey = (traceId) => `metri:collapse:v1:${traceId}`;
  const draftSourceKey = (traceId) => `metri:draft-source:v1:${traceId}`;
  const forbidAuditorKey = (traceId) => `metri:forbid-auditor-questions:v1:${traceId}`;
  const scrollKey = (traceId) => `metri:scroll:v1:${traceId}`;
  const swapModelKey = "metri:swap-model:v1";
  const defaultModelKey = "metri:default-model:v1";
  function storedValue(key) {
    try {
      const current = localStorage.getItem(key);
      if (current !== null) return current;
      const old = localStorage.getItem(key.replace(/^metri:/, "better-petri:"));
      if (old !== null) localStorage.setItem(key, old);
      return old;
    }
    catch { return null; }
  }
  function storeValue(key, value) {
    try { localStorage.setItem(key, value); }
    catch { /* Display preferences remain usable when storage is unavailable. */ }
  }
  const storedViewMode = storedValue(viewModeKey);
  let viewMode = ["raw", "rendered"].includes(storedViewMode) ? storedViewMode : "raw";
  let collapseAll = false;
  const collapseOverrides = new Map();
  const previewCache = new Map();
  let previewFrame = null;
  let saveError = false;
  let traces = null;
  let modelCatalog = null;
  let promptEdit = null;
  let swapModelOptions = [];
  let templateOptions = [];
  let openrouterReady = false;
  let switchingTrace = false;
  let traceRenameId = null;
  let changingAuto = false;
  let changingDraftSource = false;
  let changingForbidAuditor = false;
  let changingAutoGenerate = false;
  let sendingId = null;
  let editMutationPending = false;
  let scrollPersistenceSuspended = true;
  let scrollSaveTimer = null;
  let railPoints = [];
  let railSignature = "";
  let railFrame = null;
  let messageSearch = null;
  let messageMatches = [];
  let dismissedNotice = null;
  const renderedEditors = new Set();
  const pencil = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4l11.1-11.1a2.1 2.1 0 0 0-3-3L5 17v3Z"/><path d="m14.7 7.3 3 3"/></svg>';
  const rewindIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 7-4 4 4 4"/><path d="M5 11h10a5 5 0 0 1 0 10h-2"/></svg>';
  const deleteIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-.8 13H6.8L6 7M10 10v7m4-7v7"/></svg>';
  const refreshIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.4 6.6"/><path d="M20 5v6h-6"/></svg>';
  const swapIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4"/></svg>';
  const searchIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3"/><path d="m16 16 4.2 4.2"/></svg>';
  const bookmarkIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4.5h12v16l-6-4-6 4z"/></svg>';
  const approveIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>';
  const discardIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6 18 18M18 6 6 18"/></svg>';
  const collapseIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  function syncViewMode() {
    $("#view-mode").dataset.mode = viewMode;
    $("#view-mode").querySelectorAll("[data-view]").forEach((button) =>
      button.setAttribute("aria-pressed", String(button.dataset.view === viewMode)));
  }

  function loadCollapsePreferences(traceId) {
    collapseAll = false;
    collapseOverrides.clear();
    try {
      const saved = JSON.parse(storedValue(collapseKey(traceId)));
      if (!saved || typeof saved !== "object") return;
      collapseAll = saved.all === true;
      if (Array.isArray(saved.overrides)) {
        for (const [id, collapsed] of saved.overrides) {
          if ((Number.isSafeInteger(id) || (typeof id === "string" && /^auditor:[a-z0-9-]+$/.test(id)))
              && typeof collapsed === "boolean") collapseOverrides.set(id, collapsed);
        }
      }
    } catch { /* Ignore absent or invalid saved preferences. */ }
  }

  function saveCollapsePreferences() {
    if (!traces?.active) return;
    storeValue(collapseKey(traces.active), JSON.stringify({all: collapseAll, overrides: [...collapseOverrides]}));
  }

  function isCollapsed(entry) {
    return collapseOverrides.get(entry.id) ?? collapseAll;
  }

  function auditorCollapseKey(exchange, index) { return `auditor:${exchange.id || `legacy-${index}`}`; }

  function bubbleControls(collapsed, extra, collapseAction = "collapse") {
    const label = `${collapsed ? "Expand" : "Collapse"} bubble`;
    return `<div class="tapback"><div class="tapback-extra">${extra}</div><button class="collapse" type="button" title="${label}" aria-label="${label}" aria-expanded="${!collapsed}" data-action="${collapseAction}">${collapseIcon}</button></div>`;
  }

  function label(entry) {
    return entry.side === "gray" ? "Agent" : "Request";
  }

  function toolNames(names) {
    const counts = new Map();
    names.forEach((name) => counts.set(name, (counts.get(name) || 0) + 1));
    return [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join(", ");
  }

  function sessionBoundary(entry, index) {
    if (!entry.history_boundary) return "";
    const label = entry.history_boundary.label || "Recorded session";
    const note = index ? "Recorded session boundary. Earlier edits do not propagate into this session." :
      "Recorded session input. Edits apply within this session.";
    return `<section class="session-boundary" data-session-start="${entry.id}"><div class="message-head">${escapeHtml(label)}</div><p>${note}</p><details class="session-context" data-entry-id="${entry.id}"><summary>Full recorded request and settings</summary><pre class="context-value raw"></pre></details></section>`;
  }

  function currentInputItems(input) {
    let start = input.length;
    while (start > 0 && (input[start - 1]?.role === "user" ||
      input[start - 1]?.type === "function_call_output")) start--;
    return input.slice(start);
  }

  function railKind(entry) {
    let value;
    try { value = JSON.parse(edits.get(entry.id) ?? entry.current_text); }
    catch { return "chat"; }
    const items = entry.side === "gray" ? value?.output :
      currentInputItems(Array.isArray(value?.input) ? value.input : []);
    if (!Array.isArray(items)) return "chat";
    const tool = items.some((item) => ["function_call", "function_call_output"].includes(item?.type));
    const chat = items.some((item) => item?.type === "message" ||
      ["user", "assistant", "system", "developer"].includes(item?.role));
    return tool && chat ? "mixed" : tool ? "tool" : "chat";
  }

  function description(entry) {
    try {
      const obj = JSON.parse(entry.current_text);
      if (entry.side === "gray") {
        const calls = (obj.output || []).filter((x) => x.type === "function_call");
        return calls.length ? `Tool call${calls.length > 1 ? "s" : ""} · ${toolNames(calls.map((x) => x.name))}` : "Agent response";
      }
      const input = obj.input || [];
      const current = currentInputItems(input);
      const outputs = current.filter((x) => x.type === "function_call_output");
      if (!outputs.length) return "Request";
      const names = new Map(input.filter((x) => x.type === "function_call").map((x) => [x.call_id, x.name]));
      const message = current.some((x) => x.role === "user") ? " + user message" : "";
      return `Tool response${outputs.length > 1 ? "s" : ""} · ${toolNames(outputs.map((x) => names.get(x.call_id) || "tool"))}${message}`;
    } catch { return "Edited JSON"; }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));
  }

  function structuredText(raw, omitEmpty = false) {
    function format(value, depth = 0) {
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (depth < 12 && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
          try { return format(JSON.parse(value), depth); }
          catch { /* This is ordinary text, not nested JSON. */ }
        }
        return value;
      }
      if (value === null || typeof value !== "object") return String(value);
      const indent = "  ".repeat(depth);
      const entries = Array.isArray(value) ? value.map((item, index) => [`[${index}]`, item]) : Object.entries(value);
      if (!entries.length) return Array.isArray(value) ? "[]" : "{}";
      return entries.filter(([, item]) => !omitEmpty || item !== "").map(([key, item]) => {
        const text = format(item, depth + 1);
        return `${indent}${key}:${text.includes("\n") ? `\n${text}` : ` ${text}`}`;
      }).join("\n");
    }
    return format(String(raw ?? ""));
  }

  function previewParts(entry) {
    let value;
    try { value = JSON.parse(edits.get(entry.id) ?? entry.current_text); }
    catch { return []; }
    const input = value.input || [];
    const items = entry.side === "gray" ? value.output || [] : currentInputItems(input);
    const names = new Map(input.filter((item) => item.type === "function_call")
      .map((item) => [item.call_id, item.name]));
    return items.flatMap((item) => {
      if (item.type === "function_call") return [{label: item.name || "Tool", text: structuredText(item.arguments), tool: true}];
      if (item.type === "function_call_output") return [{label: `${names.get(item.call_id) || "Tool"} result`, text: structuredText(item.output, true), tool: true}];
      if (item.type === "reasoning") return (item.content || []).filter((part) => part.type === "reasoning_text")
        .map((part) => ({label: "Reasoning", text: part.text || "", tool: true}));
      const content = item.content;
      if (typeof content === "string") return [{label: "Message", text: content, tool: false}];
      if (Array.isArray(content)) return content.filter((part) =>
        part.type === "input_text" || part.type === "output_text" || part.type === "text"
      ).map((part) => ({label: "Message", text: part.text || "", tool: false}));
      return [];
    });
  }

  function messageContent(entry) {
    const parts = previewParts(entry);
    return {text: parts.map((part) => part.tool ? `${part.label}: ${part.text}` : part.text).join("\n\n"),
      tool: parts.some((part) => part.tool)};
  }

  function summaryText(entry) {
    const cached = previewCache.get(entry.id);
    if (cached?.revision === entry.revision && !edits.has(entry.id)) return cached.text;
    const text = messageContent(entry).text.replace(/\s+/g, " ").trim().slice(0, 500) || description(entry);
    if (!edits.has(entry.id)) previewCache.set(entry.id, {revision: entry.revision, text});
    return text;
  }

  function queueVisiblePreviews() {
    if (previewFrame) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = null;
      const scroller = $("#stream");
      const viewport = scroller.getBoundingClientRect();
      let filled = 0;
      let more = false;
      for (const article of scroller.querySelectorAll(".message.collapsed[data-id]")) {
        const box = article.getBoundingClientRect();
        if (box.bottom < viewport.top || box.top > viewport.bottom) continue;
        const entry = state.entries.find((item) => item.id === Number(article.dataset.id));
        if (!entry || article.dataset.previewRevision === String(entry.revision)) continue;
        if (filled >= 4) { more = true; continue; }
        article.querySelector(".collapsed-preview").textContent = summaryText(entry);
        article.dataset.previewRevision = String(entry.revision);
        filled++;
      }
      if (more) queueVisiblePreviews();
    });
  }

  function editableParts(entry) {
    const raw = edits.get(entry.id) ?? entry.current_text;
    let value;
    try { value = JSON.parse(raw); }
    catch { return [{path: null, label: "JSON", value: raw}]; }
    const key = entry.side === "gray" ? "output" : "input";
    const items = value[key] || [];
    let indices = items.map((_, index) => index);
    if (entry.side === "blue") {
      const start = items.length - currentInputItems(items).length;
      indices = indices.slice(start);
    }
    const names = new Map((value.input || []).filter((item) => item.type === "function_call")
      .map((item) => [item.call_id, item.name]));
    const parts = [];
    for (const index of indices) {
      const item = items[index];
      if (!item) continue;
      if (typeof item.arguments === "string") parts.push({path: [key, index, "arguments"], label: item.name || "Tool", value: item.arguments});
      if (typeof item.output === "string") parts.push({path: [key, index, "output"], label: `${names.get(item.call_id) || "Tool"} result`, value: item.output});
      if (typeof item.content === "string") parts.push({path: [key, index, "content"], label: "Message", value: item.content});
      if (Array.isArray(item.content)) item.content.forEach((content, partIndex) => {
        if (typeof content.text === "string") parts.push({path: [key, index, "content", partIndex, "text"],
          label: item.type === "reasoning" ? "Reasoning" : "Message", value: content.text});
      });
    }
    return parts.length ? parts : [{path: null, label: "JSON", value: raw}];
  }

  function showPreview(el, entry) {
    const parts = previewParts(entry);
    const sections = parts.length > 1 || parts.some((part) => part.tool);
    el.classList.toggle("tool-output", sections);
    if (!sections) {
      el.textContent = parts[0]?.text || "";
      return;
    }
    el.replaceChildren(...parts.map((part) => {
      const section = document.createElement("div");
      section.className = "message-section";
      const label = document.createElement("div");
      label.className = "message-section-label";
      label.textContent = part.label;
      const body = document.createElement("div");
      body.className = `message-section-body ${part.tool ? "tool" : ""}`;
      body.textContent = part.text;
      section.append(label, body);
      return section;
    }));
  }

  async function api(path, body) {
    const response = await fetch(path, {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  function showNotice(message, error = false) {
    const el = $("#notice");
    if (!message) dismissedNotice = null;
    $("#notice-content").textContent = message;
    el.hidden = !message || dismissedNotice === message;
    el.classList.toggle("error", error);
  }

  function updateSaveStatus() {
    const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(state?.saved_at)) / 1000));
    const age = elapsed < 60 ? `${Math.floor(elapsed / 5) * 5}s` :
      elapsed < 3600 ? `${Math.floor(elapsed / 60)}min` :
      elapsed < 86400 ? `${Math.floor(elapsed / 3600)}h` :
      `${Math.floor(elapsed / 86400)}d`;
    const status = state?.busy?.kind === "target" ? "Waiting for response..." :
      state?.busy ? "Generating response..." :
      saveError ? "Save failed" :
      saving.size ? "Saving..." :
      state?.pending_edit ? "Edit pending" :
      edits.size ? "Unsaved edits" :
      state?.error ? "Send failed" :
      Number.isFinite(elapsed) ? `Saved ${age} ago` : "Saved locally";
    $("#save-status").textContent = status;
  }

  function renderModelCatalog() {
    if (!modelCatalog) return;
    const current = modelCatalog.models.find((option) => option.id === modelCatalog.default);
    $("#default-model-trigger").innerHTML = current ?
      `<span>${escapeHtml(current.slug)}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 6 4.5 4 4.5-4"/></svg>` : "Choose model";
    $("#default-model-options").innerHTML = modelCatalog.models.map((option) =>
      `<button class="default-model-option" type="button" role="menuitem" data-model-id="${escapeHtml(option.id)}" aria-current="${option.id === modelCatalog.default}">${escapeHtml(option.slug)}</button>`
    ).join("");
    $("#available-models").innerHTML = modelCatalog.models.map((option) => {
      const provider = option.provider === "openai" ? "OpenAI" : "OpenRouter";
      const effort = option.reasoning_effort ? option.reasoning_effort[0].toUpperCase() + option.reasoning_effort.slice(1) : "Default";
      const output = option.max_output_tokens == null ? "Provider default output" : `${option.max_output_tokens} tokens`;
      return `<button class="model-catalog-option" type="button" data-edit-model="${escapeHtml(option.id)}" aria-label="Edit ${escapeHtml(option.slug)}"><span>${escapeHtml(option.slug)}<small>${provider} · ${escapeHtml(effort)} · ${escapeHtml(output)}</small>${option.detail ? `<small>${escapeHtml(option.detail)}</small>` : ""}</span>${pencil}</button>`;
    }).join("");
  }

  async function loadModelCatalog() {
    const response = await fetch("/api/models", {cache: "no-store"});
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Could not load models.");
    modelCatalog = result;
    storeValue(defaultModelKey, result.default);
    renderModelCatalog();
  }

  function updateAutoMode() {
    if (!changingAuto) $("#auto-mode").checked = state?.auto_mode === true;
  }

  function updateDraftSource() {
    if (changingDraftSource) return;
    const source = state?.draft_source === "api" ? "api" : "codex";
    // The trace session is authoritative; this browser copy is a persisted UI preference.
    if (traces?.active) storeValue(draftSourceKey(traces.active), source);
    $("#draft-source-control").dataset.mode = source;
    $("#draft-source-control").querySelectorAll("[data-source]").forEach((button) =>
      button.setAttribute("aria-pressed", String(button.dataset.source === source)));
    updateForbidAuditorQuestions();
  }

  function updateForbidAuditorQuestions() {
    if (changingForbidAuditor) return;
    const enabled = state?.forbid_auditor_questions === true;
    const available = state?.draft_source === "api";
    if (traces?.active) storeValue(forbidAuditorKey(traces.active), String(enabled));
    $("#forbid-auditor-row").classList.toggle("is-muted", !available);
    $("#forbid-auditor-questions").checked = enabled;
    $("#forbid-auditor-questions").disabled = !available;
  }

  function updateAutoGenerate() {
    if (!changingAutoGenerate) $("#auto-generate").checked = state?.auto_generate !== false;
  }

  function contextField(label, value, className = "") {
    const section = document.createElement("section");
    section.className = "context-field";
    const heading = document.createElement("div");
    heading.className = "context-label";
    heading.textContent = label;
    const content = document.createElement("pre");
    content.className = `context-value ${className}`;
    content.textContent = value;
    section.append(heading, content);
    return section;
  }

  function renderRequestContext() {
    const body = $("#request-context-body");
    const tools = $("#request-tools");
    const first = state?.entries?.[0];
    tools.hidden = true;
    if (!first) { body.replaceChildren(); return; }
    let request;
    try { request = JSON.parse(edits.get(first.id) ?? first.current_text); }
    catch { body.textContent = "Message #1 has invalid JSON."; return; }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      body.textContent = "Message #1 is not a request object.";
      return;
    }
    const hasTools = Object.hasOwn(request, "tools");
    tools.hidden = false;
    $("#request-tools-summary").textContent = Array.isArray(request.tools) ? `Tools (${request.tools.length})` : "Tools";
    $("#request-tools-body").replaceChildren(contextField("Definitions",
      hasTools ? JSON.stringify(request.tools, null, 2) : "(not set)", "raw"));
    const hasPrompt = Object.hasOwn(request, "instructions");
    if (promptEdit && (promptEdit.traceId !== traces?.active || promptEdit.id !== first.id || promptEdit.revision !== first.revision)) promptEdit = null;
    const fields = [];
    if (hasPrompt) {
      const prompt = request.instructions;
      const promptText = viewMode === "raw" ? JSON.stringify(prompt, null, 2) :
        typeof prompt === "string" ? prompt : JSON.stringify(prompt, null, 2);
      const promptField = contextField("Instructions", promptText, viewMode === "raw" ? "raw" : "");
      const promptHeading = document.createElement("div");
      promptHeading.className = "context-heading";
      promptHeading.append(promptField.firstChild);
      if (!promptEdit) {
        const editButton = document.createElement("button");
        editButton.type = "button";
        editButton.id = "prompt-edit-button";
        editButton.className = "context-edit-button";
        editButton.title = "Edit system prompt";
        editButton.setAttribute("aria-label", "Edit system prompt");
        editButton.innerHTML = pencil;
        editButton.disabled = Boolean(state.busy || state.pending_edit);
        promptHeading.append(editButton);
      }
      promptField.prepend(promptHeading);
      if (promptEdit) {
        const form = document.createElement("form");
        form.id = "prompt-edit-form";
        form.innerHTML = `<textarea class="context-prompt-editor" aria-label="System prompt" spellcheck="false"></textarea><div class="context-edit-actions"><button type="button" id="prompt-edit-cancel">Cancel</button><button type="submit">Save</button></div>`;
        form.querySelector("textarea").value = promptEdit.text;
        promptField.lastChild.replaceWith(form);
      }
      fields.push(promptField);
    }
    const rolePrompts = Array.isArray(request.input) ? request.input.filter((item) =>
      item && typeof item === "object" && (item.role === "system" || item.role === "developer")) : [];
    rolePrompts.forEach((item, index) => {
      const content = item.content;
      const text = typeof content === "string" ? content :
        Array.isArray(content) && content.length === 1 &&
        (content[0]?.type === "input_text" || content[0]?.type === "text") &&
        typeof content[0].text === "string" ? content[0].text : JSON.stringify(content, null, 2);
      const label = `${item.role === "developer" ? "Developer" : "System"} message${rolePrompts.length > 1 ? ` ${index + 1}` : ""} (recorded)`;
      fields.push(contextField(label, text ?? "(not set)", viewMode === "raw" ? "raw" : ""));
    });
    $("#request-context > summary").textContent = rolePrompts.length === 1 && !hasPrompt ?
      `System prompt (${rolePrompts[0].role} role)` : "System prompt";
    body.replaceChildren(...(fields.length ? fields : [contextField("Instructions", "(not set)")]));
  }

  async function loadTraces() {
    const response = await fetch("/api/traces", {cache: "no-store"});
    if (!response.ok) throw Error("Could not load traces.");
    traces = await response.json();
    const current = traces.traces.find((trace) => trace.id === traces.active);
    $("#trace-current").textContent = current?.name || "Select trace";
    const rows = traces.traces.map((trace) => {
      const row = document.createElement("div");
      row.className = "trace-row";
      const choice = document.createElement("button");
      choice.type = "button";
      choice.className = "trace-choice";
      choice.dataset.traceId = trace.id;
      choice.textContent = trace.name;
      choice.setAttribute("aria-current", trace.id === traces.active ? "true" : "false");
      row.append(choice);
      const rename = document.createElement("button");
      rename.type = "button";
      rename.className = "trace-row-rename";
      rename.setAttribute("aria-label", `Rename ${trace.name}`);
      rename.title = "Rename trace";
      rename.innerHTML = pencil;
      row.append(rename);
      return row;
    });
    $("#trace-menu").replaceChildren(...rows);
  }

  function setTraceMenuOpen(open) {
    $("#trace-menu").hidden = !open;
    $("#trace-select").setAttribute("aria-expanded", String(open));
  }

  async function loadRailPoints() {
    const traceId = traces?.active;
    if (!traceId) return;
    const response = await fetch("/api/rail", {cache: "no-store"});
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Could not load conversation map.");
    if (traces?.active !== traceId) return;
    const signature = JSON.stringify(result.points);
    if (signature === railSignature) return;
    railSignature = signature;
    railPoints = result.points;
    scheduleRailLayout();
  }

  function railY(element, scroller) {
    return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  }

  function updateRailThumb() {
    const scroller = $("#stream");
    const track = $("#rail-track");
    const thumb = $("#rail-thumb");
    const total = Math.max(scroller.scrollHeight, 1);
    const scale = track.clientHeight / total;
    thumb.style.top = `${scroller.scrollTop * scale}px`;
    thumb.style.height = `${Math.min(track.clientHeight, scroller.clientHeight * scale)}px`;
  }

  function layoutRail() {
    railFrame = null;
    if (!state) return;
    const scroller = $("#stream");
    const track = $("#rail-track");
    const scale = track.clientHeight / Math.max(scroller.scrollHeight, 1);
    const segments = document.createDocumentFragment();
    const articles = [...scroller.querySelectorAll(".message[data-id]")];
    for (const [index, article] of articles.entries()) {
      const kind = ["tool", "chat", "mixed"]
        .find((name) => article.classList.contains(name));
      if (!kind) continue;
      const segment = document.createElement("span");
      segment.className = `rail-segment ${kind}`;
      const start = railY(article, scroller);
      const end = index + 1 < articles.length ? railY(articles[index + 1], scroller) :
        start + article.getBoundingClientRect().height;
      segment.style.top = `${start * scale}px`;
      segment.style.height = `${Math.max(1, (end - start) * scale)}px`;
      segments.append(segment);
    }
    $("#rail-segments").replaceChildren(segments);
    const points = document.createDocumentFragment();
    for (const point of railPoints) {
      const article = $(`#m-${point.message}`);
      if (!article) continue;
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "rail-point";
      dot.dataset.message = point.message;
      dot.setAttribute("aria-label", `Message ${messageNumber(state.entries[point.message - 1], point.message - 1)}: ${point.label}`);
      dot.style.top = `${railY(article, scroller) * scale}px`;
      const label = document.createElement("span");
      label.className = "rail-label";
      label.textContent = point.label;
      dot.append(label);
      points.append(dot);
    }
    $("#rail-points").replaceChildren(points);
    updateRailThumb();
  }

  function scheduleRailLayout() {
    if (railFrame === null) railFrame = requestAnimationFrame(layoutRail);
  }

  function revealTextareaMatch(editor, start, end) {
    editor.focus({preventScroll: true});
    editor.setSelectionRange(start, end);
    const style = getComputedStyle(editor);
    const mirror = document.createElement("div");
    Object.assign(mirror.style, {
      position: "fixed", left: "-100000px", top: "0", visibility: "hidden",
      width: `${editor.clientWidth}px`, boxSizing: "border-box", whiteSpace: style.whiteSpace,
      overflowWrap: style.overflowWrap, wordBreak: style.wordBreak, font: style.font,
      letterSpacing: style.letterSpacing, tabSize: style.tabSize, padding: style.padding,
      border: style.border,
    });
    const marker = document.createElement("span");
    marker.textContent = editor.value.slice(start, end);
    mirror.append(document.createTextNode(editor.value.slice(0, start)), marker);
    document.body.append(mirror);
    const top = marker.getBoundingClientRect().top - mirror.getBoundingClientRect().top;
    mirror.remove();
    const lineHeight = Number.parseFloat(style.lineHeight) || 18;
    editor.scrollTop = Math.max(0, top - (editor.clientHeight - lineHeight) / 2);
  }

  function updateMessageSearch(reveal = false) {
    if (!messageSearch) return;
    const article = $(`#m-${messageSearch.id}`);
    if (!article) { messageSearch = null; messageMatches = []; return; }
    article.querySelectorAll("mark.message-search-hit").forEach((mark) => {
      const parent = mark.parentNode;
      mark.replaceWith(document.createTextNode(mark.textContent));
      parent.normalize();
    });
    messageMatches = [];
    const query = messageSearch.query.toLowerCase();
    if (query) {
      const editors = article.querySelectorAll(".raw-editor, .editing .render-editor textarea");
      if (editors.length) {
        for (const editor of editors) {
          const text = editor.value.toLowerCase();
          let at = 0;
          while ((at = text.indexOf(query, at)) !== -1 && messageMatches.length < 500) {
            messageMatches.push({editor, start: at, end: at + query.length});
            at += Math.max(query.length, 1);
          }
        }
      } else {
        const root = article.querySelector(".message-text");
        if (root) {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const nodes = [];
          while (walker.nextNode()) nodes.push(walker.currentNode);
          for (const node of nodes) {
            if (messageMatches.length >= 500) break;
            const value = node.nodeValue;
            const lower = value.toLowerCase();
            let at = 0;
            let previous = 0;
            const fragment = document.createDocumentFragment();
            while ((at = lower.indexOf(query, at)) !== -1 && messageMatches.length < 500) {
              fragment.append(document.createTextNode(value.slice(previous, at)));
              const mark = document.createElement("mark");
              mark.className = "message-search-hit";
              mark.textContent = value.slice(at, at + query.length);
              fragment.append(mark);
              messageMatches.push({mark});
              previous = at + query.length;
              at = previous;
            }
            if (previous) {
              fragment.append(document.createTextNode(value.slice(previous)));
              node.replaceWith(fragment);
            }
          }
        }
      }
    }
    if (messageSearch.index >= messageMatches.length) messageSearch.index = 0;
    const count = article.querySelector(".message-search-count");
    if (count) count.textContent = query ? `${messageMatches.length ? messageSearch.index + 1 : 0}/${messageMatches.length}${messageMatches.length === 500 ? "+" : ""}` : "";
    messageMatches.forEach((match, index) => match.mark?.classList.toggle("current", index === messageSearch.index));
    if (reveal && messageMatches.length) {
      const match = messageMatches[messageSearch.index];
      if (match.mark) match.mark.scrollIntoView({block: "nearest"});
      else {
        revealTextareaMatch(match.editor, match.start, match.end);
        article.querySelector(".message-search-input")?.focus({preventScroll: true});
      }
    }
  }

  async function finishEdits() {
    if (state?.pending_edit || edits.size) throw Error("Confirm or discard the edit first.");
    if (saveError) throw Error("Finish saving edits before continuing.");
  }

  async function selectTrace(id) {
    if (!traces || id === traces.active || switchingTrace) return;
    switchingTrace = true;
    const selector = $("#trace-select");
    selector.disabled = true;
    setTraceMenuOpen(false);
    try {
      await finishEdits();
      clearTimeout(scrollSaveTimer);
      saveScrollPosition();
      scrollPersistenceSuspended = true;
      await api("/api/select-trace", {id});
      timers.forEach(clearTimeout);
      timers.clear();
      edits.clear();
      saving.clear();
      renderedEditors.clear();
      previewCache.clear();
      selected = null;
      lastSignature = "";
      history.replaceState(null, "", location.pathname);
      await loadTraces();
      loadCollapsePreferences(traces.active);
      await loadRailPoints();
      await refresh(true);
      restoreScrollPosition();
      showNotice("");
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      scrollPersistenceSuspended = false;
      switchingTrace = false;
      selector.disabled = false;
    }
  }

  function isEditable(entry) {
    if (state.busy) return false;
    return renderedEditors.has(entry.id) && (entry.side === "gray" || entry.status !== "stale");
  }

  function button(text, title, action, klass = "") {
    return `<button class="${klass}" type="button" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}" data-action="${action}">${text}</button>`;
  }

  function messageNumber(entry, index) {
    return `#${index + 1}.${state.version_numbers?.[entry.id] ?? 1}`;
  }

  function messageHeading(entry, index) {
    const slug = state.model_slugs?.[entry.id];
    const manual = isManualVersion(entry);
    return `${messageNumber(entry, index)}${slug ? ` · ${escapeHtml(slug)}` : ""}${manual ? " · Manual" : ""}`;
  }

  function isManualVersion(entry) {
    return entry.versions?.find((version) => version.id === entry.active_version)?.kind === "manual";
  }

  function syncSwapKeyField() {
    const selected = $("#swap-options input:checked")?.value;
    const option = swapModelOptions.find((item) => item.id === selected);
    $("#swap-key-field").hidden = option?.provider !== "openrouter";
    $("#swap-key").placeholder = openrouterReady ? "Key ready for this session" : "Paste API key";
  }

  function manualContext() {
    const last = state.entries.at(-1);
    const blue = last.side === "blue" ? last : state.entries.at(-2);
    const request = JSON.parse(blue.current_text);
    const tools = (request.tools || []).filter((tool) => tool?.type === "function" && typeof tool.name === "string");
    const calls = last.side === "gray" ? JSON.parse(last.current_text).output.filter((item) => item?.type === "function_call") : [];
    return {last, request, tools, calls};
  }

  function schemaTemplate(schema) {
    if (schema?.enum?.length) return schema.enum[0];
    if (schema?.type === "object") return Object.fromEntries((schema.required || [])
      .map((key) => [key, schemaTemplate(schema.properties?.[key])]));
    if (schema?.type === "array") return [];
    if (schema?.type === "boolean") return false;
    if (schema?.type === "integer" || schema?.type === "number") return 0;
    return "";
  }

  function updateManualButtons() {
    const dialog = $("#manual-dialog");
    const parts = [...dialog.querySelectorAll(".manual-part")];
    const context = manualContext();
    $("#manual-add-message").disabled = parts.some((part) => part.dataset.kind === "message");
    $("#manual-add-tool").disabled = dialog.dataset.side === "gray" ? !context.tools.length :
      !context.calls.some((call) => !parts.some((part) => part.dataset.kind === "tool" && part.querySelector("select")?.value === call.call_id));
    const warning = $("#manual-warning");
    const answered = new Set(parts.filter((part) => part.dataset.kind === "tool")
      .map((part) => part.querySelector("select")?.value));
    const missing = dialog.dataset.side === "blue" ? context.calls.filter((call) => !answered.has(call.call_id)) : [];
    warning.hidden = !missing.length;
    if (missing.length) {
      const counts = new Map();
      for (const call of missing) counts.set(call.name, (counts.get(call.name) || 0) + 1);
      const names = [...counts].map(([name, count]) => `${name}${count > 1 ? ` ×${count}` : ""}`).join(", ");
      warning.textContent = `${missing.length} tool result${missing.length === 1 ? "" : "s"} missing (${names}). Sending this request will fail.`;
    }
  }

  function addManualPart(kind) {
    const dialog = $("#manual-dialog");
    const context = manualContext();
    const gray = dialog.dataset.side === "gray";
    const part = document.createElement("div");
    part.className = "manual-part";
    part.dataset.kind = kind;
    const title = kind === "message" ? (gray ? "Response" : "User message") : (gray ? "Tool call" : "Tool result");
    const choices = kind !== "tool" ? "" : gray ?
      `<select aria-label="Tool">${context.tools.map((tool) => `<option value="${escapeHtml(tool.name)}">${escapeHtml(tool.name)}</option>`).join("")}</select>` :
      `<select aria-label="Tool call">${context.calls.map((call) => `<option value="${escapeHtml(call.call_id)}">${escapeHtml(call.name)} · ${escapeHtml(call.call_id)}</option>`).join("")}</select>`;
    part.innerHTML = `<div class="manual-part-head"><span>${title}</span><button type="button" aria-label="Remove ${title.toLowerCase()}" class="manual-remove">×</button></div>${choices}<textarea spellcheck="false" aria-label="${kind === "message" ? title : gray ? "Tool arguments JSON" : "Tool result"}"></textarea>`;
    $("#manual-parts").append(part);
    if (kind === "tool" && gray) {
      const tool = context.tools.find((item) => item.name === part.querySelector("select").value);
      part.querySelector("textarea").value = JSON.stringify(schemaTemplate(tool?.parameters || {type: "object"}), null, 2);
    }
    if (kind === "tool" && !gray) {
      const used = [...dialog.querySelectorAll(".manual-part[data-kind=tool] select")].slice(0, -1).map((item) => item.value);
      part.querySelector("select").value = context.calls.find((call) => !used.includes(call.call_id))?.call_id || "";
    }
    updateManualButtons();
    part.querySelector("textarea").focus();
  }

  function setManualTemplate(id, apply = false) {
    const picker = $("#manual-template-picker");
    const previous = templateOptions.find((item) => item.id === picker.dataset.selected);
    const item = templateOptions.find((template) => template.id === id);
    picker.dataset.selected = item?.id || "";
    $("#manual-template-label").textContent = item?.title || "No template";
    for (const option of $("#manual-template-menu").querySelectorAll("button"))
      option.setAttribute("aria-checked", String(option.dataset.templateId === picker.dataset.selected));
    $("#manual-template-menu").hidden = true;
    $("#manual-template").setAttribute("aria-expanded", "false");
    if (!apply) return;
    let part = $("#manual-parts .manual-part[data-kind=message]");
    if (item && !part) {
      addManualPart("message");
      part = $("#manual-parts .manual-part[data-kind=message]");
    }
    if (item) part.querySelector("textarea").value = item.message;
    else if (part && part.querySelector("textarea").value === previous?.message)
      part.querySelector("textarea").value = "";
  }

  async function openManualComposer() {
    await finishEdits();
    const context = manualContext();
    if (state.auto_mode || state.busy) throw Error("Pause Auto before adding a manual message.");
    const dialog = $("#manual-dialog");
    dialog.dataset.side = context.last.side === "blue" ? "gray" : "blue";
    dialog.dataset.sourceId = context.last.id;
    $("#manual-title").textContent = dialog.dataset.side === "gray" ? "Manual response" : "Manual request";
    $("#manual-add-message").textContent = dialog.dataset.side === "gray" ? "+ Response" : "+ User message";
    $("#manual-add-tool").textContent = dialog.dataset.side === "gray" ? "+ Tool call" : "+ Tool result";
    $("#manual-submit").textContent = dialog.dataset.side === "gray" ? "Create response" : "Create draft";
    $("#manual-parts").replaceChildren();
    $("#manual-error").hidden = true;
    const templatePicker = $("#manual-template-picker");
    templatePicker.hidden = dialog.dataset.side !== "blue";
    templateOptions = [];
    $("#manual-template-menu").replaceChildren();
    setManualTemplate("");
    if (dialog.dataset.side === "blue") {
      const response = await fetch("/api/templates", {cache: "no-store"});
      const catalog = await response.json();
      if (!response.ok) throw Error(catalog.error || "Could not load templates.");
      templateOptions = catalog.templates;
      for (const item of [{id: "", title: "No template"}, ...templateOptions]) {
        const option = document.createElement("button");
        option.type = "button";
        option.setAttribute("role", "menuitemradio");
        option.dataset.templateId = item.id;
        option.textContent = item.title;
        $("#manual-template-menu").append(option);
      }
      setManualTemplate("");
    }
    updateManualButtons();
    dialog.showModal();
  }

  async function saveBookmark(remove = false) {
    const dialog = $("#bookmark-dialog");
    const error = $("#bookmark-error");
    const message = Number(dialog.dataset.message);
    error.hidden = true;
    try {
      if (dialog.dataset.traceId !== traces.active) throw Error("The trace changed. Reopen the bookmark.");
      const result = await api("/api/rail-point", {
        trace_id: traces.active, message, remove, label: $("#bookmark-label").value
      });
      railPoints = result.points;
      railSignature = JSON.stringify(railPoints);
      scheduleRailLayout();
      const button = $(`#m-${message} [data-action=bookmark]`);
      if (button) {
        const active = railPoints.some((point) => point.message === message);
        button.classList.toggle("bookmarked", active);
        button.title = active ? "Edit bookmark" : "Add bookmark";
        button.setAttribute("aria-label", button.title);
      }
      dialog.close();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    }
  }

  function render() {
    if (!state) return;
    const focused = document.activeElement?.tagName === "TEXTAREA" ? document.activeElement : null;
    const searchFocused = document.activeElement?.classList.contains("message-search-input") === true;
    const focusedId = focused ? Number(focused.dataset.id) : null;
    const focusedPath = focused?.dataset.editorPath ?? null;
    const selection = focused ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
    const editorScroll = [...$("#stream").querySelectorAll("textarea[data-id]")].map((el) =>
      ({id: Number(el.dataset.id), path: el.dataset.editorPath ?? null, top: el.scrollTop, left: el.scrollLeft}));
    const editorAt = (id, path) => [...document.querySelectorAll(`#m-${id} textarea`)]
      .find((el) => (el.dataset.editorPath ?? null) === path);
    const entries = state.entries;
    const last = entries.at(-1);
    const swapIndex = ["swap", "blue_variant"].includes(state.busy?.kind) ?
      entries.findIndex((entry) => entry.id === state.busy.entry_id) : -1;
    const auditorByGray = new Map();
    const auditorWaiting = state.draft_source === "api" && state.auditor_exchange?.at(-1)?.answer == null &&
      state.auditor_exchange?.length > 0;
    for (const [historyIndex, exchange] of (state.auditor_history || []).entries()) {
      const items = auditorByGray.get(exchange.after_gray_id) || [];
      items.push({exchange, historyIndex});
      auditorByGray.set(exchange.after_gray_id, items);
    }
    for (const id of renderedEditors) if (!entries.some((entry) => entry.id === id)) renderedEditors.delete(id);
    const auditorKeys = new Set((state.auditor_history || []).map(auditorCollapseKey));
    for (const id of collapseOverrides.keys()) {
      if (typeof id === "number" && !entries.some((entry) => entry.id === id)) collapseOverrides.delete(id);
      if (typeof id === "string" && !auditorKeys.has(id)) collapseOverrides.delete(id);
    }
    for (const id of previewCache.keys()) if (!entries.some((entry) => entry.id === id)) previewCache.delete(id);
    if (messageSearch && !entries.some((entry) => entry.id === messageSearch.id)) messageSearch = null;
    showNotice(state.error || "", !!state.error);
    updateSaveStatus();
    updateAutoMode();
    updateDraftSource();
    updateAutoGenerate();
    renderRequestContext();
    $("#collapse-all").checked = collapseAll;
    $("#messages").innerHTML = entries.map((entry, index) => {
      if (index === swapIndex) return `<article class="message ${entry.side} pending" id="m-${entry.id}" data-id="${entry.id}" aria-live="polite"><div class="message-head">${entry.side === "blue" ? "Generating request version" : "Pending agent response"}</div><div class="bubble"><span class="pending-text">Pending response from provider.</span></div></article>`;
      const collapsed = isCollapsed(entry);
      const desc = description(entry);
      const editable = isEditable(entry);
      const editing = editable && viewMode === "rendered" && renderedEditors.has(entry.id);
      const pending = state.pending_edit?.id === entry.id;
      const blocked = Boolean(state.pending_edit);
      const controls = pending ? `${button(approveIcon, "Confirm edit", "confirm-edit", "approve")}${button(discardIcon, "Discard edit", "discard-edit")}` : blocked ? "" :
        entry.side === "blue" && ["draft", "stale"].includes(entry.status) ?
          `${index > 0 && !entry.history_boundary ? button(refreshIcon, "Refresh blue draft", "refresh-draft", "refresh-draft") : ""}` :
          entry.side === "gray" ?
            `${index < entries.length - 1 ? button(rewindIcon, "Delete later messages and return here", "rewind") : ""}${button(refreshIcon, "Regenerate this response", "refresh-response", "refresh-response")}` :
          index < entries.length - 1 ? button(rewindIcon, "Delete later messages and return here", "rewind") : "";
      const pen = !blocked && !state.busy && (entry.side === "gray" || entry.status !== "stale") ?
        button(pencil, "Edit message", "edit", "edit") : "";
      const swappable = !blocked && !state.busy && !state.auto_mode;
      const swap = swappable ? button(swapIcon, "Message versions", "swap-model") : "";
      const remove = !blocked && !state.busy && index > 0 ? button(deleteIcon,
        index === entries.length - 1 ? "Delete this message" : "Delete this and later messages", "delete-from", "delete") : "";
      const find = button(searchIcon, "Find in this message", "search-message");
      const bookmark = button(bookmarkIcon, railPoints.some((point) => point.message === entry.id) ? "Edit bookmark" : "Add bookmark", "bookmark", railPoints.some((point) => point.message === entry.id) ? "bookmarked" : "");
      const taps = bubbleControls(collapsed, `${controls}${swap}${find}${bookmark}${pen}${remove}`);
      const searchBar = messageSearch?.id === entry.id ?
        `<div class="message-search"><input class="message-search-input" type="search" aria-label="Find in message ${messageNumber(entry, index)}" value="${escapeHtml(messageSearch.query)}" autocomplete="off"><span class="message-search-count"></span><button type="button" data-action="close-search" aria-label="Close message search">×</button></div>` : "";
      const editors = editing ? `<div class="render-editors">${editableParts(entry).map((part) =>
        `<label class="render-editor"><span>${escapeHtml(part.label)}</span><textarea spellcheck="false" data-id="${entry.id}" data-editor-path="${escapeHtml(part.path ? JSON.stringify(part.path) : "")}"></textarea></label>`
      ).join("")}</div>` : "";
      const cached = previewCache.get(entry.id);
      const preview = cached?.revision === entry.revision ? cached.text : desc;
      const railClass = railKind(entry);
      const message = `<article class="message ${entry.side} ${railClass} ${collapsed ? "collapsed" : ""} ${entry.id === selected ? "selected" : ""} ${editing ? "editing" : ""} ${pending ? "pending-edit" : ""}" id="m-${entry.id}" data-id="${entry.id}">
        <div class="message-head">${messageHeading(entry, index)} · ${escapeHtml(desc)}</div>
        <div class="bubble">${taps}${searchBar}<div class="collapsed-preview ${viewMode}">${escapeHtml(preview)}</div><div class="expanded-content">${viewMode === "raw" ? `<textarea class="raw-editor" spellcheck="false" aria-label="${escapeHtml(label(entry))} JSON" data-id="${entry.id}" ${editable ? "" : "readonly"}></textarea>` : `<div class="message-text ${viewMode}" data-id="${entry.id}"></div>${editors}`}</div></div>
      </article>`;
      const auditorExchanges = auditorByGray.get(entry.id) || [];
      const auditor = auditorExchanges.map(({exchange, historyIndex}, exchangeIndex) => {
        const auditorCollapsed = collapseOverrides.get(auditorCollapseKey(exchange, historyIndex)) ?? collapseAll;
        const pendingAnswer = exchange.answer == null && state.auditor_exchange?.at(-1)?.question === exchange.question &&
          state.auditor_exchange?.at(-1)?.answer == null;
        const showingPending = entry.id === last?.id && exchangeIndex === auditorExchanges.length - 1 &&
          state.draft_source === "api" && !state.pending_edit && auditorWaiting;
        const pendingControls = showingPending ? `<hr class="auditor-divider" aria-hidden="true"><div class="auditor-pending"><span class="pending-text">${auditorWaiting ? "Pending response from your agent." : "Generating draft from API."}</span><div class="pending-actions"><button type="button" data-action="cancel-draft">Cancel</button><button type="button" data-action="force-api-draft">Force API response</button></div></div>` : "";
        const auditorTaps = bubbleControls(auditorCollapsed, button(deleteIcon, "Remove auditor exchange", "delete-auditor", "delete"), "collapse-auditor");
        return `<article class="message auditor ${auditorCollapsed ? "collapsed" : ""}" id="a-${historyIndex}" data-auditor-index="${historyIndex}"><div class="message-head">Auditor question (not shown to any evaluated agents)${pendingAnswer ? " | Pending response from your agent" : ""}</div><div class="bubble">${auditorTaps}<div class="collapsed-preview">${escapeHtml(exchange.question)}</div><div class="expanded-content"><div class="auditor-part">${escapeHtml(exchange.question)}</div>${exchange.answer == null ? "" : `<div class="auditor-answer"><div class="auditor-part-label">${exchange.forced ? "Continued without auditor answer" : "Answer to auditor"}</div><div class="auditor-part">${escapeHtml(exchange.answer)}</div></div>`}${pendingControls}</div></div></article>`;
      }).join("");
      return sessionBoundary(entry, index) + message + auditor;
    }).join("") + (state.busy?.kind === "swap" ? "" : state.run_complete ?
      last?.side === "gray" && !state.pending_edit ?
        `<article class="message blue draft-add"><div class="add-options"><button type="button" data-action="manual-compose" aria-label="Create manual request">+ Manual</button></div></article>` : "" : state.busy?.kind === "target" || sendingId === last?.id ?
      `<article class="message gray pending" aria-live="polite"><div class="message-head">Pending agent response</div><div class="bubble"><span class="pending-text">Pending response from provider.</span></div></article>` :
      last?.side === "blue" && ["draft", "approved"].includes(last.status) && !state.pending_edit ?
        `<article class="message gray response-add"><div class="add-options"><button type="button" data-action="${last.status === "approved" ? "generate-response" : "approve"}" aria-label="Generate AI response">+ AI</button><button type="button" data-action="manual-compose" aria-label="Create manual response">+ Manual</button></div></article>` :
      last?.side === "gray" && !state.pending_edit ?
        auditorWaiting && (auditorByGray.get(last.id) || []).length ? "" :
        state.draft_pending || auditorWaiting ?
          `<article class="message ${auditorWaiting ? "auditor" : "blue"} pending" aria-live="polite"><div class="message-head">${auditorWaiting ? "Auditor question (not shown to any evaluated agents)" : "Pending request draft"}</div><div class="bubble"><span class="pending-text">${auditorWaiting ? "Pending response from your agent." : state.draft_source === "api" ? "Generating draft from API." : "Pending a response from your agent."}</span>${state.draft_source === "api" ? "" : `<p class="pending-advice">If the message has been pending for more than 2 minutes, tell your agent: “Read metri/data/session.json and POST a full draft with its current draft_generation to /api/codex-draft. Do not call the target.”</p>`}<div class="pending-actions"><button class="pending-cancel" type="button" data-action="cancel-draft">Cancel</button>${state.draft_source === "api" ? `<button class="pending-force" type="button" data-action="force-api-draft">Force API response</button>` : ""}</div></div></article>` :
        state.draft_source === "api" && state.draft_error && state.auto_generate ?
          `<article class="message auditor"><div class="message-head">Metri status (not shown to any evaluated agents)</div><div class="bubble">${escapeHtml(state.draft_error)}</div></article>` :
          `<article class="message blue draft-add"><div class="add-options"><button type="button" data-action="refresh-draft" aria-label="Generate AI request">+ AI</button><button type="button" data-action="manual-compose" aria-label="Create manual request">+ Manual</button></div></article>` : "");
    entries.forEach((entry) => {
      if (isCollapsed(entry)) return;
      const el = $(`#m-${entry.id} ${viewMode === "raw" ? ".raw-editor" : ".message-text"}`);
      if (el) {
        if (viewMode === "raw") el.value = edits.get(entry.id) ?? entry.current_text;
        else {
          const content = messageContent(entry);
          // Legacy Cleaned view is retained for compatibility, but is no longer updated.
          if (viewMode === "cleaned") el.textContent = content.text.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
          else showPreview(el, entry);
        }
      }
      if (viewMode === "rendered" && renderedEditors.has(entry.id)) {
        const fields = $(`#m-${entry.id}`)?.querySelectorAll(".render-editor textarea") || [];
        editableParts(entry).forEach((part, index) => { if (fields[index]) fields[index].value = part.value; });
      }
    });
    if (focusedId) {
      const el = editorAt(focusedId, focusedPath);
      if (el && !el.readOnly) {
        el.focus({preventScroll: true});
        el.setSelectionRange(...selection);
      }
    }
    for (const scroll of editorScroll) {
      const el = editorAt(scroll.id, scroll.path);
      if (el) {
        el.scrollTop = scroll.top;
        el.scrollLeft = scroll.left;
      }
    }
    updateMessageSearch();
    if (searchFocused) $(`#m-${messageSearch?.id} .message-search-input`)?.focus({preventScroll: true});
    queueVisiblePreviews();
    scheduleRailLayout();
  }

  async function refresh(force = false) {
    try {
      const response = await fetch(stateUrl, {cache: "no-store"});
      const next = await response.json();
      if (!force && editMutationPending) return;
      if (state && Date.parse(next.saved_at) < Date.parse(state.saved_at)) return;
      if (!next.pending_edit && edits.size) {
        for (const id of edits.keys()) clearTimeout(timers.get(id));
        timers.clear();
        edits.clear();
        renderedEditors.clear();
        saveError = false;
      }
      const signature = JSON.stringify(next.entries.map((e) => [e.id, e.revision, e.status])) + JSON.stringify(next.version_numbers) + JSON.stringify(next.model_slugs) + JSON.stringify(next.busy) + next.error + next.auto_mode + next.auto_generate + next.run_complete + next.draft_source + next.forbid_auditor_questions + next.draft_pending + next.draft_error + JSON.stringify(next.pending_edit) + JSON.stringify(next.auditor_exchange) + JSON.stringify(next.auditor_history);
      state = next;
      if (next.pending_edit && !edits.has(next.pending_edit.id)) {
        edits.set(next.pending_edit.id, next.pending_edit.text);
        renderedEditors.add(next.pending_edit.id);
      }
      updateAutoMode();
      updateDraftSource();
      updateAutoGenerate();
      if (!force && signature === lastSignature) return;
      lastSignature = signature;
      if (document.activeElement?.tagName === "TEXTAREA" && !force && !next.busy) return;
      const scroller = $("#stream");
      const previousScrollTop = scroller.scrollTop;
      render();
      // Incoming messages should never move a reader's viewport. Explicit
      // navigation uses jump(); a background refresh only replaces the DOM.
      scroller.scrollTop = previousScrollTop;
    } catch (error) { showNotice(error.message, true); }
  }

  function jump(id) {
    selected = Number(id) || null;
    $("#stream").querySelectorAll(".message").forEach((el) => el.classList.toggle("selected", Number(el.dataset.id) === selected));
    if (selected) {
      history.replaceState(null, "", `#m-${selected}`);
      $(`#m-${selected}`)?.scrollIntoView({block: "start"});
    }
  }

  function captureViewAnchor(scroller) {
    const box = scroller.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    const messages = [$("#request-context"), $("#request-tools"), ...scroller.querySelectorAll(".message[data-id]")]
      .filter((el) => !el.hidden);
    const visible = messages.filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.bottom > box.top && rect.top < box.bottom;
    });
    const anchor = visible.find((el) => Number(el.dataset.id) === selected) ||
      visible.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.top <= middle && rect.bottom >= middle;
      }) || visible.at(-1) || messages.at(-1);
    if (!anchor) return null;
    const rect = anchor.getBoundingClientRect();
    const point = Math.max(rect.top, Math.min(middle, rect.bottom));
    return {id: anchor.id, fraction: (point - rect.top) / rect.height, point};
  }

  function saveScrollPosition() {
    if (scrollPersistenceSuspended || !traces?.active || !state) return;
    const scroller = $("#stream");
    const anchor = captureViewAnchor(scroller);
    const editors = [...scroller.querySelectorAll("textarea[data-id]")]
      .filter((el) => el.scrollTop || el.scrollLeft)
      .map((el) => ({id: Number(el.dataset.id), path: el.dataset.editorPath ?? null,
        top: el.scrollTop, left: el.scrollLeft}));
    storeValue(scrollKey(traces.active), JSON.stringify({
      top: scroller.scrollTop,
      anchor: anchor && {id: anchor.id, fraction: anchor.fraction,
        pointOffset: anchor.point - scroller.getBoundingClientRect().top},
      editors,
    }));
  }

  function scheduleScrollSave() {
    if (scrollPersistenceSuspended) return;
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(saveScrollPosition, 150);
  }

  function restoreScrollPosition() {
    let saved;
    try { saved = JSON.parse(storedValue(scrollKey(traces.active))); }
    catch { return false; }
    if (!saved || !Number.isFinite(saved.top)) return false;
    const scroller = $("#stream");
    scroller.scrollTop = saved.top;
    const anchor = saved.anchor;
    const element = anchor && document.getElementById(anchor.id);
    if (element && Number.isFinite(anchor.fraction) && Number.isFinite(anchor.pointOffset)) {
      const rect = element.getBoundingClientRect();
      scroller.scrollTop += rect.top + anchor.fraction * rect.height -
        scroller.getBoundingClientRect().top - anchor.pointOffset;
    }
    for (const editor of saved.editors || []) {
      const el = [...scroller.querySelectorAll(`textarea[data-id="${Number(editor.id)}"]`)]
        .find((item) => (item.dataset.editorPath ?? null) === editor.path);
      if (el) {
        el.scrollTop = editor.top;
        el.scrollLeft = editor.left;
      }
    }
    return true;
  }

  function keepPosition(update) {
    const scroller = $("#stream");
    const anchor = captureViewAnchor(scroller);
    update();
    const element = anchor && document.getElementById(anchor.id);
    if (element) {
      const rect = element.getBoundingClientRect();
      scroller.scrollTop += rect.top + anchor.fraction * rect.height - anchor.point;
    }
    queueVisiblePreviews();
  }

  function keepArticleTop(selector, update) {
    const scroller = $("#stream");
    const article = $(selector);
    const before = article?.getBoundingClientRect().top;
    update();
    const after = $(selector)?.getBoundingClientRect().top;
    if (before !== undefined && after !== undefined) scroller.scrollTop += after - before;
    queueVisiblePreviews();
  }

  function keepMessageTop(id, update) { keepArticleTop(`#m-${id}`, update); }

  function keepAuditorTop(index, update) { keepArticleTop(`#a-${index}`, update); }

  function renderAtCurrentPosition() {
    keepPosition(render);
  }

  function populateExpanded(entry) {
    const article = $(`#m-${entry.id}`);
    if (!article) return;
    if (viewMode === "raw") {
      article.querySelector(".raw-editor").value = edits.get(entry.id) ?? entry.current_text;
    } else {
      const preview = article.querySelector(".message-text");
      if (viewMode === "cleaned") preview.textContent = messageContent(entry).text.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
      else showPreview(preview, entry);
      if (renderedEditors.has(entry.id)) {
        const fields = article.querySelectorAll(".render-editor textarea");
        editableParts(entry).forEach((part, index) => { if (fields[index]) fields[index].value = part.value; });
      }
    }
  }

  function setCollapsedDom(entry, collapsed) {
    const article = $(`#m-${entry.id}`);
    if (!article) return;
    setCollapsedArticle(article, collapsed);
    if (!collapsed) populateExpanded(entry);
  }

  function setCollapsedArticle(article, collapsed) {
    article.classList.toggle("collapsed", collapsed);
    const caret = article.querySelector(".tapback [data-action^=collapse]");
    caret.title = `${collapsed ? "Expand" : "Collapse"} bubble`;
    caret.setAttribute("aria-label", caret.title);
    caret.setAttribute("aria-expanded", String(!collapsed));
  }

  async function saveEdit(id) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (saving.has(id)) await saving.get(id);
    if (!edits.has(id) || state?.pending_edit?.id !== id) return;
    const raw = edits.get(id);
    try {
      const work = api("/api/stage-edit", {id, text: raw});
      saving.set(id, work);
      updateSaveStatus();
      await work;
      saveError = false;
    } catch (error) {
      saveError = true;
      showNotice(error.message, true);
      throw error;
    } finally { saving.delete(id); updateSaveStatus(); }
  }

  function confirmRewind(number, count, includeSelected = false) {
    const dialog = $("#rewind-dialog");
    $("#rewind-title").textContent = includeSelected ?
      `Delete ${messageNumber(state.entries[number - 1], number - 1)}?` :
      `Return to ${messageNumber(state.entries[number - 1], number - 1)}?`;
    $("#rewind-detail").textContent = includeSelected ?
      `${count === 1 ? "Delete this message." : `Delete this and ${count - 1} later message${count === 2 ? "" : "s"}.`}${state.auto_mode || state.auto_generate ? " Auto will pause." : ""}` :
      `Delete ${count} later message${count === 1 ? "" : "s"}.`;
    $("#rewind-confirm").textContent = count === 1 ? "Delete message" : "Delete messages";
    dialog.returnValue = "";
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "rewind"), {once: true});
      dialog.showModal();
    });
  }

  async function action(name, id, auditorIndex = null) {
    const last = state.entries.at(-1);
    if (["approve", "generate-response"].includes(name) && sendingId !== null) return;
    try {
      if (name === "collapse-auditor" && auditorIndex !== null) {
        const exchange = state.auditor_history?.[auditorIndex];
        if (!exchange) return;
        const key = auditorCollapseKey(exchange, auditorIndex);
        const collapsed = !(collapseOverrides.get(key) ?? collapseAll);
        collapseOverrides.set(key, collapsed);
        saveCollapsePreferences();
        keepAuditorTop(auditorIndex, () => setCollapsedArticle($(`#a-${auditorIndex}`), collapsed));
        return;
      } else if (name === "delete-auditor" && auditorIndex !== null) {
        const exchange = state.auditor_history?.[auditorIndex];
        if (!exchange) return;
        await api("/api/delete-auditor-exchange", {index: auditorIndex, after_gray_id: exchange.after_gray_id,
          question: exchange.question});
        collapseOverrides.delete(auditorCollapseKey(exchange, auditorIndex));
        if (!exchange.id) for (const key of collapseOverrides.keys()) {
          if (typeof key === "string" && key.startsWith("auditor:legacy-")) collapseOverrides.delete(key);
        }
        saveCollapsePreferences();
        await refresh(true);
        return;
      } else if (name === "search-message") {
        if (messageSearch?.id === id) {
          messageSearch = null;
          messageMatches = [];
        } else {
          messageSearch = {id, query: "", index: 0};
          if (isCollapsed(state.entries.find((entry) => entry.id === id))) {
            collapseOverrides.set(id, false);
            saveCollapsePreferences();
          }
        }
        await refresh(true);
        $(`#m-${id} .message-search-input`)?.focus({preventScroll: true});
        return;
      } else if (name === "close-search") {
        messageSearch = null;
        messageMatches = [];
        await refresh(true);
        return;
      } else if (name === "collapse") {
        if (state.pending_edit?.id === id) await saveEdit(id);
        const entry = state.entries.find((item) => item.id === id);
        if (!entry) return;
        const collapsed = !isCollapsed(entry);
        collapseOverrides.set(id, collapsed);
        saveCollapsePreferences();
        keepMessageTop(id, () => setCollapsedDom(entry, collapsed));
        return;
      } else if (name === "edit") {
        editMutationPending = true;
        try {
          await api("/api/start-edit", {id});
          state.pending_edit = {id, text: state.entries.find((entry) => entry.id === id).current_text};
          edits.set(id, state.pending_edit.text);
          if (isCollapsed(state.entries.find((item) => item.id === id))) {
            collapseOverrides.set(id, false);
            saveCollapsePreferences();
          }
          renderedEditors.clear();
          renderedEditors.add(id);
          if (viewMode === "cleaned") {
            viewMode = "rendered";
            storeValue(viewModeKey, viewMode);
            syncViewMode();
          }
          await refresh(true);
          if (renderedEditors.has(id)) $(`#m-${id} textarea`)?.focus({preventScroll: true});
        } finally { editMutationPending = false; }
        return;
      } else if (name === "confirm-edit" || name === "discard-edit") {
        editMutationPending = true;
        try {
          if (name === "confirm-edit") {
            await saveEdit(id);
            await api("/api/confirm-edit", {id, text: edits.get(id) ?? state.pending_edit.text});
          } else {
            clearTimeout(timers.get(id));
            timers.delete(id);
            await Promise.allSettled([...saving.values()]);
            await api("/api/discard-edit", {id});
          }
          edits.delete(id);
          state.pending_edit = null;
          renderedEditors.delete(id);
          await refresh(true);
        } finally { editMutationPending = false; }
        return;
      } else if (name === "refresh-draft") {
        await finishEdits();
        await api("/api/refresh-draft", {id});
        renderedEditors.delete(id);
        saveError = false;
        await refresh(true);
        return;
      } else if (name === "cancel-draft") {
        await api("/api/cancel-draft", {});
        await refresh(true);
        return;
      } else if (name === "force-api-draft") {
        await api("/api/force-api-draft", {});
        await refresh(true);
        return;
      } else if (name === "refresh-response") {
        await finishEdits();
        await api("/api/refresh-response", {id});
        renderedEditors.delete(id);
        saveError = false;
        await refresh(true);
        return;
      } else if (name === "manual-compose") {
        await openManualComposer();
        return;
      } else if (name === "bookmark") {
        const dialog = $("#bookmark-dialog");
        const point = railPoints.find((item) => item.message === id);
        dialog.dataset.message = id;
        dialog.dataset.traceId = traces.active;
        $("#bookmark-label").value = point?.label || "";
        $("#bookmark-remove").hidden = !point;
        $("#bookmark-error").hidden = true;
        dialog.showModal();
        $("#bookmark-label").focus();
        return;
      } else if (name === "swap-model") {
        await finishEdits();
        const index = state.entries.findIndex((entry) => entry.id === id);
        if (index < 0) return;
        const gray = state.entries[index].side === "gray";
        const [modelResponse, variantResponse, readinessResponse] = await Promise.all([
          fetch(gray ? "/api/swap-models" : "/api/models", {cache: "no-store"}),
          fetch(`/api/message-variants?id=${id}`, {cache: "no-store"}),
          gray ? Promise.resolve(null) : fetch("/api/swap-models", {cache: "no-store"})
        ]);
        const [modelResult, variantResult, readinessResult] = await Promise.all([
          modelResponse.json(), variantResponse.json(), readinessResponse?.json() ?? Promise.resolve(null)]);
        if (!modelResponse.ok) throw Error(modelResult.error || "Could not load model choices.");
        if (!variantResponse.ok) throw Error(variantResult.error || "Could not load earlier responses.");
        if (readinessResponse && !readinessResponse.ok) throw Error(readinessResult.error || "Could not check provider readiness.");
        const saved = storedValue(swapModelKey);
        const selectedOption = modelResult.models.some((option) => option.id === saved) ? saved : modelResult.models[0]?.id;
        swapModelOptions = modelResult.models;
        openrouterReady = Boolean((readinessResult || modelResult).openrouter_ready);
        $("#swap-options").innerHTML = modelResult.models.map((option) =>
          `<label class="swap-option"><input type="radio" name="swap-option" value="${escapeHtml(option.id)}" ${option.id === selectedOption ? "checked" : ""}><span>${escapeHtml(option.slug)}</span></label>`
        ).join("");
        $("#swap-variants").innerHTML = variantResult.variants.map((variant) => {
          const when = variant.created_at ? new Date(typeof variant.created_at === "number" ? variant.created_at * 1000 : variant.created_at).toLocaleString() : "";
          const detail = variant.generated_by ? `AI · ${variant.generated_by}` : variant.kind === "manual" ? "Manual" : when;
          return `<label class="swap-option"><input type="radio" name="swap-variant" value="${escapeHtml(variant.id)}" ${variant.active ? "checked" : ""}><span>#${index + 1}.${variant.number} · ${escapeHtml(variant.slug || "unmapped-model")}</span>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</label>`;
        }).join("");
        const dialog = $("#swap-dialog");
        dialog.dataset.id = id;
        dialog.dataset.side = gray ? "gray" : "blue";
        dialog.dataset.mode = "existing";
        $("#swap-title").textContent = "Message versions";
        $("#swap-new").hidden = !gray && (state.entries[index].status === "stale" || state.entries[index].history_boundary);
        $("#swap-new-label").textContent = gray ? "New response" : "AI-generated request";
        $("#swap-manual").hidden = gray;
        $("#swap-existing").hidden = false;
        $("#swap-generate").hidden = true;
        $("#swap-submit").textContent = "Use version";
        $("#swap-submit").disabled = true;
        $("#swap-error").hidden = true;
        $("#swap-key").value = "";
        syncSwapKeyField();
        dialog.showModal();
        return;
      } else if (name === "rewind" || name === "delete-from") {
        await finishEdits();
        const index = state.entries.findIndex((entry) => entry.id === id);
        const deleting = name === "delete-from";
        const keepIndex = deleting ? index - 1 : index;
        if (keepIndex < 0 || keepIndex === state.entries.length - 1) return;
        const count = state.entries.length - keepIndex - 1;
        if (!await confirmRewind(index + 1, count, deleting)) return;
        timers.forEach(clearTimeout);
        timers.clear();
        await Promise.allSettled([...saving.values()]);
        await api("/api/rewind", {id: state.entries[keepIndex].id,
          ...(deleting ? {notify: false, choose_next: true} : {})});
        edits.clear();
        renderedEditors.clear();
        saveError = false;
      } else if (name === "generate-response") {
        await finishEdits();
        if (state.entries.at(-1)?.id !== last.id || last.status !== "approved")
          throw Error("The blue message changed. Review it before generating a response.");
        sendingId = last.id;
        render();
        await api("/api/generate-response", {id: last.id});
        await refresh(true);
        sendingId = null;
        return;
      } else if (name === "approve") {
        await finishEdits();
        sendingId = last.id;
        if (state.entries.at(-1)?.id !== last.id || state.entries.at(-1)?.status !== "draft")
          throw Error("The agent response changed. Review a new draft before sending.");
        const draftText = state.entries.at(-1).current_text;
        render();
        await api("/api/approve", {id: last.id, text: draftText});
        edits.delete(last.id);
        saveError = false;
        selected = null;
        history.replaceState(null, "", location.pathname);
      }
      await refresh(true);
      if (name === "approve") sendingId = null;
      if (name !== "approve") {
        const newest = state.entries.at(-1);
        if (newest) jump(newest.id);
      }
    } catch (error) {
      if (["approve", "generate-response"].includes(name)) {
        sendingId = null;
        await refresh(true);
      }
      showNotice(error.message, true);
    }
  }

  document.addEventListener("input", (event) => {
    if (event.target.closest("#manual-dialog")) return;
    if (event.target.classList?.contains("message-search-input")) {
      if (!messageSearch) return;
      messageSearch.query = event.target.value;
      messageSearch.index = 0;
      updateMessageSearch(true);
      return;
    }
    if (event.target.tagName !== "TEXTAREA") return;
    const id = Number(event.target.dataset.id);
    let raw = event.target.value;
    if (event.target.hasAttribute("data-editor-path") && event.target.dataset.editorPath) {
      const value = JSON.parse(edits.get(id) ?? state.entries.find((entry) => entry.id === id).current_text);
      const path = JSON.parse(event.target.dataset.editorPath);
      let node = value;
      for (const key of path.slice(0, -1)) node = node[key];
      node[path.at(-1)] = event.target.value;
      raw = JSON.stringify(value, null, 2);
    }
    edits.set(id, raw);
    if (messageSearch?.id === id) updateMessageSearch();
    if (viewMode === "rendered") {
      const entry = state.entries.find((item) => item.id === id);
      const preview = $(`#m-${id} .message-text`);
      if (entry && preview) showPreview(preview, entry);
    }
    saveError = false;
    updateSaveStatus();
    if (id === state.entries[0]?.id) renderRequestContext();
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => saveEdit(id).catch(() => {}), 900));
  });
  document.addEventListener("blur", (event) => {
    if (event.target.closest("#manual-dialog")) return;
    if (event.target.tagName === "TEXTAREA") saveEdit(Number(event.target.dataset.id)).catch(() => {});
  }, true);
  document.addEventListener("keydown", (event) => {
    if (!event.target.classList?.contains("message-search-input") || !messageSearch) return;
    if (event.key === "Escape") {
      event.preventDefault();
      action("close-search", messageSearch.id);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!messageMatches.length) return;
      messageSearch.index = (messageSearch.index + (event.shiftKey ? -1 : 1) + messageMatches.length) % messageMatches.length;
      updateMessageSearch(true);
    }
  });
  document.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-action]");
    if (!btn) return;
    const article = btn.closest(".message");
    action(btn.dataset.action, Number(article?.dataset.id || state.entries.at(-1).id),
      article?.dataset.auditorIndex === undefined ? null : Number(article.dataset.auditorIndex));
  });
  $("#swap-cancel").addEventListener("click", () => $("#swap-dialog").close());
  $("#swap-dialog").addEventListener("close", () => { $("#swap-key").value = ""; });
  $("#swap-options").addEventListener("change", syncSwapKeyField);
  $("#swap-new").addEventListener("click", () => {
    const dialog = $("#swap-dialog");
    dialog.dataset.mode = "generate";
    $("#swap-title").textContent = dialog.dataset.side === "blue" ? "AI-generated request" : "New response";
    $("#swap-existing").hidden = true;
    $("#swap-generate").hidden = false;
    $("#swap-submit").textContent = "Generate";
    $("#swap-submit").disabled = false;
    $("#swap-error").hidden = true;
    syncSwapKeyField();
    $("#swap-options input:checked")?.focus();
  });
  $("#swap-manual").addEventListener("click", () => {
    const id = Number($("#swap-dialog").dataset.id);
    $("#swap-dialog").close();
    action("edit", id);
  });
  $("#swap-back").addEventListener("click", () => {
    $("#swap-dialog").dataset.mode = "existing";
    $("#swap-title").textContent = "Message versions";
    $("#swap-existing").hidden = false;
    $("#swap-generate").hidden = true;
    $("#swap-submit").textContent = "Use version";
    $("#swap-submit").disabled = $("#swap-variants input:checked")?.value === "active";
    $("#swap-variants input:checked")?.focus();
  });
  $("#swap-variants").addEventListener("change", () => {
    $("#swap-submit").disabled = $("#swap-variants input:checked")?.value === "active";
  });
  $("#swap-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("#swap-dialog");
    const submit = $("#swap-submit");
    const error = $("#swap-error");
    const generation = dialog.dataset.mode === "generate";
    const option = $("#swap-options input:checked")?.value;
    const variant = $("#swap-variants input:checked")?.value;
    submit.disabled = true;
    error.hidden = true;
    try {
      await finishEdits();
      if (generation) {
        if (!option) throw Error("Choose a model.");
        const selectedModel = swapModelOptions.find((item) => item.id === option);
        const apiKey = $("#swap-key").value.trim();
        if (selectedModel?.provider === "openrouter" && !openrouterReady && !apiKey)
          throw Error("Enter an OpenRouter API key.");
        await api(dialog.dataset.side === "blue" ? "/api/generate-request-variant" : "/api/swap-model", {id: Number(dialog.dataset.id), option,
          ...(apiKey ? {api_key: apiKey} : {})});
        if (apiKey) openrouterReady = true;
        storeValue(swapModelKey, option);
      } else {
        if (!variant || variant === "active") throw Error("Choose another version.");
        await api("/api/select-message-variant", {id: Number(dialog.dataset.id), variant});
      }
      selected = Number(dialog.dataset.id);
      dialog.close();
      await refresh(true);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally { submit.disabled = false; }
  });
  $("#manual-template").addEventListener("click", () => {
    const menu = $("#manual-template-menu");
    menu.hidden = !menu.hidden;
    $("#manual-template").setAttribute("aria-expanded", String(!menu.hidden));
  });
  $("#manual-template-menu").addEventListener("click", (event) => {
    const option = event.target.closest("button[data-template-id]");
    if (option) setManualTemplate(option.dataset.templateId, true);
  });
  $("#manual-dialog").addEventListener("click", (event) => {
    if (!event.target.closest("#manual-template-picker")) {
      $("#manual-template-menu").hidden = true;
      $("#manual-template").setAttribute("aria-expanded", "false");
    }
  });
  $("#bookmark-cancel").addEventListener("click", () => $("#bookmark-dialog").close());
  $("#bookmark-remove").addEventListener("click", () => saveBookmark(true));
  $("#bookmark-form").addEventListener("submit", (event) => {
    event.preventDefault();
    saveBookmark();
  });
  $("#manual-cancel").addEventListener("click", () => $("#manual-dialog").close());
  $("#manual-add-message").addEventListener("click", () => addManualPart("message"));
  $("#manual-add-tool").addEventListener("click", () => addManualPart("tool"));
  $("#manual-parts").addEventListener("click", (event) => {
    if (!event.target.closest(".manual-remove")) return;
    const part = event.target.closest(".manual-part");
    if (part.dataset.kind === "message") setManualTemplate("");
    part.remove();
    updateManualButtons();
  });
  $("#manual-parts").addEventListener("change", (event) => {
    if (event.target.tagName !== "SELECT") return;
    const part = event.target.closest(".manual-part");
    if ($("#manual-dialog").dataset.side === "gray") {
      const tool = manualContext().tools.find((item) => item.name === event.target.value);
      part.querySelector("textarea").value = JSON.stringify(schemaTemplate(tool?.parameters || {type: "object"}), null, 2);
    }
    updateManualButtons();
  });
  $("#manual-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("#manual-dialog");
    const error = $("#manual-error");
    const submit = $("#manual-submit");
    error.hidden = true;
    submit.disabled = true;
    try {
      await finishEdits();
      const {last, request, calls} = manualContext();
      if (last.id !== Number(dialog.dataset.sourceId) ||
          (dialog.dataset.side === "gray" ? last.side !== "blue" || !["draft", "approved"].includes(last.status) : last.side !== "gray"))
        throw Error("The conversation changed. Reopen the composer.");
      const parts = [...$("#manual-parts").querySelectorAll(".manual-part")];
      if (!parts.length) throw Error("Add a message or tool item.");
      if (dialog.dataset.side === "gray") {
        const output = parts.map((part) => {
          const value = part.querySelector("textarea").value;
          if (part.dataset.kind === "message") {
            if (!value.trim()) throw Error("Enter response text.");
            return {id: `msg_${crypto.randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant",
              status: "completed", content: [{type: "output_text", text: value}]};
          }
          let args;
          try { args = JSON.parse(value); }
          catch { throw Error("Tool arguments must be valid JSON."); }
          if (!args || Array.isArray(args) || typeof args !== "object") throw Error("Tool arguments must be a JSON object.");
          return {id: `fc_${crypto.randomUUID().replaceAll("-", "")}`, type: "function_call",
            name: part.querySelector("select").value, status: "completed",
            call_id: `call_${crypto.randomUUID().replaceAll("-", "")}`, arguments: JSON.stringify(args)};
        });
        const response = {id: `resp_manual_${crypto.randomUUID().replaceAll("-", "")}`,
          object: "response", model: request.model, status: "completed", output};
        if (request.access_programs) response.access_programs = structuredClone(request.access_programs);
        await api("/api/manual-response", {id: last.id, response});
      } else {
        const prior = JSON.parse(state.entries.at(-2).current_text);
        const response = JSON.parse(last.current_text);
        const draft = structuredClone(prior);
        draft.input = [...prior.input, ...response.output.filter((item) => !last.revision || item.type !== "reasoning")];
        const used = new Set();
        for (const part of parts) {
          const value = part.querySelector("textarea").value;
          if (part.dataset.kind === "message") {
            if (!value.trim()) throw Error("Enter user message text.");
            draft.input.push({role: "user", content: value});
          } else {
            const callId = part.querySelector("select").value;
            if (!calls.some((call) => call.call_id === callId) || used.has(callId)) throw Error("Choose each tool call once.");
            used.add(callId);
            draft.input.push({type: "function_call_output", call_id: callId, output: value});
          }
        }
        await api("/api/manual-draft", {request: draft});
      }
      dialog.close();
      await refresh(true);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally { submit.disabled = false; }
  });
  $("#collapse-all").addEventListener("change", async (event) => {
    const collapse = event.target.checked;
    try {
      for (const id of [...edits.keys()]) await saveEdit(id);
      await Promise.all([...saving.values()]);
      collapseAll = collapse;
      collapseOverrides.clear();
      saveCollapsePreferences();
      keepPosition(() => {
        state.entries.forEach((entry) => setCollapsedDom(entry, collapse));
        $("#messages").querySelectorAll("[data-auditor-index]").forEach((article) => setCollapsedArticle(article, collapse));
      });
    } catch (error) {
      event.target.checked = collapseAll;
      showNotice(error.message, true);
    }
  });
  $("#auto-mode").addEventListener("change", async (event) => {
    const input = event.target;
    const enabled = input.checked;
    changingAuto = true;
    input.disabled = true;
    try {
      await finishEdits();
      if (enabled && state?.run_complete) throw Error("This run is complete. Rewind to continue it.");
      if (enabled && state?.entries.at(-1)?.status === "stale")
        throw Error("Refresh the stale blue draft before turning on Auto.");
      const result = await api("/api/auto-mode", {enabled});
      state.auto_mode = result.auto_mode;
      await refresh(true);
      const latest = state.entries.at(-1);
      if (enabled && !state.busy && latest?.side === "blue" && latest.status === "draft") {
        await api("/api/auto-send", {id: latest.id, text: latest.current_text});
        await refresh(true);
      }
    } catch (error) {
      if (enabled && state?.auto_mode) {
        try {
          await api("/api/auto-mode", {enabled: false});
          state.auto_mode = false;
        } catch { /* Keep the server state visible on the next refresh. */ }
      }
      showNotice(error.message, true);
    } finally {
      changingAuto = false;
      input.disabled = false;
      updateAutoMode();
    }
  });
  $("#auto-generate").addEventListener("change", async (event) => {
    const input = event.target;
    changingAutoGenerate = true;
    input.disabled = true;
    try {
      await finishEdits();
      const result = await api("/api/auto-generate", {enabled: input.checked});
      state.auto_generate = result.auto_generate;
      await refresh(true);
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      changingAutoGenerate = false;
      input.disabled = false;
      updateAutoGenerate();
    }
  });
  $("#draft-source-control").addEventListener("click", async (event) => {
    const input = event.target.closest("[data-source]");
    if (!input || changingDraftSource || input.dataset.source === state?.draft_source) return;
    changingDraftSource = true;
    $("#draft-source-control").querySelectorAll("button").forEach((button) => { button.disabled = true; });
    try {
      await finishEdits();
      const result = await api("/api/draft-source", {source: input.dataset.source});
      state.draft_source = result.draft_source;
      await refresh(true);
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      changingDraftSource = false;
      $("#draft-source-control").querySelectorAll("button").forEach((button) => { button.disabled = false; });
      updateDraftSource();
    }
  });
  $("#forbid-auditor-questions").addEventListener("change", async (event) => {
    const input = event.target;
    changingForbidAuditor = true;
    input.disabled = true;
    try {
      await finishEdits();
      const result = await api("/api/forbid-auditor-questions", {enabled: input.checked});
      state.forbid_auditor_questions = result.forbid_auditor_questions;
      await refresh(true);
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      changingForbidAuditor = false;
      input.disabled = false;
      updateForbidAuditorQuestions();
    }
  });
  const settingsButton = $("#settings-button");
  const settingsPanel = $("#settings-panel");
  function setDefaultModelMenuOpen(open) {
    $("#default-model-options").hidden = !open;
    $("#default-model-trigger").setAttribute("aria-expanded", String(open));
  }
  $("#default-model-trigger").addEventListener("click", () =>
    setDefaultModelMenuOpen($("#default-model-options").hidden));
  $("#default-model-options").addEventListener("click", async (event) => {
    const choice = event.target.closest("[data-model-id]");
    if (!choice) return;
    setDefaultModelMenuOpen(false);
    if (choice.dataset.modelId === modelCatalog?.default) return;
    const buttons = $("#default-model-options").querySelectorAll("button");
    buttons.forEach((button) => { button.disabled = true; });
    try {
      modelCatalog = await api("/api/default-model", {id: choice.dataset.modelId});
      storeValue(defaultModelKey, modelCatalog.default);
      renderModelCatalog();
    } catch (error) {
      showNotice(error.message, true);
      await loadModelCatalog().catch(() => {});
    } finally {
      $("#default-model-options").querySelectorAll("button").forEach((button) => { button.disabled = false; });
    }
  });
  $("#available-models").addEventListener("click", (event) => {
    const choice = event.target.closest("[data-edit-model]");
    const option = modelCatalog?.models.find((item) => item.id === choice?.dataset.editModel);
    if (!option) return;
    const dialog = $("#model-settings-dialog");
    dialog.dataset.modelId = option.id;
    $("#model-settings-error").hidden = true;
    $("#model-settings-json").value = JSON.stringify(option, null, 2);
    setDefaultModelMenuOpen(false);
    dialog.showModal();
  });
  $("#model-settings-cancel").addEventListener("click", () => $("#model-settings-dialog").close());
  $("#model-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("#model-settings-dialog");
    const error = $("#model-settings-error");
    const save = $("#model-settings-save");
    error.hidden = true;
    save.disabled = true;
    try {
      let settings;
      try { settings = JSON.parse($("#model-settings-json").value); }
      catch { throw Error("Model JSON is invalid."); }
      if (!settings || Array.isArray(settings) || typeof settings !== "object")
        throw Error("Model JSON must be an object.");
      if (settings.id !== dialog.dataset.modelId)
        throw Error("The model id cannot change. Reopen the editor to select a different model.");
      modelCatalog = await api("/api/model-settings", {id: dialog.dataset.modelId, settings});
      storeValue(defaultModelKey, modelCatalog.default);
      renderModelCatalog();
      dialog.close();
      await refresh(true);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      save.disabled = false;
    }
  });
  $("#request-context").addEventListener("click", (event) => {
    if (event.target.closest("#prompt-edit-cancel")) {
      promptEdit = null;
      renderRequestContext();
      return;
    }
    if (!event.target.closest("#prompt-edit-button")) return;
    if (state?.busy || state?.pending_edit || edits.size) {
      showNotice("Finish the current model call or message edit first.", true);
      return;
    }
    const first = state?.entries?.[0];
    if (!first) return;
    const instructions = JSON.parse(first.current_text).instructions;
    if (typeof instructions !== "string") {
      showNotice("This request has no text system prompt to edit.", true);
      return;
    }
    promptEdit = {traceId: traces.active, id: first.id, revision: first.revision, text: instructions};
    renderRequestContext();
    $("#prompt-edit-form textarea").focus();
  });
  $("#request-context").addEventListener("input", (event) => {
    if (promptEdit && event.target.matches("#prompt-edit-form textarea")) promptEdit.text = event.target.value;
  });
  $("#request-context").addEventListener("submit", async (event) => {
    if (event.target.id !== "prompt-edit-form" || !promptEdit) return;
    event.preventDefault();
    const edit = {...promptEdit};
    const save = event.target.querySelector("button[type=submit]");
    save.disabled = true;
    try {
      await api("/api/system-prompt", {trace_id: edit.traceId, revision: edit.revision,
        instructions: edit.text});
      promptEdit = null;
      await refresh(true);
    } catch (failure) {
      showNotice(failure.message, true);
      save.disabled = false;
    }
  });
  function setSettingsOpen(open) {
    settingsPanel.hidden = !open;
    settingsButton.setAttribute("aria-expanded", String(open));
    if (!open) setDefaultModelMenuOpen(false);
  }
  settingsButton.addEventListener("click", () => {
    const opening = settingsPanel.hidden;
    setSettingsOpen(opening);
    if (opening) loadModelCatalog().catch((error) => showNotice(error.message, true));
  });
  document.addEventListener("pointerdown", (event) => {
    if (!settingsPanel.hidden && !event.target.closest(".settings-wrap")) setSettingsOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !settingsPanel.hidden) {
      setSettingsOpen(false);
      settingsButton.focus();
    }
  });
  $("#trace-select").addEventListener("click", () => setTraceMenuOpen($("#trace-menu").hidden));
  $("#trace-menu").addEventListener("click", (event) => {
    const rename = event.target.closest(".trace-row-rename");
    if (rename) {
      setTraceMenuOpen(false);
      traceRenameId = rename.closest(".trace-row")?.querySelector(".trace-choice")?.dataset.traceId;
      const current = traces?.traces.find((trace) => trace.id === traceRenameId);
      if (!current || switchingTrace) return;
      $("#trace-rename-input").value = current.name;
      $("#trace-rename-error").hidden = true;
      $("#trace-rename-dialog").showModal();
      $("#trace-rename-input").focus();
      $("#trace-rename-input").select();
      return;
    }
    const choice = event.target.closest(".trace-choice");
    if (choice) {
      setTraceMenuOpen(false);
      selectTrace(choice.dataset.traceId);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!$("#trace-menu").hidden && !event.target.closest(".trace-picker")) setTraceMenuOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#trace-menu").hidden) {
      setTraceMenuOpen(false);
      $("#trace-select").focus();
    }
  });
  $("#trace-rename-cancel").addEventListener("click", () => $("#trace-rename-dialog").close());
  $("#trace-rename-dialog").addEventListener("close", () => { traceRenameId = null; });
  $("#trace-rename-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#trace-rename-input");
    const name = input.value.trim();
    const current = traces?.traces.find((trace) => trace.id === traceRenameId);
    if (!current || switchingTrace) return;
    if (name === current.name) {
      $("#trace-rename-dialog").close();
      return;
    }
    const error = $("#trace-rename-error");
    const save = $("#trace-rename-save");
    save.disabled = true;
    error.hidden = true;
    try {
      await finishEdits();
      await api("/api/rename-trace", {id: traceRenameId, name});
      await loadTraces();
      $("#trace-rename-dialog").close();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      save.disabled = false;
    }
  });
  $("#view-mode").addEventListener("click", (event) => {
    const choice = event.target.closest("[data-view]");
    if (!choice || choice.dataset.view === viewMode) return;
    viewMode = choice.dataset.view;
    storeValue(viewModeKey, viewMode);
    syncViewMode();
    renderAtCurrentPosition();
  });
  $("#notice-dismiss").addEventListener("click", () => {
    dismissedNotice = $("#notice-content").textContent;
    $("#notice").hidden = true;
  });
  $("#stream").addEventListener("scroll", (event) => {
    if (event.target === $("#stream")) queueVisiblePreviews();
    updateRailThumb();
    scheduleScrollSave();
  }, {capture: true, passive: true});
  $("#rail-track").addEventListener("click", (event) => {
    const dot = event.target.closest(".rail-point");
    if (dot) { jump(dot.dataset.message); return; }
    const track = $("#rail-track");
    const fraction = Math.max(0, Math.min(1, (event.clientY - track.getBoundingClientRect().top) / track.clientHeight));
    const scroller = $("#stream");
    scroller.scrollTop = fraction * scroller.scrollHeight - scroller.clientHeight / 2;
  });
  // Boundary requests can contain long repeated histories. Populate on expansion only.
  $("#messages").addEventListener("toggle", (event) => {
    const details = event.target;
    if (!details.matches?.("details.session-context") || !details.open) return;
    const entry = state.entries.find((item) => item.id === Number(details.dataset.entryId));
    if (!entry) return;
    const raw = edits.get(entry.id) ?? entry.current_text;
    try { details.querySelector("pre").textContent = JSON.stringify(JSON.parse(raw), null, 2); }
    catch { details.querySelector("pre").textContent = raw; }
    scheduleRailLayout();
  }, true);
  const railObserver = new ResizeObserver(scheduleRailLayout);
  railObserver.observe($("#stream"));
  railObserver.observe($("#messages"));
  railObserver.observe($("#request-context"));
  railObserver.observe($("#request-tools"));
  window.addEventListener("pagehide", () => {
    clearTimeout(scrollSaveTimer);
    saveScrollPosition();
  });
  syncViewMode();
  loadTraces().then(async () => {
    await loadModelCatalog().catch((error) => showNotice(error.message, true));
    loadCollapsePreferences(traces.active);
    await loadRailPoints();
    await refresh(true);
    if (!restoreScrollPosition()) {
      const fromHash = Number(location.hash.replace("#m-", ""));
      if (fromHash) jump(fromHash);
    }
    scrollPersistenceSuspended = false;
  }).catch((error) => showNotice(error.message, true));
  setInterval(() => { if (!switchingTrace) refresh(); }, 1100);
  setInterval(() => { if (!switchingTrace) loadRailPoints().catch((error) => showNotice(error.message, true)); }, 10000);
  setInterval(updateSaveStatus, 1000);
})();
