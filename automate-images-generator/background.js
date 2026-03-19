importScripts("shared.js");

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
  WAIT_KIND,
  defaultAutomationState,
  sanitizeAutomationState,
  normalizeStoredItems,
  resolveStoredTab,
  resolveActiveItemId,
  getFirstItemIdForTab,
  getItemLabel,
  createAdjustmentItem,
  isVisiblePendingItem,
  isChatGptUrl
} = QueueShared;

const WAIT_ALARM_NAME = "image-prompt-queue.wait";
const TIMEOUT_ALARM_NAME = "image-prompt-queue.timeout";
const TIMEOUT_MS = 6 * 60 * 1000;
const TIMEOUT_RETRY_DELAY_MS = 60 * 1000;
const COOLDOWN_BUFFER_MS = 10 * 1000;
const PAGE_DOWNLOAD_TIMEOUT_MS = 10 * 1000;
const AUTOMATION_LOG_LIMIT = 80;

let pendingPageDownload = null;

chrome.runtime.onInstalled.addListener(() => {
  void initializeExtensionUiState();
});

chrome.runtime.onStartup.addListener(() => {
  void initializeExtensionUiState();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleRuntimeMessage(message, sender)
    .then((response) => {
      sendResponse(response);
    })
    .catch((error) => {
      console.error("Erro no service worker.", error);
      sendResponse({
        ok: false,
        error: "Erro interno da extensao."
      });
    });

  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WAIT_ALARM_NAME) {
    void handleWaitAlarm();
    return;
  }

  if (alarm.name === TIMEOUT_ALARM_NAME) {
    void handleTimeoutAlarm();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void handleTargetTabRemoved(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void syncExtensionAvailabilityForTab(tabId, typeof changeInfo.url === "string" ? changeInfo.url : tab?.url);
  void handleTargetTabUpdated(tabId, changeInfo, tab);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void syncExtensionAvailabilityForTabId(tabId);
});

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  if (shouldHandlePendingPageDownload(downloadItem)) {
    suggest({
      filename: pendingPageDownload.filename,
      conflictAction: "uniquify"
    });
  }
});

chrome.downloads.onCreated.addListener((downloadItem) => {
  if (!shouldHandlePendingPageDownload(downloadItem)) {
    return;
  }

  bindPendingPageDownloadId(downloadItem.id);
  void appendAutomationLog("info", "download", `Download criado (#${downloadItem.id}).`);
});

chrome.downloads.onChanged.addListener((downloadDelta) => {
  if (!shouldHandlePendingPageDownloadChange(downloadDelta)) {
    return;
  }

  if (downloadDelta.error?.current) {
    void appendAutomationLog("error", "download", `Download interrompido com erro: ${downloadDelta.error.current}.`);
    resolvePendingPageDownload({
      ok: false,
      error: `O download foi interrompido (${downloadDelta.error.current}).`
    });
    return;
  }

  if (downloadDelta.state?.current === "interrupted") {
    void appendAutomationLog("error", "download", "Download interrompido antes de terminar.");
    resolvePendingPageDownload({
      ok: false,
      error: "O download foi interrompido antes de terminar."
    });
    return;
  }

  if (downloadDelta.state?.current === "complete") {
    void appendAutomationLog("success", "download", `Download concluido (#${downloadDelta.id}).`);
    resolvePendingPageDownload({
      ok: true,
      filename: pendingPageDownload.filename,
      downloadId: downloadDelta.id
    });
  }
});

void initializeExtensionUiState();

async function initializeExtensionUiState() {
  await enableOpenPanelOnActionClick();

  try {
    await chrome.action.disable();
  } catch (_error) {
    // Ignorado: algumas superficies podem ainda nao estar prontas.
  }

  await syncActiveTabAvailability();
}

async function enableOpenPanelOnActionClick() {
  try {
    await chrome.sidePanel.setPanelBehavior({
      openPanelOnActionClick: true
    });
  } catch (error) {
    console.error("Nao foi possivel habilitar o side panel.", error);
  }
}

async function syncActiveTabAvailability() {
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!activeTab?.id) {
    return;
  }

  await syncExtensionAvailabilityForTab(activeTab.id, activeTab.url);
}

async function syncExtensionAvailabilityForTabId(tabId) {
  const tab = await getTab(tabId);
  await syncExtensionAvailabilityForTab(tabId, tab?.url);
}

async function syncExtensionAvailabilityForTab(tabId, url) {
  if (!Number.isInteger(tabId)) {
    return;
  }

  const enabled = isChatGptUrl(url);

  try {
    if (enabled) {
      await chrome.action.enable(tabId);
    } else {
      await chrome.action.disable(tabId);
    }
  } catch (_error) {
    // Ignorado: a acao pode ainda nao estar disponivel para a aba.
  }

  try {
    await chrome.sidePanel.setOptions({
      tabId,
      path: "sidepanel.html",
      enabled
    });
  } catch (error) {
    console.error("Nao foi possivel atualizar a disponibilidade do side panel.", error);
  }
}

async function handleRuntimeMessage(message, sender) {
  switch (message?.type) {
    case "START_AUTOMATION":
      return startAutomation(message.payload?.mode, message.payload?.itemId);
    case "PAUSE_AUTOMATION":
      return pauseAutomation("Automacao pausada manualmente.");
    case "RESUME_AUTOMATION":
      return resumeAutomation();
    case "AUTOMATION_EVENT":
      return handleAutomationEvent(message.payload, sender);
    default:
      return {
        ok: false,
        error: "Mensagem desconhecida."
      };
  }
}

async function loadState() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEY,
    ACTIVE_ITEM_ID_KEY,
    TAB_KEY,
    LEGACY_SELECTED_INDEX_KEY,
    AUTOMATION_STATE_KEY
  ]);

  const items = normalizeStoredItems(stored[STORAGE_KEY]);
  const activeItemId = resolveActiveItemId(
    items,
    stored[ACTIVE_ITEM_ID_KEY],
    Number.isInteger(stored[LEGACY_SELECTED_INDEX_KEY]) ? stored[LEGACY_SELECTED_INDEX_KEY] : -1
  );

  return {
    items,
    activeItemId,
    currentTab: resolveStoredTab(stored[TAB_KEY]),
    automationState: sanitizeAutomationState(stored[AUTOMATION_STATE_KEY])
  };
}

async function persistState(snapshot) {
  await chrome.storage.local.set({
    [STORAGE_KEY]: snapshot.items,
    [ACTIVE_ITEM_ID_KEY]: snapshot.activeItemId,
    [TAB_KEY]: snapshot.currentTab,
    [AUTOMATION_STATE_KEY]: snapshot.automationState
  });
}

async function appendAutomationLog(level, context, message) {
  const entry = {
    id: crypto.randomUUID(),
    level: level === "error" || level === "success" ? level : "info",
    context: typeof context === "string" && context ? context : "automacao",
    message: typeof message === "string" && message ? message : "(sem mensagem)",
    timestamp: nowIso()
  };

  const stored = await chrome.storage.local.get(AUTOMATION_LOG_KEY);
  const existing = Array.isArray(stored[AUTOMATION_LOG_KEY]) ? stored[AUTOMATION_LOG_KEY] : [];

  await chrome.storage.local.set({
    [AUTOMATION_LOG_KEY]: [entry, ...existing].slice(0, AUTOMATION_LOG_LIMIT)
  });
}

async function clearAutomationAlarms() {
  await chrome.alarms.clear(WAIT_ALARM_NAME);
  await chrome.alarms.clear(TIMEOUT_ALARM_NAME);
}

async function startAutomation(mode, requestedItemId, options = {}) {
  const normalizedMode = mode === AUTOMATION_MODE.QUEUE ? AUTOMATION_MODE.QUEUE : AUTOMATION_MODE.SINGLE;
  const snapshot = options.snapshot || await loadState();

  if (!options.allowRestart
    && (snapshot.automationState.status === AUTOMATION_STATUS.RUNNING
      || snapshot.automationState.status === AUTOMATION_STATUS.WAITING)) {
    return {
      ok: false,
      error: "Ja existe uma automacao em andamento."
    };
  }

  const tabId = Number.isInteger(options.tabId)
    ? options.tabId
    : await resolveTargetTabId(snapshot.automationState.tabId);

  if (!Number.isInteger(tabId)) {
    return {
      ok: false,
      error: "Abra uma aba do ChatGPT para iniciar a automacao."
    };
  }

  const tab = await getTab(tabId);

  if (!tab || !isChatGptUrl(tab.url)) {
    return {
      ok: false,
      error: "A aba alvo nao esta em https://chatgpt.com/."
    };
  }

  const targetItem = resolveStartItem(snapshot.items, requestedItemId);

  if (!targetItem) {
    return {
      ok: false,
      error: "Nenhuma imagem pendente disponivel."
    };
  }

  const retryCount = Number.isInteger(options.retryCount) && options.retryCount >= 0 ? options.retryCount : 0;
  const attemptToken = crypto.randomUUID();
  const nextItems = updateItem(snapshot.items, targetItem.id, (item) => ({
    ...item,
    substatus: retryCount > 0 ? SUBSTATUS.RETRYING : SUBSTATUS.RUNNING,
    lastError: null,
    updatedAt: nowIso()
  }));

  const nextSnapshot = {
    items: nextItems,
    activeItemId: targetItem.id,
    currentTab: STATUS.PENDING,
    automationState: {
      mode: normalizedMode,
      status: AUTOMATION_STATUS.RUNNING,
      tabId,
      itemId: targetItem.id,
      retryCount,
      waitUntil: null,
      pauseReason: null,
      waitKind: WAIT_KIND.NONE,
      attemptToken
    }
  };

  await clearAutomationAlarms();
  await persistState(nextSnapshot);
  await appendAutomationLog(
    "info",
    "automacao",
    `${normalizedMode === AUTOMATION_MODE.QUEUE ? "Fila" : "Item atual"} iniciada em ${getItemLabel(targetItem)}.`
  );

  const response = await sendToChatGptTab(tabId, {
    type: "AUTOMATION_RUN_ITEM",
    payload: {
      itemId: targetItem.id,
      prompt: targetItem.prompt,
      attemptToken
    }
  });

  if (!response?.ok) {
    await appendAutomationLog(
      "error",
      "chatgpt",
      `Falha ao enviar ${getItemLabel(targetItem)} para o ChatGPT: ${response?.error || "erro desconhecido"}.`
    );
    await pauseAutomation(
      `Nao foi possivel enviar ${getItemLabel(targetItem)}.`,
      {
        snapshot: nextSnapshot,
        itemId: targetItem.id
      }
    );

    return {
      ok: false,
      error: response?.error || "Nao foi possivel iniciar a automacao na aba do ChatGPT."
    };
  }

  chrome.alarms.create(TIMEOUT_ALARM_NAME, {
    when: Date.now() + TIMEOUT_MS
  });

  await appendAutomationLog(
    "success",
    "chatgpt",
    `${getItemLabel(targetItem)} enviada para o ChatGPT.`
  );

  return {
    ok: true
  };
}

async function pauseAutomation(reason, options = {}) {
  const snapshot = options.snapshot || await loadState();
  const itemId = typeof options.itemId === "string" && options.itemId
    ? options.itemId
    : snapshot.automationState.itemId;
  const nextItemSubstatus = typeof options.itemSubstatus === "string"
    ? options.itemSubstatus
    : SUBSTATUS.PAUSED;
  const tabId = snapshot.automationState.tabId;

  if (Number.isInteger(tabId)) {
    await sendStopToChatGptTab(tabId);
  }

  await clearAutomationAlarms();

  const nextItems = itemId
    ? updateItem(snapshot.items, itemId, (item) => ({
        ...item,
        substatus: item.substatus === SUBSTATUS.SUPERSEDED_VIOLATION ? item.substatus : nextItemSubstatus,
        lastError: reason || item.lastError,
        updatedAt: nowIso()
      }))
    : snapshot.items;

  const nextSnapshot = {
    items: nextItems,
    activeItemId: itemId || snapshot.activeItemId,
    currentTab: STATUS.PENDING,
    automationState: {
      ...snapshot.automationState,
      status: AUTOMATION_STATUS.PAUSED,
      itemId: itemId || snapshot.automationState.itemId,
      waitUntil: null,
      pauseReason: reason || snapshot.automationState.pauseReason,
      waitKind: WAIT_KIND.NONE,
      attemptToken: null
    }
  };

  await persistState(nextSnapshot);
  await appendAutomationLog(
    reason ? "error" : "info",
    "automacao",
    reason || "Automacao pausada."
  );

  return {
    ok: true,
    error: reason || null
  };
}

async function resumeAutomation() {
  const snapshot = await loadState();

  if (snapshot.automationState.status !== AUTOMATION_STATUS.PAUSED) {
    return {
      ok: false,
      error: "Nao ha automacao pausada para retomar."
    };
  }

  const targetItem = snapshot.items.find((item) => item.id === snapshot.automationState.itemId);

  if (!targetItem || !isVisiblePendingItem(targetItem)) {
    return {
      ok: false,
      error: "O item pausado nao esta mais disponivel."
    };
  }

  await appendAutomationLog("info", "automacao", `Retomando ${getItemLabel(targetItem)}.`);

  return startAutomation(snapshot.automationState.mode, targetItem.id, {
    tabId: snapshot.automationState.tabId,
    retryCount: 0,
    allowRestart: true
  });
}

async function handleAutomationEvent(payload, sender) {
  const snapshot = await loadState();

  if (snapshot.automationState.status !== AUTOMATION_STATUS.RUNNING) {
    return {
      ok: true,
      ignored: true
    };
  }

  if (Number.isInteger(snapshot.automationState.tabId)
    && sender?.tab?.id
    && sender.tab.id !== snapshot.automationState.tabId) {
    return {
      ok: true,
      ignored: true
    };
  }

  if (!payload || payload.attemptToken !== snapshot.automationState.attemptToken) {
    return {
      ok: true,
      ignored: true
    };
  }

  switch (payload.eventType) {
    case "image_ready":
      return handleImageReady(snapshot, payload.data);
    case "wait":
      return handleWaitRequired(snapshot, payload.data);
    case "violation":
      return handleViolationDetected(snapshot, payload.data);
    case "manual_interference":
      return pauseAutomation("Interferencia manual detectada na conversa atual.", {
        snapshot
      });
    default:
      return {
        ok: true,
        ignored: true
      };
  }
}

async function handleImageReady(snapshot, data) {
  const currentItem = snapshot.items.find((item) => item.id === snapshot.automationState.itemId);

  if (!currentItem) {
    return pauseAutomation("O item atual nao foi encontrado na fila.", {
      snapshot
    });
  }

  await appendAutomationLog("success", "imagem", `${getItemLabel(currentItem)} detectada na conversa.`);

  const downloadResult = await downloadGeneratedImage(
    snapshot.automationState.tabId,
    currentItem,
    data?.candidate
  );

  if (!downloadResult.ok) {
    return pauseAutomation(downloadResult.error || `Nao foi possivel baixar ${getItemLabel(currentItem)}.`, {
      snapshot,
      itemId: currentItem.id
    });
  }

  const completedItems = updateItem(snapshot.items, currentItem.id, (item) => ({
    ...item,
    status: STATUS.OK,
    substatus: SUBSTATUS.NONE,
    lastError: null,
    downloadFilename: downloadResult.filename,
    updatedAt: nowIso()
  }));

  const nextItem = snapshot.automationState.mode === AUTOMATION_MODE.QUEUE
    ? findNextPendingItemAfter(completedItems, currentItem.id)
    : null;

  const nextSnapshot = {
    items: completedItems,
    activeItemId: nextItem
      ? nextItem.id
      : getFirstItemIdForTab(completedItems, STATUS.PENDING),
    currentTab: STATUS.PENDING,
    automationState: defaultAutomationState()
  };

  await clearAutomationAlarms();
  await persistState(nextSnapshot);
  await appendAutomationLog(
    "success",
    "download",
    `${getItemLabel(currentItem)} baixada como ${downloadResult.filename}.`
  );

  if (nextItem) {
    return startAutomation(AUTOMATION_MODE.QUEUE, nextItem.id, {
      tabId: snapshot.automationState.tabId,
      retryCount: 0,
      allowRestart: true
    });
  }

  return {
    ok: true
  };
}

async function handleWaitRequired(snapshot, data) {
  const waitMs = Number.isFinite(data?.waitMs) && data.waitMs > 0
    ? data.waitMs + COOLDOWN_BUFFER_MS
    : 0;

  if (waitMs <= 0) {
    return pauseAutomation("Nao foi possivel interpretar o tempo de espera informado pelo ChatGPT.", {
      snapshot
    });
  }

  if (snapshot.automationState.retryCount >= 1) {
    return pauseAutomation("A espera/cooldown persistiu apos a tentativa automatica de retry.", {
      snapshot
    });
  }

  await appendAutomationLog(
    "info",
    "espera",
    data?.message || "ChatGPT solicitou uma espera antes da proxima tentativa."
  );

  return scheduleRetryWait(
    snapshot,
    waitMs,
    data?.message || "ChatGPT solicitou uma espera antes da proxima tentativa.",
    WAIT_KIND.COOLDOWN
  );
}

async function handleViolationDetected(snapshot, data) {
  const currentItem = snapshot.items.find((item) => item.id === snapshot.automationState.itemId);

  if (!currentItem) {
    return pauseAutomation("O item bloqueado por violacao nao foi encontrado.", {
      snapshot
    });
  }

  const currentIndex = snapshot.items.findIndex((item) => item.id === currentItem.id);
  const violationMessage = data?.message || "Prompt bloqueado por violacao.";
  await appendAutomationLog("error", "violacao", violationMessage);
  const supersededItem = {
    ...currentItem,
    substatus: SUBSTATUS.SUPERSEDED_VIOLATION,
    lastError: violationMessage,
    updatedAt: nowIso()
  };
  const adjustmentItem = createAdjustmentItem({
    ...currentItem,
    lastError: violationMessage
  }, {
    substatus: SUBSTATUS.NEEDS_ADJUSTMENT,
    lastError: violationMessage,
    updatedAt: nowIso()
  });

  const nextItems = [
    ...snapshot.items.slice(0, currentIndex),
    supersededItem,
    adjustmentItem,
    ...snapshot.items.slice(currentIndex + 1)
  ];

  const nextSnapshot = {
    items: nextItems,
    activeItemId: adjustmentItem.id,
    currentTab: STATUS.PENDING,
    automationState: {
      ...snapshot.automationState,
      status: AUTOMATION_STATUS.PAUSED,
      itemId: adjustmentItem.id,
      waitUntil: null,
      pauseReason: `${getItemLabel(currentItem)} bloqueada por violacao. Ajuste o prompt e retome.`,
      waitKind: WAIT_KIND.NONE,
      attemptToken: null
    }
  };

  if (Number.isInteger(snapshot.automationState.tabId)) {
    await sendStopToChatGptTab(snapshot.automationState.tabId);
  }

  await clearAutomationAlarms();
  await persistState(nextSnapshot);

  return {
    ok: true
  };
}

async function scheduleRetryWait(snapshot, waitMs, message, waitKind) {
  const itemId = snapshot.automationState.itemId;
  const waitUntil = Date.now() + waitMs;

  if (Number.isInteger(snapshot.automationState.tabId)) {
    await sendStopToChatGptTab(snapshot.automationState.tabId);
  }

  await clearAutomationAlarms();

  const nextItems = itemId
    ? updateItem(snapshot.items, itemId, (item) => ({
        ...item,
        substatus: SUBSTATUS.WAITING,
        lastError: message,
        updatedAt: nowIso()
      }))
    : snapshot.items;

  const nextSnapshot = {
    items: nextItems,
    activeItemId: itemId || snapshot.activeItemId,
    currentTab: STATUS.PENDING,
    automationState: {
      ...snapshot.automationState,
      status: AUTOMATION_STATUS.WAITING,
      waitUntil,
      pauseReason: message,
      waitKind,
      attemptToken: null
    }
  };

  await persistState(nextSnapshot);

  chrome.alarms.create(WAIT_ALARM_NAME, {
    when: waitUntil
  });

  return {
    ok: true
  };
}

async function handleWaitAlarm() {
  const snapshot = await loadState();

  if (snapshot.automationState.status !== AUTOMATION_STATUS.WAITING) {
    return;
  }

  const itemId = snapshot.automationState.itemId;

  if (!itemId) {
    await pauseAutomation("A espera terminou, mas nao ha item associado para retomar.");
    return;
  }

  await startAutomation(snapshot.automationState.mode, itemId, {
    tabId: snapshot.automationState.tabId,
    retryCount: snapshot.automationState.retryCount + 1,
    allowRestart: true
  });
}

async function handleTimeoutAlarm() {
  const snapshot = await loadState();

  if (snapshot.automationState.status !== AUTOMATION_STATUS.RUNNING) {
    return;
  }

  if (snapshot.automationState.retryCount >= 1) {
    await pauseAutomation("A imagem nao ficou pronta apos a tentativa automatica de retry.", {
      snapshot
    });
    return;
  }

  await appendAutomationLog("error", "timeout", "Tempo esgotado aguardando resposta do ChatGPT. Agendando retry.");
  await scheduleRetryWait(
    snapshot,
    TIMEOUT_RETRY_DELAY_MS,
    "Timeout detectado. Nova tentativa automatica em 60 segundos.",
    WAIT_KIND.TIMEOUT
  );
}

async function handleTargetTabRemoved(tabId) {
  const snapshot = await loadState();

  if (snapshot.automationState.status === AUTOMATION_STATUS.IDLE) {
    return;
  }

  if (snapshot.automationState.tabId === tabId) {
    await pauseAutomation("A aba do ChatGPT foi fechada.", {
      snapshot
    });
  }
}

async function handleTargetTabUpdated(tabId, changeInfo, tab) {
  const snapshot = await loadState();

  if (snapshot.automationState.status === AUTOMATION_STATUS.IDLE) {
    return;
  }

  if (snapshot.automationState.tabId !== tabId) {
    return;
  }

  const updatedUrl = typeof changeInfo.url === "string" ? changeInfo.url : tab?.url;

  if (updatedUrl && !isChatGptUrl(updatedUrl)) {
    await pauseAutomation("A aba alvo saiu do ChatGPT.", {
      snapshot
    });
  }
}

async function resolveTargetTabId(existingTabId) {
  if (Number.isInteger(existingTabId)) {
    const tab = await getTab(existingTabId);

    if (tab && isChatGptUrl(tab.url)) {
      return existingTabId;
    }
  }

  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (activeTab?.id && isChatGptUrl(activeTab.url)) {
    return activeTab.id;
  }

  return null;
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_error) {
    return null;
  }
}

function resolveStartItem(items, requestedItemId) {
  if (typeof requestedItemId === "string") {
    const requestedItem = items.find((item) => item.id === requestedItemId);

    if (requestedItem && isVisiblePendingItem(requestedItem)) {
      return requestedItem;
    }
  }

  return items.find((item) => isVisiblePendingItem(item)) || null;
}

function findNextPendingItemAfter(items, currentItemId) {
  const currentIndex = items.findIndex((item) => item.id === currentItemId);

  if (currentIndex === -1) {
    return items.find((item) => isVisiblePendingItem(item)) || null;
  }

  for (let index = currentIndex + 1; index < items.length; index += 1) {
    const candidate = items[index];

    if (isVisiblePendingItem(candidate)) {
      return candidate;
    }
  }

  return null;
}

function updateItem(items, itemId, updater) {
  return items.map((item) => {
    if (item.id !== itemId) {
      return item;
    }

    return updater(item);
  });
}

async function sendToChatGptTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (_error) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      });

      return await chrome.tabs.sendMessage(tabId, message);
    } catch (retryError) {
      await appendAutomationLog(
        "error",
        "chatgpt",
        retryError instanceof Error ? retryError.message : "Nao foi possivel falar com o content script."
      );
      return {
        ok: false,
        error: retryError instanceof Error ? retryError.message : "Nao foi possivel falar com o content script."
      };
    }
  }
}

async function sendStopToChatGptTab(tabId) {
  if (!Number.isInteger(tabId)) {
    return;
  }

  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "AUTOMATION_STOP"
    });
  } catch (_error) {
    // Ignorado: a aba pode ter sido fechada ou o content script pode nao estar carregado.
  }
}

async function downloadGeneratedImage(tabId, item, candidate) {
  if (!candidate || !candidate.candidateId) {
    return {
      ok: false,
      error: "Nenhuma imagem valida foi detectada para download."
    };
  }

  const filename = buildDownloadFilename(item, candidate);
  const diagnostics = [];

  if (canUseBackgroundDirectDownload(candidate.url)) {
    await appendAutomationLog("info", "download", `Tentando URL direta para ${getItemLabel(item)}.`);
    const directUrlDownload = await downloadViaChromeDownloads(candidate.url, filename);

    if (directUrlDownload.ok) {
      await appendAutomationLog("success", "download", `URL direta concluida para ${getItemLabel(item)}.`);
      return {
        ok: true,
        filename
      };
    }

    await appendAutomationLog("error", "download", `URL direta falhou: ${directUrlDownload.error || "erro desconhecido"}.`);
    diagnostics.push(`url-direta: ${directUrlDownload.error || "falhou"}`);
  } else if (isDirectDownloadUrl(candidate.url)) {
    await appendAutomationLog("info", "download", "URL direta ignorada porque o arquivo vem do asset protegido do ChatGPT.");
    diagnostics.push("url-direta: ignorada (asset protegido do ChatGPT)");
  }

  await appendAutomationLog("info", "download", `Tentando download pelo content script para ${getItemLabel(item)}.`);
  const directDownloadResponse = await triggerContentCandidateDownload(tabId, candidate.candidateId, filename);

  if (directDownloadResponse.ok) {
    await appendAutomationLog("success", "download", `Content script concluiu o download de ${getItemLabel(item)}.`);
    return {
      ok: true,
      filename
    };
  }

  await appendAutomationLog("error", "download", `Content script falhou: ${directDownloadResponse.error || "erro desconhecido"}.`);
  diagnostics.push(`content-script: ${directDownloadResponse.error || "falhou"}`);

  await appendAutomationLog("info", "download", `Tentando exportar data URL para ${getItemLabel(item)}.`);
  const exportResponse = await sendToChatGptTab(tabId, {
    type: "AUTOMATION_EXPORT_CANDIDATE",
    payload: {
      candidateId: candidate.candidateId
    }
  });

  if (exportResponse?.ok && exportResponse.dataUrl) {
    const exportedDownload = await downloadViaChromeDownloads(exportResponse.dataUrl, filename);

    if (exportedDownload.ok) {
      await appendAutomationLog("success", "download", `Exportacao data URL concluida para ${getItemLabel(item)}.`);
      return {
        ok: true,
        filename
      };
    }

    await appendAutomationLog("error", "download", `Exportacao data URL falhou: ${exportedDownload.error || "erro desconhecido"}.`);
    diagnostics.push(`export-data-url: ${exportedDownload.error || "falhou"}`);
  } else {
    await appendAutomationLog(
      "error",
      "download",
      `Nao foi possivel exportar a imagem: ${exportResponse?.error || "erro desconhecido"}.`
    );
    diagnostics.push(`export-data-url: ${exportResponse?.error || "nao foi possivel exportar a imagem"}`);
  }

  await appendAutomationLog("info", "download", "Tentando clicar no botao de baixar do proprio ChatGPT.");
  const pageDownloadResponse = await triggerPageCandidateDownload(tabId, candidate.candidateId, filename);

  if (pageDownloadResponse.ok) {
    await appendAutomationLog("success", "download", `Botao do ChatGPT concluiu o download de ${getItemLabel(item)}.`);
    return {
      ok: true,
      filename
    };
  }

  await appendAutomationLog("error", "download", `Botao do ChatGPT falhou: ${pageDownloadResponse.error || "erro desconhecido"}.`);
  diagnostics.push(`botao-chatgpt: ${pageDownloadResponse.error || "falhou"}`);

  return {
    ok: false,
    error: buildDownloadFailureMessage(diagnostics)
  };
}

async function downloadViaChromeDownloads(url, filename) {
  const waitForDownload = createPendingPageDownload(filename, {
    acceptExtensionDownloads: true
  });

  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });

    bindPendingPageDownloadId(downloadId);
    return waitForDownload;
  } catch (error) {
    clearPendingPageDownload();

    return {
      ok: false,
      error: error instanceof Error
        ? error.message
        : "Nao foi possivel iniciar o download pela API do Chrome."
    };
  }
}

function buildDownloadFailureMessage(diagnostics) {
  const parts = Array.isArray(diagnostics)
    ? diagnostics.filter((entry) => typeof entry === "string" && entry.trim())
    : [];

  if (parts.length === 0) {
    return "Nao foi possivel baixar a primeira imagem gerada.";
  }

  return `Falha no download automatico. ${parts.join(" | ")}`;
}

async function triggerContentCandidateDownload(tabId, candidateId, filename) {
  const waitForDownload = createPendingPageDownload(filename, {
    acceptExtensionDownloads: true
  });

  const triggerResponse = await sendToChatGptTab(tabId, {
    type: "AUTOMATION_DOWNLOAD_CANDIDATE",
    payload: {
      candidateId,
      filename
    }
  });

  if (!triggerResponse?.ok) {
    clearPendingPageDownload();

    return {
      ok: false,
      error: triggerResponse?.error || "Nao foi possivel disparar o download direto da imagem."
    };
  }

  return waitForDownload;
}

async function triggerPageCandidateDownload(tabId, candidateId, filename) {
  const waitForDownload = createPendingPageDownload(filename);

  const clickResponse = await sendToChatGptTab(tabId, {
    type: "AUTOMATION_TRIGGER_CANDIDATE_DOWNLOAD",
    payload: {
      candidateId
    }
  });

  if (!clickResponse?.ok) {
    clearPendingPageDownload();

    return {
      ok: false,
      error: clickResponse?.error || "Nao foi possivel clicar no botao Baixar da imagem."
    };
  }

  return waitForDownload;
}

function buildDownloadFilename(item, candidate) {
  const paddedSequence = String(item.sequenceNumber).padStart(2, "0");
  const adjustmentSuffix = item.adjustmentIndex > 0
    ? `-ajuste-${item.adjustmentIndex}`
    : "";
  const extension = inferFileExtension(candidate);

  return `${paddedSequence}${adjustmentSuffix}.${extension}`;
}

function inferFileExtension(candidate) {
  const source = typeof candidate?.url === "string" ? candidate.url : "";
  const extensionMatch = source.match(/\.([a-z0-9]{3,4})(?:$|[?#])/i);

  if (extensionMatch) {
    return extensionMatch[1].toLowerCase();
  }

  const mimeType = typeof candidate?.mimeType === "string" ? candidate.mimeType.toLowerCase() : "";

  if (mimeType.includes("jpeg") || mimeType.includes("jpg")) {
    return "jpg";
  }

  if (mimeType.includes("webp")) {
    return "webp";
  }

  return "png";
}

function isDirectDownloadUrl(url) {
  return typeof url === "string"
    && (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("data:"));
}

function canUseBackgroundDirectDownload(url) {
  if (!isDirectDownloadUrl(url)) {
    return false;
  }

  return !isProtectedChatGptAssetUrl(url);
}

function isProtectedChatGptAssetUrl(url) {
  if (typeof url !== "string" || !(url.startsWith("http://") || url.startsWith("https://"))) {
    return false;
  }

  return /https:\/\/(chatgpt\.com|chat\.openai\.com)\/backend-api\/estuary\/content/i.test(url);
}

function createPendingPageDownload(filename, options = {}) {
  clearPendingPageDownload();

  return new Promise((resolve) => {
    pendingPageDownload = {
      filename,
      acceptExtensionDownloads: Boolean(options.acceptExtensionDownloads),
      downloadId: null,
      resolve,
      expiresAt: Date.now() + PAGE_DOWNLOAD_TIMEOUT_MS,
      timeoutId: setTimeout(() => {
        resolvePendingPageDownload({
          ok: false,
          error: "Nenhum download foi iniciado a partir da pagina do ChatGPT."
        });
      }, PAGE_DOWNLOAD_TIMEOUT_MS)
    };
  });
}

function resolvePendingPageDownload(result) {
  if (!pendingPageDownload) {
    return;
  }

  clearTimeout(pendingPageDownload.timeoutId);
  const { resolve } = pendingPageDownload;
  pendingPageDownload = null;
  resolve(result);
}

function clearPendingPageDownload() {
  if (!pendingPageDownload) {
    return;
  }

  clearTimeout(pendingPageDownload.timeoutId);
  pendingPageDownload = null;
}

function bindPendingPageDownloadId(downloadId) {
  if (!pendingPageDownload || !Number.isInteger(downloadId)) {
    return;
  }

  pendingPageDownload.downloadId = downloadId;
}

function shouldHandlePendingPageDownload(downloadItem) {
  if (!pendingPageDownload) {
    return false;
  }

  if (Date.now() > pendingPageDownload.expiresAt) {
    clearPendingPageDownload();
    return false;
  }

  if (downloadItem.byExtensionId === chrome.runtime.id
    && !pendingPageDownload.acceptExtensionDownloads) {
    return false;
  }

  if (pendingPageDownload.downloadId !== null && downloadItem.id !== pendingPageDownload.downloadId) {
    return false;
  }

  const sourceUrl = typeof downloadItem.finalUrl === "string" && downloadItem.finalUrl
    ? downloadItem.finalUrl
    : downloadItem.url;

  if (!isLikelyAutomationDownloadSource(sourceUrl, downloadItem.byExtensionId)) {
    return false;
  }

  return true;
}

function shouldHandlePendingPageDownloadChange(downloadDelta) {
  if (!pendingPageDownload || !Number.isInteger(downloadDelta?.id)) {
    return false;
  }

  return pendingPageDownload.downloadId === null || downloadDelta.id === pendingPageDownload.downloadId;
}

function isLikelyAutomationDownloadSource(url, byExtensionId) {
  if (byExtensionId === chrome.runtime.id) {
    return true;
  }

  if (typeof url !== "string" || !url) {
    return false;
  }

  return url.startsWith("blob:")
    || url.startsWith("data:")
    || isProtectedChatGptAssetUrl(url);
}

function nowIso() {
  return new Date().toISOString();
}
