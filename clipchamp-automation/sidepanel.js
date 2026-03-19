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
  formatDurationClock,
  getAutomationBadgeLabel
} = ClipchampAutomationShared;

const fileInput = document.getElementById("fileInput");
const filePicker = document.getElementById("filePicker");
const clearSyncButton = document.getElementById("clearSyncButton");
const validateButton = document.getElementById("validateButton");
const revalidateButton = document.getElementById("revalidateButton");
const runButton = document.getElementById("runButton");
const runDurationOnlyButton = document.getElementById("runDurationOnlyButton");
const stopButton = document.getElementById("stopButton");
const clearLogsButton = document.getElementById("clearLogsButton");
const automationBadge = document.getElementById("automationBadge");
const statusMessage = document.getElementById("statusMessage");
const totalCount = document.getElementById("totalCount");
const durationCount = document.getElementById("durationCount");
const matchedCount = document.getElementById("matchedCount");
const issueCount = document.getElementById("issueCount");
const syncMeta = document.getElementById("syncMeta");
const validationMeta = document.getElementById("validationMeta");
const automationSummary = document.getElementById("automationSummary");
const logOutput = document.getElementById("logOutput");

let parsedSync = defaultParsedSync();
let validationState = defaultValidationState();
let automationState = defaultAutomationState();
let logs = [];
let localStatusMessage = "";

initialize();

fileInput.addEventListener("change", handleFileImport);
clearSyncButton.addEventListener("click", () => {
  void clearLoadedSync();
});
validateButton.addEventListener("click", () => {
  void requestValidation();
});
revalidateButton.addEventListener("click", () => {
  void requestValidation();
});
runButton.addEventListener("click", () => {
  void requestAutomationRun();
});
runDurationOnlyButton.addEventListener("click", () => {
  void requestDurationOnlyRun();
});
stopButton.addEventListener("click", () => {
  void requestAutomationStop();
});
clearLogsButton.addEventListener("click", () => {
  void clearLogs();
});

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
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.PARSED_SYNC,
    STORAGE_KEYS.VALIDATION,
    STORAGE_KEYS.AUTOMATION,
    STORAGE_KEYS.LOGS
  ]);

  parsedSync = sanitizeParsedSync(stored[STORAGE_KEYS.PARSED_SYNC]);
  validationState = sanitizeValidationState(stored[STORAGE_KEYS.VALIDATION]);
  automationState = sanitizeAutomationState(stored[STORAGE_KEYS.AUTOMATION]);
  logs = normalizeLogEntries(stored[STORAGE_KEYS.LOGS]);
  localStatusMessage = "";

  render();
}

async function handleFileImport(event) {
  if (isAutomationBusy()) {
    localStatusMessage = "Interrompa a automacao antes de carregar outro sync.";
    render();
    fileInput.value = "";
    return;
  }

  const [file] = event.target.files || [];

  if (!file) {
    return;
  }

  const text = await file.text();
  const response = await chrome.runtime.sendMessage({
    type: "PARSE_SYNC",
    payload: {
      sourceName: file.name,
      text
    }
  });

  if (!response?.ok) {
    localStatusMessage = response?.error || "Nao foi possivel carregar o sync.";
    render();
    fileInput.value = "";
    return;
  }

  localStatusMessage = `Sync ${file.name} carregado.`;
  fileInput.value = "";
  await refreshStateFromStorage();
}

async function requestValidation() {
  const response = await chrome.runtime.sendMessage({
    type: "VALIDATE_MEDIA"
  });

  localStatusMessage = response?.ok
    ? "Validacao concluida."
    : (response?.error || "Nao foi possivel validar Minha midia.");

  render();
}

async function requestAutomationRun() {
  const response = await chrome.runtime.sendMessage({
    type: "RUN_AUTOMATION",
    payload: {
      mode: "full"
    }
  });

  localStatusMessage = response?.ok
    ? "Automacao iniciada."
    : (response?.error || "Nao foi possivel iniciar a automacao.");

  render();
}

async function requestDurationOnlyRun() {
  const response = await chrome.runtime.sendMessage({
    type: "RUN_AUTOMATION",
    payload: {
      mode: "duration-only"
    }
  });

  localStatusMessage = response?.ok
    ? "Fase 2 iniciada."
    : (response?.error || "Nao foi possivel iniciar a fase 2.");

  render();
}

async function requestAutomationStop() {
  const response = await chrome.runtime.sendMessage({
    type: "STOP_AUTOMATION",
    payload: {
      reason: "Automacao interrompida manualmente."
    }
  });

  localStatusMessage = response?.ok
    ? "Automacao interrompida."
    : (response?.error || "Nao foi possivel interromper a automacao.");

  render();
}

async function clearLogs() {
  await chrome.runtime.sendMessage({
    type: "CLEAR_LOGS"
  });

  localStatusMessage = "Console limpo.";
  render();
}

async function clearLoadedSync() {
  if (isAutomationBusy()) {
    localStatusMessage = "Interrompa a automacao antes de limpar o sync.";
    render();
    return;
  }

  const response = await chrome.runtime.sendMessage({
    type: "CLEAR_SYNC"
  });

  localStatusMessage = response?.ok
    ? "Sync removido."
    : (response?.error || "Nao foi possivel limpar o sync.");

  render();
}

function render() {
  const hasItems = parsedSync.items.length > 0;
  const issueTotal = parsedSync.summary.invalidItems
    + validationState.summary.missing
    + validationState.summary.duplicate;
  const currentItem = parsedSync.items.find((item) => item.id === automationState.currentItemId) || null;
  const running = isAutomationBusy();

  totalCount.textContent = String(parsedSync.summary.totalItems);
  durationCount.textContent = formatDurationClock(parsedSync.summary.totalDurationSeconds);
  matchedCount.textContent = String(validationState.summary.matched);
  issueCount.textContent = String(issueTotal);

  fileInput.disabled = running;
  filePicker.classList.toggle("disabled", running);
  clearSyncButton.disabled = !hasItems || running;
  validateButton.disabled = !hasItems || running;
  revalidateButton.disabled = !hasItems || running;
  runButton.disabled = !hasItems || running || !validationState.summary.readyToRun;
  runDurationOnlyButton.disabled = !hasItems || running;
  stopButton.disabled = !running;

  automationBadge.textContent = getAutomationBadgeLabel(automationState.status);
  automationBadge.className = `status-badge ${automationState.status}`;
  statusMessage.textContent = buildStatusMessage();
  syncMeta.textContent = buildSyncMeta();
  validationMeta.textContent = buildValidationMeta();
  automationSummary.textContent = buildAutomationSummary(currentItem);
  renderLogs();
}

function renderLogs() {
  if (logs.length === 0) {
    logOutput.value = "Sem eventos ainda.";
    return;
  }

  logOutput.value = logs
    .slice()
    .reverse()
    .map((entry) => `[${formatLogTime(entry.timestamp)}] ${entry.level.toUpperCase()} ${entry.context}: ${entry.message}`)
    .join("\n");
  logOutput.scrollTop = logOutput.scrollHeight;
}

function buildStatusMessage() {
  if (localStatusMessage) {
    return localStatusMessage;
  }

  if (automationState.status === AUTOMATION_STATUS.RUNNING) {
    return "Automacao em andamento no Clipchamp.";
  }

  if (automationState.status === AUTOMATION_STATUS.ERROR && automationState.error) {
    return automationState.error;
  }

  if (validationState.status === VALIDATION_STATUS.ERROR && validationState.error) {
    return validationState.error;
  }

  if (parsedSync.items.length === 0) {
    return "Nenhum sync carregado.";
  }

  if (validationState.summary.readyToRun) {
    return "Tudo pronto para executar.";
  }

  if (validationState.status === VALIDATION_STATUS.READY) {
    return "A validacao terminou, mas ainda existem pendencias para corrigir.";
  }

  return "Carregue o sync e valide Minha midia antes de executar.";
}

function buildSyncMeta() {
  if (parsedSync.items.length === 0) {
    return "Nenhum arquivo selecionado.";
  }

  const pieces = [
    parsedSync.sourceName || "Arquivo sem nome",
    `${parsedSync.summary.totalItems} item(ns)`,
    `${parsedSync.summary.simpleItems} simples`,
    `${parsedSync.summary.richItems} ricos`,
    `Carregado em ${formatLogTime(parsedSync.loadedAt)}`
  ];

  if (parsedSync.summary.invalidItems > 0) {
    pieces.push(`${parsedSync.summary.invalidItems} invalido(s)`);
  }

  if (parsedSync.summary.duplicateSequenceNumbers.length > 0) {
    pieces.push(`Duplicados: ${parsedSync.summary.duplicateSequenceNumbers.join(", ")}`);
  }

  return pieces.join(" · ");
}

function buildValidationMeta() {
  if (parsedSync.items.length === 0) {
    return "Sem sync carregado.";
  }

  if (validationState.status === VALIDATION_STATUS.IDLE) {
    return "Ainda nao executada.";
  }

  if (validationState.status === VALIDATION_STATUS.RUNNING) {
    return "Varredura em andamento em Minha midia.";
  }

  if (validationState.status === VALIDATION_STATUS.ERROR) {
    return validationState.error || "A validacao falhou.";
  }

  return [
    `${validationState.summary.matched} OK`,
    `${validationState.summary.missing} faltando`,
    `${validationState.summary.duplicate} duplicado(s)`,
    `${validationState.summary.invalid} invalido(s)`,
    validationState.performedAt ? `Validado em ${formatLogTime(validationState.performedAt)}` : ""
  ].filter(Boolean).join(" · ");
}

function buildAutomationSummary(currentItem) {
  if (automationState.status === AUTOMATION_STATUS.RUNNING) {
    return [
      `${automationState.completedItems}/${automationState.totalItems} concluido(s)`,
      currentItem ? `Atual: ${currentItem.syncId}` : ""
    ].filter(Boolean).join(" · ");
  }

  if (automationState.status === AUTOMATION_STATUS.COMPLETED) {
    return `Concluida em ${formatLogTime(automationState.stoppedAt)}.`;
  }

  if (automationState.status === AUTOMATION_STATUS.STOPPED) {
    return automationState.error || "Interrompida manualmente.";
  }

  if (automationState.status === AUTOMATION_STATUS.ERROR) {
    return automationState.error || "A automacao falhou.";
  }

  return "Nenhuma automacao em andamento.";
}

function isAutomationBusy() {
  return automationState.status === AUTOMATION_STATUS.RUNNING
    || automationState.status === AUTOMATION_STATUS.STOPPING;
}

function formatLogTime(timestamp) {
  if (!timestamp) {
    return "--:--:--";
  }

  try {
    return new Date(timestamp).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  } catch (_error) {
    return timestamp;
  }
}
