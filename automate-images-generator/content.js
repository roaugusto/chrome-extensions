const MESSAGE_TYPE_PASTE = "PASTE_PROMPT";
const MESSAGE_TYPE_AUTOMATION_RUN_ITEM = "AUTOMATION_RUN_ITEM";
const MESSAGE_TYPE_AUTOMATION_STOP = "AUTOMATION_STOP";
const MESSAGE_TYPE_AUTOMATION_EXPORT_CANDIDATE = "AUTOMATION_EXPORT_CANDIDATE";
const MESSAGE_TYPE_AUTOMATION_DOWNLOAD_CANDIDATE = "AUTOMATION_DOWNLOAD_CANDIDATE";
const MESSAGE_TYPE_AUTOMATION_TRIGGER_CANDIDATE_DOWNLOAD = "AUTOMATION_TRIGGER_CANDIDATE_DOWNLOAD";
const MESSAGE_TYPE_AUTOMATION_EVENT = "AUTOMATION_EVENT";

const SESSION_POLL_INTERVAL_MS = 1200;
const SUBMIT_RETRY_DELAY_MS = 1800;
const LARGE_IMAGE_MIN_SIZE = 128;
const IMAGE_SETTLE_MS = 1500;
const READY_MARKER_DELAY_MS = 2000;
const DOWNLOAD_READINESS_RETRY_MS = 1200;
const IMAGE_CHOICE_CLICK_COOLDOWN_MS = 4000;

const elementTokens = new WeakMap();
let nextElementToken = 1;
let automationSession = null;
const candidateStore = new Map();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  switch (message?.type) {
    case MESSAGE_TYPE_PASTE: {
      const prompt = typeof message.payload?.prompt === "string" ? message.payload.prompt : "";

      if (!prompt) {
        sendResponse({
          ok: false,
          error: "Prompt invalido."
        });
        return false;
      }

      const success = insertPromptIntoComposer(prompt);

      sendResponse(success
        ? { ok: true }
        : {
            ok: false,
            error: "Campo de texto do ChatGPT nao encontrado."
          });

      return false;
    }

    case MESSAGE_TYPE_AUTOMATION_RUN_ITEM:
      void runAutomationItem(message.payload)
        .then(sendResponse)
        .catch((error) => {
          console.error("Falha ao iniciar automacao no content script.", error);
          sendResponse({
            ok: false,
            error: "Nao foi possivel iniciar a automacao no ChatGPT."
          });
        });
      return true;

    case MESSAGE_TYPE_AUTOMATION_STOP:
      stopAutomationSession();
      sendResponse({ ok: true });
      return false;

    case MESSAGE_TYPE_AUTOMATION_EXPORT_CANDIDATE:
      void exportCandidate(message.payload?.candidateId)
        .then(sendResponse)
        .catch((error) => {
          console.error("Falha ao exportar imagem candidata.", error);
          sendResponse({
            ok: false,
            error: "Nao foi possivel exportar a imagem detectada."
          });
        });
      return true;

    case MESSAGE_TYPE_AUTOMATION_TRIGGER_CANDIDATE_DOWNLOAD:
      void triggerCandidateDownload(message.payload?.candidateId)
        .then(sendResponse)
        .catch((error) => {
          console.error("Falha ao clicar no download da imagem.", error);
          sendResponse({
            ok: false,
            error: "Nao foi possivel clicar no botao Baixar da imagem."
          });
        });
      return true;

    case MESSAGE_TYPE_AUTOMATION_DOWNLOAD_CANDIDATE:
      void downloadCandidateDirect(message.payload?.candidateId, message.payload?.filename)
        .then(sendResponse)
        .catch((error) => {
          console.error("Falha ao disparar download direto da imagem.", error);
          sendResponse({
            ok: false,
            error: "Nao foi possivel baixar a imagem diretamente."
          });
        });
      return true;

    default:
      return false;
  }
});

async function runAutomationItem(payload) {
  const prompt = typeof payload?.prompt === "string" ? payload.prompt : "";
  const itemId = typeof payload?.itemId === "string" ? payload.itemId : "";
  const attemptToken = typeof payload?.attemptToken === "string" ? payload.attemptToken : "";

  if (!prompt || !itemId || !attemptToken) {
    return {
      ok: false,
      error: "Parametros invalidos para executar a automacao."
    };
  }

  stopAutomationSession();
  candidateStore.clear();

  const composer = findComposer();

  if (!composer) {
    return {
      ok: false,
      error: "Campo de texto do ChatGPT nao encontrado."
    };
  }

  const baselineAssistantTurnIds = new Set(getAssistantTurns().map((turn) => getElementToken(turn)));
  const baselineUserTurnCount = getUserTurns().length;
  const baselineImageKeys = new Set(getLargeImages(document).map(getImageCandidateKey));
  const inserted = insertPromptIntoComposer(prompt);

  if (!inserted) {
    return {
      ok: false,
      error: "Nao foi possivel colar o prompt automaticamente."
    };
  }

  const submitted = submitComposerPrompt(composer);

  if (!submitted) {
    return {
      ok: false,
      error: "Nao foi possivel enviar o prompt automaticamente."
    };
  }

  automationSession = {
    itemId,
    attemptToken,
    prompt,
    startUrl: location.href,
    baselineAssistantTurnIds,
    baselineUserTurnCount,
    baselineImageKeys,
    pendingImageKey: null,
    pendingImageSince: 0,
    readyMarkerKey: null,
    readyMarkerSince: 0,
    lastReadinessCheckAt: 0,
    lastReadinessCheckKey: null,
    imageChoiceRequested: false,
    imageChoiceClickAt: 0,
    pollId: null,
    observer: null,
    submitRetryTimerId: null,
    finished: false
  };

  automationSession.observer = new MutationObserver(() => {
    void inspectAutomationSession(automationSession);
  });
  automationSession.observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true
  });
  automationSession.pollId = window.setInterval(() => {
    void inspectAutomationSession(automationSession);
  }, SESSION_POLL_INTERVAL_MS);
  automationSession.submitRetryTimerId = window.setTimeout(() => {
    if (!isCurrentSession(automationSession)) {
      return;
    }

    const expectedUserTurns = getUserTurns().length;

    if (expectedUserTurns < automationSession.baselineUserTurnCount + 1) {
      retryComposerSubmit(composer);
    }
  }, SUBMIT_RETRY_DELAY_MS);

  void inspectAutomationSession(automationSession);

  return { ok: true };
}

async function inspectAutomationSession(session) {
  if (!isCurrentSession(session) || session.finished) {
    return;
  }

  if (location.href !== session.startUrl) {
    await reportAutomationEvent(session, "manual_interference", {
      message: "A conversa foi alterada durante a automacao."
    });
    return;
  }

  const userTurns = getUserTurns();
  const assistantTurns = getAssistantTurns();

  if (userTurns.length < session.baselineUserTurnCount + 1) {
    const waitBannerText = findWaitBannerText();

    if (waitBannerText) {
      const waitMs = parseWaitDuration(waitBannerText);

      if (waitMs > 0) {
        await reportAutomationEvent(session, "wait", {
          message: waitBannerText,
          waitMs
        });
      }
    }

    return;
  }

  if (await maybeChooseFirstImageOption(session, assistantTurns)) {
    return;
  }

  maybeAbsorbAutomatedImageChoiceTurn(session, userTurns);

  if (userTurns.length > session.baselineUserTurnCount + 1) {
    await reportAutomationEvent(session, "manual_interference", {
      message: "Uma nova mensagem manual do usuario foi detectada na mesma conversa."
    });
    return;
  }

  const newAssistantTurns = assistantTurns.filter((turn) => {
    return !session.baselineAssistantTurnIds.has(getElementToken(turn));
  });

  const freshImageCandidate = findFreshImageCandidate(
    newAssistantTurns.length > 0 ? newAssistantTurns : assistantTurns,
    session.baselineImageKeys
  );

  const settledImageCandidate = getSettledImageCandidate(session, freshImageCandidate);

  if (settledImageCandidate && hasCandidateReadyMarkerLongEnough(session, settledImageCandidate)) {
    const candidateReady = await canPrepareSettledCandidateForDownload(session, settledImageCandidate);

    if (!candidateReady) {
      return;
    }

    await reportAutomationEvent(session, "image_ready", {
      candidate: settledImageCandidate
    }, { preserveCandidate: true });
    return;
  }

  if (newAssistantTurns.length === 0) {
    const waitBannerText = findWaitBannerText();

    if (waitBannerText) {
      const waitMs = parseWaitDuration(waitBannerText);

      if (waitMs > 0) {
        await reportAutomationEvent(session, "wait", {
          message: waitBannerText,
          waitMs
        });
      }
    }

    return;
  }

  const latestAssistantTurn = newAssistantTurns[newAssistantTurns.length - 1];
  const latestAssistantText = normalizeText(latestAssistantTurn.innerText || latestAssistantTurn.textContent || "");

  const waitMs = parseWaitDuration(latestAssistantText);

  if (waitMs > 0) {
    await reportAutomationEvent(session, "wait", {
      message: latestAssistantText,
      waitMs
    });
    return;
  }

  if (looksLikePolicyViolation(latestAssistantText)) {
    await reportAutomationEvent(session, "violation", {
      message: latestAssistantText
    });
  }
}

async function exportCandidate(candidateId) {
  const candidate = candidateStore.get(candidateId);

  if (!candidate) {
    return {
      ok: false,
      error: "A imagem candidata nao esta mais disponivel no DOM."
    };
  }

  try {
    const dataUrl = await imageCandidateToDataUrl(candidate);
    candidateStore.delete(candidateId);

    return {
      ok: true,
      dataUrl,
      mimeType: getMimeTypeFromDataUrl(dataUrl)
    };
  } catch (error) {
    if (candidate.url && candidate.url.startsWith("data:")) {
      candidateStore.delete(candidateId);
      return {
        ok: true,
        dataUrl: candidate.url,
        mimeType: getMimeTypeFromDataUrl(candidate.url)
      };
    }

    return {
      ok: false,
      error: error instanceof Error
        ? error.message
        : "Nao foi possivel converter a imagem para download."
    };
  }
}

async function triggerCandidateDownload(candidateId) {
  const candidate = candidateStore.get(candidateId);

  if (!candidate) {
    return {
      ok: false,
      error: "A imagem candidata nao esta mais disponivel para acionar o download."
    };
  }

  const downloadControl = await findDownloadControlForCandidate(candidate.image);

  if (!downloadControl) {
    return {
      ok: false,
      error: "Botao Baixar nao encontrado no card da imagem."
    };
  }

  downloadControl.click();

  return {
    ok: true
  };
}

async function downloadCandidateDirect(candidateId, filename) {
  const candidate = candidateStore.get(candidateId);

  if (!candidate) {
    return {
      ok: false,
      error: "A imagem candidata nao esta mais disponivel para download direto."
    };
  }

  const source = resolveCandidateSource(candidate);

  if (!source) {
    return {
      ok: false,
      error: "A imagem detectada nao possui uma fonte valida para download."
    };
  }

  const safeFilename = typeof filename === "string" && filename ? filename : "imagem.png";

  if (source.startsWith("data:")) {
    downloadFromUrl(source, safeFilename);

    return {
      ok: true
    };
  }

  try {
    const blob = await imageCandidateToBlob(candidate);
    await downloadBlobCandidate(blob, safeFilename);

    return {
      ok: true
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error
        ? error.message
        : "Nao foi possivel preparar a imagem para download."
    };
  }
}

function scheduleObjectUrlRevoke(objectUrl) {
  if (!objectUrl) {
    return;
  }

  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1500);
}

async function downloadBlobCandidate(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);

  try {
    downloadFromUrl(objectUrl, filename);
  } finally {
    scheduleObjectUrlRevoke(objectUrl);
  }
}

async function imageCandidateToBlob(candidate) {
  if (candidate?.image instanceof HTMLImageElement) {
    try {
      return await imageElementToBlob(candidate.image, candidate.mimeType);
    } catch (_error) {
      // Continua para o fetch autenticado como fallback.
    }
  }

  const source = resolveCandidateSource(candidate);

  if (!source) {
    throw new Error("Imagem sem fonte exportavel.");
  }

  return fetchCandidateBlob(source);
}

async function imageElementToBlob(image, mimeType) {
  await ensureImageReady(image);

  const width = image.naturalWidth || image.width || 0;
  const height = image.naturalHeight || image.height || 0;

  if (width <= 0 || height <= 0) {
    throw new Error("Dimensoes da imagem indisponiveis para exportacao.");
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");

  if (!context) {
    throw new Error("Canvas 2D indisponivel para exportacao.");
  }

  context.drawImage(image, 0, 0, width, height);

  return canvasToBlob(canvas, normalizeCanvasMimeType(mimeType));
}

function ensureImageReady(image) {
  if (!(image instanceof HTMLImageElement)) {
    return Promise.reject(new Error("Elemento de imagem invalido."));
  }

  if (image.complete && image.naturalWidth > 0) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      image.removeEventListener("load", handleLoad);
      image.removeEventListener("error", handleError);
      window.clearTimeout(timeoutId);
    };

    const handleLoad = () => {
      cleanup();
      resolve();
    };

    const handleError = () => {
      cleanup();
      reject(new Error("A imagem ainda nao terminou de carregar."));
    };

    const timeoutId = window.setTimeout(() => {
      cleanup();
      reject(new Error("Tempo esgotado ao aguardar a imagem carregar."));
    }, 4000);

    image.addEventListener("load", handleLoad, { once: true });
    image.addEventListener("error", handleError, { once: true });
  });
}

function canvasToBlob(canvas, mimeType) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
        return;
      }

      reject(new Error("Nao foi possivel converter a imagem renderizada em arquivo."));
    }, mimeType);
  });
}

function normalizeCanvasMimeType(mimeType) {
  const normalized = typeof mimeType === "string" ? mimeType.toLowerCase() : "";

  if (normalized.includes("jpeg") || normalized.includes("jpg")) {
    return "image/jpeg";
  }

  if (normalized.includes("webp")) {
    return "image/webp";
  }

  return "image/png";
}

function stopAutomationSession() {
  if (!automationSession) {
    return;
  }

  automationSession.finished = true;

  if (automationSession.observer) {
    automationSession.observer.disconnect();
  }

  if (automationSession.pollId) {
    window.clearInterval(automationSession.pollId);
  }

  if (automationSession.submitRetryTimerId) {
    window.clearTimeout(automationSession.submitRetryTimerId);
  }

  automationSession = null;
}

async function reportAutomationEvent(session, eventType, data, options = {}) {
  if (!isCurrentSession(session) || session.finished) {
    return;
  }

  session.finished = true;

  if (!options.preserveCandidate) {
    candidateStore.clear();
  }

  stopAutomationSession();

  try {
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPE_AUTOMATION_EVENT,
      payload: {
        attemptToken: session.attemptToken,
        itemId: session.itemId,
        eventType,
        data
      }
    });
  } catch (_error) {
    // O service worker pode nao estar ativo no exato momento do teardown; ignorado.
  }
}

function isCurrentSession(session) {
  return Boolean(automationSession) && automationSession.attemptToken === session.attemptToken;
}

function insertPromptIntoComposer(prompt) {
  const composer = findComposer();

  if (!composer) {
    return false;
  }

  focusComposer(composer);

  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    composer.value = prompt;
    composer.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertText",
      data: prompt
    }));
    composer.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  if (composer.isContentEditable) {
    const updated = replaceContentEditableText(composer, prompt);

    if (!updated) {
      return false;
    }

    composer.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertText",
      data: prompt
    }));
    return true;
  }

  return false;
}

function findComposer() {
  const selectors = [
    "div#prompt-textarea.ProseMirror[contenteditable='true']",
    "div#prompt-textarea[role='textbox'][contenteditable='true']",
    "div.ProseMirror#prompt-textarea",
    "#prompt-textarea",
    "textarea[name='prompt-textarea']",
    "textarea[data-testid='prompt-textarea']",
    "[data-testid='composer-text-input']",
    "div.ProseMirror[contenteditable='true']",
    "[contenteditable='true'][role='textbox']"
  ];

  for (const selector of selectors) {
    const element = document.querySelector(selector);

    if (!(element instanceof HTMLElement) || !isVisible(element)) {
      continue;
    }

    if (isEditable(element)) {
      return element;
    }

    const nestedEditable = element.querySelector("textarea, input, [contenteditable='true']");

    if (nestedEditable instanceof HTMLElement && isVisible(nestedEditable) && isEditable(nestedEditable)) {
      return nestedEditable;
    }
  }

  return null;
}

function submitComposerPrompt(composer) {
  const sendButton = findSendButton(composer);

  if (sendButton) {
    sendButton.click();
    return true;
  }

  const form = composer.closest("form");

  if (form && typeof form.requestSubmit === "function") {
    form.requestSubmit();
    return true;
  }

  return false;
}

function retryComposerSubmit(composer) {
  if (!isVisible(composer)) {
    return;
  }

  const sendButton = findSendButton(composer);

  if (sendButton) {
    sendButton.click();
    return;
  }

  const form = composer.closest("form");

  if (form && typeof form.requestSubmit === "function") {
    form.requestSubmit();
  }
}

function findSendButton(composer) {
  const form = composer.closest("form");

  if (!form) {
    return null;
  }

  const selectorCandidates = [
    "button[data-testid='send-button']",
    "button[data-testid='fruitjuice-send-button']",
    "button[aria-label*='Enviar']",
    "button[aria-label*='Send']",
    "button[aria-label*='Submit']",
    "button[type='submit']"
  ];

  for (const selector of selectorCandidates) {
    const button = form.querySelector(selector);

    if (button instanceof HTMLButtonElement && isVisible(button) && !button.disabled && !isVoiceButton(button)) {
      return button;
    }
  }

  const buttons = Array.from(form.querySelectorAll("button"));

  return buttons.find((button) => {
    if (!(button instanceof HTMLButtonElement) || button.disabled || !isVisible(button) || isVoiceButton(button)) {
      return false;
    }

    const label = `${button.getAttribute("aria-label") || ""} ${button.textContent || ""}`.toLowerCase();
    return /(send|enviar|submit)/.test(label);
  }) || null;
}

function isVoiceButton(button) {
  const label = `${button.getAttribute("aria-label") || ""} ${button.textContent || ""}`.toLowerCase();
  return /(voz|voice|ditado|microfone|microphone|start talking)/.test(label);
}

function replaceContentEditableText(element, prompt) {
  focusComposer(element);

  const selection = window.getSelection();

  if (selection) {
    selection.removeAllRanges();

    const range = document.createRange();
    range.selectNodeContents(element);
    selection.addRange(range);
  }

  const insertedByCommand = document.execCommand("insertText", false, prompt);

  if (insertedByCommand && readComposerText(element) === normalizeText(prompt)) {
    moveCaretToEnd(element);
    return true;
  }

  writePromptBlocks(element, prompt);
  moveCaretToEnd(element);

  return readComposerText(element) === normalizeText(prompt);
}

function isVisible(element) {
  const styles = window.getComputedStyle(element);
  const rect = element.getBoundingClientRect();

  return styles.visibility !== "hidden"
    && styles.display !== "none"
    && rect.width > 0
    && rect.height > 0;
}

function isEditable(element) {
  return element instanceof HTMLTextAreaElement
    || element instanceof HTMLInputElement
    || element.isContentEditable;
}

function focusComposer(element) {
  const composerSurface = element.closest("[data-composer-surface='true']");

  if (composerSurface instanceof HTMLElement) {
    composerSurface.click();
  }

  element.focus();
}

function writePromptBlocks(element, prompt) {
  element.replaceChildren();

  const lines = prompt.split(/\r?\n/);

  for (const line of lines) {
    const paragraph = document.createElement("p");

    if (line.length === 0) {
      paragraph.append(document.createElement("br"));
    } else {
      paragraph.textContent = line;
    }

    element.append(paragraph);
  }

  if (lines.length === 0) {
    const paragraph = document.createElement("p");
    paragraph.append(document.createElement("br"));
    element.append(paragraph);
  }
}

function moveCaretToEnd(element) {
  const selection = window.getSelection();

  if (!selection) {
    return;
  }

  const range = document.createRange();
  range.selectNodeContents(element);
  range.collapse(false);

  selection.removeAllRanges();
  selection.addRange(range);
}

function readComposerText(element) {
  return normalizeText(element.innerText || element.textContent || "");
}

function getAssistantTurns() {
  return getConversationTurns("assistant");
}

function getUserTurns() {
  return getConversationTurns("user");
}

function getConversationTurns(kind) {
  const selectors = kind === "assistant"
    ? [
        "article[data-turn='assistant']",
        "[data-testid^='conversation-turn-'][data-turn='assistant']",
        "[data-message-author-role='assistant']"
      ]
    : [
        "article[data-turn='user']",
        "[data-testid^='conversation-turn-'][data-turn='user']",
        "[data-message-author-role='user']"
      ];
  const turns = [];
  const seen = new Set();

  for (const selector of selectors) {
    for (const element of document.querySelectorAll(selector)) {
      if (!(element instanceof HTMLElement)) {
        continue;
      }

      const root = element.closest(`article[data-turn='${kind}']`) || element;

      if (!(root instanceof HTMLElement) || seen.has(root) || !isVisible(root)) {
        continue;
      }

      seen.add(root);
      turns.push(root);
    }
  }

  return turns;
}

function getLargeImages(root) {
  const images = Array.from(root.querySelectorAll("img"));

  return images.filter((image) => {
    if (!(image instanceof HTMLImageElement) || !isVisible(image)) {
      return false;
    }

    const renderedWidth = Math.max(image.width || 0, image.naturalWidth || 0);
    const renderedHeight = Math.max(image.height || 0, image.naturalHeight || 0);

    return renderedWidth >= LARGE_IMAGE_MIN_SIZE && renderedHeight >= LARGE_IMAGE_MIN_SIZE;
  });
}

function createImageCandidate(turn, baselineImageKeys) {
  const images = getLargeImages(turn);

  for (const image of images) {
    const key = getImageCandidateKey(image);

    if (!key || baselineImageKeys.has(key)) {
      continue;
    }

    const candidateId = crypto.randomUUID();
    const candidate = {
      candidateId,
      image,
      url: key,
      mimeType: getMimeTypeFromUrl(key)
    };

    candidateStore.set(candidateId, candidate);

    return {
      candidateId,
      url: candidate.url,
      mimeType: candidate.mimeType
    };
  }

  return null;
}

function findFreshImageCandidate(turns, baselineImageKeys) {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const candidate = createImageCandidate(turns[index], baselineImageKeys);

    if (candidate) {
      return candidate;
    }
  }

  return null;
}

function getSettledImageCandidate(session, candidate) {
  if (!candidate) {
    session.pendingImageKey = null;
    session.pendingImageSince = 0;
    session.readyMarkerKey = null;
    session.readyMarkerSince = 0;
    session.lastReadinessCheckAt = 0;
    session.lastReadinessCheckKey = null;
    return null;
  }

  const candidateKey = typeof candidate.url === "string" && candidate.url
    ? candidate.url
    : candidate.candidateId;

  if (session.pendingImageKey !== candidateKey) {
    session.pendingImageKey = candidateKey;
    session.pendingImageSince = Date.now();
    session.readyMarkerKey = null;
    session.readyMarkerSince = 0;
    return null;
  }

  const storedCandidate = candidateStore.get(candidate.candidateId);
  const image = storedCandidate?.image;

  if (!(image instanceof HTMLImageElement) || !isImageElementReady(image)) {
    return null;
  }

  if (Date.now() - session.pendingImageSince < IMAGE_SETTLE_MS) {
    return null;
  }

  return candidate;
}

function hasCandidateReadyMarker(candidateId) {
  if (typeof candidateId !== "string" || !candidateId) {
    return false;
  }

  const candidate = candidateStore.get(candidateId);
  const image = candidate?.image;

  if (!(image instanceof HTMLImageElement)) {
    return false;
  }

  const turn = image.closest("article[data-turn='assistant']")
    || image.closest("[data-message-author-role='assistant']")
    || image.closest("article")
    || image.closest("main");

  if (!(turn instanceof HTMLElement)) {
    return false;
  }

  const turnText = normalizeMatchText(turn.innerText || turn.textContent || "");

  return /\b(imagem criada|imagens criadas|image created|images created)\b/i.test(turnText);
}

function hasCandidateReadyMarkerLongEnough(session, candidate) {
  const candidateKey = typeof candidate?.url === "string" && candidate.url
    ? candidate.url
    : candidate?.candidateId || "";

  if (!candidateKey || !hasCandidateReadyMarker(candidate?.candidateId)) {
    session.readyMarkerKey = null;
    session.readyMarkerSince = 0;
    return false;
  }

  if (session.readyMarkerKey !== candidateKey) {
    session.readyMarkerKey = candidateKey;
    session.readyMarkerSince = Date.now();
    return false;
  }

  return Date.now() - session.readyMarkerSince >= READY_MARKER_DELAY_MS;
}

async function maybeChooseFirstImageOption(session, assistantTurns) {
  const choiceControl = findFirstImageChoiceControl(assistantTurns);

  if (!choiceControl) {
    return false;
  }

  if (session.imageChoiceClickAt > 0
    && Date.now() - session.imageChoiceClickAt < IMAGE_CHOICE_CLICK_COOLDOWN_MS) {
    return true;
  }

  choiceControl.click();
  session.imageChoiceRequested = true;
  session.imageChoiceClickAt = Date.now();
  return true;
}

function maybeAbsorbAutomatedImageChoiceTurn(session, userTurns) {
  if (!session.imageChoiceRequested || !Array.isArray(userTurns) || userTurns.length === 0) {
    return;
  }

  const latestUserTurn = userTurns[userTurns.length - 1];

  if (!(latestUserTurn instanceof HTMLElement)) {
    return;
  }

  const latestUserText = normalizeMatchText(latestUserTurn.innerText || latestUserTurn.textContent || "");

  if (!/\b(a )?imagem 1 ficou melhor\b|\bimage 1\b/.test(latestUserText)) {
    return;
  }

  session.baselineUserTurnCount += 1;
  session.imageChoiceRequested = false;
  session.imageChoiceClickAt = 0;
}

function findFirstImageChoiceControl(assistantTurns) {
  const turns = Array.isArray(assistantTurns) ? [...assistantTurns].reverse() : [];

  for (const turn of turns) {
    if (!(turn instanceof HTMLElement) || !isVisible(turn)) {
      continue;
    }

    const turnText = normalizeMatchText(turn.innerText || turn.textContent || "");

    if (!/\bde qual imagem voce gosta mais\b|\bwhich image do you like more\b/.test(turnText)) {
      continue;
    }

    const controls = Array.from(turn.querySelectorAll("button, [role='button']"));
    const choiceControl = controls.find((control) => {
      if (!(control instanceof HTMLElement) || !isVisible(control)) {
        return false;
      }

      const label = normalizeMatchText([
        control.getAttribute("aria-label") || "",
        control.getAttribute("title") || "",
        control.textContent || ""
      ].join(" "));

      return /\b(a )?imagem 1 ficou melhor\b|\bimage 1\b/.test(label);
    });

    if (choiceControl) {
      return choiceControl;
    }
  }

  return null;
}

async function canPrepareSettledCandidateForDownload(session, candidate) {
  const candidateKey = typeof candidate?.url === "string" && candidate.url
    ? candidate.url
    : candidate?.candidateId || "";
  const now = Date.now();

  if (session.lastReadinessCheckKey === candidateKey
    && now - session.lastReadinessCheckAt < DOWNLOAD_READINESS_RETRY_MS) {
    return false;
  }

  session.lastReadinessCheckKey = candidateKey;
  session.lastReadinessCheckAt = now;

  return canPrepareCandidateForDownload(candidate?.candidateId);
}

async function canPrepareCandidateForDownload(candidateId) {
  if (typeof candidateId !== "string" || !candidateId) {
    return false;
  }

  const candidate = candidateStore.get(candidateId);

  if (!candidate) {
    return false;
  }

  try {
    const blob = await imageCandidateToBlob(candidate);
    return blob instanceof Blob && blob.size > 0;
  } catch (_error) {
    return false;
  }
}

function isImageElementReady(image) {
  return image instanceof HTMLImageElement
    && image.complete
    && image.naturalWidth >= LARGE_IMAGE_MIN_SIZE
    && image.naturalHeight >= LARGE_IMAGE_MIN_SIZE;
}

function isGenerationInProgress() {
  return Boolean(findStopButton()) || Boolean(findGenerationStatusText());
}

function findStopButton() {
  const composer = findComposer();
  const form = composer?.closest("form");
  const selectors = [
    "button[data-testid='stop-button']",
    "button[aria-label*='Stop' i]",
    "button[aria-label*='Parar' i]",
    "button[aria-label*='Interromper' i]",
    "button[title*='Stop' i]",
    "button[title*='Parar' i]",
    "button[title*='Interromper' i]"
  ];

  const findExplicitStopButton = (scope) => {
    for (const selector of selectors) {
      const control = scope.querySelector(selector);

      if (control instanceof HTMLButtonElement && isVisible(control) && !isVoiceButton(control)) {
        return control;
      }
    }

    return null;
  };

  if (form instanceof HTMLElement) {
    const explicitStopButton = findExplicitStopButton(form);

    if (explicitStopButton) {
      return explicitStopButton;
    }

    const buttons = Array.from(form.querySelectorAll("button"));
    const stopButton = buttons.find((button) => {
      if (!(button instanceof HTMLButtonElement) || !isVisible(button) || isVoiceButton(button)) {
        return false;
      }

      const label = `${button.getAttribute("aria-label") || ""} ${button.getAttribute("title") || ""} ${button.textContent || ""}`
        .toLowerCase();

      return /\b(stop|parar|interromper|cancelar)\b/.test(label)
        && !/\b(audio|voice|voz|talking|falando)\b/.test(label);
    });

    if (stopButton) {
      return stopButton;
    }
  }

  return findExplicitStopButton(document.body);
}

function findGenerationStatusText() {
  const nodes = Array.from(document.querySelectorAll("[role='status'], [aria-live='polite'], [aria-live='assertive']"));
  const patterns = [
    /creating image/i,
    /creating images/i,
    /generating image/i,
    /generating images/i,
    /rendering image/i,
    /rendering images/i,
    /criando imagem/i,
    /criando imagens/i,
    /gerando imagem/i,
    /gerando imagens/i
  ];

  for (const node of nodes) {
    if (!(node instanceof HTMLElement) || !isVisible(node)) {
      continue;
    }

    const text = normalizeText(node.innerText || node.textContent || "");

    if (text && patterns.some((pattern) => pattern.test(text))) {
      return text;
    }
  }

  return "";
}

function getImageCandidateKey(image) {
  if (!(image instanceof HTMLImageElement)) {
    return "";
  }

  if (image.currentSrc || image.src) {
    return image.currentSrc || image.src || "";
  }

  const anchor = image.closest("a[href]");

  if (anchor instanceof HTMLAnchorElement && anchor.href) {
    return anchor.href;
  }

  return image.currentSrc || image.src || "";
}

function resolveCandidateSource(candidate) {
  if (typeof candidate?.url === "string" && candidate.url) {
    return candidate.url;
  }

  return getImageCandidateKey(candidate?.image);
}

async function findDownloadControlForCandidate(image) {
  const scopes = getCandidateScopes(image);

  for (let attempt = 0; attempt < 8; attempt += 1) {
    revealImageActions(scopes);

    for (const scope of scopes) {
      const control = findDownloadControl(scope);

      if (control) {
        return control;
      }
    }

    await wait(120);
  }

  for (const scope of scopes) {
    const moreControl = findMoreControl(scope);

    if (!moreControl) {
      continue;
    }

    moreControl.click();
    await wait(160);

    const menuDownload = findGlobalDownloadControl();

    if (menuDownload) {
      return menuDownload;
    }
  }

  triggerImageOpen(image);

  for (let attempt = 0; attempt < 10; attempt += 1) {
    await wait(140);

    const globalDownload = findGlobalDownloadControl();

    if (globalDownload) {
      return globalDownload;
    }
  }

  return null;
}

function getCandidateScopes(image) {
  const scopes = [];
  const visited = new Set();
  const possibleScopes = [
    getImageCardRoot(image),
    image.closest("figure"),
    image.closest("[data-testid]"),
    image.parentElement,
    image.closest("[data-message-author-role='assistant']"),
    image.closest("article"),
    image.closest("main"),
    document.body
  ];

  for (const scope of possibleScopes) {
    if (!(scope instanceof HTMLElement) || visited.has(scope)) {
      continue;
    }

    visited.add(scope);
    scopes.push(scope);
  }

  return scopes;
}

function getImageCardRoot(image) {
  if (!(image instanceof HTMLImageElement)) {
    return null;
  }

  return image.closest("[id^='image-']") || image.closest(".group\\/imagegen-image");
}

function revealImageActions(scopes) {
  for (const scope of scopes) {
    scope.scrollIntoView({
      block: "center",
      inline: "center"
    });

    const rect = scope.getBoundingClientRect();
    const clientX = rect.left + Math.min(rect.width / 2, Math.max(rect.width - 12, 12));
    const clientY = rect.top + Math.min(rect.height / 2, Math.max(rect.height - 12, 12));

    dispatchPointerEvent(scope, "pointerenter", clientX, clientY);
    dispatchPointerEvent(scope, "pointerover", clientX, clientY);
    dispatchPointerEvent(scope, "mouseenter", clientX, clientY);
    dispatchPointerEvent(scope, "mouseover", clientX, clientY);
    dispatchPointerEvent(scope, "mousemove", clientX, clientY);
  }
}

function dispatchPointerEvent(element, eventName, clientX, clientY) {
  const eventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX,
    clientY
  };

  let event;

  if (eventName.startsWith("pointer") && typeof PointerEvent === "function") {
    event = new PointerEvent(eventName, {
      ...eventInit,
      pointerType: "mouse",
      isPrimary: true
    });
  } else {
    event = new MouseEvent(eventName, eventInit);
  }

  element.dispatchEvent(event);
}

function findDownloadControl(scope) {
  if (!(scope instanceof HTMLElement)) {
    return null;
  }

  const exactButton = scope.querySelector("[data-testid='image-gen-overlay-actions'] button[aria-label='Baixar essa imagem']");

  if (exactButton instanceof HTMLElement) {
    return exactButton;
  }

  const selector = [
    "button[aria-label*='Baixar' i]",
    "button[title*='Baixar' i]",
    "button[aria-label*='Download' i]",
    "button[title*='Download' i]",
    "a[aria-label*='Baixar' i]",
    "a[title*='Baixar' i]",
    "a[aria-label*='Download' i]",
    "a[title*='Download' i]"
  ].join(", ");

  const explicitControl = scope.querySelector(selector);

  if (explicitControl instanceof HTMLElement && isVisible(explicitControl)) {
    return explicitControl;
  }

  const genericControls = Array.from(scope.querySelectorAll("button, a"));

  return genericControls.find((control) => {
    if (!(control instanceof HTMLElement) || !isVisible(control)) {
      return false;
    }

    const label = [
      control.getAttribute("aria-label") || "",
      control.getAttribute("title") || "",
      control.textContent || ""
    ].join(" ").toLowerCase();

    return /(baixar|download)/.test(label) && !/(share|compartilhar)/.test(label);
  }) || null;
}

function findMoreControl(scope) {
  if (!(scope instanceof HTMLElement)) {
    return null;
  }

  const controls = Array.from(scope.querySelectorAll("button, [role='button']"));

  return controls.find((control) => {
    if (!(control instanceof HTMLElement) || !isVisible(control)) {
      return false;
    }

    const label = [
      control.getAttribute("aria-label") || "",
      control.getAttribute("title") || "",
      control.textContent || ""
    ].join(" ").toLowerCase();

    if (/(mais|more)/.test(label)) {
      return true;
    }

    return (control.textContent || "").trim() === "...";
  }) || null;
}

function findGlobalDownloadControl() {
  const scopes = Array.from(document.querySelectorAll("[role='menu'], [role='dialog'], [data-state='open']"));
  scopes.push(document.body);

  for (const scope of scopes) {
    if (!(scope instanceof HTMLElement)) {
      continue;
    }

    const control = findDownloadControl(scope);

    if (control) {
      return control;
    }
  }

  return null;
}

function triggerImageOpen(image) {
  image.scrollIntoView({
    block: "center",
    inline: "center"
  });

  image.click();

  const anchor = image.closest("a[href]");

  if (anchor instanceof HTMLElement) {
    anchor.click();
  }
}

function downloadFromUrl(url, filename) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  window.setTimeout(() => {
    anchor.remove();
  }, 0);
}

function wait(durationMs) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, durationMs);
  });
}

function parseWaitDuration(text) {
  if (!text) {
    return 0;
  }

  const normalized = text.toLowerCase();
  const timePatterns = [
    /(\d+)\s*(minuto|minutos|minute|minutes|min)\b/,
    /(\d+)\s*(segundo|segundos|second|seconds|sec|secs)\b/
  ];

  for (const pattern of timePatterns) {
    const match = normalized.match(pattern);

    if (!match) {
      continue;
    }

    const amount = Number.parseInt(match[1], 10);

    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }

    const unit = match[2];

    if (/^seg|^sec|second/.test(unit)) {
      return amount * 1000;
    }

    return amount * 60 * 1000;
  }

  return 0;
}

function findWaitBannerText() {
  const nodes = Array.from(document.querySelectorAll("[role='alert'], [aria-live='assertive'], [aria-live='polite']"));

  for (const node of nodes) {
    if (!(node instanceof HTMLElement) || !isVisible(node)) {
      continue;
    }

    if (node.classList.contains("sr-only") || node.closest(".sr-only")) {
      continue;
    }

    const text = normalizeText(node.innerText || node.textContent || "");

    if (parseWaitDuration(text) > 0 && /(aguarde|wait|retry|tente novamente|try again)/i.test(text)) {
      return text;
    }
  }

  return "";
}

function looksLikePolicyViolation(text) {
  if (!text) {
    return false;
  }

  const normalized = text.toLowerCase();
  const policyPatterns = [
    "nao posso gerar",
    "não posso gerar",
    "nao posso ajudar",
    "não posso ajudar",
    "conteudo nao permitido",
    "conteúdo não permitido",
    "viola",
    "politica",
    "política",
    "cannot help with",
    "can't help with",
    "cannot comply",
    "cannot generate",
    "can't generate",
    "violates",
    "policy"
  ];

  return policyPatterns.some((pattern) => normalized.includes(pattern));
}

function normalizeText(value) {
  return value
    .replace(/\r/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeMatchText(value) {
  return normalizeText(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

async function imageCandidateToDataUrl(candidate) {
  const source = resolveCandidateSource(candidate);

  if (source.startsWith("data:")) {
    return source;
  }

  const blob = await imageCandidateToBlob(candidate);
  return blobToDataUrl(blob);
}

async function imageElementToDataUrl(image) {
  return imageCandidateToDataUrl({
    image,
    url: getImageCandidateKey(image)
  });
}

async function fetchCandidateBlob(source) {
  const response = source.startsWith("data:")
    ? await fetch(source)
    : await fetch(source, {
        credentials: "include",
        cache: "no-store"
      });

  if (!response.ok) {
    throw new Error(`Falha ao buscar a imagem (${response.status}).`);
  }

  return response.blob();
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onerror = () => {
      reject(new Error("Falha ao converter blob para data URL."));
    };

    reader.onloadend = () => {
      resolve(typeof reader.result === "string" ? reader.result : "");
    };

    reader.readAsDataURL(blob);
  });
}

function getMimeTypeFromUrl(url) {
  if (!url) {
    return "";
  }

  if (url.startsWith("data:")) {
    return getMimeTypeFromDataUrl(url);
  }

  const extensionMatch = url.match(/\.([a-z0-9]{3,4})(?:$|[?#])/i);

  if (!extensionMatch) {
    return "";
  }

  const extension = extensionMatch[1].toLowerCase();

  if (extension === "jpg" || extension === "jpeg") {
    return "image/jpeg";
  }

  if (extension === "webp") {
    return "image/webp";
  }

  if (extension === "gif") {
    return "image/gif";
  }

  return "image/png";
}

function getMimeTypeFromDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:([^;,]+)[;,]/i);
  return match ? match[1].toLowerCase() : "";
}

function getElementToken(element) {
  if (!elementTokens.has(element)) {
    elementTokens.set(element, `element-${nextElementToken++}`);
  }

  return elementTokens.get(element);
}
