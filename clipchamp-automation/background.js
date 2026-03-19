importScripts("shared.js");

const {
  STORAGE_KEYS,
  VALIDATION_STATUS,
  AUTOMATION_STATUS,
  defaultParsedSync,
  defaultValidationState,
  defaultAutomationState,
  sanitizeParsedSync,
  sanitizeValidationState,
  sanitizeAutomationState,
  normalizeLogEntries,
  createLogEntry,
  parseSyncText,
  matchItemsToAssets,
  isClipchampUrl,
  nowIso,
  createId,
  LOG_LIMIT
} = ClipchampAutomationShared;

const DEBUGGER_PROTOCOL_VERSION = "1.3";
const attachedDebuggerTabs = new Set();

chrome.runtime.onInstalled.addListener(() => {
  void initializeExtensionUiState();
});

chrome.runtime.onStartup.addListener(() => {
  void initializeExtensionUiState();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleRuntimeMessage(message, sender)
    .then(sendResponse)
    .catch((error) => {
      console.error("Erro no background do Clipchamp Automation.", error);
      sendResponse({
        ok: false,
        error: "Erro interno da extensao."
      });
    });

  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void syncExtensionAvailabilityForTab(tabId, typeof changeInfo.url === "string" ? changeInfo.url : tab?.url);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void syncExtensionAvailabilityForTabId(tabId);
});

chrome.debugger.onDetach.addListener((source) => {
  if (Number.isInteger(source?.tabId)) {
    attachedDebuggerTabs.delete(source.tabId);
  }
});

void initializeExtensionUiState();

async function initializeExtensionUiState() {
  await enableOpenPanelOnActionClick();

  try {
    await chrome.action.disable();
  } catch (_error) {
    // Ignorado.
  }

  await syncActiveTabAvailability();
}

async function enableOpenPanelOnActionClick() {
  try {
    await chrome.sidePanel.setPanelBehavior({
      openPanelOnActionClick: true
    });
  } catch (error) {
    console.error("Nao foi possivel configurar o side panel.", error);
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

  const enabled = isClipchampUrl(url);

  try {
    if (enabled) {
      await chrome.action.enable(tabId);
    } else {
      await chrome.action.disable(tabId);
    }
  } catch (_error) {
    // Ignorado.
  }

  try {
    await chrome.sidePanel.setOptions({
      tabId,
      path: "sidepanel.html",
      enabled
    });
  } catch (error) {
    console.error("Nao foi possivel atualizar o side panel.", error);
  }
}

async function handleRuntimeMessage(message, sender) {
  switch (message?.type) {
    case "PARSE_SYNC":
      return parseSyncPayload(message.payload);
    case "CLEAR_SYNC":
      return clearLoadedSync();
    case "VALIDATE_MEDIA":
      return validateMediaAgainstClipchamp();
    case "RUN_AUTOMATION":
      return runAutomation(message.payload?.mode);
    case "STOP_AUTOMATION":
      return stopAutomation(message.payload?.reason);
    case "AUTOMATION_EVENT":
      return handleAutomationEvent(message.payload, sender);
    case "DEBUGGER_INPUT":
      return dispatchDebuggerInput(message.payload, sender);
    case "CLEAR_LOGS":
      return clearLogs();
    default:
      return {
        ok: false,
        error: "Mensagem desconhecida."
      };
  }
}

async function parseSyncPayload(payload) {
  const text = typeof payload?.text === "string" ? payload.text : "";
  const sourceName = typeof payload?.sourceName === "string" ? payload.sourceName : null;

  if (!text.trim()) {
    return {
      ok: false,
      error: "O arquivo sync esta vazio."
    };
  }

  const parsedSync = parseSyncText(text, { sourceName });

  await chrome.storage.local.set({
    [STORAGE_KEYS.PARSED_SYNC]: parsedSync,
    [STORAGE_KEYS.VALIDATION]: defaultValidationState(),
    [STORAGE_KEYS.AUTOMATION]: defaultAutomationState()
  });

  await appendLog(
    parsedSync.summary.invalidItems > 0 ? "error" : "success",
    "sync",
    parsedSync.summary.invalidItems > 0
      ? `Sync carregado com ${parsedSync.summary.invalidItems} item(ns) invalido(s).`
      : `Sync carregado com ${parsedSync.summary.totalItems} item(ns).`
  );

  return {
    ok: true,
    parsedSync
  };
}

async function validateMediaAgainstClipchamp() {
  const snapshot = await loadState();

  if (snapshot.parsedSync.items.length === 0) {
    return {
      ok: false,
      error: "Carregue um arquivo sync antes de validar."
    };
  }

  const tab = await resolveClipchampTab();

  if (!tab?.id) {
    return {
      ok: false,
      error: "Abra o editor do Clipchamp em uma aba para validar."
    };
  }

  const runningState = {
    status: VALIDATION_STATUS.RUNNING,
    performedAt: nowIso(),
    tabId: tab.id,
    assetCatalog: [],
    matches: [],
    summary: {
      matched: 0,
      missing: 0,
      duplicate: 0,
      invalid: snapshot.parsedSync.summary.invalidItems,
      readyToRun: false
    },
    error: null,
    syncSignature: snapshot.parsedSync.syncSignature
  };

  await chrome.storage.local.set({
    [STORAGE_KEYS.VALIDATION]: runningState
  });

  await appendLog("info", "validacao", "Validando a biblioteca Minha midia no Clipchamp.");

  const response = await sendToClipchampTab(tab.id, {
    type: "VALIDATE_MEDIA",
    payload: {
      items: snapshot.parsedSync.items
    }
  });

  if (!response?.ok) {
    const failedValidation = {
      ...defaultValidationState(),
      status: VALIDATION_STATUS.ERROR,
      performedAt: nowIso(),
      tabId: tab.id,
      error: response?.error || "Nao foi possivel validar a biblioteca do Clipchamp.",
      syncSignature: snapshot.parsedSync.syncSignature
    };

    await chrome.storage.local.set({
      [STORAGE_KEYS.VALIDATION]: failedValidation
    });
    await appendLog("error", "validacao", failedValidation.error);

    return {
      ok: false,
      error: failedValidation.error
    };
  }

  const matchResult = matchItemsToAssets(snapshot.parsedSync.items, response.assetCatalog || []);
  const validationState = {
    status: VALIDATION_STATUS.READY,
    performedAt: nowIso(),
    tabId: tab.id,
    assetCatalog: response.assetCatalog || [],
    matches: matchResult.matches,
    summary: matchResult.summary,
    error: null,
    syncSignature: snapshot.parsedSync.syncSignature
  };

  await chrome.storage.local.set({
    [STORAGE_KEYS.VALIDATION]: validationState
  });

  const summaryMessage = validationState.summary.readyToRun
    ? `${validationState.summary.matched} item(ns) validados. Tudo pronto para executar.`
    : `Validacao concluida: ${validationState.summary.matched} OK, ${validationState.summary.missing} faltando, ${validationState.summary.duplicate} duplicado(s), ${validationState.summary.invalid} invalido(s).`;

  await appendLog(validationState.summary.readyToRun ? "success" : "error", "validacao", summaryMessage);

  return {
    ok: true,
    validationState
  };
}

async function runAutomation(mode) {
  const snapshot = await loadState();
  const runMode = mode === "duration-only"
    ? "duration-only"
    : "full";

  if (snapshot.automation.status === AUTOMATION_STATUS.RUNNING
    || snapshot.automation.status === AUTOMATION_STATUS.STOPPING) {
    return {
      ok: false,
      error: "Ja existe uma automacao em andamento."
    };
  }

  if (snapshot.parsedSync.items.length === 0) {
    return {
      ok: false,
      error: "Carregue um arquivo sync antes de executar."
    };
  }

  if (runMode === "full"
    && (snapshot.validation.status !== VALIDATION_STATUS.READY || !snapshot.validation.summary.readyToRun)) {
    return {
      ok: false,
      error: "A validacao precisa terminar sem erros antes da execucao."
    };
  }

  if (runMode === "full" && snapshot.validation.syncSignature !== snapshot.parsedSync.syncSignature) {
    return {
      ok: false,
      error: "O sync mudou desde a ultima validacao. Revalide antes de executar."
    };
  }

  const preferredTabId = Number.isInteger(snapshot.validation.tabId)
    ? snapshot.validation.tabId
    : snapshot.automation.tabId;
  const tab = await resolveClipchampTab(preferredTabId);

  if (!tab?.id) {
    return {
      ok: false,
      error: "Abra o editor do Clipchamp em uma aba para executar."
    };
  }

  const matchesByItemId = new Map(snapshot.validation.matches.map((match) => [match.itemId, match]));
  const runItems = snapshot.parsedSync.items.map((item) => {
    const match = matchesByItemId.get(item.id);

    return {
      ...item,
      assetName: match?.assetName || ""
    };
  });

  const nextAutomation = {
    status: AUTOMATION_STATUS.RUNNING,
    tabId: tab.id,
    runToken: createId(),
    startedAt: nowIso(),
    stoppedAt: null,
    currentIndex: 0,
    currentItemId: runItems[0]?.id || null,
    completedItems: 0,
    totalItems: runItems.length,
    error: null,
    syncSignature: snapshot.parsedSync.syncSignature
  };

  await chrome.storage.local.set({
    [STORAGE_KEYS.AUTOMATION]: nextAutomation
  });

  await appendLog(
    "info",
    "automacao",
    runMode === "duration-only"
      ? `Iniciando somente a fase 2 com ${runItems.length} item(ns).`
      : `Iniciando montagem com ${runItems.length} item(ns).`
  );

  const response = await sendToClipchampTab(tab.id, {
    type: "RUN_AUTOMATION",
    payload: {
      runToken: nextAutomation.runToken,
      mode: runMode,
      syncSignature: snapshot.parsedSync.syncSignature,
      items: runItems
    }
  });

  if (!response?.ok) {
    const failedState = {
      ...nextAutomation,
      status: AUTOMATION_STATUS.ERROR,
      stoppedAt: nowIso(),
      error: response?.error || "Nao foi possivel iniciar a automacao no Clipchamp."
    };

    await chrome.storage.local.set({
      [STORAGE_KEYS.AUTOMATION]: failedState
    });
    await appendLog("error", "automacao", failedState.error);

    return {
      ok: false,
      error: failedState.error
    };
  }

  return {
    ok: true
  };
}

async function stopAutomation(reason) {
  const snapshot = await loadState();

  if (snapshot.automation.status !== AUTOMATION_STATUS.RUNNING
    && snapshot.automation.status !== AUTOMATION_STATUS.STOPPING) {
    return {
      ok: true
    };
  }

  const stoppingState = {
    ...snapshot.automation,
    status: AUTOMATION_STATUS.STOPPING,
    error: typeof reason === "string" && reason ? reason : snapshot.automation.error
  };

  await chrome.storage.local.set({
    [STORAGE_KEYS.AUTOMATION]: stoppingState
  });

  if (Number.isInteger(stoppingState.tabId)) {
    await sendToClipchampTab(stoppingState.tabId, {
      type: "STOP_AUTOMATION",
      payload: {
        runToken: stoppingState.runToken,
        reason
      }
    }).catch(() => null);

    await detachDebugger(stoppingState.tabId);
  }

  const stoppedState = {
    ...stoppingState,
    status: AUTOMATION_STATUS.STOPPED,
    stoppedAt: nowIso()
  };

  await chrome.storage.local.set({
    [STORAGE_KEYS.AUTOMATION]: stoppedState
  });
  await appendLog("info", "automacao", reason || "Automacao interrompida.");

  return {
    ok: true
  };
}

async function handleAutomationEvent(payload, sender) {
  const snapshot = await loadState();

  if (!payload || typeof payload !== "object") {
    return {
      ok: true,
      ignored: true
    };
  }

  if (snapshot.automation.runToken && payload.runToken && payload.runToken !== snapshot.automation.runToken) {
    return {
      ok: true,
      ignored: true
    };
  }

  if (Number.isInteger(snapshot.automation.tabId)
    && sender?.tab?.id
    && sender.tab.id !== snapshot.automation.tabId) {
    return {
      ok: true,
      ignored: true
    };
  }

  if (payload.eventType !== "log"
    && snapshot.automation.status !== AUTOMATION_STATUS.RUNNING
    && snapshot.automation.status !== AUTOMATION_STATUS.STOPPING) {
    return {
      ok: true,
      ignored: true
    };
  }

  switch (payload.eventType) {
    case "log":
      await appendLog(payload.level, payload.context, payload.message);
      return { ok: true };

    case "progress":
      if (snapshot.automation.status !== AUTOMATION_STATUS.RUNNING) {
        return {
          ok: true,
          ignored: true
        };
      }

      await chrome.storage.local.set({
        [STORAGE_KEYS.AUTOMATION]: {
          ...snapshot.automation,
          status: AUTOMATION_STATUS.RUNNING,
          currentIndex: Number.isInteger(payload.currentIndex) ? payload.currentIndex : snapshot.automation.currentIndex,
          currentItemId: typeof payload.currentItemId === "string" ? payload.currentItemId : snapshot.automation.currentItemId,
          completedItems: Number.isInteger(payload.completedItems)
            ? payload.completedItems
            : snapshot.automation.completedItems,
          totalItems: Number.isInteger(payload.totalItems)
            ? payload.totalItems
            : snapshot.automation.totalItems,
          error: null
        }
      });

      if (typeof payload.message === "string" && payload.message) {
        await appendLog("info", "passo", payload.message);
      }

      return { ok: true };

    case "stopped":
      if (Number.isInteger(snapshot.automation.tabId)) {
        await detachDebugger(snapshot.automation.tabId);
      }
      await chrome.storage.local.set({
        [STORAGE_KEYS.AUTOMATION]: {
          ...snapshot.automation,
          status: AUTOMATION_STATUS.STOPPED,
          stoppedAt: nowIso(),
          error: typeof payload.message === "string" && payload.message ? payload.message : snapshot.automation.error
        }
      });
      await appendLog("info", "automacao", payload.message || "Automacao interrompida.");
      return { ok: true };

    case "completed":
      if (Number.isInteger(snapshot.automation.tabId)) {
        await detachDebugger(snapshot.automation.tabId);
      }
      await chrome.storage.local.set({
        [STORAGE_KEYS.AUTOMATION]: {
          ...snapshot.automation,
          status: AUTOMATION_STATUS.COMPLETED,
          stoppedAt: nowIso(),
          completedItems: Number.isInteger(payload.totalItems)
            ? payload.totalItems
            : snapshot.automation.totalItems,
          totalItems: Number.isInteger(payload.totalItems)
            ? payload.totalItems
            : snapshot.automation.totalItems,
          currentIndex: (Number.isInteger(payload.totalItems) ? payload.totalItems : snapshot.automation.totalItems) - 1,
          error: null
        }
      });
      await appendLog("success", "automacao", payload.message || "Automacao concluida.");
      return { ok: true };

    case "failed":
      if (Number.isInteger(snapshot.automation.tabId)) {
        await detachDebugger(snapshot.automation.tabId);
      }
      await chrome.storage.local.set({
        [STORAGE_KEYS.AUTOMATION]: {
          ...snapshot.automation,
          status: AUTOMATION_STATUS.ERROR,
          stoppedAt: nowIso(),
          currentItemId: typeof payload.currentItemId === "string" ? payload.currentItemId : snapshot.automation.currentItemId,
          currentIndex: Number.isInteger(payload.currentIndex) ? payload.currentIndex : snapshot.automation.currentIndex,
          completedItems: Number.isInteger(payload.completedItems)
            ? payload.completedItems
            : snapshot.automation.completedItems,
          totalItems: Number.isInteger(payload.totalItems)
            ? payload.totalItems
            : snapshot.automation.totalItems,
          error: typeof payload.message === "string" && payload.message ? payload.message : "A automacao falhou."
        }
      });
      await appendLog("error", "automacao", payload.message || "A automacao falhou.");
      return { ok: true };

    default:
      return {
        ok: true,
        ignored: true
      };
  }
}

async function clearLogs() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.LOGS]: []
  });

  return {
    ok: true
  };
}

async function clearLoadedSync() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.PARSED_SYNC]: defaultParsedSync(),
    [STORAGE_KEYS.VALIDATION]: defaultValidationState(),
    [STORAGE_KEYS.AUTOMATION]: defaultAutomationState()
  });

  await appendLog("info", "sync", "Sync carregado removido.");

  return {
    ok: true
  };
}

async function appendLog(level, context, message) {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.LOGS);
  const logs = normalizeLogEntries(stored[STORAGE_KEYS.LOGS]);

  await chrome.storage.local.set({
    [STORAGE_KEYS.LOGS]: [createLogEntry(level, context, message), ...logs].slice(0, LOG_LIMIT)
  });
}

async function loadState() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.PARSED_SYNC,
    STORAGE_KEYS.VALIDATION,
    STORAGE_KEYS.AUTOMATION,
    STORAGE_KEYS.LOGS
  ]);

  return {
    parsedSync: sanitizeParsedSync(stored[STORAGE_KEYS.PARSED_SYNC]),
    validation: sanitizeValidationState(stored[STORAGE_KEYS.VALIDATION]),
    automation: sanitizeAutomationState(stored[STORAGE_KEYS.AUTOMATION]),
    logs: normalizeLogEntries(stored[STORAGE_KEYS.LOGS])
  };
}

async function resolveClipchampTab(preferredTabId) {
  const preferredTab = Number.isInteger(preferredTabId) ? await getTab(preferredTabId) : null;

  if (preferredTab?.id && isClipchampUrl(preferredTab.url)) {
    return preferredTab;
  }

  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (activeTab?.id && isClipchampUrl(activeTab.url)) {
    return activeTab;
  }

  const tabs = await chrome.tabs.query({});
  return tabs.find((tab) => isClipchampUrl(tab.url)) || null;
}

async function sendToClipchampTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (_error) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["shared.js", "content.js"]
    });

    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function dispatchDebuggerInput(payload, sender) {
  const tabId = sender?.tab?.id;

  if (!Number.isInteger(tabId)) {
    return {
      ok: false,
      error: "A aba do Clipchamp nao foi identificada."
    };
  }

  const action = payload?.action;

  if (action === "move") {
    const clientX = Number(payload?.x);
    const clientY = Number(payload?.y);

    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return {
        ok: false,
        error: "Coordenadas invalidas para movimento nativo."
      };
    }

    await ensureDebuggerAttached(tabId);
    await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: clientX,
      y: clientY,
      buttons: 0,
      pointerType: "mouse"
    });

    return { ok: true };
  }

  if (action === "click") {
    const clientX = Number(payload?.x);
    const clientY = Number(payload?.y);

    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return {
        ok: false,
        error: "Coordenadas invalidas para clique nativo."
      };
    }

    await ensureDebuggerAttached(tabId);
    await dispatchNativeClick(tabId, clientX, clientY, 1);

    return { ok: true };
  }

  if (action === "doubleClick") {
    const clientX = Number(payload?.x);
    const clientY = Number(payload?.y);

    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return {
        ok: false,
        error: "Coordenadas invalidas para clique duplo nativo."
      };
    }

    await ensureDebuggerAttached(tabId);
    await dispatchNativeClick(tabId, clientX, clientY, 1);
    await wait(35);
    await dispatchNativeClick(tabId, clientX, clientY, 2);

    return { ok: true };
  }

  if (action === "key") {
    const key = typeof payload?.key === "string" ? payload.key : "";
    const keyData = getDebuggerKeyData(key);

    if (!keyData) {
      return {
        ok: false,
        error: "Tecla nativa nao suportada."
      };
    }

    await ensureDebuggerAttached(tabId);
    await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code: keyData.code,
      windowsVirtualKeyCode: keyData.keyCode,
      nativeVirtualKeyCode: keyData.keyCode
    });
    await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: keyData.code,
      windowsVirtualKeyCode: keyData.keyCode,
      nativeVirtualKeyCode: keyData.keyCode
    });

    return { ok: true };
  }

  return {
    ok: false,
    error: "Acao nativa desconhecida."
  };
}

async function dispatchNativeClick(tabId, clientX, clientY, clickCount) {
  await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: clientX,
    y: clientY,
    buttons: 0,
    pointerType: "mouse"
  });
  await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: clientX,
    y: clientY,
    button: "left",
    buttons: 1,
    clickCount,
    pointerType: "mouse"
  });
  await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: clientX,
    y: clientY,
    button: "left",
    buttons: 0,
    clickCount,
    pointerType: "mouse"
  });
}


async function ensureDebuggerAttached(tabId) {
  if (attachedDebuggerTabs.has(tabId)) {
    return;
  }

  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
    attachedDebuggerTabs.add(tabId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (!/Another debugger is already attached/i.test(message)) {
      throw error;
    }

    attachedDebuggerTabs.add(tabId);
  }
}

async function detachDebugger(tabId) {
  if (!attachedDebuggerTabs.has(tabId)) {
    return;
  }

  try {
    await chrome.debugger.detach({ tabId });
  } catch (_error) {
    // Ignorado.
  } finally {
    attachedDebuggerTabs.delete(tabId);
  }
}

async function sendDebuggerCommand(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function wait(timeoutMs) {
  await new Promise((resolve) => {
    setTimeout(resolve, timeoutMs);
  });
}

function getDebuggerKeyData(key) {
  switch (key) {
    case "Backspace":
      return { code: "Backspace", keyCode: 8 };
    case "Escape":
      return { code: "Escape", keyCode: 27 };
    case "Enter":
      return { code: "Enter", keyCode: 13 };
    case " ":
      return { code: "Space", keyCode: 32 };
    case "Delete":
      return { code: "Delete", keyCode: 46 };
    case "Home":
      return { code: "Home", keyCode: 36 };
    case "ArrowLeft":
      return { code: "ArrowLeft", keyCode: 37 };
    case "ArrowRight":
      return { code: "ArrowRight", keyCode: 39 };
    default:
      return null;
  }
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_error) {
    return null;
  }
}
