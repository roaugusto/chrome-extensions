(function attachQueueShared(globalScope) {
  const STORAGE_KEY = "imagePromptQueue";
  const ACTIVE_ITEM_ID_KEY = "activePromptItemId";
  const TAB_KEY = "promptStatusFilter";
  const LEGACY_SELECTED_INDEX_KEY = "selectedPromptIndex";
  const AUTOMATION_STATE_KEY = "imagePromptAutomationState";
  const AUTOMATION_LOG_KEY = "imagePromptAutomationLog";

  const STATUS = {
    PENDING: "pending",
    OK: "ok"
  };

  const SUBSTATUS = {
    NONE: "",
    RUNNING: "running",
    WAITING: "waiting",
    PAUSED: "paused",
    RETRYING: "retrying",
    NEEDS_ADJUSTMENT: "needs_adjustment",
    SUPERSEDED_VIOLATION: "superseded_violation"
  };

  const AUTOMATION_STATUS = {
    IDLE: "idle",
    RUNNING: "running",
    WAITING: "waiting",
    PAUSED: "paused"
  };

  const AUTOMATION_MODE = {
    SINGLE: "single",
    QUEUE: "queue"
  };

  const WAIT_KIND = {
    NONE: "",
    COOLDOWN: "cooldown",
    TIMEOUT: "timeout"
  };

  const VALID_SUBSTATUSES = new Set(Object.values(SUBSTATUS));
  const VALID_AUTOMATION_STATUSES = new Set(Object.values(AUTOMATION_STATUS));
  const VALID_AUTOMATION_MODES = new Set(Object.values(AUTOMATION_MODE));
  const VALID_WAIT_KINDS = new Set(Object.values(WAIT_KIND));
  const TABS = new Set(Object.values(STATUS));

  function defaultAutomationState() {
    return {
      mode: AUTOMATION_MODE.SINGLE,
      status: AUTOMATION_STATUS.IDLE,
      tabId: null,
      itemId: null,
      retryCount: 0,
      waitUntil: null,
      pauseReason: null,
      waitKind: WAIT_KIND.NONE,
      attemptToken: null
    };
  }

  function sanitizeAutomationState(value) {
    const fallback = defaultAutomationState();

    if (!value || typeof value !== "object") {
      return fallback;
    }

    return {
      mode: VALID_AUTOMATION_MODES.has(value.mode) ? value.mode : fallback.mode,
      status: VALID_AUTOMATION_STATUSES.has(value.status) ? value.status : fallback.status,
      tabId: Number.isInteger(value.tabId) ? value.tabId : null,
      itemId: typeof value.itemId === "string" && value.itemId ? value.itemId : null,
      retryCount: Number.isInteger(value.retryCount) && value.retryCount >= 0 ? value.retryCount : 0,
      waitUntil: Number.isFinite(value.waitUntil) ? value.waitUntil : null,
      pauseReason: typeof value.pauseReason === "string" && value.pauseReason ? value.pauseReason : null,
      waitKind: VALID_WAIT_KINDS.has(value.waitKind) ? value.waitKind : WAIT_KIND.NONE,
      attemptToken: typeof value.attemptToken === "string" && value.attemptToken ? value.attemptToken : null
    };
  }

  function normalizeStoredItems(storedValue) {
    if (!Array.isArray(storedValue)) {
      return [];
    }

    if (storedValue.every((item) => typeof item === "string")) {
      let nextSequenceNumber = 1;

      return storedValue
        .map((prompt) => prompt.trim())
        .filter(Boolean)
        .map((prompt) => createItem(prompt, nextSequenceNumber++));
    }

    let fallbackSequenceNumber = 1;

    return storedValue
      .map((item) => {
        if (!item || typeof item !== "object" || typeof item.prompt !== "string") {
          return null;
        }

        const prompt = item.prompt.trim();

        if (!prompt) {
          return null;
        }

        const sequenceNumber = Number.isInteger(item.sequenceNumber) && item.sequenceNumber > 0
          ? item.sequenceNumber
          : fallbackSequenceNumber++;

        return {
          id: typeof item.id === "string" && item.id ? item.id : crypto.randomUUID(),
          prompt,
          status: item.status === STATUS.OK ? STATUS.OK : STATUS.PENDING,
          sequenceNumber,
          substatus: VALID_SUBSTATUSES.has(item.substatus) ? item.substatus : SUBSTATUS.NONE,
          retryOfItemId: typeof item.retryOfItemId === "string" && item.retryOfItemId ? item.retryOfItemId : null,
          adjustmentIndex: Number.isInteger(item.adjustmentIndex) && item.adjustmentIndex >= 0
            ? item.adjustmentIndex
            : 0,
          lastError: typeof item.lastError === "string" && item.lastError ? item.lastError : null,
          downloadFilename: typeof item.downloadFilename === "string" && item.downloadFilename
            ? item.downloadFilename
            : null,
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null
        };
      })
      .filter(Boolean);
  }

  function createItem(prompt, sequenceNumber, overrides) {
    const trimmedPrompt = typeof prompt === "string" ? prompt.trim() : "";

    return {
      id: crypto.randomUUID(),
      prompt: trimmedPrompt,
      status: STATUS.PENDING,
      sequenceNumber,
      substatus: SUBSTATUS.NONE,
      retryOfItemId: null,
      adjustmentIndex: 0,
      lastError: null,
      downloadFilename: null,
      updatedAt: null,
      ...(overrides || {})
    };
  }

  function mergeImportedPrompts(importedPrompts, existingItems) {
    const promptPools = new Map();

    for (const item of existingItems) {
      if (!promptPools.has(item.prompt)) {
        promptPools.set(item.prompt, []);
      }

      promptPools.get(item.prompt).push(item);
    }

    let nextSequenceNumber = getNextSequenceNumber(existingItems);

    return importedPrompts.map((prompt) => {
      const pool = promptPools.get(prompt);
      const reusedItem = pool ? pool.shift() : null;

      if (reusedItem) {
        return {
          ...reusedItem,
          prompt
        };
      }

      return createItem(prompt, nextSequenceNumber++);
    });
  }

  function getMaxSequenceNumber(entries) {
    return entries.reduce((maxValue, item) => {
      return Math.max(maxValue, Number.isInteger(item.sequenceNumber) ? item.sequenceNumber : 0);
    }, 0);
  }

  function getNextSequenceNumber(entries) {
    return getMaxSequenceNumber(entries) + 1;
  }

  function resolveStoredTab(value) {
    if (TABS.has(value)) {
      return value;
    }

    return STATUS.PENDING;
  }

  function sanitizeStatus(status) {
    if (status === STATUS.PENDING || status === STATUS.OK) {
      return status;
    }

    return null;
  }

  function isVisiblePendingItem(item) {
    return item.status === STATUS.PENDING && item.substatus !== SUBSTATUS.SUPERSEDED_VIOLATION;
  }

  function getItemsForTab(entries, tab) {
    if (tab === STATUS.OK) {
      return entries
        .filter((item) => item.status === STATUS.OK)
        .reverse();
    }

    return entries.filter((item) => isVisiblePendingItem(item));
  }

  function getCounts(entries) {
    return entries.reduce((summary, item) => {
      if (item.status === STATUS.OK) {
        summary.ok += 1;
        return summary;
      }

      if (isVisiblePendingItem(item)) {
        summary.pending += 1;
      }

      return summary;
    }, {
      pending: 0,
      ok: 0
    });
  }

  function getFirstItemIdForTab(entries, tab) {
    const firstItem = getItemsForTab(entries, tab)[0];
    return firstItem ? firstItem.id : null;
  }

  function resolveActiveItemId(entries, storedActiveItemId, legacySelectedIndex) {
    const hasStoredActiveItem = typeof storedActiveItemId === "string"
      && entries.some((item) => item.id === storedActiveItemId);

    if (hasStoredActiveItem) {
      return storedActiveItemId;
    }

    if (Number.isInteger(legacySelectedIndex) && legacySelectedIndex >= 0 && legacySelectedIndex < entries.length) {
      return entries[legacySelectedIndex].id;
    }

    return entries[0] ? entries[0].id : null;
  }

  function getItemLabel(item) {
    if (!item) {
      return "Imagem";
    }

    const baseLabel = `Imagem ${item.sequenceNumber}`;
    return item.adjustmentIndex > 0
      ? `${baseLabel} (ajuste ${item.adjustmentIndex})`
      : baseLabel;
  }

  function getItemLabelById(entries, itemId) {
    const item = entries.find((entry) => entry.id === itemId);
    return getItemLabel(item);
  }

  function getItemStatusLabel(item) {
    if (!item) {
      return "Pendente";
    }

    if (item.status === STATUS.OK) {
      return "OK";
    }

    switch (item.substatus) {
      case SUBSTATUS.RUNNING:
        return "Em execucao";
      case SUBSTATUS.WAITING:
        return "Aguardando";
      case SUBSTATUS.RETRYING:
        return "Retry";
      case SUBSTATUS.NEEDS_ADJUSTMENT:
        return "Ajuste";
      case SUBSTATUS.PAUSED:
        return "Pausado";
      default:
        return "Pendente";
    }
  }

  function createAdjustmentItem(sourceItem, overrides) {
    return createItem(sourceItem.prompt, sourceItem.sequenceNumber, {
      adjustmentIndex: sourceItem.adjustmentIndex + 1,
      retryOfItemId: sourceItem.id,
      substatus: SUBSTATUS.NEEDS_ADJUSTMENT,
      lastError: sourceItem.lastError,
      ...(overrides || {})
    });
  }

  function isChatGptUrl(url) {
    return typeof url === "string"
      && url.startsWith("https://chatgpt.com/");
  }

  globalScope.QueueShared = {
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
    TABS,
    defaultAutomationState,
    sanitizeAutomationState,
    normalizeStoredItems,
    createItem,
    mergeImportedPrompts,
    getMaxSequenceNumber,
    getNextSequenceNumber,
    resolveStoredTab,
    sanitizeStatus,
    isVisiblePendingItem,
    getItemsForTab,
    getCounts,
    getFirstItemIdForTab,
    resolveActiveItemId,
    getItemLabel,
    getItemLabelById,
    getItemStatusLabel,
    createAdjustmentItem,
    isChatGptUrl
  };
})(globalThis);
