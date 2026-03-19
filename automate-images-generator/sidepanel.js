const {
  STORAGE_KEY,
  ACTIVE_ITEM_ID_KEY,
  TAB_KEY,
  LEGACY_SELECTED_INDEX_KEY,
  AUTOMATION_STATE_KEY,
  AUTOMATION_LOG_KEY,
  STATUS,
  SUBSTATUS,
  AUTOMATION_STATUS,
  AUTOMATION_MODE,
  defaultAutomationState,
  sanitizeAutomationState,
  normalizeStoredItems,
  mergeImportedPrompts,
  resolveStoredTab,
  sanitizeStatus,
  getCounts,
  getItemsForTab,
  getFirstItemIdForTab,
  resolveActiveItemId,
  getItemLabel,
  getItemStatusLabel,
  isVisiblePendingItem,
  isChatGptUrl
} = QueueShared;

const fileInput = document.getElementById("fileInput");
const filePicker = document.getElementById("filePicker");
const clearButton = document.getElementById("clearButton");
const runCurrentButton = document.getElementById("runCurrentButton");
const runQueueButton = document.getElementById("runQueueButton");
const pauseAutomationButton = document.getElementById("pauseAutomationButton");
const resumeAutomationButton = document.getElementById("resumeAutomationButton");
const automationSummary = document.getElementById("automationSummary");
const automationBadge = document.getElementById("automationBadge");
const promptList = document.getElementById("promptList");
const listTitle = document.getElementById("listTitle");
const promptCount = document.getElementById("promptCount");
const itemPosition = document.getElementById("itemPosition");
const statusMessage = document.getElementById("statusMessage");
const clearLogsButton = document.getElementById("clearLogsButton");
const debugLogText = document.getElementById("debugLogText");
const totalCount = document.getElementById("totalCount");
const pendingCount = document.getElementById("pendingCount");
const okCount = document.getElementById("okCount");
const pendingTabCount = document.getElementById("pendingTabCount");
const okTabCount = document.getElementById("okTabCount");
const prevItemButton = document.getElementById("prevItemButton");
const nextItemButton = document.getElementById("nextItemButton");
const tabButtons = Array.from(document.querySelectorAll("[data-tab]"));

let items = [];
let activeItemId = null;
let currentTab = STATUS.PENDING;
let automationState = defaultAutomationState();
let localStatusMessage = "Nenhum arquivo importado.";
let automationLogs = [];
let waitCountdownTimerId = null;

initialize();

fileInput.addEventListener("change", handleFileImport);
clearButton.addEventListener("click", clearItems);
runCurrentButton.addEventListener("click", () => {
  void startAutomation(AUTOMATION_MODE.SINGLE);
});
runQueueButton.addEventListener("click", () => {
  void startAutomation(AUTOMATION_MODE.QUEUE);
});
pauseAutomationButton.addEventListener("click", () => {
  void pauseAutomation();
});
resumeAutomationButton.addEventListener("click", () => {
  void resumeAutomation();
});
clearLogsButton.addEventListener("click", () => {
  void clearAutomationLogs();
});
promptList.addEventListener("click", handleListClick);
prevItemButton.addEventListener("click", () => {
  void navigateActiveItem(-1);
});
nextItemButton.addEventListener("click", () => {
  void navigateActiveItem(1);
});

for (const button of tabButtons) {
  button.addEventListener("click", () => {
    void setTab(button.dataset.tab || STATUS.PENDING);
  });
}

chrome.storage.onChanged.addListener((_changes, areaName) => {
  if (areaName !== "local") {
    return;
  }

  void refreshStateFromStorage();
});

async function initialize() {
  await refreshStateFromStorage();
}

async function refreshStateFromStorage() {
  const storedData = await chrome.storage.local.get([
    STORAGE_KEY,
    ACTIVE_ITEM_ID_KEY,
    TAB_KEY,
    LEGACY_SELECTED_INDEX_KEY,
    AUTOMATION_STATE_KEY,
    AUTOMATION_LOG_KEY
  ]);

  items = normalizeStoredItems(storedData[STORAGE_KEY]);
  currentTab = resolveStoredTab(storedData[TAB_KEY]);
  automationState = sanitizeAutomationState(storedData[AUTOMATION_STATE_KEY]);
  automationLogs = normalizeAutomationLogs(storedData[AUTOMATION_LOG_KEY]);

  const legacySelectedIndex = Number.isInteger(storedData[LEGACY_SELECTED_INDEX_KEY])
    ? storedData[LEGACY_SELECTED_INDEX_KEY]
    : -1;

  activeItemId = resolveActiveItemId(items, storedData[ACTIVE_ITEM_ID_KEY], legacySelectedIndex);

  if (storedData[LEGACY_SELECTED_INDEX_KEY] !== undefined) {
    await chrome.storage.local.remove(LEGACY_SELECTED_INDEX_KEY);
  }

  render();
}

async function handleFileImport(event) {
  if (!isAutomationIdle()) {
    localStatusMessage = "Pausa ou finalize a automacao antes de importar outro arquivo.";
    render();
    fileInput.value = "";
    return;
  }

  const [file] = event.target.files || [];

  if (!file) {
    return;
  }

  const fileContent = await file.text();
  const importedPrompts = fileContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (importedPrompts.length === 0) {
    localStatusMessage = "O arquivo esta vazio ou nao possui linhas validas.";
    render();
    fileInput.value = "";
    return;
  }

  items = mergeImportedPrompts(importedPrompts, items);
  currentTab = STATUS.PENDING;
  activeItemId = getFirstItemIdForTab(items, STATUS.PENDING);

  await persistQueueState();

  localStatusMessage = `${getCounts(items).pending} prompt(s) pendente(s) carregado(s).`;
  fileInput.value = "";
  render();
}

async function clearItems() {
  if (!isAutomationIdle()) {
    localStatusMessage = "Pausa ou finalize a automacao antes de limpar a lista.";
    render();
    return;
  }

  items = [];
  activeItemId = null;
  currentTab = STATUS.PENDING;

  await chrome.storage.local.remove([
    STORAGE_KEY,
    ACTIVE_ITEM_ID_KEY,
    TAB_KEY
  ]);

  localStatusMessage = "Lista removida.";
  render();
}

async function handleListClick(event) {
  const target = event.target;

  if (!(target instanceof HTMLElement)) {
    return;
  }

  const actionButton = target.closest("[data-action]");

  if (!(actionButton instanceof HTMLButtonElement)) {
    return;
  }

  const itemId = actionButton.dataset.id;

  if (!itemId) {
    return;
  }

  switch (actionButton.dataset.action) {
    case "paste":
      await pastePrompt(itemId);
      return;
    case "mark-ok":
      await updateItemStatus(itemId, STATUS.OK);
      return;
    case "mark-pending":
      await updateItemStatus(itemId, STATUS.PENDING);
      return;
    case "save-adjustment":
      await saveAdjustment(itemId, false);
      return;
    case "resume-adjustment":
      await saveAdjustment(itemId, true);
      return;
    default:
      return;
  }
}

async function startAutomation(mode) {
  const targetItem = getCurrentAutomatableItem();

  if (mode === AUTOMATION_MODE.SINGLE && !targetItem) {
    localStatusMessage = "Selecione um item pendente para automatizar.";
    render();
    return;
  }

  if (mode === AUTOMATION_MODE.QUEUE && getCounts(items).pending === 0) {
    localStatusMessage = "Nao ha itens pendentes para automatizar.";
    render();
    return;
  }

  const response = await chrome.runtime.sendMessage({
    type: "START_AUTOMATION",
    payload: {
      mode,
      itemId: targetItem ? targetItem.id : activeItemId
    }
  });

  if (!response?.ok) {
    localStatusMessage = response?.error || "Nao foi possivel iniciar a automacao.";
    render();
    return;
  }

  localStatusMessage = mode === AUTOMATION_MODE.QUEUE
    ? "Automacao da fila iniciada."
    : "Automacao do item atual iniciada.";
  render();
}

async function pauseAutomation() {
  const response = await chrome.runtime.sendMessage({
    type: "PAUSE_AUTOMATION"
  });

  if (!response?.ok) {
    localStatusMessage = response?.error || "Nao foi possivel pausar a automacao.";
    render();
    return;
  }

  localStatusMessage = "Automacao pausada.";
  render();
}

async function resumeAutomation() {
  const response = await chrome.runtime.sendMessage({
    type: "RESUME_AUTOMATION"
  });

  if (!response?.ok) {
    localStatusMessage = response?.error || "Nao foi possivel retomar a automacao.";
    render();
    return;
  }

  localStatusMessage = "Automacao retomada.";
  render();
}

async function pastePrompt(itemId) {
  if (!isAutomationIdle()) {
    localStatusMessage = "Acoes manuais ficam bloqueadas enquanto a automacao estiver ativa.";
    render();
    return;
  }

  const item = items.find((entry) => entry.id === itemId);

  if (!item) {
    localStatusMessage = "Item nao encontrado.";
    render();
    return;
  }

  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!activeTab?.id || !isChatGptUrl(activeTab.url)) {
    localStatusMessage = "Abra uma aba do ChatGPT para colar o prompt.";
    render();
    return;
  }

  try {
    let response;

    try {
      response = await chrome.tabs.sendMessage(activeTab.id, {
        type: "PASTE_PROMPT",
        payload: {
          prompt: item.prompt
        }
      });
    } catch (_error) {
      await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        files: ["content.js"]
      });

      response = await chrome.tabs.sendMessage(activeTab.id, {
        type: "PASTE_PROMPT",
        payload: {
          prompt: item.prompt
        }
      });
    }

    if (!response?.ok) {
      localStatusMessage = response?.error || "Nao foi possivel colar o prompt.";
      render();
      return;
    }

    activeItemId = itemId;
    await chrome.storage.local.set({ [ACTIVE_ITEM_ID_KEY]: activeItemId });
    localStatusMessage = `${getItemLabel(item)} colado no campo do ChatGPT.`;
    render();
  } catch (_error) {
    localStatusMessage = "Nao foi possivel acessar a aba do ChatGPT.";
    render();
  }
}

async function updateItemStatus(itemId, nextStatus) {
  if (isAutomationBusy()) {
    localStatusMessage = "Acoes manuais ficam bloqueadas enquanto a automacao estiver ativa.";
    render();
    return;
  }

  const currentItem = items.find((item) => item.id === itemId);

  if (!currentItem) {
    localStatusMessage = "Item nao encontrado.";
    render();
    return;
  }

  items = items.map((item) => {
    if (item.id !== itemId) {
      return item;
    }

    return {
      ...item,
      status: nextStatus,
      substatus: "",
      lastError: null,
      updatedAt: new Date().toISOString()
    };
  });

  const wasPausedCurrentItem = automationState.status === AUTOMATION_STATUS.PAUSED
    && automationState.itemId === itemId;

  if (wasPausedCurrentItem) {
    automationState = defaultAutomationState();
  }

  activeItemId = getFirstItemIdForTab(items, currentTab) || activeItemId;
  await chrome.storage.local.set({
    [STORAGE_KEY]: items,
    [ACTIVE_ITEM_ID_KEY]: activeItemId,
    [TAB_KEY]: currentTab,
    [AUTOMATION_STATE_KEY]: automationState
  });

  localStatusMessage = nextStatus === STATUS.OK
    ? `${getItemLabel(currentItem)} movida para OK.`
    : `${getItemLabel(currentItem)} voltou para pendentes.`;
  render();
}

async function saveAdjustment(itemId, shouldResume) {
  const item = items.find((entry) => entry.id === itemId);

  if (!item) {
    localStatusMessage = "Item de ajuste nao encontrado.";
    render();
    return;
  }

  const textArea = promptList.querySelector(`[data-adjustment-input][data-id="${itemId}"]`);
  const nextPrompt = textArea instanceof HTMLTextAreaElement ? textArea.value.trim() : item.prompt.trim();

  if (!nextPrompt) {
    localStatusMessage = "Digite o novo prompt antes de salvar.";
    render();
    return;
  }

  items = items.map((entry) => {
    if (entry.id !== itemId) {
      return entry;
    }

    return {
      ...entry,
      prompt: nextPrompt,
      updatedAt: new Date().toISOString()
    };
  });

  await persistQueueState();

  if (!shouldResume) {
    localStatusMessage = `${getItemLabel(item)} ajustada e salva.`;
    render();
    return;
  }

  await resumeAutomation();
}

async function setTab(nextTab) {
  currentTab = sanitizeStatus(nextTab) || STATUS.PENDING;
  activeItemId = getFirstItemIdForTab(items, currentTab) || activeItemId;
  await chrome.storage.local.set({ [TAB_KEY]: currentTab, [ACTIVE_ITEM_ID_KEY]: activeItemId });
  render();
}

async function navigateActiveItem(step) {
  const tabItems = getItemsForTab(items, currentTab);

  if (tabItems.length === 0) {
    return;
  }

  const activeIndex = getActiveIndexForTab(tabItems);
  const nextIndex = Math.min(tabItems.length - 1, Math.max(0, activeIndex + step));

  if (nextIndex === activeIndex) {
    return;
  }

  activeItemId = tabItems[nextIndex].id;
  await chrome.storage.local.set({ [ACTIVE_ITEM_ID_KEY]: activeItemId });
  localStatusMessage = `${getItemLabel(tabItems[nextIndex])} selecionada.`;
  render();
}

async function persistQueueState() {
  await chrome.storage.local.set({
    [STORAGE_KEY]: items,
    [ACTIVE_ITEM_ID_KEY]: activeItemId,
    [TAB_KEY]: currentTab
  });
}

async function clearAutomationLogs() {
  automationLogs = [];
  await chrome.storage.local.set({
    [AUTOMATION_LOG_KEY]: []
  });
  localStatusMessage = "Console limpo.";
  render();
}

function render() {
  const counts = getCounts(items);
  const tabItems = getItemsForTab(items, currentTab);
  const activeIndex = getActiveIndexForTab(tabItems);
  const activeTabItem = activeIndex >= 0 ? tabItems[activeIndex] : null;
  const visibleItems = currentTab === STATUS.PENDING
    ? (activeTabItem ? [activeTabItem] : [])
    : tabItems;

  totalCount.textContent = String(counts.pending + counts.ok);
  pendingCount.textContent = String(counts.pending);
  okCount.textContent = String(counts.ok);
  pendingTabCount.textContent = String(counts.pending);
  okTabCount.textContent = String(counts.ok);

  listTitle.textContent = currentTab === STATUS.PENDING ? "Proximo pendente" : "Itens OK";
  promptCount.textContent = currentTab === STATUS.PENDING
    ? `${counts.pending} pendente${counts.pending === 1 ? "" : "s"}`
    : `${counts.ok} ${counts.ok === 1 ? "item" : "itens"}`;
  itemPosition.textContent = tabItems.length === 0 || activeIndex < 0
    ? "0/0"
    : `${activeIndex + 1}/${tabItems.length}`;
  prevItemButton.disabled = activeIndex <= 0;
  nextItemButton.disabled = activeIndex === -1 || activeIndex >= tabItems.length - 1;

  renderAutomationState();
  statusMessage.textContent = buildStatusMessage();
  renderDebugLogs();
  syncWaitCountdownTimer();

  for (const button of tabButtons) {
    const isActive = button.dataset.tab === currentTab;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  }

  if (counts.pending + counts.ok === 0) {
    promptList.innerHTML = `
      <li class="empty-state">
        Importe um arquivo com 1 prompt por linha para acompanhar a fila de imagens.
      </li>
    `;
    return;
  }

  if (visibleItems.length === 0) {
    promptList.innerHTML = `
      <li class="empty-state">
        ${currentTab === STATUS.PENDING
          ? "Nenhuma imagem pendente."
          : "Nenhuma imagem marcada como OK ainda."}
      </li>
    `;
    return;
  }

  promptList.innerHTML = visibleItems
    .map((item) => renderItem(item))
    .join("");

  if (currentTab === STATUS.OK && activeTabItem) {
    const activeElement = promptList.querySelector(`[data-item-id="${activeTabItem.id}"]`);
    activeElement?.scrollIntoView({ block: "nearest" });
  }
}

function renderAutomationState() {
  const activeItem = items.find((item) => item.id === automationState.itemId) || null;
  const hasPendingItems = getCounts(items).pending > 0;
  const currentPendingItem = getCurrentAutomatableItem();
  const automationBusy = isAutomationBusy();
  const inputsLocked = automationState.status !== AUTOMATION_STATUS.IDLE;

  fileInput.disabled = inputsLocked;
  clearButton.disabled = inputsLocked;
  filePicker.classList.toggle("disabled", inputsLocked);

  runCurrentButton.disabled = automationBusy || !currentPendingItem;
  runQueueButton.disabled = automationBusy || !hasPendingItems;
  pauseAutomationButton.disabled = !automationBusy;
  resumeAutomationButton.disabled = automationState.status !== AUTOMATION_STATUS.PAUSED;

  automationBadge.textContent = getAutomationBadgeText();
  automationBadge.className = `automation-badge ${automationState.status}`;
  automationSummary.textContent = getAutomationSummary(activeItem);
}

function renderItem(item) {
  const activeClass = item.id === activeItemId ? " active" : "";
  const badgeClass = getBadgeClass(item);

  return `
    <li class="prompt-item status-${item.status}${activeClass}" data-item-id="${item.id}">
      <div class="item-head">
        <span class="prompt-number">${escapeHtml(getItemLabel(item))}</span>
        <span class="status-badge ${badgeClass}">${escapeHtml(getItemStatusLabel(item))}</span>
      </div>

      <p class="prompt-text">${escapeHtml(item.prompt)}</p>

      ${renderItemNotes(item)}

      <div class="item-actions">
        ${renderItemActions(item)}
      </div>
    </li>
  `;
}

function renderItemNotes(item) {
  const notes = [];

  if (item.lastError) {
    notes.push(`<p class="item-note error-note">${escapeHtml(item.lastError)}</p>`);
  }

  if (item.downloadFilename) {
    notes.push(`<p class="item-note success-note">Baixado como ${escapeHtml(item.downloadFilename)}</p>`);
  }

  return notes.join("");
}

function renderItemActions(item) {
  const disableManualActions = isAutomationBusy();

  if (item.status === STATUS.OK) {
    return `
      <div class="ok-actions">
        <button
          class="paste-action"
          type="button"
          data-action="paste"
          data-id="${item.id}"
          ${disableManualActions ? "disabled" : ""}
        >
          Colar no ChatGPT
        </button>

        <button
          class="reopen-action"
          type="button"
          data-action="mark-pending"
          data-id="${item.id}"
          ${disableManualActions ? "disabled" : ""}
        >
          Voltar para pendentes
        </button>
      </div>
    `;
  }

  if (item.substatus === SUBSTATUS.NEEDS_ADJUSTMENT) {
    return `
      <div class="adjustment-block">
        <label class="adjustment-label" for="adjustment-${item.id}">
          Ajuste o prompt antes de retomar
        </label>
        <textarea
          id="adjustment-${item.id}"
          class="adjustment-input"
          data-adjustment-input
          data-id="${item.id}"
          rows="5"
        >${escapeHtml(item.prompt)}</textarea>

        <div class="adjustment-actions">
          <button
            class="secondary-action"
            type="button"
            data-action="save-adjustment"
            data-id="${item.id}"
          >
            Salvar ajuste
          </button>

          <button
            class="paste-action"
            type="button"
            data-action="resume-adjustment"
            data-id="${item.id}"
          >
            Retomar
          </button>
        </div>
      </div>
    `;
  }

  return `
    <div class="pending-actions">
      <button
        class="paste-action"
        type="button"
        data-action="paste"
        data-id="${item.id}"
        ${disableManualActions ? "disabled" : ""}
      >
        Colar no ChatGPT
      </button>

      <button
        class="mark-ok-action"
        type="button"
        data-action="mark-ok"
        data-id="${item.id}"
        ${disableManualActions ? "disabled" : ""}
      >
        Marcar como OK
      </button>
    </div>
  `;
}

function renderDebugLogs() {
  if (!(debugLogText instanceof HTMLTextAreaElement)) {
    return;
  }

  if (!Array.isArray(automationLogs) || automationLogs.length === 0) {
    debugLogText.value = "Nenhum evento registrado ainda.";
    return;
  }

  debugLogText.value = automationLogs
    .map((entry) => {
      const level = getLogLevelClass(entry.level);
      const context = typeof entry.context === "string" && entry.context ? entry.context : "automacao";
      const message = typeof entry.message === "string" && entry.message ? entry.message : "(sem mensagem)";

      return `[${formatLogTime(entry.timestamp)}] [${level}] [${context}] ${message}`;
    })
    .join("\n");

  debugLogText.scrollTop = 0;
}

function getCurrentAutomatableItem() {
  const pendingItems = getItemsForTab(items, STATUS.PENDING);

  if (pendingItems.length === 0) {
    return null;
  }

  if (currentTab !== STATUS.PENDING) {
    return pendingItems[0];
  }

  return pendingItems[getActiveIndexForTab(pendingItems)] || pendingItems[0];
}

function getActiveIndexForTab(tabItems) {
  if (tabItems.length === 0) {
    return -1;
  }

  const activeIndex = tabItems.findIndex((item) => item.id === activeItemId);
  return activeIndex >= 0 ? activeIndex : 0;
}

function isAutomationIdle() {
  return automationState.status === AUTOMATION_STATUS.IDLE;
}

function isAutomationBusy() {
  return automationState.status === AUTOMATION_STATUS.RUNNING
    || automationState.status === AUTOMATION_STATUS.WAITING;
}

function getAutomationBadgeText() {
  switch (automationState.status) {
    case AUTOMATION_STATUS.RUNNING:
      return "Rodando";
    case AUTOMATION_STATUS.WAITING:
      return "Aguardando";
    case AUTOMATION_STATUS.PAUSED:
      return "Pausada";
    default:
      return "Parada";
  }
}

function getAutomationSummary(activeItem) {
  if (automationState.status === AUTOMATION_STATUS.RUNNING && activeItem) {
    const modeLabel = automationState.mode === AUTOMATION_MODE.QUEUE ? "Fila" : "Item atual";
    return `${modeLabel} em execucao em ${getItemLabel(activeItem)}.`;
  }

  if (automationState.status === AUTOMATION_STATUS.WAITING && activeItem) {
    const remainingLabel = formatRemainingTime(automationState.waitUntil);
    const waitUntilLabel = Number.isFinite(automationState.waitUntil)
      ? new Date(automationState.waitUntil).toLocaleTimeString("pt-BR", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit"
        })
      : "instantes";

    return `${getItemLabel(activeItem)} aguardando nova tentativa em ${remainingLabel} (${waitUntilLabel}).`;
  }

  if (automationState.status === AUTOMATION_STATUS.PAUSED) {
    return automationState.pauseReason || "Automacao pausada.";
  }

  return "Use os botoes abaixo para automatizar o item atual ou a fila inteira.";
}

function buildStatusMessage() {
  if (automationState.status === AUTOMATION_STATUS.RUNNING
    || automationState.status === AUTOMATION_STATUS.WAITING
    || automationState.status === AUTOMATION_STATUS.PAUSED) {
    return getAutomationSummary(items.find((item) => item.id === automationState.itemId) || null);
  }

  return localStatusMessage;
}

function syncWaitCountdownTimer() {
  const shouldTick = automationState.status === AUTOMATION_STATUS.WAITING
    && Number.isFinite(automationState.waitUntil);

  if (shouldTick && !waitCountdownTimerId) {
    waitCountdownTimerId = window.setInterval(() => {
      if (automationState.status !== AUTOMATION_STATUS.WAITING || !Number.isFinite(automationState.waitUntil)) {
        clearWaitCountdownTimer();
        return;
      }

      automationSummary.textContent = getAutomationSummary(items.find((item) => item.id === automationState.itemId) || null);
      statusMessage.textContent = buildStatusMessage();
    }, 1000);
    return;
  }

  if (!shouldTick) {
    clearWaitCountdownTimer();
  }
}

function clearWaitCountdownTimer() {
  if (!waitCountdownTimerId) {
    return;
  }

  window.clearInterval(waitCountdownTimerId);
  waitCountdownTimerId = null;
}

function formatRemainingTime(waitUntil) {
  if (!Number.isFinite(waitUntil)) {
    return "instantes";
  }

  const remainingMs = Math.max(0, waitUntil - Date.now());
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (minutes > 0) {
    return `${minutes}min ${String(seconds).padStart(2, "0")}s`;
  }

  return `${seconds}s`;
}

function getBadgeClass(item) {
  if (item.status === STATUS.OK) {
    return "ok";
  }

  switch (item.substatus) {
    case SUBSTATUS.RUNNING:
      return "running";
    case SUBSTATUS.WAITING:
      return "waiting";
    case SUBSTATUS.RETRYING:
      return "retrying";
    case SUBSTATUS.NEEDS_ADJUSTMENT:
      return "needs-adjustment";
    case SUBSTATUS.PAUSED:
      return "paused";
    default:
      return "pending";
  }
}

function normalizeAutomationLogs(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => {
      if (!entry || typeof entry !== "object") {
        return null;
      }

      return {
        id: typeof entry.id === "string" && entry.id ? entry.id : crypto.randomUUID(),
        level: typeof entry.level === "string" ? entry.level : "info",
        context: typeof entry.context === "string" ? entry.context : "automacao",
        message: typeof entry.message === "string" ? entry.message : "",
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : new Date().toISOString()
      };
    })
    .filter(Boolean)
    .slice(0, 80);
}

function getLogLevelClass(level) {
  if (level === "error") {
    return "error";
  }

  if (level === "success") {
    return "success";
  }

  return "info";
}

function formatLogTime(timestamp) {
  const date = new Date(timestamp);

  if (Number.isNaN(date.getTime())) {
    return "--:--:--";
  }

  return date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
