(function attachClipchampAutomationShared(globalScope) {
  const STORAGE_KEYS = {
    PARSED_SYNC: "clipchampAutomation.parsedSync",
    VALIDATION: "clipchampAutomation.validation",
    AUTOMATION: "clipchampAutomation.automation",
    LOGS: "clipchampAutomation.logs"
  };

  const VALIDATION_STATUS = {
    IDLE: "idle",
    RUNNING: "running",
    READY: "ready",
    ERROR: "error"
  };

  const AUTOMATION_STATUS = {
    IDLE: "idle",
    RUNNING: "running",
    STOPPING: "stopping",
    STOPPED: "stopped",
    COMPLETED: "completed",
    ERROR: "error"
  };

  const ITEM_MATCH_STATUS = {
    UNKNOWN: "unknown",
    MATCHED: "matched",
    MISSING: "missing",
    DUPLICATE: "duplicate",
    INVALID: "invalid"
  };

  const LOG_LIMIT = 200;
  const VALIDATION_STATUSES = new Set(Object.values(VALIDATION_STATUS));
  const AUTOMATION_STATUSES = new Set(Object.values(AUTOMATION_STATUS));
  const ITEM_MATCH_STATUSES = new Set(Object.values(ITEM_MATCH_STATUS));

  function defaultParsedSync() {
    return {
      sourceName: null,
      loadedAt: null,
      items: [],
      summary: {
        totalItems: 0,
        totalDurationSeconds: 0,
        invalidItems: 0,
        duplicateSequenceNumbers: [],
        richItems: 0,
        simpleItems: 0
      },
      errors: [],
      syncSignature: ""
    };
  }

  function defaultValidationState() {
    return {
      status: VALIDATION_STATUS.IDLE,
      performedAt: null,
      tabId: null,
      assetCatalog: [],
      matches: [],
      summary: {
        matched: 0,
        missing: 0,
        duplicate: 0,
        invalid: 0,
        readyToRun: false
      },
      error: null,
      syncSignature: ""
    };
  }

  function defaultAutomationState() {
    return {
      status: AUTOMATION_STATUS.IDLE,
      tabId: null,
      runToken: null,
      startedAt: null,
      stoppedAt: null,
      currentIndex: -1,
      currentItemId: null,
      completedItems: 0,
      totalItems: 0,
      error: null,
      syncSignature: ""
    };
  }

  function sanitizeParsedItem(value) {
    const syncId = typeof value?.syncId === "string" ? value.syncId.trim() : "";
    const expectedAssetKey = typeof value?.expectedAssetKey === "string"
      ? value.expectedAssetKey.trim()
      : "";

    return {
      id: typeof value?.id === "string" && value.id ? value.id : createId(),
      syncId,
      sequenceNumber: Number.isInteger(value?.sequenceNumber) && value.sequenceNumber > 0
        ? value.sequenceNumber
        : 0,
      expectedAssetKey,
      durationSeconds: Number.isFinite(value?.durationSeconds) && value.durationSeconds > 0
        ? Number(value.durationSeconds)
        : 0,
      sourceText: typeof value?.sourceText === "string" ? value.sourceText.trim() : "",
      audioText: typeof value?.audioText === "string" ? value.audioText.trim() : "",
      syncStatus: typeof value?.syncStatus === "string" ? value.syncStatus.trim() : "",
      startTimeRaw: typeof value?.startTimeRaw === "string" ? value.startTimeRaw.trim() : "",
      parseIssues: Array.isArray(value?.parseIssues)
        ? value.parseIssues.filter((issue) => typeof issue === "string" && issue.trim())
        : []
    };
  }

  function sanitizeParsedSync(value) {
    const fallback = defaultParsedSync();

    if (!value || typeof value !== "object") {
      return fallback;
    }

    const items = Array.isArray(value.items) ? value.items.map(sanitizeParsedItem) : [];
    const summary = value.summary && typeof value.summary === "object" ? value.summary : {};

    return {
      sourceName: typeof value.sourceName === "string" && value.sourceName ? value.sourceName : null,
      loadedAt: typeof value.loadedAt === "string" && value.loadedAt ? value.loadedAt : null,
      items,
      summary: {
        totalItems: Number.isInteger(summary.totalItems) ? summary.totalItems : items.length,
        totalDurationSeconds: Number.isFinite(summary.totalDurationSeconds)
          ? Number(summary.totalDurationSeconds)
          : items.reduce((total, item) => total + item.durationSeconds, 0),
        invalidItems: Number.isInteger(summary.invalidItems)
          ? summary.invalidItems
          : items.filter((item) => item.parseIssues.length > 0).length,
        duplicateSequenceNumbers: Array.isArray(summary.duplicateSequenceNumbers)
          ? summary.duplicateSequenceNumbers.filter((entry) => Number.isInteger(entry))
          : [],
        richItems: Number.isInteger(summary.richItems) ? summary.richItems : 0,
        simpleItems: Number.isInteger(summary.simpleItems) ? summary.simpleItems : 0
      },
      errors: Array.isArray(value.errors)
        ? value.errors.filter((entry) => typeof entry === "string" && entry.trim())
        : [],
      syncSignature: typeof value.syncSignature === "string" ? value.syncSignature : buildSyncSignature(items)
    };
  }

  function sanitizeAssetEntry(value) {
    const assetName = typeof value?.assetName === "string" ? value.assetName.trim() : "";
    const normalized = normalizeAssetReference(assetName);

    return {
      assetName,
      normalizedName: normalized.normalizedName,
      sequenceNumber: normalized.sequenceNumber,
      assetKey: normalized.assetKey,
      sourceLabel: typeof value?.sourceLabel === "string" ? value.sourceLabel.trim() : assetName
    };
  }

  function sanitizeMatchEntry(value) {
    return {
      itemId: typeof value?.itemId === "string" ? value.itemId : "",
      syncId: typeof value?.syncId === "string" ? value.syncId : "",
      expectedAssetKey: typeof value?.expectedAssetKey === "string" ? value.expectedAssetKey : "",
      sequenceNumber: Number.isInteger(value?.sequenceNumber) ? value.sequenceNumber : 0,
      matchStatus: ITEM_MATCH_STATUSES.has(value?.matchStatus)
        ? value.matchStatus
        : ITEM_MATCH_STATUS.UNKNOWN,
      assetName: typeof value?.assetName === "string" ? value.assetName : "",
      candidateNames: Array.isArray(value?.candidateNames)
        ? value.candidateNames.filter((entry) => typeof entry === "string" && entry.trim())
        : [],
      reason: typeof value?.reason === "string" ? value.reason : ""
    };
  }

  function sanitizeValidationState(value) {
    const fallback = defaultValidationState();

    if (!value || typeof value !== "object") {
      return fallback;
    }

    const matches = Array.isArray(value.matches) ? value.matches.map(sanitizeMatchEntry) : [];
    const assetCatalog = Array.isArray(value.assetCatalog)
      ? value.assetCatalog.map(sanitizeAssetEntry).filter((entry) => entry.assetName)
      : [];
    const summary = value.summary && typeof value.summary === "object" ? value.summary : {};

    return {
      status: VALIDATION_STATUSES.has(value.status) ? value.status : fallback.status,
      performedAt: typeof value.performedAt === "string" ? value.performedAt : null,
      tabId: Number.isInteger(value.tabId) ? value.tabId : null,
      assetCatalog,
      matches,
      summary: {
        matched: Number.isInteger(summary.matched) ? summary.matched : 0,
        missing: Number.isInteger(summary.missing) ? summary.missing : 0,
        duplicate: Number.isInteger(summary.duplicate) ? summary.duplicate : 0,
        invalid: Number.isInteger(summary.invalid) ? summary.invalid : 0,
        readyToRun: Boolean(summary.readyToRun)
      },
      error: typeof value.error === "string" ? value.error : null,
      syncSignature: typeof value.syncSignature === "string" ? value.syncSignature : ""
    };
  }

  function sanitizeAutomationState(value) {
    const fallback = defaultAutomationState();

    if (!value || typeof value !== "object") {
      return fallback;
    }

    return {
      status: AUTOMATION_STATUSES.has(value.status) ? value.status : fallback.status,
      tabId: Number.isInteger(value.tabId) ? value.tabId : null,
      runToken: typeof value.runToken === "string" && value.runToken ? value.runToken : null,
      startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
      stoppedAt: typeof value.stoppedAt === "string" ? value.stoppedAt : null,
      currentIndex: Number.isInteger(value.currentIndex) ? value.currentIndex : -1,
      currentItemId: typeof value.currentItemId === "string" && value.currentItemId ? value.currentItemId : null,
      completedItems: Number.isInteger(value.completedItems) ? value.completedItems : 0,
      totalItems: Number.isInteger(value.totalItems) ? value.totalItems : 0,
      error: typeof value.error === "string" ? value.error : null,
      syncSignature: typeof value.syncSignature === "string" ? value.syncSignature : ""
    };
  }

  function normalizeLogEntries(value) {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((entry) => {
        if (!entry || typeof entry !== "object") {
          return null;
        }

        return {
          id: typeof entry.id === "string" && entry.id ? entry.id : createId(),
          level: sanitizeLogLevel(entry.level),
          context: typeof entry.context === "string" && entry.context ? entry.context : "geral",
          message: typeof entry.message === "string" && entry.message ? entry.message : "(sem mensagem)",
          timestamp: typeof entry.timestamp === "string" && entry.timestamp ? entry.timestamp : nowIso()
        };
      })
      .filter(Boolean)
      .slice(0, LOG_LIMIT);
  }

  function sanitizeLogLevel(level) {
    return level === "error" || level === "success" ? level : "info";
  }

  function createLogEntry(level, context, message) {
    return {
      id: createId(),
      level: sanitizeLogLevel(level),
      context: typeof context === "string" && context ? context : "geral",
      message: typeof message === "string" && message ? message : "(sem mensagem)",
      timestamp: nowIso()
    };
  }

  function parseSyncText(text, options = {}) {
    const rawLines = typeof text === "string" ? text.split(/\r?\n/) : [];
    const cutoffIndex = rawLines.findIndex((line) => /^(AUDIO|IMAGES)\s*:/i.test(line.trim()));
    const lines = cutoffIndex >= 0 ? rawLines.slice(0, cutoffIndex) : rawLines;
    const items = [];
    const errors = [];
    let simpleItems = 0;
    let richItems = 0;
    let currentItem = null;

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (!line) {
        currentItem = null;
        continue;
      }

      const primaryEntry = parsePrimarySyncLine(line);

      if (primaryEntry) {
        currentItem = {
          id: createId(),
          syncId: primaryEntry.syncId,
          sequenceNumber: primaryEntry.sequenceNumber,
          expectedAssetKey: primaryEntry.expectedAssetKey,
          durationSeconds: primaryEntry.durationSeconds,
          sourceText: primaryEntry.sourceText,
          audioText: "",
          syncStatus: "",
          startTimeRaw: primaryEntry.startTimeRaw,
          parseIssues: []
        };

        if (!currentItem.durationSeconds) {
          currentItem.parseIssues.push("Duracao ausente ou invalida.");
        }

        if (!currentItem.sequenceNumber) {
          currentItem.parseIssues.push("Identificador de imagem invalido.");
        }

        if (currentItem.startTimeRaw) {
          richItems += 1;
        } else {
          simpleItems += 1;
        }

        items.push(currentItem);
        continue;
      }

      if (!currentItem) {
        continue;
      }

      if (/^status\s*:/i.test(line)) {
        currentItem.syncStatus = readColonValue(line);
        continue;
      }

      if (/^image\s*:/i.test(line)) {
        currentItem.sourceText = readColonValue(line) || currentItem.sourceText;
        continue;
      }

      if (/^audio\s*:/i.test(line)) {
        currentItem.audioText = readColonValue(line);
        continue;
      }
    }

    const duplicateSequenceNumbers = detectDuplicateSequenceNumbers(items);

    for (const item of items) {
      if (duplicateSequenceNumbers.includes(item.sequenceNumber)) {
        item.parseIssues.push(`Numero de imagem duplicado: ${item.sequenceNumber}.`);
      }

      if (!item.sourceText && item.startTimeRaw) {
        item.parseIssues.push("Entrada rica sem campo image:.");
      }
    }

    if (items.length === 0) {
      errors.push("Nenhuma linha valida de sync foi encontrada.");
    }

    const parsedSync = {
      sourceName: typeof options.sourceName === "string" && options.sourceName ? options.sourceName : null,
      loadedAt: nowIso(),
      items,
      summary: {
        totalItems: items.length,
        totalDurationSeconds: items.reduce((total, item) => total + item.durationSeconds, 0),
        invalidItems: items.filter((item) => item.parseIssues.length > 0).length,
        duplicateSequenceNumbers,
        richItems,
        simpleItems
      },
      errors,
      syncSignature: buildSyncSignature(items)
    };

    return sanitizeParsedSync(parsedSync);
  }

  function parsePrimarySyncLine(line) {
    const match = line.match(/^(image_(\d+))\s*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|\s*(.+)$/i);

    if (!match) {
      return null;
    }

    const syncId = match[1].toLowerCase();
    const digits = match[2];
    const durationSeconds = Number(match[3]);
    const remainder = match[4].trim();
    const startTimeRaw = isClockValue(remainder) ? remainder : "";
    const sourceText = startTimeRaw ? "" : remainder;

    return {
      syncId,
      sequenceNumber: Number.parseInt(digits, 10),
      expectedAssetKey: digits.padStart(Math.max(2, digits.length), "0"),
      durationSeconds,
      startTimeRaw,
      sourceText
    };
  }

  function readColonValue(line) {
    const separatorIndex = line.indexOf(":");
    return separatorIndex >= 0 ? line.slice(separatorIndex + 1).trim() : "";
  }

  function detectDuplicateSequenceNumbers(items) {
    const counts = new Map();

    for (const item of items) {
      if (!Number.isInteger(item.sequenceNumber) || item.sequenceNumber <= 0) {
        continue;
      }

      counts.set(item.sequenceNumber, (counts.get(item.sequenceNumber) || 0) + 1);
    }

    return Array.from(counts.entries())
      .filter(([, count]) => count > 1)
      .map(([sequenceNumber]) => sequenceNumber)
      .sort((left, right) => left - right);
  }

  function normalizeAssetReference(name) {
    const assetName = typeof name === "string" ? name.trim() : "";
    const normalizedName = assetName.toLowerCase();
    const baseName = normalizedName.replace(/\.[a-z0-9]+$/i, "");

    const patterns = [
      /(?:^|[_\s-])0*(\d{1,6})(?:$|[_\s-])/,
      /^0*(\d{1,6})$/,
      /(\d{1,6})$/
    ];

    for (const pattern of patterns) {
      const match = baseName.match(pattern);

      if (!match) {
        continue;
      }

      const digits = match[1];
      const sequenceNumber = Number.parseInt(digits, 10);

      if (!Number.isInteger(sequenceNumber) || sequenceNumber <= 0) {
        continue;
      }

      return {
        normalizedName,
        sequenceNumber,
        assetKey: digits.padStart(Math.max(2, digits.length), "0")
      };
    }

    return {
      normalizedName,
      sequenceNumber: 0,
      assetKey: ""
    };
  }

  function matchItemsToAssets(items, assetCatalog) {
    const safeItems = Array.isArray(items) ? items.map(sanitizeParsedItem) : [];
    const safeAssets = Array.isArray(assetCatalog)
      ? assetCatalog.map(sanitizeAssetEntry).filter((entry) => entry.assetName)
      : [];

    const matches = safeItems.map((item) => {
      if (item.parseIssues.length > 0) {
        return {
          itemId: item.id,
          syncId: item.syncId,
          expectedAssetKey: item.expectedAssetKey,
          sequenceNumber: item.sequenceNumber,
          matchStatus: ITEM_MATCH_STATUS.INVALID,
          assetName: "",
          candidateNames: [],
          reason: item.parseIssues.join(" ")
        };
      }

      const candidates = safeAssets.filter((asset) => asset.sequenceNumber === item.sequenceNumber);

      if (candidates.length === 0) {
        return {
          itemId: item.id,
          syncId: item.syncId,
          expectedAssetKey: item.expectedAssetKey,
          sequenceNumber: item.sequenceNumber,
          matchStatus: ITEM_MATCH_STATUS.MISSING,
          assetName: "",
          candidateNames: [],
          reason: "Nenhum arquivo importado bate com o numero esperado."
        };
      }

      if (candidates.length > 1) {
        return {
          itemId: item.id,
          syncId: item.syncId,
          expectedAssetKey: item.expectedAssetKey,
          sequenceNumber: item.sequenceNumber,
          matchStatus: ITEM_MATCH_STATUS.DUPLICATE,
          assetName: "",
          candidateNames: candidates.map((asset) => asset.assetName),
          reason: "Mais de um arquivo importado bate com o numero esperado."
        };
      }

      return {
        itemId: item.id,
        syncId: item.syncId,
        expectedAssetKey: item.expectedAssetKey,
        sequenceNumber: item.sequenceNumber,
        matchStatus: ITEM_MATCH_STATUS.MATCHED,
        assetName: candidates[0].assetName,
        candidateNames: [candidates[0].assetName],
        reason: ""
      };
    });

    const summary = matches.reduce((accumulator, match) => {
      if (match.matchStatus === ITEM_MATCH_STATUS.MATCHED) {
        accumulator.matched += 1;
      } else if (match.matchStatus === ITEM_MATCH_STATUS.MISSING) {
        accumulator.missing += 1;
      } else if (match.matchStatus === ITEM_MATCH_STATUS.DUPLICATE) {
        accumulator.duplicate += 1;
      } else if (match.matchStatus === ITEM_MATCH_STATUS.INVALID) {
        accumulator.invalid += 1;
      }

      return accumulator;
    }, {
      matched: 0,
      missing: 0,
      duplicate: 0,
      invalid: 0,
      readyToRun: false
    });

    summary.readyToRun = matches.length > 0
      && summary.matched === matches.length
      && summary.missing === 0
      && summary.duplicate === 0
      && summary.invalid === 0;

    return {
      matches,
      summary
    };
  }

  function buildSyncSignature(items) {
    if (!Array.isArray(items) || items.length === 0) {
      return "";
    }

    return items
      .map((item) => {
        const safeItem = sanitizeParsedItem(item);
        return [
          safeItem.syncId,
          safeItem.sequenceNumber,
          safeItem.expectedAssetKey,
          safeItem.durationSeconds,
          safeItem.startTimeRaw,
          safeItem.sourceText
        ].join("|");
      })
      .join("\n");
  }

  function formatDurationClock(totalSeconds) {
    const safeTotal = Math.max(0, Math.round(Number(totalSeconds) || 0));
    const hours = Math.floor(safeTotal / 3600);
    const minutes = Math.floor((safeTotal % 3600) / 60);
    const seconds = safeTotal % 60;

    if (hours > 0) {
      return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    }

    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  function formatDurationSeconds(value) {
    const safeValue = Number.isFinite(value) ? Number(value) : 0;
    return `${safeValue.toFixed(2)}s`;
  }

  function getMatchBadgeLabel(matchStatus) {
    switch (matchStatus) {
      case ITEM_MATCH_STATUS.MATCHED:
        return "OK";
      case ITEM_MATCH_STATUS.MISSING:
        return "Faltando";
      case ITEM_MATCH_STATUS.DUPLICATE:
        return "Duplicado";
      case ITEM_MATCH_STATUS.INVALID:
        return "Invalido";
      default:
        return "Nao validado";
    }
  }

  function getAutomationBadgeLabel(status) {
    switch (status) {
      case AUTOMATION_STATUS.RUNNING:
        return "Executando";
      case AUTOMATION_STATUS.STOPPING:
        return "Interrompendo";
      case AUTOMATION_STATUS.STOPPED:
        return "Interrompido";
      case AUTOMATION_STATUS.COMPLETED:
        return "Concluido";
      case AUTOMATION_STATUS.ERROR:
        return "Erro";
      default:
        return "Parado";
    }
  }

  function isClockValue(value) {
    return /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value);
  }

  function isClipchampUrl(url) {
    if (typeof url !== "string" || !url) {
      return false;
    }

    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:"
        && parsed.hostname === "app.clipchamp.com";
    } catch (_error) {
      return false;
    }
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function createId() {
    if (globalScope.crypto && typeof globalScope.crypto.randomUUID === "function") {
      return globalScope.crypto.randomUUID();
    }

    return `clipchamp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  const api = {
    STORAGE_KEYS,
    VALIDATION_STATUS,
    AUTOMATION_STATUS,
    ITEM_MATCH_STATUS,
    LOG_LIMIT,
    defaultParsedSync,
    defaultValidationState,
    defaultAutomationState,
    sanitizeParsedItem,
    sanitizeParsedSync,
    sanitizeValidationState,
    sanitizeAutomationState,
    normalizeLogEntries,
    createLogEntry,
    parseSyncText,
    normalizeAssetReference,
    matchItemsToAssets,
    buildSyncSignature,
    formatDurationClock,
    formatDurationSeconds,
    getMatchBadgeLabel,
    getAutomationBadgeLabel,
    isClockValue,
    isClipchampUrl,
    nowIso,
    createId
  };

  globalScope.ClipchampAutomationShared = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
