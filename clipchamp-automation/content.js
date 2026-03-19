if (!globalThis.__clipchampAutomationContentLoaded) {
  globalThis.__clipchampAutomationContentLoaded = true;

  const {
    normalizeAssetReference,
    formatDurationClock
  } = ClipchampAutomationShared;

  const MEDIA_TAB_PATTERNS = [
    /minha m[ií]dia/i,
    /my media/i,
    /your media/i,
    /^media$/i
  ];
  const ADD_TO_TIMELINE_PATTERNS = [
    /add to timeline/i,
    /add media to timeline/i,
    /adicionar .*linha do tempo/i,
    /adicionar .*timeline/i
  ];
  const DELETE_PATTERNS = [
    /delete/i,
    /remove/i,
    /trash/i,
    /excluir/i,
    /apagar/i
  ];
  const DURATION_PATTERNS = [
    /duration/i,
    /edit duration/i,
    /dura[cç][aã]o/i,
    /editar dura[cç][aã]o/i
  ];
  const ADJUST_PATTERNS = [
    /ajustar/i,
    /adjust/i,
    /\bfit\b/i
  ];
  const ASSET_FILE_PATTERN = /\b([A-Za-z0-9_-]+\.(?:png|jpe?g|webp|gif|bmp|avif))\b/gi;
  const INTERACTIVE_SELECTOR = [
    "button",
    "[role='button']",
    "[role='menuitem']",
    "[role='menuitemradio']",
    "[role='menuitemcheckbox']",
    "[aria-label]",
    "[title]"
  ].join(", ");

  let activeRun = null;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.type) {
      case "VALIDATE_MEDIA":
        void handleValidateMedia()
          .then(sendResponse)
          .catch((error) => {
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : "Falha ao validar a biblioteca."
            });
          });
        return true;

      case "RUN_AUTOMATION":
        void handleStartAutomation(message.payload)
          .then(sendResponse)
          .catch((error) => {
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : "Falha ao iniciar a automacao."
            });
          });
        return true;

      case "STOP_AUTOMATION":
        stopActiveRun(typeof message.payload?.reason === "string" ? message.payload.reason : "Automacao interrompida.");
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });

  async function handleValidateMedia() {
    await ensureMediaTabOpen();
    await wait(250);

    const assetCatalog = await scanMediaLibrary();

    if (assetCatalog.length === 0) {
      throw new Error("Nenhum arquivo de imagem foi encontrado em Minha midia.");
    }

    return {
      ok: true,
      assetCatalog
    };
  }

  async function handleStartAutomation(payload) {
    const runToken = typeof payload?.runToken === "string" && payload.runToken ? payload.runToken : "";
    const items = Array.isArray(payload?.items) ? payload.items : [];
    const mode = payload?.mode === "duration-only"
      ? "duration-only"
      : "full";

    if (!runToken || items.length === 0) {
      throw new Error("Payload de automacao invalido.");
    }

    stopActiveRun("Nova automacao iniciada.");

    activeRun = {
      token: runToken,
      items,
      mode,
      stopped: false,
      stopReason: "",
      completedItems: 0
    };

    void runAutomationSequence(activeRun);

    return {
      ok: true
    };
  }

  async function runAutomationSequence(run) {
    try {
      let totalProcessed = run.items.length;

      if (run.mode === "duration-only") {
        await emitLog(run, "info", "automacao", "Executando somente a fase 2 sobre a faixa visual atual.");
        await emitLog(run, "info", "timeline", "Levando o playhead para o inicio.");
        await movePlayheadToStart(run);
        await adjustVisualSequenceDurations(run);
      } else {
        await emitLog(run, "info", "automacao", "Abrindo Minha midia.");
        await ensureMediaTabOpen();

        assertRunActive(run);
        await emitLog(run, "info", "timeline", "Levando o playhead para o inicio.");
        await movePlayheadToStart(run);
        await emitLog(run, "info", "timeline", "Limpando a faixa visual superior.");
        await clearTopVisualTrack(run);

        await buildVisualSequence(run);
        await adjustVisualSequenceDurations(run);
      }

      await emitEvent(run, "completed", {
        totalItems: totalProcessed,
        message: run.mode === "duration-only"
          ? `Fase 2 concluida com ${run.items.length} item(ns).`
          : `Sequencia concluida com ${run.items.length} item(ns).`
      });
    } catch (error) {
      if (isStopError(error)) {
        await emitEvent(run, "stopped", {
          message: error.message || run.stopReason || "Automacao interrompida."
        });
      } else {
        const currentIndex = Math.max(0, run.completedItems);
        const currentItem = run.items[currentIndex] || null;
        await emitEvent(run, "failed", {
          currentIndex,
          currentItemId: currentItem?.id || null,
          completedItems: run.completedItems,
          message: error instanceof Error ? error.message : "Falha estrutural na automacao."
        });
      }
    } finally {
      if (activeRun === run) {
        activeRun = null;
      }
    }
  }

  async function buildVisualSequence(run) {
    await emitLog(run, "info", "timeline", "Montando a sequencia visual com duracao padrao.");

    for (let index = 0; index < run.items.length; index += 1) {
      assertRunActive(run);

      const item = run.items[index];
      await emitProgress(run, {
        currentIndex: index,
        currentItemId: item.id,
        completedItems: run.completedItems,
        message: `Adicionando ${item.syncId} (${item.assetName}).`
      });

      const card = await findAssetCardByName(item.assetName, run);
      await addAssetToTimeline(card, item.assetName, run);
    }
  }

  async function adjustVisualSequenceDurations(run) {
    await emitLog(run, "info", "duracao", "Ajustando as duracoes da esquerda para a direita.");
    await resetTimelineViewportToStart();
    await clearTimelineSelection();

    if (getTopTrackClips().length === 0) {
      throw new Error("Nao ha clips visuais na faixa superior para ajustar a fase 2.");
    }

    const processedClipKeys = new Set();

    for (let index = 0; index < run.items.length;) {
      assertRunActive(run);

      const pendingClips = getTopTrackClips()
        .filter((clip) => !processedClipKeys.has(getClipStableKey(clip)));

      if (pendingClips.length === 0) {
        const advanced = await advanceTimelineViewport();

        if (!advanced) {
          throw new Error(`Nao foi possivel localizar o clip visual de ${run.items[index]?.syncId || "um item"} para ajustar a duracao.`);
        }

        continue;
      }

      const clip = pendingClips[0];
      const item = run.items[index];
      await emitProgress(run, {
        currentIndex: index,
        currentItemId: item.id,
        completedItems: run.completedItems,
        message: `Ajustando ${item.syncId} para ${formatDurationClock(item.durationSeconds)}.`
      });

      await setClipDuration(clip, Number(item.durationSeconds), run);
      processedClipKeys.add(getClipStableKey(getSelectedClip() || clip));
      await clearTimelineSelection();

      run.completedItems = index + 1;
      await emitProgress(run, {
        currentIndex: index,
        currentItemId: item.id,
        completedItems: run.completedItems,
        message: `${item.syncId} concluida com ${formatDurationClock(item.durationSeconds)}.`
      });

      index += 1;
    }
  }

  function stopActiveRun(reason) {
    if (!activeRun) {
      return;
    }

    activeRun.stopped = true;
    activeRun.stopReason = reason || "Automacao interrompida.";
  }

  function assertRunActive(run) {
    if (!run || activeRun !== run || run.stopped) {
      throw new StopRequestedError(run?.stopReason || "Automacao interrompida.");
    }
  }

  async function scanMediaLibrary() {
    const root = await ensureMediaTabOpen();

    if (!root) {
      throw new Error("Nao foi possivel localizar o painel Minha midia.");
    }

    const scrollables = getScrollableContainers(root);
    const collected = [];
    const collectedKeys = new Set();

    const collectOnce = () => {
      const visibleAssets = collectVisibleAssetEntries(root);

      for (const entry of visibleAssets) {
        const key = entry.sourceLabel || entry.assetName;

        if (collectedKeys.has(key)) {
          continue;
        }

        collected.push(entry);
        collectedKeys.add(key);
      }
    };

    collectOnce();

    for (const container of scrollables) {
      const originalTop = container.scrollTop;
      container.scrollTop = 0;
      container.dispatchEvent(new Event("scroll", { bubbles: true }));
      await wait(160);
      collectOnce();

      let stablePasses = 0;

      while (stablePasses < 3) {
        const beforeCount = collected.length;
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const nextTop = Math.min(
          maxTop,
          Math.round(container.scrollTop + Math.max(160, container.clientHeight * 0.72))
        );

        if (nextTop <= container.scrollTop + 1) {
          stablePasses += 1;
          break;
        }

        container.scrollTop = nextTop;
        container.dispatchEvent(new Event("scroll", { bubbles: true }));
        await wait(220);
        collectOnce();

        stablePasses = collected.length === beforeCount ? stablePasses + 1 : 0;
      }

      container.scrollTop = originalTop;
      container.dispatchEvent(new Event("scroll", { bubbles: true }));
      await wait(100);
    }

    return collected
      .filter((entry) => normalizeAssetReference(entry.assetName).sequenceNumber > 0)
      .sort((left, right) => left.assetName.localeCompare(right.assetName, undefined, { numeric: true }));
  }

  async function clearTopVisualTrack(run) {
    await resetTimelineViewportToStart();

    let foundAnyClip = false;

    while (true) {
      assertRunActive(run);
      const clips = getTopTrackClips();

      if (clips.length === 0) {
        const advanced = await advanceTimelineViewport();

        if (!advanced) {
          if (!foundAnyClip) {
            await emitLog(run, "info", "timeline", "Nenhum clip visual encontrado para limpar.");
          }

          await resetTimelineViewportToStart();
          return;
        }

        continue;
      }

      foundAnyClip = true;

      const clip = clips[clips.length - 1];
      const beforeKey = getClipStableKey(clip);
      const beforeCount = clips.length;
      await selectClip(clip);

      const deleted = await deleteSelectedClip(beforeKey, beforeCount);

      if (!deleted) {
        throw new Error("Nao foi possivel apagar um clip da faixa visual superior.");
      }

      await wait(220);
    }
  }

  async function addAssetToTimeline(card, assetName, run) {
    assertRunActive(run);
    await emitLog(run, "info", "timeline", `Adicionando ${assetName} na timeline.`);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await clearTimelineSelection();

      if (await tryAddAssetViaButton(card, assetName)) {
        await wait(350);
        return;
      }

      if (await tryAddAssetViaDoubleClick(card)) {
        await wait(350);
        return;
      }
    }

    throw new Error(`Nao foi possivel adicionar ${assetName} na timeline.`);
  }

  async function setClipDuration(clip, targetSeconds, run) {
    assertRunActive(run);
    clip = await selectClip(clip);
    await emitLog(run, "info", "duracao", `Ajustando duracao para ${formatDurationClock(targetSeconds)}.`);

    if (isDurationCloseEnough(readClipDurationSeconds(clip), targetSeconds)) {
      return;
    }

    if (await trySetDurationUsingEditor(clip, targetSeconds)) {
      return;
    }

    if (await trySetDurationUsingInspector(targetSeconds)) {
      return;
    }

    if (await trySetDurationByTrim(clip, targetSeconds)) {
      return;
    }

    throw new Error(`Nao foi possivel ajustar a duracao para ${targetSeconds}s.`);
  }

  async function ensureMediaTabOpen() {
    const existingRoot = getMediaPanelRoot();

    if (isMediaPanelRootReady(existingRoot)) {
      return existingRoot;
    }

    const button = findMediaTabButton();

    if (!button) {
      throw new Error("Nao foi possivel localizar a aba Minha midia.");
    }

    if (isMediaTabAlreadyOpen(button)) {
      const openedRoot = await waitFor(() => getMediaPanelRoot(), {
        timeoutMs: 1200,
        intervalMs: 90,
        errorMessage: "Minha midia ainda nao abriu."
      }).then((root) => (isMediaPanelRootReady(root) ? root : null))
        .catch(() => null);

      if (openedRoot instanceof HTMLElement) {
        return openedRoot;
      }
    }

    await clickElementNative(button);
    const openedRoot = await waitFor(() => getMediaPanelRoot(), {
      timeoutMs: 1800,
      intervalMs: 100,
      errorMessage: "Minha midia nao abriu apos o clique."
    }).then((root) => (isMediaPanelRootReady(root) ? root : null))
      .catch(() => null);

    if (openedRoot instanceof HTMLElement) {
      return openedRoot;
    }

    throw new Error("Nao foi possivel abrir Minha midia.");
  }

  function isMediaTabAlreadyOpen(button) {
    if (!(button instanceof HTMLElement)) {
      return false;
    }

    const ariaSelected = button.getAttribute("aria-selected");
    const ariaPressed = button.getAttribute("aria-pressed");
    const ariaExpanded = button.getAttribute("aria-expanded");
    const testState = button.getAttribute("data-state");

    return ariaSelected === "true"
      || ariaPressed === "true"
      || ariaExpanded === "true"
      || testState === "open"
      || button.classList.contains("active")
      || button.classList.contains("selected");
  }

  function findMediaTabButton() {
    for (const tablist of document.querySelectorAll('[role="tablist"]')) {
      if (!(tablist instanceof HTMLElement) || !isElementVisible(tablist)) {
        continue;
      }

      for (const tab of tablist.querySelectorAll('[role="tab"], button')) {
        if (!(tab instanceof HTMLElement) || !isElementVisible(tab)) {
          continue;
        }

        const text = getElementTextCandidates(tab).join(" ");

        if (MEDIA_TAB_PATTERNS.some((pattern) => pattern.test(text))) {
          return tab;
        }
      }
    }

    for (const nav of document.querySelectorAll('nav, [role="navigation"]')) {
      if (!(nav instanceof HTMLElement) || !isElementVisible(nav)) {
        continue;
      }

      for (const btn of nav.querySelectorAll('button, [role="button"], [role="tab"]')) {
        if (!(btn instanceof HTMLElement) || !isElementVisible(btn)) {
          continue;
        }

        const text = getElementTextCandidates(btn).join(" ");

        if (MEDIA_TAB_PATTERNS.some((pattern) => pattern.test(text))) {
          return btn;
        }
      }
    }

    for (const el of document.querySelectorAll('button, [role="button"], [role="tab"]')) {
      if (!(el instanceof HTMLElement) || !isElementVisible(el)) {
        continue;
      }

      const text = getElementTextCandidates(el).join(" ");

      if (MEDIA_TAB_PATTERNS.some((pattern) => pattern.test(text))) {
        return el;
      }
    }

    return findVisibleButtonByPatterns(MEDIA_TAB_PATTERNS);
  }

  function getMediaPanelRoot() {
    const idRoot = document.querySelector('#sidebar-drawer-media [aria-multiselectable="true"]')
      || document.querySelector('#sidebar-drawer-media');

    if (idRoot instanceof HTMLElement) {
      return idRoot;
    }

    const visibleDrawer = Array.from(
      document.querySelectorAll('[data-testid="drawer"] [aria-multiselectable="true"]')
    ).find((el) => el instanceof HTMLElement && isElementVisible(el));

    if (visibleDrawer instanceof HTMLElement) {
      return visibleDrawer;
    }

    const anyDrawer = document.querySelector('[data-testid="drawer"] [aria-multiselectable="true"]');

    if (anyDrawer instanceof HTMLElement) {
      return anyDrawer;
    }

    return getRegionRootFromPoints([
      [0.12, 0.20],
      [0.12, 0.42],
      [0.12, 0.68]
    ], (rect) => rect.left < window.innerWidth * 0.24
      && rect.width < window.innerWidth * 0.36
      && rect.height > 220);
  }

  function isMediaPanelRootReady(root) {
    if (!(root instanceof HTMLElement)) {
      return false;
    }

    if (isElementVisible(root)) {
      return true;
    }

    if (getVisibleAssetCards(root).length > 0) {
      return true;
    }

    const visibleDescendant = Array.from(
      root.querySelectorAll('[aria-multiselectable="true"], [role="grid"], button, [role="button"], [data-testid="asset-title"]')
    ).some((element) => element instanceof HTMLElement && isElementVisible(element));

    return visibleDescendant;
  }

  function getTimelineRoot() {
    const explicitRoot = document.querySelector('section[aria-label*="Linha do tempo"]')
      || document.querySelector('section[aria-label*="timeline" i]')
      || document.querySelector('[data-testid="timeline-scroll-container"]')
      || document.querySelector('[data-testid="tracks-container"]');

    if (explicitRoot instanceof HTMLElement) {
      return explicitRoot;
    }

    return getRegionRootFromPoints([
      [0.66, 0.80],
      [0.72, 0.86],
      [0.82, 0.90]
    ], (rect) => rect.width > window.innerWidth * 0.42
      && rect.height > 120
      && rect.bottom > window.innerHeight * 0.72);
  }

  function getRegionRootFromPoints(points, predicate) {
    for (const [xRatio, yRatio] of points) {
      const element = document.elementFromPoint(
        Math.round(window.innerWidth * xRatio),
        Math.round(window.innerHeight * yRatio)
      );

      const root = findAncestor(element, (candidate) => {
        const rect = candidate.getBoundingClientRect();
        return isRectVisible(rect) && predicate(rect);
      });

      if (root) {
        return root;
      }
    }

    const fallbackCandidates = Array.from(document.body.querySelectorAll("*")).filter((element) => {
      if (!(element instanceof HTMLElement)) {
        return false;
      }

      const rect = element.getBoundingClientRect();
      return isRectVisible(rect) && predicate(rect);
    });

    fallbackCandidates.sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
    });

    return fallbackCandidates[0] || null;
  }

  function getScrollableContainers(root) {
    const explicitContainers = Array.from(root.querySelectorAll('[aria-multiselectable="true"], [role="region"][aria-busy], [data-testid="scroll-box"]'))
      .filter((element) => element instanceof HTMLElement)
      .filter((element) => isScrollable(element));

    if (explicitContainers.length > 0) {
      return explicitContainers;
    }

    const containers = [];

    if (isScrollable(root)) {
      containers.push(root);
    }

    for (const element of root.querySelectorAll("*")) {
      if (!(element instanceof HTMLElement)) {
        continue;
      }

      if (!isScrollable(element)) {
        continue;
      }

      containers.push(element);
    }

    return containers
      .filter((element, index, list) => list.indexOf(element) === index)
      .sort((left, right) => {
        const leftRect = left.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
      })
      .slice(0, 4);
  }

  function collectVisibleAssetEntries(root) {
    const entries = [];
    const seen = new Set();

    for (const card of getVisibleAssetCards(root)) {
      const assetName = getAssetNameFromCard(card);

      if (!assetName) {
        continue;
      }

      const key = getAssetCardSignature(card, assetName);

      if (seen.has(key)) {
        continue;
      }

      entries.push({
        assetName,
        sourceLabel: key
      });
      seen.add(key);
    }

    return entries;
  }

  async function findAssetCardByName(assetName, run) {
    const root = await ensureMediaTabOpen();

    if (!root) {
      throw new Error("Nao foi possivel localizar Minha midia.");
    }

    const scrollables = getScrollableContainers(root);

    const lookupVisibleCard = () => locateVisibleAssetCard(root, assetName);
    const visibleCard = lookupVisibleCard();

    if (visibleCard) {
      visibleCard.scrollIntoView({
        block: "center",
        inline: "nearest"
      });
      await wait(120);
      return visibleCard;
    }

    for (const container of scrollables) {
      const originalTop = container.scrollTop;
      container.scrollTop = 0;
      container.dispatchEvent(new Event("scroll", { bubbles: true }));
      await wait(160);

      while (true) {
        assertRunActive(run);

        const match = lookupVisibleCard();

        if (match) {
          match.scrollIntoView({
            block: "center",
            inline: "nearest"
          });
          await wait(120);
          return match;
        }

        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const nextTop = Math.min(
          maxTop,
          Math.round(container.scrollTop + Math.max(150, container.clientHeight * 0.72))
        );

        if (nextTop <= container.scrollTop + 1) {
          break;
        }

        container.scrollTop = nextTop;
        container.dispatchEvent(new Event("scroll", { bubbles: true }));
        await wait(220);
      }

      container.scrollTop = originalTop;
      container.dispatchEvent(new Event("scroll", { bubbles: true }));
    }

    throw new Error(`Arquivo ${assetName} nao foi encontrado em Minha midia.`);
  }

  function locateVisibleAssetCard(root, assetName) {
    const normalizedTarget = assetName.trim().toLowerCase();

    for (const card of getVisibleAssetCards(root)) {
      const label = getAssetNameFromCard(card).toLowerCase();

      if (label === normalizedTarget) {
        return card;
      }
    }

    return null;
  }

  function getVisibleAssetCards(root) {
    return Array.from(root.querySelectorAll('[data-testid="asset"]'))
      .filter((element) => element instanceof HTMLElement)
      .filter((element) => isElementVisible(element));
  }

  function getAssetNameFromCard(card) {
    const title = card.querySelector('[data-testid="asset-title"]');

    if (title instanceof HTMLElement) {
      const text = title.textContent?.trim();

      if (text) {
        return text;
      }
    }

    const preview = card.querySelector('[aria-label]');

    if (preview instanceof HTMLElement) {
      const label = preview.getAttribute("aria-label")?.trim();
      const assetName = extractAssetNames(label || "")[0];

      if (assetName) {
        return assetName;
      }
    }

    const cardText = getElementTextCandidates(card).join(" ");
    return extractAssetNames(cardText)[0] || "";
  }

  function getAssetCardSignature(card, assetName) {
    const indexedContainer = card.closest("[data-index]");

    if (indexedContainer instanceof HTMLElement && indexedContainer.dataset.index) {
      return `${assetName}|index:${indexedContainer.dataset.index}`;
    }

    const addButton = card.querySelector('[data-testid="add-asset-button"]');

    if (addButton instanceof HTMLElement) {
      const ariaLabel = addButton.getAttribute("aria-label")?.trim();

      if (ariaLabel) {
        return `${assetName}|button:${ariaLabel}`;
      }
    }

    const rect = card.getBoundingClientRect();
    return `${assetName}|rect:${Math.round(rect.left)}:${Math.round(rect.top)}`;
  }

  function getTopTrackClips() {
    const visualTrack = getVisualTrackRows()[0];

    if (!visualTrack) {
      return [];
    }

    return getTrackItemsFromRow(visualTrack).sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return leftRect.left - rightRect.left;
    });
  }

  function getTimelineInsertionPoint() {
    const timelineRoot = getTimelineRoot();

    if (!timelineRoot) {
      return null;
    }

    const rootRect = timelineRoot.getBoundingClientRect();
    const clips = getTopTrackClips();
    const rightmostClip = clips[clips.length - 1];
    const insertionZone = getVisualTrackInsertionZone();
    const emptyVisualCell = getEmptyVisualTrackCell();

    if (emptyVisualCell) {
      const rect = emptyVisualCell.getBoundingClientRect();
      return {
        x: rect.left + Math.min(rect.width - 28, Math.max(56, rect.width * 0.78)),
        y: rect.top + (rect.height / 2)
      };
    }

    if (rightmostClip && insertionZone) {
      const rect = rightmostClip.getBoundingClientRect();
      const zoneRect = insertionZone.getBoundingClientRect();
      const preferredX = Math.max(
        rect.right + Math.max(32, Math.min(72, rect.width * 0.22)),
        zoneRect.right - Math.min(44, Math.max(24, zoneRect.width * 0.06))
      );

      return {
        x: Math.max(zoneRect.left + 24, Math.min(zoneRect.right - 18, preferredX)),
        y: zoneRect.top + (zoneRect.height / 2)
      };
    }

    if (rightmostClip) {
      const rect = rightmostClip.getBoundingClientRect();
      return {
        x: Math.min(rootRect.right - 24, rect.right + Math.max(40, Math.min(96, rect.width * 0.28))),
        y: rect.top + (rect.height / 2)
      };
    }

    return {
      x: rootRect.left + Math.min(rootRect.width - 40, rootRect.width * 0.82),
      y: rootRect.top + Math.min(56, rootRect.height * 0.28)
    };
  }

  async function moveTimelineCursorToPoint(dropTarget) {
    const targetSeconds = getTopTrackEndSeconds() || 0;
    const hasPlaybackClock = Number.isFinite(readTimelineCurrentTimeSeconds());
    const ruler = getTimelineRuler();

    if (!hasPlaybackClock && await moveTimelineCursorUsingSeeker(targetSeconds)) {
      return;
    }

    if (ruler instanceof HTMLElement) {
      const rulerRect = ruler.getBoundingClientRect();
      const targetX = Math.max(rulerRect.left + 6, Math.min(rulerRect.right - 6, dropTarget.x));
      const targetY = getTimelineRulerClickY(ruler);

      await clickTimelinePoint(targetX, targetY);

      if (await waitForTimelineCursorBySecondsOrX(targetSeconds, targetX, 900)) {
        return;
      }
    }

    await clickTimelinePoint(dropTarget.x, dropTarget.y);

    if (await waitForTimelineCursorX(dropTarget.x, 700)) {
      return;
    }

    try {
      await waitFor(() => !getSelectedClip(), {
        timeoutMs: 800,
        intervalMs: 80,
        errorMessage: "O clip ainda esta selecionado na timeline."
      });
    } catch (_error) {
      await clickTimelinePoint(dropTarget.x, dropTarget.y);
    }
  }

  async function moveTimelineCursorToClip(clip, options = {}) {
    if (!(clip instanceof HTMLElement)) {
      return;
    }

    const ruler = getTimelineRuler();
    const clipRect = clip.getBoundingClientRect();
    const seekElement = getClipSeekElement(clip);
    const seekRect = seekElement instanceof HTMLElement ? seekElement.getBoundingClientRect() : clipRect;
    const targetPoints = buildClipCursorTargetPoints(
      seekRect,
      options.preferEarlyPlayback === true ? "early" : "default"
    );
    const primaryPoint = targetPoints[0];
    const allowTransportFallback = options.allowTransportFallback !== false;
    const preferDirectClipSeek = options.preferDirectClipSeek === true || options.preferEarlyPlayback === true;

    if (!isRectVisible(clipRect) || !primaryPoint) {
      return;
    }

    const clipStart = readClipStartSeconds(clip);
    const clipDuration = readClipDurationSeconds(clip);
    const clipTargetSeconds = getClipInteriorTargetSeconds(
      clipStart,
      clipDuration,
      options.preferEarlyPlayback === true ? "early" : "default"
    );
    const projectedTargetX = projectTimelineSecondsToViewportX(clipTargetSeconds || clipStart);
    const hasPlaybackClock = Number.isFinite(readTimelineCurrentTimeSeconds());
    const preferRulerFirst = options.preferEarlyPlayback === true;

    if (!hasPlaybackClock && await moveTimelineCursorUsingSeeker(clipTargetSeconds || clipStart)) {
      return;
    }

    const tryRulerMove = async () => {
      if (!(ruler instanceof HTMLElement)) {
        return false;
      }

      const rulerRect = ruler.getBoundingClientRect();
      const rawTargetX = Number.isFinite(projectedTargetX) ? projectedTargetX : primaryPoint.x;
      const targetX = Math.max(rulerRect.left + 6, Math.min(rulerRect.right - 6, rawTargetX));
      const targetY = getTimelineRulerClickY(ruler);

      await clickTimelinePoint(targetX, targetY);

      if (await waitForTimelineCursorWithinClipOrX(clipStart, clipDuration, targetX, 1200)) {
        return true;
      }

      return false;
    };

    const tryDirectClipSeekMove = async () => {
      if (!(seekElement instanceof HTMLElement)) {
        return false;
      }

      for (const point of targetPoints) {
        await clickTimelineElementAtPoint(seekElement, point.x, point.y);

        if (await waitForTimelineCursorWithinClipOrX(clipStart, clipDuration, point.x, 1200)) {
          return true;
        }
      }

      return false;
    };

    if (preferRulerFirst && await tryRulerMove()) {
      return;
    }

    if (preferDirectClipSeek && await tryDirectClipSeekMove()) {
      return;
    }

    if (!preferRulerFirst && await tryRulerMove()) {
      return;
    }

    if (allowTransportFallback
      && await moveTimelineCursorUsingTransportButtons(clipTargetSeconds || clipStart, clipStart, clipDuration)) {
      return;
    }

    if (!preferDirectClipSeek && await tryDirectClipSeekMove()) {
      return;
    }

    for (const point of targetPoints) {
      await clickTimelinePoint(point.x, point.y);

      if (await waitForTimelineCursorWithinClipOrX(clipStart, clipDuration, point.x, 900)) {
        return;
      }
    }
  }

  function getTopTrackEndSeconds() {
    const clips = getTopTrackClips();
    const rightmostClip = clips[clips.length - 1];
    return getClipEndSeconds(rightmostClip);
  }

  function getTimelineRuler() {
    const ruler = document.querySelector('[data-testid="timeline-ruler"]');

    if (ruler instanceof HTMLElement && isElementVisible(ruler)) {
      return ruler;
    }

    const seeker = getTimelineSeeker();

    if (seeker instanceof HTMLElement) {
      const parent = seeker.parentElement;
      const seekerRect = seeker.getBoundingClientRect();

      if (parent instanceof HTMLElement
        && isElementVisible(parent)
        && parent.getBoundingClientRect().width >= seekerRect.width * 2.5) {
        return parent;
      }
    }

    const fallbackRow = getVisibleTimelineRows().find((row) => {
      if (!(row instanceof HTMLElement) || row.matches('[data-testid="track"]')) {
        return false;
      }

      return Array.from(row.querySelectorAll('svg[style*="left:"], [style*="left:"][aria-hidden="true"]'))
        .some((element) => element instanceof Element && isElementVisible(element));
    });

    return fallbackRow instanceof HTMLElement ? fallbackRow : null;
  }

  function getTimelineRulerClickY(ruler) {
    const seeker = getTimelineSeeker();

    if (seeker instanceof HTMLElement && ruler.contains(seeker)) {
      const seekerRect = seeker.getBoundingClientRect();
      return seekerRect.top + (seekerRect.height / 2);
    }

    const indicator = getTimelineCursorIndicator();

    if (indicator instanceof Element && ruler.contains(indicator)) {
      const indicatorRect = indicator.getBoundingClientRect();
      return indicatorRect.top + (indicatorRect.height / 2);
    }

    const rulerRect = ruler.getBoundingClientRect();
    return rulerRect.top + (rulerRect.height / 2);
  }

  function getTimelineScrollContainer() {
    const container = document.querySelector('[data-testid="timeline-scroll-container"]');
    return container instanceof HTMLElement && isElementVisible(container) ? container : null;
  }

  function getTimelineSeeker() {
    const seeker = document.querySelector('[data-testid="seeker-container"][role="slider"]');
    return seeker instanceof HTMLElement && isElementVisible(seeker) ? seeker : null;
  }

  function getTimelineCurrentTimeElement() {
    const currentTime = document.querySelector('[data-testid="current-time"]');
    return currentTime instanceof HTMLElement && isElementVisible(currentTime) ? currentTime : null;
  }

  function readTimelineCursorSeconds() {
    const seeker = getTimelineSeeker();

    if (!(seeker instanceof HTMLElement)) {
      return null;
    }

    const rawValue = seeker.getAttribute("aria-valuenow");
    const numericValue = rawValue ? Number(rawValue) : NaN;

    return Number.isFinite(numericValue) ? numericValue : null;
  }

  function readTimelineCurrentTimeSeconds() {
    const currentTime = getTimelineCurrentTimeElement();

    if (!(currentTime instanceof HTMLElement)) {
      return null;
    }

    const ariaLabel = currentTime.getAttribute("aria-label") || "";
    const labelMatch = ariaLabel.match(
      /Tempo na posi[cç][aã]o atual:\s*(?:(\d+)\s+horas?,\s*)?(\d+)\s+minutos?,\s*(\d+)\s+segundos?(?:,\s*(\d+)\s+milissegundos?)?/i
    );

    if (labelMatch) {
      const hours = Number(labelMatch[1] || 0);
      const minutes = Number(labelMatch[2] || 0);
      const seconds = Number(labelMatch[3] || 0);
      const milliseconds = Number(labelMatch[4] || 0);
      return (hours * 3600) + (minutes * 60) + seconds + (milliseconds / 1000);
    }

    const digitValues = Array.from(currentTime.querySelectorAll("div"))
      .map((element) => element.textContent?.trim() || "")
      .filter(Boolean);

    if (digitValues.length >= 2) {
      const parsedCompact = parseDurationValue(digitValues.join(":"));

      if (Number.isFinite(parsedCompact)) {
        return parsedCompact;
      }
    }

    const parsedText = parseDurationValue(getElementTextCandidates(currentTime).join(":"));
    return Number.isFinite(parsedText) ? parsedText : null;
  }

  function readTimelinePlaybackSeconds() {
    const seekerSeconds = readTimelineCursorSeconds();
    const currentTimeSeconds = readTimelineCurrentTimeSeconds();

    if (Number.isFinite(seekerSeconds)) {
      return seekerSeconds;
    }

    if (Number.isFinite(currentTimeSeconds)) {
      return currentTimeSeconds;
    }

    return null;
  }

  function getTimelineTransportButton(testId, { enabledOnly = true } = {}) {
    const button = document.querySelector(`[data-testid="${testId}"]`);

    if (!(button instanceof HTMLElement) || !isElementVisible(button)) {
      return null;
    }

    if (enabledOnly && isElementDisabled(button)) {
      return null;
    }

    return button;
  }

  function isElementDisabled(element) {
    if (!(element instanceof HTMLElement)) {
      return true;
    }

    if (element.hasAttribute("disabled")) {
      return true;
    }

    return element.getAttribute("aria-disabled") === "true";
  }

  function getTimelineCursorIndicator() {
    const ruler = getTimelineRuler();

    if (!(ruler instanceof HTMLElement)) {
      return null;
    }

    return Array.from(ruler.querySelectorAll('svg[style*="left:"], [style*="left:"][aria-hidden="true"], [data-testid="shadow-seeker"]'))
      .find((element) => {
        if (!(element instanceof Element) || !isElementVisible(element)) {
          return false;
        }

        return element.getAttribute("data-testid") !== "shadow-seeker";
      }) || null;
  }

  function readTimelineCursorViewportX() {
    const seeker = getTimelineSeeker();

    if (seeker instanceof HTMLElement && isElementVisible(seeker)) {
      const rect = seeker.getBoundingClientRect();
      return rect.left + (rect.width / 2);
    }

    const indicator = getTimelineCursorIndicator();

    if (!(indicator instanceof Element)) {
      return null;
    }

    const rect = indicator.getBoundingClientRect();
    return rect.left + (rect.width / 2);
  }

  function getTimelineProjectionSamples() {
    return getTopTrackClips()
      .map((clip) => {
        const startSeconds = readClipStartSeconds(clip);
        const durationSeconds = readClipDurationSeconds(clip);
        const rect = clip.getBoundingClientRect();

        if (!Number.isFinite(startSeconds)
          || !Number.isFinite(durationSeconds)
          || durationSeconds <= 0.04
          || rect.width <= 4
          || !isRectVisible(rect)) {
          return null;
        }

        return {
          clip,
          rect,
          startSeconds,
          durationSeconds,
          endSeconds: startSeconds + durationSeconds,
          pixelsPerSecond: rect.width / durationSeconds
        };
      })
      .filter(Boolean)
      .filter((sample) => Number.isFinite(sample.pixelsPerSecond) && sample.pixelsPerSecond > 0.01);
  }

  function clampTimelineViewportX(targetX) {
    if (!Number.isFinite(targetX)) {
      return null;
    }

    const reference = getTimelineScrollContainer() || getTracksContainer() || getTimelineRoot();

    if (!(reference instanceof HTMLElement)) {
      return targetX;
    }

    const rect = reference.getBoundingClientRect();
    return Math.max(rect.left + 6, Math.min(rect.right - 6, targetX));
  }

  function projectTimelineSecondsToViewportX(targetSeconds) {
    if (!Number.isFinite(targetSeconds)) {
      return null;
    }

    const samples = getTimelineProjectionSamples();

    if (samples.length === 0) {
      return null;
    }

    const containingSample = samples.find((sample) => targetSeconds >= sample.startSeconds - 0.08
      && targetSeconds <= sample.endSeconds + 0.08);

    const referenceSample = containingSample || samples
      .slice()
      .sort((left, right) => {
        const leftDistance = Math.min(
          Math.abs(targetSeconds - left.startSeconds),
          Math.abs(targetSeconds - left.endSeconds)
        );
        const rightDistance = Math.min(
          Math.abs(targetSeconds - right.startSeconds),
          Math.abs(targetSeconds - right.endSeconds)
        );
        return leftDistance - rightDistance;
      })[0];

    if (!referenceSample) {
      return null;
    }

    const projectedX = referenceSample.rect.left
      + ((targetSeconds - referenceSample.startSeconds) * referenceSample.pixelsPerSecond);

    return clampTimelineViewportX(projectedX);
  }

  async function moveTimelineCursorUsingSeeker(targetSeconds) {
    if (!Number.isFinite(targetSeconds)) {
      return false;
    }

    if (Number.isFinite(readTimelineCurrentTimeSeconds())) {
      return false;
    }

    const seeker = getTimelineSeeker();

    if (!(seeker instanceof HTMLElement)) {
      return false;
    }

    const targetX = projectTimelineSecondsToViewportX(targetSeconds);

    if (!Number.isFinite(targetX)) {
      return false;
    }

    const seekerHandle = seeker.querySelector('[data-testid="seeker-handle"]');
    const dragSource = seekerHandle instanceof HTMLElement ? seekerHandle : seeker;
    const sourceRect = dragSource.getBoundingClientRect();
    const sourceX = sourceRect.left + (sourceRect.width / 2);
    const sourceY = sourceRect.top + (sourceRect.height / 2);

    if (Math.abs(sourceX - targetX) <= 4) {
      return waitForTimelineCursorBySecondsOrX(targetSeconds, targetX, 500);
    }

    focusElement(seeker);
    await wait(40);
    dispatchDrag(dragSource, sourceX, sourceY, targetX, sourceY);
    await wait(180);

    if (await waitForTimelineCursorBySecondsOrX(targetSeconds, targetX, 900)) {
      return true;
    }

    await clickTimelinePoint(targetX, sourceY);
    return waitForTimelineCursorBySecondsOrX(targetSeconds, targetX, 900);
  }

  async function moveTimelineCursorUsingTransportButtons(targetSeconds, clipStartSeconds = null, clipDurationSeconds = null) {
    if (!Number.isFinite(targetSeconds)) {
      return false;
    }

    const timelineRoot = getTimelineRoot();

    if (timelineRoot instanceof HTMLElement) {
      focusElement(timelineRoot);
      await wait(40);
    }

    let currentSeconds = readTimelinePlaybackSeconds();

    if (!Number.isFinite(currentSeconds)) {
      return false;
    }

    if (Number.isFinite(clipStartSeconds) && Number.isFinite(clipDurationSeconds)) {
      if (currentSeconds >= clipStartSeconds - 0.35 && currentSeconds <= clipStartSeconds + clipDurationSeconds + 0.35) {
        return true;
      }
    } else if (isDurationCloseEnough(currentSeconds, targetSeconds)) {
      return true;
    }

    if (targetSeconds < currentSeconds - 0.75) {
      const movedToStart = await activateTimelineTransportButton("toStart", currentSeconds, "backward", 1200);

      if (movedToStart) {
        currentSeconds = readTimelinePlaybackSeconds();

        if (Number.isFinite(clipStartSeconds) && Number.isFinite(clipDurationSeconds)) {
          if (currentSeconds >= clipStartSeconds - 0.35 && currentSeconds <= clipStartSeconds + clipDurationSeconds + 0.35) {
            return true;
          }
        } else if (isDurationCloseEnough(currentSeconds, targetSeconds)) {
          return true;
        }
      }
    }

    for (let attempt = 0; attempt < 90; attempt += 1) {
      currentSeconds = readTimelinePlaybackSeconds();

      if (!Number.isFinite(currentSeconds)) {
        return false;
      }

      if (Number.isFinite(clipStartSeconds) && Number.isFinite(clipDurationSeconds)) {
        if (currentSeconds >= clipStartSeconds - 0.35 && currentSeconds <= clipStartSeconds + clipDurationSeconds + 0.35) {
          return true;
        }
      } else if (isDurationCloseEnough(currentSeconds, targetSeconds)) {
        return true;
      }

      const direction = targetSeconds >= currentSeconds ? "forward" : "backward";
      const testId = direction === "forward" ? "fastForward" : "fastBackward";
      const moved = await activateTimelineTransportButton(testId, currentSeconds, direction, 900);

      if (!moved) {
        return false;
      }
    }

    return false;
  }

  async function activateTimelineTransportButton(testId, previousSeconds, direction, timeoutMs) {
    const button = getTimelineTransportButton(testId);

    if (!(button instanceof HTMLElement)) {
      return activateTimelineTransportShortcut(testId, previousSeconds, direction, timeoutMs);
    }

    focusElement(button);
    await wait(40);

    const rect = button.getBoundingClientRect();
    const centerX = rect.left + (rect.width / 2);
    const centerY = rect.top + (rect.height / 2);

    await clickTimelineElementAtPoint(button, centerX, centerY);

    if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
      return true;
    }

    await clickElementNative(button);

    if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
      return true;
    }

    if (await pressNativeKey("Enter")) {
      if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
        return true;
      }
    }

    dispatchEnter(button);

    if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
      return true;
    }

    if (await pressNativeKey(" ")) {
      if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
        return true;
      }
    }

    dispatchKeyboardEvent(button, " ");

    if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
      return true;
    }

    return activateTimelineTransportShortcut(testId, previousSeconds, direction, timeoutMs);
  }

  async function activateTimelineTransportShortcut(testId, previousSeconds, direction, timeoutMs) {
    const target = getTimelineCurrentTimeElement() || getTimelineSeeker() || getTimelineRoot();

    if (!(target instanceof HTMLElement)) {
      return false;
    }

    focusElement(target);
    await wait(40);

    const key = testId === "toStart"
      ? "Home"
      : (direction === "backward" ? "ArrowLeft" : "ArrowRight");

    if (await pressNativeKey(key)) {
      if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
        return true;
      }
    }

    dispatchKeyboardEvent(target, key);

    if (await waitForTimelineCursorShift(previousSeconds, direction, timeoutMs)) {
      return true;
    }

    if (key !== "Home") {
      dispatchKeyboardEvent(target, key);
      return waitForTimelineCursorShift(previousSeconds, direction, timeoutMs);
    }

    return false;
  }

  async function waitForTimelineCursorShift(previousSeconds, direction, timeoutMs) {
    if (!Number.isFinite(previousSeconds)) {
      return false;
    }

    try {
      await waitFor(() => {
        const currentSeconds = readTimelinePlaybackSeconds();

        if (!Number.isFinite(currentSeconds)) {
          return null;
        }

        if (direction === "backward") {
          return currentSeconds <= previousSeconds - 0.2 ? true : null;
        }

        return currentSeconds >= previousSeconds + 0.2 ? true : null;
      }, {
        timeoutMs,
        intervalMs: 100,
        errorMessage: "A timeline nao respondeu ao botao de transporte."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function waitForTimelineCursor(targetSeconds, timeoutMs) {
    if (!Number.isFinite(targetSeconds)) {
      return false;
    }

    try {
      await waitFor(() => {
        const currentSeconds = readTimelinePlaybackSeconds();
        return isDurationCloseEnough(currentSeconds, targetSeconds) ? true : null;
      }, {
        timeoutMs,
        intervalMs: 80,
        errorMessage: "O cursor da timeline nao foi para o ponto esperado."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function waitForTimelinePlaybackNearSeconds(targetSeconds, toleranceSeconds, timeoutMs) {
    if (!Number.isFinite(targetSeconds)) {
      return false;
    }

    const tolerance = Number.isFinite(toleranceSeconds)
      ? Math.max(0.05, toleranceSeconds)
      : 0.22;

    try {
      await waitFor(() => {
        const currentSeconds = readTimelinePlaybackSeconds();
        return Number.isFinite(currentSeconds) && Math.abs(currentSeconds - targetSeconds) <= tolerance
          ? true
          : null;
      }, {
        timeoutMs,
        intervalMs: 70,
        errorMessage: "O cursor da timeline nao chegou ao ponto interno esperado do clip."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function waitForTimelineCursorX(targetX, timeoutMs) {
    if (!Number.isFinite(targetX)) {
      return false;
    }

    if (Number.isFinite(readTimelinePlaybackSeconds())) {
      return false;
    }

    try {
      await waitFor(() => {
        const currentX = readTimelineCursorViewportX();
        return Number.isFinite(currentX) && Math.abs(currentX - targetX) <= 22 ? true : null;
      }, {
        timeoutMs,
        intervalMs: 80,
        errorMessage: "O cursor visivel da timeline nao foi para o ponto esperado."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function waitForTimelineCursorBySecondsOrX(targetSeconds, targetX, timeoutMs) {
    if (await waitForTimelineCursor(targetSeconds, timeoutMs)) {
      return true;
    }

    if (Number.isFinite(readTimelinePlaybackSeconds())) {
      return false;
    }

    return waitForTimelineCursorX(targetX, timeoutMs);
  }

  async function waitForTimelineCursorWithinClip(clipStartSeconds, clipDurationSeconds, timeoutMs) {
    if (!Number.isFinite(clipStartSeconds) || !Number.isFinite(clipDurationSeconds)) {
      return false;
    }

    const minSeconds = clipStartSeconds - 0.35;
    const maxSeconds = clipStartSeconds + clipDurationSeconds + 0.35;

    try {
      await waitFor(() => {
        const currentSeconds = readTimelinePlaybackSeconds();
        return Number.isFinite(currentSeconds) && currentSeconds >= minSeconds && currentSeconds <= maxSeconds
          ? true
          : null;
      }, {
        timeoutMs,
        intervalMs: 80,
        errorMessage: "O cursor da timeline nao entrou no clip selecionado."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function waitForTimelineCursorWithinClipOrX(clipStartSeconds, clipDurationSeconds, targetX, timeoutMs) {
    if (await waitForTimelineCursorWithinClip(clipStartSeconds, clipDurationSeconds, timeoutMs)) {
      await wait(140);
      return waitForTimelineCursorWithinClip(clipStartSeconds, clipDurationSeconds, 500);
    }

    if (Number.isFinite(readTimelinePlaybackSeconds())) {
      return false;
    }

    return waitForTimelineCursorX(targetX, timeoutMs);
  }

  async function waitForClipPlaybackReady(clip, timeoutMs = 1800, options = {}) {
    if (!(clip instanceof HTMLElement)) {
      return false;
    }

    const clipStart = readClipStartSeconds(clip);
    const clipDuration = readClipDurationSeconds(clip);
    const clipRect = clip.getBoundingClientRect();
    const targetX = clipRect.left + (clipRect.width / 2);
    const expectedTimelineSeconds = Number.isFinite(options.expectedTimelineSeconds)
      ? Number(options.expectedTimelineSeconds)
      : null;
    const timelineToleranceSeconds = Number.isFinite(options.timelineToleranceSeconds)
      ? Number(options.timelineToleranceSeconds)
      : 0.22;

    const playbackPositionReady = Number.isFinite(expectedTimelineSeconds)
      ? await waitForTimelinePlaybackNearSeconds(expectedTimelineSeconds, timelineToleranceSeconds, timeoutMs)
      : await waitForTimelineCursorWithinClipOrX(clipStart, clipDuration, targetX, timeoutMs);

    if (!playbackPositionReady) {
      return false;
    }
    const stableDelayMs = Number.isFinite(options.stableDelayMs) ? Number(options.stableDelayMs) : 0;

    if (stableDelayMs > 0) {
      await wait(stableDelayMs);
    }

    return true;
  }

  function buildClipCursorTargetPoints(clipRect, mode = "default") {
    if (!clipRect || !isRectVisible(clipRect)) {
      return [];
    }

    const fractions = mode === "early"
      ? (clipRect.width >= 42 ? [0.06, 0.12, 0.2] : [0.16, 0.28, 0.4])
      : (clipRect.width >= 42 ? [0.2, 0.38, 0.56] : [0.45, 0.65]);
    const points = [];

    for (const fraction of fractions) {
      const x = Math.max(
        clipRect.left + 4,
        Math.min(clipRect.right - 4, clipRect.left + (clipRect.width * fraction))
      );
      const y = clipRect.top + (clipRect.height / 2);
      const key = `${Math.round(x)}:${Math.round(y)}`;

      if (!points.some((point) => point.key === key)) {
        points.push({ x, y, key });
      }
    }

    return points;
  }

  async function resetTimelineViewportToStart() {
    const container = getTimelineScrollContainer();

    if (!(container instanceof HTMLElement)) {
      return;
    }

    container.scrollLeft = 0;
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    await wait(180);
  }

  async function movePlayheadToStart(run) {
    assertRunActive(run);
    await resetTimelineViewportToStart();

    if (await moveTimelineCursorUsingTransportButtons(0)) {
      await wait(140);
      return;
    }

    const target = getTimelineCurrentTimeElement() || getTimelineSeeker() || getTimelineRoot();

    if (!(target instanceof HTMLElement)) {
      throw new Error("Nao foi possivel localizar a timeline do Clipchamp.");
    }

    focusElement(target);
    await wait(40);
    await pressNativeKey("Home");
    dispatchKeyboardEvent(target, "Home");
    await wait(220);
  }

  async function advanceTimelineViewport() {
    const container = getTimelineScrollContainer();

    if (!(container instanceof HTMLElement)) {
      return false;
    }

    const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
    const nextLeft = Math.min(
      maxLeft,
      Math.round(container.scrollLeft + Math.max(260, container.clientWidth * 0.68))
    );

    if (nextLeft <= container.scrollLeft + 1) {
      return false;
    }

    container.scrollLeft = nextLeft;
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    await wait(220);
    return true;
  }

  async function selectClip(clip) {
    const targetKey = getClipStableKey(clip);

    if (!targetKey) {
      throw new Error("Nao foi possivel identificar o clip alvo na timeline.");
    }

    const initialSelection = getSelectedClip();

    if (initialSelection && getClipStableKey(initialSelection) === targetKey) {
      return initialSelection;
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const targetClip = getClipByStableKey(targetKey) || clip;

      if (!(targetClip instanceof HTMLElement)) {
        break;
      }

      targetClip.scrollIntoView({
        block: "nearest",
        inline: "center"
      });
      await wait(120);

      const target = getClipSelectableElement(targetClip);

      if (!(target instanceof HTMLElement)) {
        break;
      }

      focusElement(target);
      await wait(60);

      await clickClipSelectable(target);
      const clickedSelection = await waitForClipSelection(targetKey, 700);

      if (clickedSelection) {
        return clickedSelection;
      }

      await clickElementNative(target);
      const nativeSelection = await waitForClipSelection(targetKey, 700);

      if (nativeSelection) {
        return nativeSelection;
      }
    }

    throw new Error("Nao foi possivel selecionar o clip alvo antes de editar a duracao.");
  }

  async function ensureClipSelectionContext(clip) {
    if (!(clip instanceof HTMLElement)) {
      return clip;
    }

    let currentClip = getClipByStableKey(getClipStableKey(clip)) || clip;

    if (isClipSelected(currentClip)) {
      return currentClip;
    }

    currentClip = await selectClip(currentClip);
    await wait(120);

    if (isClipSelected(currentClip)) {
      return currentClip;
    }

    return selectClip(currentClip);
  }

  async function deleteSelectedClip(previousKey, previousCount) {
    const selectedClip = getSelectedClip();
    const selectable = getClipSelectableElement(selectedClip);

    if (selectable instanceof HTMLElement) {
      selectable.focus();
      await wait(80);
    }

    if (await tryClickDeleteButton()) {
      const removed = await waitForRemoval(previousKey, previousCount, 2200);

      if (removed) {
        return true;
      }
    }

    dispatchDeleteKeys();
    return waitForRemoval(previousKey, previousCount, 1800);
  }

  async function waitForRemoval(previousKey, previousCount, timeoutMs) {
    try {
      await waitFor(() => {
        const clips = getTopTrackClips();
        return clips.length === 0
          || (Number.isFinite(previousCount) && clips.length < previousCount)
          || !clips.some((clip) => getClipStableKey(clip) === previousKey);
      }, {
        timeoutMs,
        intervalMs: 120,
        errorMessage: "Clip ainda presente."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function tryClickDeleteButton() {
    const button = findVisibleButtonByPatterns(DELETE_PATTERNS);

    if (!button) {
      return false;
    }

    await clickElementNative(button);
    await wait(160);
    return true;
  }

  async function tryAddAssetViaButton(card, assetName) {
    card.scrollIntoView({
      block: "center",
      inline: "nearest"
    });
    await wait(120);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await hoverElementNative(card);
      hoverElement(card);
      await wait(attempt === 0 ? 180 : 260);

      const button = findButtonInside(card, ADD_TO_TIMELINE_PATTERNS)
        || findNearbyButton(card.getBoundingClientRect(), ADD_TO_TIMELINE_PATTERNS, assetName);

      if (!(button instanceof HTMLElement)) {
        continue;
      }

      await clickElementNative(button);
      await wait(220);
      return true;
    }

    return false;
  }

  async function tryAddAssetViaDoubleClick(card) {
    card.scrollIntoView({
      block: "center",
      inline: "nearest"
    });
    await wait(120);

    const rect = card.getBoundingClientRect();
    const clientX = rect.left + (rect.width / 2);
    const clientY = rect.top + (rect.height / 2);

    if (await doubleClickNativePoint(clientX, clientY)) {
      await wait(220);
      return true;
    }

    doubleClickElement(card);
    await wait(180);
    return true;
  }

  function getTracksContainer() {
    const explicit = document.querySelector('[data-testid="tracks-container"]');

    if (explicit instanceof HTMLElement) {
      return explicit;
    }

    const timelineRoot = getTimelineRoot();
    return timelineRoot instanceof HTMLElement
      ? timelineRoot.querySelector('[data-testid="tracks-container"]')
      : null;
  }

  function getVisibleTimelineRows() {
    const container = getTracksContainer();

    if (!(container instanceof HTMLElement)) {
      return [];
    }

    return Array.from(container.querySelectorAll('[role="row"]'))
      .filter((element) => element instanceof HTMLElement)
      .filter((element) => isElementVisible(element))
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
  }

  function getVisualTrackRows() {
    const rows = getVisibleTimelineRows();
    const explicitRows = rows.filter((row) => row.matches('[data-testid="track"][data-right-click="track-row-video"]'));

    if (explicitRows.length > 0) {
      return explicitRows;
    }

    return rows.filter((row) => row.matches('[data-testid="track"]') && !row.matches('[data-right-click="track-row-audio"]'));
  }

  function getEmptyVisualTrackCell() {
    const container = getTracksContainer();

    if (!(container instanceof HTMLElement)) {
      return null;
    }

    const emptyState = container.querySelector('[data-testid="empty-state"][data-right-click="track-empty-state-visual"]')
      || container.querySelector('[data-testid="empty-state-visual"]');

    return emptyState instanceof HTMLElement ? emptyState : null;
  }

  function getVisualTrackInsertionZone() {
    const visualTrack = getVisualTrackRows()[0];

    if (!(visualTrack instanceof HTMLElement)) {
      return null;
    }

    const zone = visualTrack.querySelector('[data-testid="track-row-droppable-zone"]');
    return zone instanceof HTMLElement && isElementVisible(zone) ? zone : null;
  }

  function getTrackItemsFromRow(row) {
    return Array.from(row.querySelectorAll('[data-testid="track-item"]'))
      .filter((element) => element instanceof HTMLElement)
      .filter((element) => isElementVisible(element))
      .filter((element) => {
        const interactive = getClipSelectableElement(element);
        return interactive instanceof HTMLElement
          && !!interactive.getAttribute("data-right-click")
          && !/audio/i.test(interactive.getAttribute("data-right-click") || "");
      });
  }

  function getClipSelectableElement(clip) {
    if (!(clip instanceof HTMLElement)) {
      return clip;
    }

    return clip.querySelector('[role="gridcell"][data-right-click]') || clip;
  }

  function getClipSeekElement(clip) {
    if (!(clip instanceof HTMLElement)) {
      return null;
    }

    const zone = clip.querySelector('[data-testid="track-item-droppable-zone"]');

    if (zone instanceof HTMLElement && isElementVisible(zone)) {
      return zone;
    }

    const selectable = getClipSelectableElement(clip);
    return selectable instanceof HTMLElement ? selectable : clip;
  }

  function isClipSelected(clip) {
    if (!(clip instanceof HTMLElement)) {
      return false;
    }

    const targetKey = getClipStableKey(clip);
    const selectedClip = getSelectedClip();

    if (targetKey && selectedClip instanceof HTMLElement) {
      return getClipStableKey(selectedClip) === targetKey;
    }

    const selectable = getClipSelectableElement(clip);

    if (!(selectable instanceof HTMLElement)) {
      return false;
    }

    return selectable.getAttribute("aria-selected") === "true";
  }

  async function clearTimelineSelection(insertionPoint) {
    const selectedClip = getSelectedClip();
    const selectable = getClipSelectableElement(selectedClip);

    if (selectable instanceof HTMLElement) {
      selectable.focus();
      await pressNativeKey("Escape");
      dispatchKeyboardEvent(selectable, "Escape");
      await wait(60);
    }

    if (insertionPoint) {
      await clickTimelinePoint(insertionPoint.x, insertionPoint.y);
    }

    await pressNativeKey("Escape");
    dispatchKeyboardEvent(document.activeElement || document.body, "Escape");
    await wait(60);
  }

  function getSelectedClip() {
    return getTopTrackClips().find((clip) => {
      const selectable = getClipSelectableElement(clip);
      return selectable instanceof HTMLElement && selectable.getAttribute("aria-selected") === "true";
    }) || null;
  }

  function getClipByStableKey(stableKey) {
    if (!stableKey) {
      return null;
    }

    return getTopTrackClips().find((clip) => getClipStableKey(clip) === stableKey) || null;
  }

  function getClipStableKey(clip) {
    if (!(clip instanceof HTMLElement)) {
      return "";
    }

    const itemId = clip.getAttribute("data-itemid");

    if (itemId) {
      return `item:${itemId}`;
    }

    const interactive = getClipSelectableElement(clip);
    const describedBy = interactive instanceof HTMLElement ? interactive.getAttribute("aria-describedby") : "";

    if (describedBy) {
      return `described-by:${describedBy}`;
    }

    return `rect:${getRectKey(clip.getBoundingClientRect())}`;
  }

  async function waitForClipSelection(targetKey, timeoutMs) {
    if (!targetKey) {
      return null;
    }

    try {
      return await waitFor(() => {
        const selectedClip = getSelectedClip();

        if (!(selectedClip instanceof HTMLElement)) {
          return null;
        }

        return getClipStableKey(selectedClip) === targetKey ? selectedClip : null;
      }, {
        timeoutMs,
        intervalMs: 90,
        errorMessage: "O clip alvo ainda nao virou o selecionado."
      });
    } catch (_error) {
      return null;
    }
  }

  function getClipEndSeconds(clip) {
    if (!clip) {
      return null;
    }

    const clipStart = readClipStartSeconds(clip);
    const clipDuration = readClipDurationSeconds(clip);

    if (!Number.isFinite(clipStart) || !Number.isFinite(clipDuration)) {
      return null;
    }

    return clipStart + clipDuration;
  }

  function getClipInteriorTargetSeconds(clipStartSeconds, clipDurationSeconds, mode = "default") {
    if (!Number.isFinite(clipStartSeconds)) {
      return null;
    }

    if (!Number.isFinite(clipDurationSeconds) || clipDurationSeconds <= 0) {
      return clipStartSeconds;
    }

    const offsetSeconds = mode === "early"
      ? Math.min(
        Math.min(1.2, Math.max(0.45, clipDurationSeconds * 0.06)),
        Math.max(0.18, clipDurationSeconds - 0.18)
      )
      : Math.min(
        Math.max(0.35, clipDurationSeconds * 0.28),
        Math.max(0.35, clipDurationSeconds - 0.12)
      );

    return clipStartSeconds + offsetSeconds;
  }

  async function trySetDurationUsingEditor(clip, targetSeconds) {
    const clipRect = clip.getBoundingClientRect();
    const bubble = findDurationEditorButton(clipRect);

    if (!bubble) {
      return false;
    }

    if (isDurationCloseEnough(readSelectedDurationButtonSeconds(), targetSeconds)) {
      return true;
    }

    let editable = await openDurationEditor(bubble, clipRect);

    if (!editable) {
      return false;
    }

    for (const candidateValue of buildDurationInputCandidates(targetSeconds)) {
      setEditableValue(editable, candidateValue);
      dispatchEnter(editable);
      await wait(180);

      if (await waitForClipDurationMatch(clip, targetSeconds, 1200)) {
        return true;
      }

      editable = await openDurationEditor(bubble, clipRect);

      if (!editable) {
        break;
      }
    }

    return false;
  }

  async function trySetDurationUsingInspector(targetSeconds) {
    return false;
  }

  async function trySetDurationByTrim(clip, targetSeconds) {
    let current = readClipDurationSeconds(clip) || readCurrentDurationSeconds(clip.getBoundingClientRect());

    if (!Number.isFinite(current) || current <= 0) {
      current = 4;
    }

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const measuredBeforeDrag = readClipDurationSeconds(clip);

      if (isDurationCloseEnough(measuredBeforeDrag, targetSeconds)) {
        return true;
      }

      const rect = clip.getBoundingClientRect();
      const handle = getClipRightTrimHandle(clip);

      if (!handle) {
        return false;
      }

      const handleRect = handle.getBoundingClientRect();
      const basisDuration = Number.isFinite(measuredBeforeDrag) && measuredBeforeDrag > 0
        ? measuredBeforeDrag
        : current;
      const pixelsPerSecond = rect.width / Math.max(basisDuration, 0.25);
      const diff = targetSeconds - basisDuration;
      const deltaPx = Math.max(12, Math.min(420, Math.round(Math.abs(diff) * pixelsPerSecond)));
      const startX = handleRect.left + (handleRect.width / 2);
      const endX = startX + (diff > 0 ? deltaPx : -deltaPx);
      const centerY = handleRect.top + (handleRect.height / 2);

      dispatchDrag(handle, startX, centerY, endX, centerY);
      await wait(280);

      const measured = await waitForClipDurationChange(clip, measuredBeforeDrag, targetSeconds, 1000);

      if (Number.isFinite(measured) && measured > 0) {
        current = measured;
      } else {
        const nextRect = clip.getBoundingClientRect();
        current = (nextRect.width / Math.max(pixelsPerSecond, 0.1));
      }
    }

    return isDurationCloseEnough(readClipDurationSeconds(clip), targetSeconds);
  }

  function findDurationEditorButton(clipRect) {
    const explicit = document.getElementById("edit-duration-button");

    if (explicit instanceof HTMLElement && isElementVisible(explicit)) {
      return explicit;
    }

    return findDurationBubble(clipRect);
  }

  async function openDurationEditor(button, clipRect) {
    await clickElementNative(button);
    await wait(160);

    let editable = findDurationEditable(button.getBoundingClientRect())
      || findDurationEditable(clipRect || button.getBoundingClientRect())
      || findDurationEditable(null);

    if (editable) {
      return editable;
    }

    clickElement(button);
    await wait(140);
    editable = findDurationEditable(button.getBoundingClientRect())
      || findDurationEditable(clipRect || button.getBoundingClientRect())
      || findDurationEditable(null);

    if (editable) {
      return editable;
    }

    const rect = button.getBoundingClientRect();
    const clientX = rect.left + (rect.width / 2);
    const clientY = rect.top + (rect.height / 2);

    if (await doubleClickNativePoint(clientX, clientY)) {
      await wait(160);
      editable = findDurationEditable(button.getBoundingClientRect())
        || findDurationEditable(clipRect || button.getBoundingClientRect())
        || findDurationEditable(null);

      if (editable) {
        return editable;
      }
    }

    doubleClickElement(button);
    await wait(160);
    return findDurationEditable(button.getBoundingClientRect())
      || findDurationEditable(clipRect || button.getBoundingClientRect())
      || findDurationEditable(null);
  }

  function findDurationBubble(clipRect) {
    const candidates = [];

    for (const element of document.querySelectorAll("button, [role='button'], div, span")) {
      if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
        continue;
      }

      const text = getElementTextCandidates(element).join(" ").trim();
      const rect = element.getBoundingClientRect();

      if (!text) {
        continue;
      }

      if (clipRect) {
        const horizontallyAligned = rect.right >= clipRect.left - 24 && rect.left <= clipRect.right + 24;
        const verticallyAligned = rect.bottom >= clipRect.top - 90 && rect.top <= clipRect.top + 24;

        if (!horizontallyAligned || !verticallyAligned) {
          continue;
        }
      }

      const matchesBubble = /^\d+(?:\.\d+)?s$/i.test(text)
        || DURATION_PATTERNS.some((pattern) => pattern.test(text));

      if (!matchesBubble) {
        continue;
      }

      const distance = clipRect
        ? Math.abs((rect.left + (rect.width / 2)) - (clipRect.left + (clipRect.width / 2)))
          + Math.abs((rect.top + (rect.height / 2)) - (clipRect.top - 10))
        : 0;

      candidates.push({ element, distance });
    }

    candidates.sort((left, right) => left.distance - right.distance);
    return candidates[0]?.element || null;
  }

  function findDurationEditable(referenceRect) {
    const active = document.activeElement;

    if (isDurationEditableElement(active, referenceRect)) {
      return active;
    }

    const candidates = [];

    for (const element of document.querySelectorAll(
      "input, textarea, [contenteditable='true'], [contenteditable='plaintext-only'], [role='textbox'], [role='spinbutton']"
    )) {
      if (!isDurationEditableElement(element, referenceRect)) {
        continue;
      }

      const rect = element.getBoundingClientRect();
      const distance = referenceRect
        ? Math.abs((rect.left + (rect.width / 2)) - (referenceRect.left + (referenceRect.width / 2)))
          + Math.abs((rect.top + (rect.height / 2)) - (referenceRect.top + (referenceRect.height / 2)))
        : 0;

      candidates.push({ element, distance });
    }

    candidates.sort((left, right) => left.distance - right.distance);
    return candidates[0]?.element || null;
  }

  function isDurationEditableElement(element, referenceRect) {
    if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
      return false;
    }

    const text = getElementTextCandidates(element).join(" ").toLowerCase();
    const inputValue = "value" in element && typeof element.value === "string" ? element.value : "";
    const role = element.getAttribute("role") || "";

    if (referenceRect) {
      const rect = element.getBoundingClientRect();
      const distance = Math.abs((rect.left + (rect.width / 2)) - (referenceRect.left + (referenceRect.width / 2)))
        + Math.abs((rect.top + (rect.height / 2)) - (referenceRect.top + (referenceRect.height / 2)));

      if (distance > 520) {
        return false;
      }
    }

    return DURATION_PATTERNS.some((pattern) => pattern.test(text))
      || /textbox|spinbutton/i.test(role)
      || /\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,2})?$/.test(inputValue)
      || /^\d+(?:\.\d+)?s?$/.test(inputValue);
  }

  function buildDurationInputCandidates(targetSeconds) {
    const totalSeconds = Math.max(0, Number(targetSeconds) || 0);
    const rounded = totalSeconds.toFixed(2);
    const wholeSeconds = String(Math.round(totalSeconds));
    const hhmmss = formatDurationClock(totalSeconds);
    const hhmmssWithFractions = `${hhmmss}.00`;

    return [
      rounded,
      wholeSeconds,
      `${rounded}s`,
      hhmmss,
      hhmmssWithFractions,
      `00:${hhmmss}`,
      `00:${hhmmssWithFractions}`
    ].filter((value, index, list) => list.indexOf(value) === index);
  }

  function readCurrentDurationSeconds(clipRect) {
    const candidates = [];

    for (const element of document.querySelectorAll("button, span, div, input, textarea")) {
      if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
        continue;
      }

      const values = getElementTextCandidates(element);

      for (const value of values) {
        const parsed = parseDurationValue(value);

        if (!Number.isFinite(parsed)) {
          continue;
        }

        const rect = element.getBoundingClientRect();
        let score = 0;

        if (/s$/i.test(value.trim())) {
          score += 12;
        }

        if (!value.includes("/")) {
          score += 4;
        }

        if (clipRect) {
          const horizontalDistance = Math.abs((rect.left + (rect.width / 2)) - (clipRect.left + (clipRect.width / 2)));
          const verticalDistance = Math.abs((rect.top + (rect.height / 2)) - (clipRect.top - 8));
          score += Math.max(0, 20 - ((horizontalDistance + verticalDistance) / 20));
        }

        candidates.push({
          seconds: parsed,
          score
        });
      }
    }

    candidates.sort((left, right) => right.score - left.score);
    return candidates[0]?.seconds || null;
  }

  function readClipDurationSeconds(clip) {
    if (isClipSelected(clip)) {
      const selectedButtonDuration = readSelectedDurationButtonSeconds();

      if (Number.isFinite(selectedButtonDuration)) {
        return selectedButtonDuration;
      }
    }

    const assistiveText = readClipAssistiveText(clip);

    if (!assistiveText) {
      return null;
    }

    return parseDurationFromAssistiveText(assistiveText);
  }

  function readClipStartSeconds(clip) {
    const assistiveText = readClipAssistiveText(clip);

    if (!assistiveText) {
      return null;
    }

    return parseStartFromAssistiveText(assistiveText);
  }

  function readClipAssistiveText(clip) {
    const selectable = getClipSelectableElement(clip);

    if (!(selectable instanceof HTMLElement)) {
      return "";
    }

    const describedBy = selectable.getAttribute("aria-describedby");

    if (!describedBy) {
      return "";
    }

    const assistiveNode = document.getElementById(describedBy);
    return assistiveNode instanceof HTMLElement ? assistiveNode.textContent?.trim() || "" : "";
  }

  function readClipAssetName(clip) {
    const selectable = getClipSelectableElement(clip);

    if (selectable instanceof HTMLElement) {
      const labelledAsset = extractAssetNames(getElementTextCandidates(selectable).join(" "))[0];

      if (labelledAsset) {
        return labelledAsset;
      }
    }

    const assistiveAsset = extractAssetNames(readClipAssistiveText(clip))[0];
    return assistiveAsset || "";
  }

  function parseDurationFromAssistiveText(text) {
    if (typeof text !== "string" || !text) {
      return null;
    }

    const match = text.match(
      /(?:A dura[cç][aã]o [ée] de|Duration(?: is|:)?|Length(?: is|:)?)\s*([0-9:.]+)(?:\s*(?:segundos?|seconds?))?/i
    );
    return match ? parseDurationValue(match[1]) : null;
  }

  function parseStartFromAssistiveText(text) {
    if (typeof text !== "string" || !text) {
      return null;
    }

    const match = text.match(
      /(?:Hora de in[ií]cio aos|Start(?: time)?(?: is| at|:)?)\s*([0-9:.]+)(?:\s*(?:segundos?|seconds?))?/i
    );
    return match ? parseDurationValue(match[1]) : null;
  }

  function readSelectedDurationButtonSeconds() {
    const button = findDurationEditorButton(null);

    if (!(button instanceof HTMLElement) || !isElementVisible(button)) {
      return null;
    }

    const values = getElementTextCandidates(button);

    for (const value of values) {
      const parsed = parseDurationValue(value);

      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }

    return null;
  }

  async function waitForClipDurationMatch(clip, targetSeconds, timeoutMs) {
    try {
      await waitFor(() => {
        const measured = readClipDurationSeconds(clip);
        return isDurationCloseEnough(measured, targetSeconds) ? true : null;
      }, {
        timeoutMs,
        intervalMs: 90,
        errorMessage: "A duracao do clip nao convergiu."
      });

      return true;
    } catch (_error) {
      return false;
    }
  }

  async function waitForClipDurationChange(clip, previousDuration, targetSeconds, timeoutMs) {
    try {
      return await waitFor(() => {
        const measured = readClipDurationSeconds(clip);

        if (!Number.isFinite(measured)) {
          return null;
        }

        if (isDurationCloseEnough(measured, targetSeconds)) {
          return measured;
        }

        if (!Number.isFinite(previousDuration) || Math.abs(measured - previousDuration) > 0.2) {
          return measured;
        }

        return null;
      }, {
        timeoutMs,
        intervalMs: 90,
        errorMessage: "A duracao do clip nao mudou apos o trim."
      });
    } catch (_error) {
      return readClipDurationSeconds(clip);
    }
  }

  function getClipRightTrimHandle(clip) {
    if (!(clip instanceof HTMLElement)) {
      return null;
    }

    const handles = Array.from(clip.querySelectorAll(
      '[data-testid="trim-handle"], [role="button"][aria-label*="trim" i], [role="button"][aria-label*="cortar" i]'
    ))
      .filter((element) => element instanceof HTMLElement)
      .filter((element) => isElementVisible(element))
      .sort((left, right) => left.getBoundingClientRect().left - right.getBoundingClientRect().left);

    return handles[handles.length - 1] || null;
  }

  function parseDurationValue(value) {
    const text = typeof value === "string" ? value.trim() : "";

    if (!text) {
      return null;
    }

    const secondsMatch = text.match(/^(\d+(?:\.\d+)?)s$/i);

    if (secondsMatch) {
      return Number(secondsMatch[1]);
    }

    if (/^\d+(?:\.\d+)?$/.test(text)) {
      return Number(text);
    }

    if (/^\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,2})?$/.test(text)) {
      const normalized = text.replace(/^\s+|\s+$/g, "");
      const parts = normalized.split(":");
      const secondsPortion = parts.pop() || "0";
      const minutesPortion = parts.pop() || "0";
      const hoursPortion = parts.pop() || "0";

      return Number(hoursPortion) * 3600
        + Number(minutesPortion) * 60
        + Number(secondsPortion);
    }

    return null;
  }

  function isDurationCloseEnough(left, right) {
    return Number.isFinite(left)
      && Number.isFinite(right)
      && Math.abs(left - right) <= 0.35;
  }

  function findVisibleButtonByPatterns(patterns) {
    const candidates = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));

    return candidates.find((element) => {
      if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
        return false;
      }

      const text = getElementTextCandidates(element).join(" ");
      return patterns.some((pattern) => pattern.test(text));
    }) || null;
  }

  function findButtonInside(root, patterns) {
    for (const element of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
        continue;
      }

      const text = getElementTextCandidates(element).join(" ");

      if (patterns.some((pattern) => pattern.test(text))) {
        return element;
      }
    }

    return null;
  }

  function findNearbyButton(sourceRect, patterns, assetName = "") {
    const matches = [];
    const normalizedAssetName = typeof assetName === "string" ? assetName.trim().toLowerCase() : "";

    for (const element of document.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
        continue;
      }

      const text = getElementTextCandidates(element).join(" ");

      if (!patterns.some((pattern) => pattern.test(text))) {
        continue;
      }

      if (normalizedAssetName && !text.toLowerCase().includes(normalizedAssetName)) {
        continue;
      }

      const rect = element.getBoundingClientRect();
      const distance = Math.abs(rect.left - sourceRect.right) + Math.abs(rect.top - sourceRect.top);

      matches.push({ element, distance });
    }

    matches.sort((left, right) => left.distance - right.distance);
    return matches[0]?.element || null;
  }

  function extractAssetNames(text) {
    if (typeof text !== "string" || !text.trim()) {
      return [];
    }

    const matches = [];
    let match;

    while ((match = ASSET_FILE_PATTERN.exec(text)) !== null) {
      matches.push(match[1]);
    }

    ASSET_FILE_PATTERN.lastIndex = 0;
    return matches;
  }

  function getElementTextCandidates(element) {
    const values = [];

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      if (element.value) {
        values.push(element.value);
      }

      if (element.placeholder) {
        values.push(element.placeholder);
      }
    }

    if (element.getAttribute("aria-label")) {
      values.push(element.getAttribute("aria-label"));
    }

    if (element.getAttribute("title")) {
      values.push(element.getAttribute("title"));
    }

    const labelledBy = element.getAttribute("aria-labelledby");

    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
        const labelElement = document.getElementById(id);

        if (labelElement?.textContent) {
          values.push(labelElement.textContent);
        }
      }
    }

    if (element.textContent) {
      values.push(element.textContent);
    }

    return values
      .map((value) => value.trim())
      .filter(Boolean);
  }

  function clickElement(element) {
    element.scrollIntoView({
      block: "nearest",
      inline: "nearest"
    });

    if (typeof element.click === "function") {
      element.click();
      return;
    }

    const rect = element.getBoundingClientRect();
    clickPoint(rect.left + (rect.width / 2), rect.top + (rect.height / 2));
  }

  async function sendNativeDebuggerInput(payload) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "DEBUGGER_INPUT",
        payload
      });

      return response?.ok === true;
    } catch (_error) {
      return false;
    }
  }

  async function clickNativePoint(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return false;
    }

    return sendNativeDebuggerInput({
      action: "click",
      x: clientX,
      y: clientY
    });
  }

  async function moveNativePoint(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return false;
    }

    return sendNativeDebuggerInput({
      action: "move",
      x: clientX,
      y: clientY
    });
  }

  async function doubleClickNativePoint(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return false;
    }

    return sendNativeDebuggerInput({
      action: "doubleClick",
      x: clientX,
      y: clientY
    });
  }

  async function pressNativeKey(key) {
    if (typeof key !== "string" || !key) {
      return false;
    }

    return sendNativeDebuggerInput({
      action: "key",
      key
    });
  }

  async function clickElementNative(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }

    element.scrollIntoView({
      block: "nearest",
      inline: "nearest"
    });
    await wait(80);

    const rect = element.getBoundingClientRect();
    const centerX = rect.left + (rect.width / 2);
    const centerY = rect.top + (rect.height / 2);

    if (await clickNativePoint(centerX, centerY)) {
      await wait(120);
      return true;
    }

    clickElement(element);
    await wait(120);
    return false;
  }

  async function hoverElementNative(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }

    const rect = element.getBoundingClientRect();
    const centerX = rect.left + (rect.width / 2);
    const centerY = rect.top + (rect.height / 2);

    if (await moveNativePoint(centerX, centerY)) {
      await wait(120);
      return true;
    }

    hoverElement(element);
    await wait(120);
    return false;
  }

  function focusElement(element) {
    if (!(element instanceof HTMLElement)) {
      return;
    }

    try {
      element.focus({ preventScroll: true });
    } catch (_error) {
      element.focus();
    }
  }

  async function clickClipSelectable(element) {
    if (!(element instanceof HTMLElement)) {
      return;
    }

    const rect = element.getBoundingClientRect();
    const inset = Math.min(Math.max(6, rect.width / 2), Math.max(6, rect.width - 6));
    const clientX = rect.left + inset;
    const clientY = rect.top + (rect.height / 2);

    if (await clickNativePoint(clientX, clientY)) {
      await wait(120);
      return;
    }

    clickPoint(clientX, clientY);
    await wait(120);
  }

  function hoverElement(element) {
    const rect = element.getBoundingClientRect();
    dispatchMouseEvent(document.elementFromPoint(rect.left + (rect.width / 2), rect.top + (rect.height / 2)) || element, "mousemove", {
      clientX: rect.left + (rect.width / 2),
      clientY: rect.top + (rect.height / 2)
    });
  }

  function doubleClickElement(element) {
    const rect = element.getBoundingClientRect();
    const clientX = rect.left + (rect.width / 2);
    const clientY = rect.top + (rect.height / 2);
    const target = document.elementFromPoint(clientX, clientY) || element;

    dispatchMouseEvent(target, "mousedown", { clientX, clientY, buttons: 1 });
    dispatchMouseEvent(target, "mouseup", { clientX, clientY });
    dispatchMouseEvent(target, "click", { clientX, clientY });
    dispatchMouseEvent(target, "mousedown", { clientX, clientY, buttons: 1 });
    dispatchMouseEvent(target, "mouseup", { clientX, clientY });
    dispatchMouseEvent(target, "dblclick", { clientX, clientY });
  }

  function clickPoint(clientX, clientY) {
    const target = document.elementFromPoint(clientX, clientY);

    if (!target) {
      return;
    }

    dispatchMouseEvent(target, "mousedown", { clientX, clientY, buttons: 1 });
    dispatchMouseEvent(target, "mouseup", { clientX, clientY });
    dispatchMouseEvent(target, "click", { clientX, clientY });
  }

  async function clickTimelinePoint(clientX, clientY) {
    if (await clickNativePoint(clientX, clientY)) {
      await wait(140);
      return;
    }

    clickPoint(clientX, clientY);
    await wait(120);
    clickPoint(clientX, clientY);
    await wait(120);
  }

  async function clickTimelineElementAtPoint(element, clientX, clientY) {
    if (!(element instanceof HTMLElement)) {
      return;
    }

    if (await clickNativePoint(clientX, clientY)) {
      await wait(140);
      return;
    }

    dispatchMouseEvent(element, "mousedown", { clientX, clientY, buttons: 1 });
    dispatchMouseEvent(element, "mouseup", { clientX, clientY });
    dispatchMouseEvent(element, "click", { clientX, clientY });
    await wait(120);
    dispatchMouseEvent(element, "mousedown", { clientX, clientY, buttons: 1 });
    dispatchMouseEvent(element, "mouseup", { clientX, clientY });
    dispatchMouseEvent(element, "click", { clientX, clientY });
    await wait(120);
  }

  function dispatchDrag(sourceElement, startX, startY, endX, endY) {
    const startTarget = document.elementFromPoint(startX, startY) || sourceElement;
    dispatchMouseEvent(startTarget, "mousedown", { clientX: startX, clientY: startY, buttons: 1 });

    const steps = 12;

    for (let index = 1; index <= steps; index += 1) {
      const clientX = startX + (((endX - startX) / steps) * index);
      const clientY = startY + (((endY - startY) / steps) * index);
      const moveTarget = document.elementFromPoint(clientX, clientY) || sourceElement;
      dispatchMouseEvent(moveTarget, "mousemove", { clientX, clientY, buttons: 1 });
    }

    const endTarget = document.elementFromPoint(endX, endY) || sourceElement;
    dispatchMouseEvent(endTarget, "mouseup", { clientX: endX, clientY: endY });
    dispatchMouseEvent(endTarget, "drop", { clientX: endX, clientY: endY });
  }

  function dispatchMouseEvent(target, type, options) {
    if (!(target instanceof Element)) {
      return;
    }

    const pointerType = mapMouseEventToPointerEvent(type);

    if (pointerType && typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent(pointerType, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        pointerId: 1,
        isPrimary: true,
        pointerType: "mouse",
        ...options
      }));
    }

    target.dispatchEvent(new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      ...options
    }));
  }

  function mapMouseEventToPointerEvent(type) {
    switch (type) {
      case "mousedown":
        return "pointerdown";
      case "mousemove":
        return "pointermove";
      case "mouseup":
        return "pointerup";
      default:
        return "";
    }
  }

  function dispatchDeleteKeys() {
    const targets = [document.activeElement, document.body, document.documentElement].filter(Boolean);

    for (const target of targets) {
      dispatchKeyboardEvent(target, "Delete");
      dispatchKeyboardEvent(target, "Backspace");
    }
  }

  function dispatchEnter(target) {
    dispatchKeyboardEvent(target, "Enter");
  }

  function dispatchKeyboardEvent(target, key) {
    if (!(target instanceof EventTarget)) {
      return;
    }

    const keyData = getKeyboardEventData(key);

    target.dispatchEvent(new KeyboardEvent("keydown", {
      key,
      code: keyData.code,
      keyCode: keyData.keyCode,
      which: keyData.keyCode,
      bubbles: true,
      cancelable: true
    }));
    target.dispatchEvent(new KeyboardEvent("keypress", {
      key,
      code: keyData.code,
      keyCode: keyData.keyCode,
      which: keyData.keyCode,
      bubbles: true,
      cancelable: true
    }));
    target.dispatchEvent(new KeyboardEvent("keyup", {
      key,
      code: keyData.code,
      keyCode: keyData.keyCode,
      which: keyData.keyCode,
      bubbles: true,
      cancelable: true
    }));
  }

  function getKeyboardEventData(key) {
    switch (key) {
      case "Enter":
        return { code: "Enter", keyCode: 13 };
      case "Escape":
        return { code: "Escape", keyCode: 27 };
      case "Home":
        return { code: "Home", keyCode: 36 };
      case "ArrowLeft":
        return { code: "ArrowLeft", keyCode: 37 };
      case "ArrowRight":
        return { code: "ArrowRight", keyCode: 39 };
      case "Delete":
        return { code: "Delete", keyCode: 46 };
      case "Backspace":
        return { code: "Backspace", keyCode: 8 };
      case " ":
        return { code: "Space", keyCode: 32 };
      default:
        return { code: "", keyCode: 0 };
    }
  }

  function setEditableValue(editable, value) {
    if (editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement) {
      editable.focus();
      const prototype = editable instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const valueSetter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;

      if (valueSetter) {
        valueSetter.call(editable, value);
      } else {
        editable.value = value;
      }

      editable.dispatchEvent(new Event("input", { bubbles: true }));
      editable.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    if ("value" in editable && typeof editable.value === "string") {
      editable.focus();
      editable.value = value;
      editable.dispatchEvent(new Event("input", { bubbles: true }));
      editable.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    editable.focus();
    editable.textContent = value;
    editable.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      data: value,
      inputType: "insertText"
    }));
  }

  function findAncestor(element, predicate) {
    let current = element instanceof HTMLElement ? element : null;

    while (current) {
      if (predicate(current)) {
        return current;
      }

      current = current.parentElement;
    }

    return null;
  }

  function getRectKey(rect) {
    return [
      Math.round(rect.left),
      Math.round(rect.top),
      Math.round(rect.width),
      Math.round(rect.height)
    ].join(":");
  }

  function isElementVisible(element) {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return isRectVisible(rect) && style.visibility !== "hidden" && style.display !== "none";
  }

  function isRectVisible(rect) {
    return rect.width > 0
      && rect.height > 0
      && rect.bottom >= 0
      && rect.right >= 0
      && rect.top <= window.innerHeight
      && rect.left <= window.innerWidth;
  }

  function isScrollable(element) {
    if (!(element instanceof HTMLElement) || !isElementVisible(element)) {
      return false;
    }

    const style = window.getComputedStyle(element);
    const overflowY = style.overflowY;
    return (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay")
      && element.scrollHeight > element.clientHeight + 24
      && element.clientHeight > 160;
  }

  function wait(durationMs) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, durationMs);
    });
  }

  async function waitFor(factory, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 3000;
    const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 120;
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const result = factory();

      if (result) {
        return result;
      }

      await wait(intervalMs);
    }

    throw new Error(options.errorMessage || "Tempo esgotado ao aguardar a interface.");
  }

  async function emitLog(run, level, context, message) {
    await emitEvent(run, "log", {
      level,
      context,
      message
    });
  }

  async function emitProgress(run, payload) {
    await emitEvent(run, "progress", payload);
  }

  async function emitEvent(run, eventType, payload = {}) {
    if (!run?.token) {
      return;
    }

    try {
      await chrome.runtime.sendMessage({
        type: "AUTOMATION_EVENT",
        payload: {
          runToken: run.token,
          eventType,
          ...payload
        }
      });
    } catch (_error) {
      // Ignorado para nao derrubar a automacao local.
    }
  }

  function isStopError(error) {
    return error instanceof StopRequestedError;
  }

  class StopRequestedError extends Error {}
}
