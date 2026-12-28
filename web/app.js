(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const input = byId("fileInput");
  const dropzone = byId("dropzone");
  const queue = byId("queue");
  const state = { entries: [], activeId: null, nextId: 1, c2paRuntime: null, exifModule: null, aiPipeline: null, history: [], viewerScale: 1, viewerX: 0, viewerY: 0, viewerLayer: "source", magnifierBaseLayer: "source", dragging: false, page: "workspace" };
  const MAX_BYTES = 25 * 1024 * 1024;
  const MAX_PIXELS = 24_000_000;
  const SAMPLE_EDGE = 900;

  function bytes(value) {
    if (value < 1024) return value + " B";
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KB";
    return (value / (1024 * 1024)).toFixed(2) + " MB";
  }
  function fmt(value, digits) { return Number.isFinite(value) ? value.toFixed(digits) : "—"; }
  function hex(buffer) { return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join(""); }
  function fileKind(file) {
    const name = file.name.toLowerCase();
    if (file.type === "image/jpeg" || /\.(jpe?g)$/.test(name)) return "JPEG";
    if (file.type === "image/png" || name.endsWith(".png")) return "PNG";
    if (file.type === "image/webp" || name.endsWith(".webp")) return "WEBP";
    if (file.type === "image/gif" || name.endsWith(".gif")) return "GIF";
    if (file.type === "image/tiff" || /\.tiff?$/.test(name)) return "TIFF";
    return file.type ? file.type.toUpperCase() : "IMAGE";
  }
  async function validateSignature(file) {
    const kind = fileKind(file), bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const ascii = (start, length) => String.fromCharCode(...bytes.slice(start, start + length));
    const valid = kind === "JPEG" ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : kind === "PNG" ? bytes.slice(0, 8).join(",") === "137,80,78,71,13,10,26,10"
      : kind === "GIF" ? /^GIF8[79]a$/.test(ascii(0, 6))
      : kind === "WEBP" ? ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP"
      : kind === "TIFF" ? (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42 && bytes[3] === 0 || bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 42)
      : false;
    if (!valid) throw new Error("The file signature does not match a supported image format. The file may be mislabeled or damaged.");
  }
  function setStatus(message, error) {
    const node = byId("appStatus");
    node.textContent = message;
    node.classList.toggle("is-error", Boolean(error));
  }
  function activeEntry() { return state.entries.find((entry) => entry.id === state.activeId) || null; }

  function logActivity(label, detail) {
    state.history.unshift({ label, detail, time: new Date() });
    if (state.history.length > 40) state.history.length = 40;
    renderHistory();
  }

  function renderHistory() {
    const list = byId("historyList");
    if (!list) return;
    byId("historyCount").textContent = state.history.length + (state.history.length === 1 ? " EVENT" : " EVENTS");
    list.replaceChildren();
    if (!state.history.length) {
      const empty = document.createElement("li"); empty.className = "history-empty"; empty.textContent = "Your local analysis activity will appear here."; list.append(empty); return;
    }
    for (const event of state.history) {
      const row = document.createElement("li"); row.className = "history-item";
      const mark = document.createElement("i"); mark.className = "history-mark";
      const copy = document.createElement("div"); copy.className = "history-copy";
      const title = document.createElement("strong"); title.textContent = event.label;
      const detail = document.createElement("span"); detail.textContent = event.detail;
      const time = document.createElement("time"); time.dateTime = event.time.toISOString(); time.textContent = event.time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      copy.append(title, detail); row.append(mark, copy, time); list.append(row);
    }
  }

  function updateSessionStats() {
    const count = state.entries.length;
    const completed = state.entries.filter((entry) => entry.analysis).length;
    byId("navEvidenceTotal").textContent = String(count).padStart(2, "0");
    byId("navAnalysisTotal").textContent = String(completed).padStart(2, "0");
    byId("navEvidenceCount").textContent = String(count).padStart(2, "0");
    byId("exportSessionButton").disabled = count === 0;
    byId("reportScope").textContent = count ? count + " image" + (count === 1 ? "" : "s") + " in this browser session." : "Add an image to enable session export.";
  }

  function renderQueue() {
    byId("queueCount").textContent = String(state.entries.length).padStart(2, "0");
    byId("clearButton").disabled = state.entries.length === 0;
    updateSessionStats();
    queue.replaceChildren();
    if (!state.entries.length) {
      const empty = document.createElement("div");
      empty.className = "queue-empty";
      const symbol = document.createElement("span"); symbol.textContent = "◎";
      const note = document.createElement("p"); note.textContent = "Your selected images will appear here.";
      empty.append(symbol, note); queue.append(empty); return;
    }
    for (const entry of state.entries) {
      const row = document.createElement("div"); row.className = "queue-entry" + (entry.id === state.activeId ? " is-active" : "");
      const button = document.createElement("button"); button.type = "button"; button.className = "queue-item"; button.setAttribute("aria-pressed", entry.id === state.activeId ? "true" : "false"); button.setAttribute("aria-label", "Inspect " + entry.file.name);
      const thumb = document.createElement("img"); thumb.className = "queue-thumb"; thumb.src = entry.url; thumb.alt = ""; thumb.loading = "lazy";
      const meta = document.createElement("span"); meta.className = "queue-meta";
      const name = document.createElement("strong"); name.textContent = entry.file.name;
      const dimensions = entry.analysis ? entry.analysis.width.toLocaleString() + " × " + entry.analysis.height.toLocaleString() : entry.stage || "Waiting to analyze";
      const detail = document.createElement("span"); detail.textContent = fileKind(entry.file) + " · " + bytes(entry.file.size) + " · " + dimensions;
      const status = document.createElement("span"); status.className = "queue-status" + (entry.status === "Error" ? " is-error" : ""); status.textContent = entry.status;
      meta.append(name, detail, status); button.append(thumb, meta);
      button.addEventListener("click", () => { navigatePage("analysis"); void selectEntry(entry.id); });
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "queue-remove"; remove.textContent = "×"; remove.setAttribute("aria-label", "Remove " + entry.file.name + " from session");
      remove.addEventListener("click", () => removeEntry(entry.id));
      row.append(button, remove); queue.append(row);
    }
  }

  function removeEntry(id) {
    const index = state.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const [entry] = state.entries.splice(index, 1);
    URL.revokeObjectURL(entry.url); if (entry.thumbnailUrl) URL.revokeObjectURL(entry.thumbnailUrl);
    if (state.activeId === id) {
      state.activeId = state.entries[Math.min(index, state.entries.length - 1)]?.id ?? null;
      const next = activeEntry(); renderQueue(); showPanel(next);
      if (next?.status === "Queued") void analyze(next);
    } else renderQueue();
    logActivity("Evidence removed", entry.file.name);
    if (!state.entries.length) showPanel(null);
  }

  function wrapAccordion(card, title, open) {
    const header = card.querySelector(".tool-card-head, .inspection-header, .ela-header, .card-top");
    if (!header) return;
    const details = document.createElement("details"); details.className = "forensic-accordion"; details.open = Boolean(open);
    const summary = document.createElement("summary"); summary.append(header);
    const body = document.createElement("div"); body.className = "forensic-accordion-body";
    Array.from(card.childNodes).forEach((node) => { if (node !== header) body.append(node); });
    details.append(summary, body); card.replaceChildren(details);
    if (title) card.setAttribute("aria-label", title);
  }

  function buildForensicLayout() {
    const panel = byId("analysisPanel"), sourceContent = byId("analysisContent");
    const workspace = document.createElement("div"); workspace.id = "forensicWorkspace"; workspace.className = "forensic-workspace-grid"; workspace.hidden = true;
    const viewer = document.createElement("section"); viewer.className = "forensic-viewer-column";
    const sidebar = document.createElement("aside"); sidebar.className = "forensic-tool-sidebar"; sidebar.setAttribute("aria-label", "Forensic analysis tools");
    const signals = sourceContent.querySelector(".signals-card");
    viewer.append(sourceContent.querySelector(".image-card"), byId("analysisFootnote"));
    sidebar.append(byId("analysisToolSection"), byId("elaCard"), byId("evidenceTools"), signals);
    workspace.append(viewer, sidebar); panel.append(workspace);
    const cards = Array.from(byId("analysisToolGrid").querySelectorAll(".analysis-tool-card"));
    cards.forEach((card, index) => wrapAccordion(card, "", index === 0));
    byId("evidenceTools").querySelectorAll(".inspection-card").forEach((card, index) => wrapAccordion(card, "", index === 0));
    wrapAccordion(byId("elaCard"), "", false);
    wrapAccordion(signals, "", false);
    byId("analysisFootnote").classList.add("forensic-footnote");
  }

  function buildAppPages() {
    const main = document.querySelector(".app-main");
    const workspaceIntro = byId("workspaceHome");
    const intake = byId("ingest-title").closest("section");
    const legacyHero = intake.previousElementSibling;
    const makePage = (name) => { const section = document.createElement("section"); section.id = "appPage-" + name; section.className = "app-page"; section.dataset.page = name; section.hidden = true; return section; };
    const makeHeading = (eyebrow, title, description) => {
      const header = document.createElement("header"); header.className = "page-heading";
      const copy = document.createElement("div"); const label = document.createElement("span"); label.className = "eyebrow"; label.textContent = eyebrow;
      const heading = document.createElement("h1"); heading.textContent = title; const note = document.createElement("p"); note.textContent = description;
      copy.append(label, heading, note); header.append(copy); return header;
    };
    const workspace = makePage("workspace"), evidence = makePage("evidence"), analysis = makePage("analysis"), metadata = makePage("metadata"), comparison = makePage("comparison"), history = makePage("history"), reports = makePage("reports");
    const metadataTools = byId("evidenceTools");
    const workspaceReady = document.createElement("article"); workspaceReady.id = "workspaceReady"; workspaceReady.className = "workspace-ready"; workspaceReady.hidden = true;
    const readyOrb = document.createElement("span"); readyOrb.className = "ready-orb";
    const readyCopy = document.createElement("div"); const readyLabel = document.createElement("span"); readyLabel.className = "eyebrow"; readyLabel.textContent = "EVIDENCE READY / LOCAL SESSION";
    const readyTitle = document.createElement("h2"); readyTitle.textContent = "Your image is in the workspace.";
    const readyName = document.createElement("p"); readyName.id = "workspaceFileName"; readyName.textContent = "";
    const readyButton = document.createElement("button"); readyButton.id = "workspaceAnalyzeButton"; readyButton.className = "button button-primary"; readyButton.type = "button"; readyButton.textContent = "OPEN IMAGE ANALYSIS  ↗";
    readyCopy.append(readyLabel, readyTitle, readyName, readyButton); workspaceReady.append(readyOrb, readyCopy);
    workspace.append(workspaceIntro, legacyHero, intake, byId("emptyState"), workspaceReady, document.querySelector(".method-note"));
    const evidenceActions = document.createElement("div"); evidenceActions.className = "page-actions";
    const addEvidence = document.createElement("button"); addEvidence.id = "addEvidenceButton"; addEvidence.className = "button button-secondary"; addEvidence.type = "button"; addEvidence.textContent = "ADD EVIDENCE  +"; evidenceActions.append(addEvidence);
    evidence.append(makeHeading("CASE FILE / 01", "Evidence", "Review the files in this private browser session. Select an item to analyze it or remove it from the queue."), evidenceActions, document.querySelector(".evidence-rail"));
    const analysisEmpty = document.createElement("article"); analysisEmpty.id = "analysisEmpty"; analysisEmpty.className = "page-empty-state";
    const analysisEmptyIcon = document.createElement("span"); analysisEmptyIcon.className = "empty-state-icon"; analysisEmptyIcon.textContent = "◎";
    const analysisEmptyTitle = document.createElement("h2"); analysisEmptyTitle.textContent = "Select evidence to begin.";
    const analysisEmptyText = document.createElement("p"); analysisEmptyText.textContent = "Choose a file already in your queue, or add an image to this browser session.";
    const analysisChoose = document.createElement("button"); analysisChoose.id = "analysisChooseButton"; analysisChoose.className = "button button-secondary"; analysisChoose.type = "button"; analysisChoose.textContent = "CHOOSE AN IMAGE  ↗";
    analysisEmpty.append(analysisEmptyIcon, analysisEmptyTitle, analysisEmptyText, analysisChoose);
    analysis.append(makeHeading("IMAGE / INSPECTION", "Image analysis", "Inspect image pixels and run focused forensic tools against the selected evidence."), analysisEmpty, byId("analysisPanel"));
    const metadataEmpty = document.createElement("article"); metadataEmpty.id = "metadataEmpty"; metadataEmpty.className = "page-empty-state";
    const metadataEmptyIcon = document.createElement("span"); metadataEmptyIcon.className = "empty-state-icon"; metadataEmptyIcon.textContent = "⌕";
    const metadataEmptyTitle = document.createElement("h2"); metadataEmptyTitle.textContent = "Metadata inspection is ready.";
    const metadataEmptyText = document.createElement("p"); metadataEmptyText.textContent = "Select an image first. Metadata and credential libraries load only after you choose an inspection action.";
    const metadataChoose = document.createElement("button"); metadataChoose.id = "metadataChooseButton"; metadataChoose.className = "button button-secondary"; metadataChoose.type = "button"; metadataChoose.textContent = "CHOOSE AN IMAGE  ↗";
    metadataEmpty.append(metadataEmptyIcon, metadataEmptyTitle, metadataEmptyText, metadataChoose);
    metadata.append(makeHeading("FILE RECORD / CLAIMS", "Metadata & provenance", "Read embedded EXIF, IPTC, XMP, GPS, thumbnails, C2PA credentials, and supported AI-origin markers."), metadataEmpty, metadataTools);
    const comparisonEmpty = document.createElement("article"); comparisonEmpty.id = "comparisonEmpty"; comparisonEmpty.className = "page-empty-state";
    const comparisonEmptyIcon = document.createElement("span"); comparisonEmptyIcon.className = "empty-state-icon"; comparisonEmptyIcon.textContent = "⧉";
    const comparisonEmptyTitle = document.createElement("h2"); comparisonEmptyTitle.textContent = "Add two analyzed images to compare.";
    const comparisonEmptyText = document.createElement("p"); comparisonEmptyText.textContent = "PIXINT compares perceptual hashes as a visual similarity lead. It does not establish identical content.";
    const comparisonOpenEvidence = document.createElement("button"); comparisonOpenEvidence.id = "comparisonEvidenceButton"; comparisonOpenEvidence.className = "button button-secondary"; comparisonOpenEvidence.type = "button"; comparisonOpenEvidence.textContent = "OPEN EVIDENCE  ↗";
    comparisonEmpty.append(comparisonEmptyIcon, comparisonEmptyTitle, comparisonEmptyText, comparisonOpenEvidence);
    const pairs = document.createElement("div"); pairs.id = "comparisonPairs"; pairs.className = "comparison-pairs";
    comparison.append(makeHeading("PAIRWISE SIGNAL / pHASH", "Comparison", "Compare perceptual hashes across analyzed evidence in this session. Similarity is a lead, not an identity claim."), comparisonEmpty, pairs);
    const reportPanel = byId("reportsPanel"); reportPanel.remove();
    history.append(makeHeading("SESSION / LOCAL ACTIVITY", "Analysis history", "A timeline of actions in this browser tab. It clears with the current session."), byId("historyPanel"));
    reports.append(makeHeading("SESSION / EXPORT", "Reports & export", "Create structured JSON records locally. Reports contain measurements and claims, not image bytes."), reportPanel);
    byId("evidenceQueue").remove();
    main.replaceChildren(workspace, evidence, analysis, metadata, comparison, history, reports);
    byId("workspaceAnalyzeButton").addEventListener("click", () => navigatePage("analysis"));
    byId("addEvidenceButton").addEventListener("click", () => input.click());
    byId("analysisChooseButton").addEventListener("click", () => input.click());
    byId("metadataChooseButton").addEventListener("click", () => input.click());
    byId("comparisonEvidenceButton").addEventListener("click", () => navigatePage("evidence"));
  }

  function navigatePage(name, options = {}) {
    const allowed = ["workspace", "evidence", "analysis", "metadata", "comparison", "history", "reports"];
    if (!allowed.includes(name)) name = "workspace";
    state.page = name;
    document.querySelectorAll(".app-page").forEach((page) => { page.hidden = page.dataset.page !== name; });
    document.querySelectorAll(".app-nav-link").forEach((link) => {
      const current = link.dataset.page === name; link.classList.toggle("is-current", current);
      if (current) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    });
    const hash = "#" + name;
    if (options.replace) window.history.replaceState(null, "", hash);
    else if (options.push !== false && window.location.hash !== hash) window.history.pushState(null, "", hash);
    window.scrollTo(0, 0);
    if (byId("appNavigation").classList.contains("is-open")) {
      byId("appNavigation").classList.remove("is-open"); byId("navScrim").classList.remove("is-visible");
      byId("navToggle").setAttribute("aria-expanded", "false"); byId("navToggle").setAttribute("aria-label", "Open navigation");
    }
    if (name === "comparison") renderComparisonPage();
  }

  function drawMagnifier(entry, clientX, clientY) {
    if (!entry?.analysis) return;
    const image = byId("previewImage"), bounds = image.getBoundingClientRect(), source = magnifierSource(entry), canvas = byId("magnifierCanvas"), ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!image.naturalWidth || !image.naturalHeight) { image.onload = () => drawMagnifier(entry); return; }
    const scale = Math.min(bounds.width / image.naturalWidth, bounds.height / image.naturalHeight), shownWidth = image.naturalWidth * scale, shownHeight = image.naturalHeight * scale, left = bounds.left + (bounds.width-shownWidth)/2, top = bounds.top + (bounds.height-shownHeight)/2;
    const nx = Math.max(0, Math.min(1, ((clientX ?? left+shownWidth/2)-left)/shownWidth)), ny = Math.max(0, Math.min(1, ((clientY ?? top+shownHeight/2)-top)/shownHeight));
    const zoom = Number(byId("magnification").value), cropWidth = source.width/zoom, cropHeight = source.height/zoom;
    const sx = Math.max(0, Math.min(source.width-cropWidth, nx*source.width-cropWidth/2)), sy = Math.max(0, Math.min(source.height-cropHeight, ny*source.height-cropHeight/2));
    ctx.clearRect(0,0,canvas.width,canvas.height); ctx.drawImage(source,sx,sy,cropWidth,cropHeight,0,0,canvas.width,canvas.height);
    const mode = byId("magnifierEnhancement").value;
    if (mode !== "none") {
      const pixels = ctx.getImageData(0,0,canvas.width,canvas.height), data=pixels.data;
      if (mode === "contrast") {
        const lo=[255,255,255],hi=[0,0,0]; for(let i=0;i<data.length;i+=4)for(let c=0;c<3;c++){lo[c]=Math.min(lo[c],data[i+c]);hi[c]=Math.max(hi[c],data[i+c]);}
        for(let i=0;i<data.length;i+=4)for(let c=0;c<3;c++)data[i+c]=hi[c]===lo[c]?data[i+c]:Math.round((data[i+c]-lo[c])*255/(hi[c]-lo[c]));
      } else {
        const hist=new Uint32Array(256), count=canvas.width*canvas.height; for(let i=0;i<data.length;i+=4)hist[Math.round(.2126*data[i]+.7152*data[i+1]+.0722*data[i+2])]++;
        let total=0;const map=new Uint8Array(256);for(let i=0;i<256;i++){total+=hist[i];map[i]=Math.round(total/count*255);}for(let i=0;i<data.length;i+=4){const y=map[Math.round(.2126*data[i]+.7152*data[i+1]+.0722*data[i+2])];data[i]=data[i+1]=data[i+2]=y;}
      }
      ctx.putImageData(pixels,0,0);
    }
    byId("magnificationValue").textContent = zoom + "×";
    if (state.viewerLayer === "magnifier") syncViewerLayer(entry, "magnifier", ctx.getImageData(0, 0, canvas.width, canvas.height));
  }

  const VIEWER_LAYER_LABELS = { source: "SOURCE IMAGE", ela: "JPEG RESIDUAL", clone: "CLONE DETECTION", noise: "NOISE RESIDUAL", pca: "PCA PROJECTION", sobel: "SOBEL EDGE MAP", levels: "LEVEL SWEEP", magnifier: "MAGNIFIER CROP" };
  function viewerLayerData(entry, layer) {
    if (!entry) return null;
    if (layer === "ela") return entry.ela?.imageData || null;
    if (layer === "levels") return entry.toolResults.levelSweep?.visual || null;
    if (["clone", "noise", "pca", "sobel"].includes(layer)) return entry.toolResults[layer]?.visual || null;
    if (layer === "magnifier") {
      const canvas = byId("magnifierCanvas");
      return canvas.width && canvas.height ? canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height) : null;
    }
    return null;
  }
  function magnifierSource(entry) {
    const layer = state.viewerLayer === "magnifier" ? state.magnifierBaseLayer : state.viewerLayer;
    if (!layer || layer === "source" || layer === "magnifier") return entry.analysis.sampleCanvas;
    const imageData = viewerLayerData(entry, layer);
    if (!imageData) return entry.analysis.sampleCanvas;
    entry.magnifierLayerCache ||= {};
    let cached = entry.magnifierLayerCache[layer];
    if (!cached || cached.imageData !== imageData) {
      const canvas = document.createElement("canvas"); canvas.width = imageData.width; canvas.height = imageData.height;
      canvas.getContext("2d", { willReadFrequently: true }).putImageData(imageData, 0, 0);
      cached = entry.magnifierLayerCache[layer] = { imageData, canvas };
    }
    return cached.canvas;
  }
  function syncViewerLayerOptions(entry) {
    const select = byId("viewerLayer");
    if (!select) return;
    const available = { source: true, ela: Boolean(entry?.ela), clone: Boolean(entry?.toolResults.clone), noise: Boolean(entry?.toolResults.noise), pca: Boolean(entry?.toolResults.pca), sobel: Boolean(entry?.toolResults.sobel), levels: Boolean(entry?.toolResults.levelSweep), magnifier: Boolean(entry?.analysis) };
    Array.from(select.options).forEach((option) => { option.disabled = !available[option.value]; });
  }
  function syncViewerLayer(entry, layer, imageData = viewerLayerData(entry, layer)) {
    const image = byId("previewImage"), canvas = byId("viewerAnalysisCanvas"), ctx = canvas.getContext("2d");
    if (!entry || layer === "source" || !imageData) {
      state.viewerLayer = "source";
      image.style.opacity = "1";
      canvas.hidden = true;
      byId("viewerLayerState").textContent = VIEWER_LAYER_LABELS.source;
      byId("viewerLayer").value = "source";
      return;
    }
    state.viewerLayer = layer;
    canvas.width = imageData.width; canvas.height = imageData.height;
    ctx.putImageData(imageData, 0, 0);
    canvas.hidden = false;
    image.style.opacity = "0";
    byId("viewerLayerState").textContent = VIEWER_LAYER_LABELS[layer] || "ANALYSIS VIEW";
    byId("viewerLayer").value = layer;
    setViewer(state.viewerScale, state.viewerX, state.viewerY);
  }
  function showViewerLayer(entry, layer, clientX, clientY) {
    if (!entry || layer === "source") { syncViewerLayer(entry, "source"); if (entry?.analysis) drawMagnifier(entry); return; }
    syncViewerLayerOptions(entry);
    if (layer === "magnifier") {
      if (state.viewerLayer !== "magnifier") state.magnifierBaseLayer = state.viewerLayer;
      state.viewerLayer = "magnifier";
      drawMagnifier(entry, clientX, clientY);
      return;
    }
    const imageData = viewerLayerData(entry, layer);
    if (!imageData) { syncViewerLayer(entry, "source"); return; }
    syncViewerLayer(entry, layer, imageData);
    drawMagnifier(entry);
  }

  function setViewer(scale, x = state.viewerX, y = state.viewerY) {
    state.viewerScale = Math.max(1, Math.min(4, scale)); state.viewerX = x; state.viewerY = y;
    const image = byId("previewImage");
    image.style.transform = "translate(" + x + "px, " + y + "px) scale(" + state.viewerScale + ")";
    byId("viewerAnalysisCanvas").style.transform = "translate(-50%, -50%) translate(" + x + "px, " + y + "px) scale(" + state.viewerScale + ")";
    byId("viewerZoom").value = String(Math.round(state.viewerScale * 100));
    byId("viewerZoomValue").textContent = Math.round(state.viewerScale * 100) + "%";
    byId("panHint").classList.toggle("is-visible", state.viewerScale > 1.02);
  }

  function showPanel(entry) {
    byId("emptyState").hidden = Boolean(entry);
    byId("analysisPanel").hidden = !entry;
    byId("workspaceReady").hidden = !entry;
    byId("workspaceFileName").textContent = entry ? entry.file.name + (entry.analysis ? " · " + entry.analysis.width.toLocaleString() + " × " + entry.analysis.height.toLocaleString() + " px" : " · " + entry.stage) : "";
    byId("analysisEmpty").hidden = Boolean(entry);
    byId("metadataEmpty").hidden = Boolean(entry?.analysis);
    byId("elaCard").hidden = !entry || !entry.analysis;
    byId("analysisPhaseCard").hidden = !entry || Boolean(entry.analysis) || entry.status === "Error";
    if (!entry) { syncViewerLayerOptions(null); syncViewerLayer(null, "source"); renderComparisonPage(); return; }
    byId("fileTitle").textContent = entry.file.name;
    byId("previewImage").src = entry.url;
    byId("previewImage").alt = "Local preview of " + entry.file.name;
    syncViewerLayerOptions(entry);
    byId("analysisStage").textContent = entry.stage || "Browser-local analysis";
    if (!entry.analysis) {
      const stage = entry.stage || "Preparing image";
      const stageIndex = /fingerprint/i.test(stage) ? 2 : /sampling/i.test(stage) ? 1 : 0;
      byId("analysisPhaseTitle").textContent = stageIndex === 2 ? "Calculating file fingerprints" : stageIndex === 1 ? "Sampling image pixels" : "Validating and decoding image";
      byId("analysisPhaseText").textContent = stage + ". This step runs locally; PIXINT does not estimate remaining time.";
      Array.from(byId("analysisPhaseSteps").querySelectorAll("span")).forEach((step, index) => {
        step.classList.toggle("is-current", index === stageIndex); step.classList.toggle("is-complete", index < stageIndex);
      });
    }
    byId("viewerZoom").disabled = !entry.analysis;
    byId("zoomIn").disabled = !entry.analysis;
    byId("zoomOut").disabled = !entry.analysis;
    byId("fitImage").disabled = !entry.analysis;
    byId("metaName").textContent = entry.file.name;
    byId("metaType").textContent = fileKind(entry.file);
    byId("metaSize").textContent = bytes(entry.file.size);
    byId("metaModified").textContent = entry.file.lastModified ? new Date(entry.file.lastModified).toLocaleString() : "Not supplied";
    const stateNode = byId("analysisState");
    stateNode.classList.toggle("is-busy", entry.status === "Analyzing");
    stateNode.classList.toggle("is-error", entry.status === "Error");
    stateNode.textContent = entry.status === "Analyzing" ? "◌ ANALYZING" : entry.status === "Error" ? "! UNAVAILABLE" : entry.analysis ? "● COMPLETE" : "○ QUEUED";
    byId("analysisError").hidden = entry.status !== "Error";
    byId("analysisError").textContent = entry.error || "This image could not be analyzed by this browser.";
    byId("analysisContent").hidden = true;
    byId("forensicWorkspace").hidden = !entry.analysis;
    byId("exportButton").disabled = !entry.analysis || !entry.hash;
    byId("evidenceTools").hidden = !entry.analysis;
    renderComparisonPage();
    renderToolAvailability(entry);
    byId("jpegTool").hidden = !entry.analysis || fileKind(entry.file) !== "JPEG";
    renderMetadata(entry);
    renderC2pa(entry);
    renderAiSignals(entry);
    if (!entry.analysis) return;
    const a = entry.analysis;
    byId("metaDimensions").textContent = a.width.toLocaleString() + " × " + a.height.toLocaleString() + " px";
    byId("metaHash").textContent = entry.hash || "Calculating locally…";
    byId("hashState").textContent = entry.hash ? "CALCULATED" : "CALCULATING";
    byId("metaMd5").textContent = entry.md5 || "Calculating locally…";
    byId("metaPhash").textContent = entry.phash || "Calculating locally…";
    renderPhashComparison(entry);
    byId("metricLuminance").textContent = fmt(a.meanLuminance, 1);
    byId("metricDeviation").textContent = fmt(a.deviation, 1);
    byId("metricEntropy").textContent = fmt(a.entropy, 2);
    byId("metricEdges").textContent = fmt(a.edgeRate * 100, 1) + "%";
    byId("metricClipping").textContent = fmt(a.clippingRate * 100, 2) + "%";
    byId("clipLow").style.width = Math.min(a.lowClip * 100, 100) + "%";
    byId("clipHigh").style.width = Math.min(a.highClip * 100, 100) + "%";
    byId("sampleNote").textContent = "SAMPLE " + a.sampleWidth + " × " + a.sampleHeight;
    paintHistogram(a.histogram);
    renderSummary(a);
    renderJpeg(entry);
    drawLevels(entry);
    renderStoredTools(entry);
    drawMagnifier(entry);
    byId("elaCard").hidden = false;
    showEla(entry);
    showViewerLayer(entry, state.viewerLayer);
  }

  function renderSummary(a) {
    const messages = [];
    messages.push("The browser sampled " + a.sampleWidth.toLocaleString() + " × " + a.sampleHeight.toLocaleString() + " pixels for these descriptive measurements.");
    if (a.clippingRate > 0.04) messages.push("A noticeable share of sampled tones sit near black or white; scene lighting and editing can both cause this.");
    else messages.push("Extreme-tone clipping is limited in the sampled pixels.");
    if (a.edgeRate > 0.18) messages.push("The sampled image contains frequent local luminance changes. Texture, text, noise, and sharp edges can all raise this signal.");
    else messages.push("Local luminance changes are comparatively sparse in this sample.");
    byId("signalSummary").textContent = messages.join(" ");
  }

  function paintHistogram(histogram) {
    const canvas = byId("histogram");
    const rect = canvas.getBoundingClientRect();
    const scale = Math.max(1, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round((rect.width || 640) * scale));
    canvas.height = Math.round(145 * scale);
    const ctx = canvas.getContext("2d");
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(130,150,140,.13)"; ctx.lineWidth = 1 * scale;
    for (let i = 1; i < 4; i++) { const y = Math.round((h - 8 * scale) * i / 4); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    const colors = ["rgba(226,134,122,.72)", "rgba(166,239,207,.68)", "rgba(119,174,221,.68)"];
    const max = Math.max(1, ...histogram.map((series) => Math.max(...series)));
    histogram.forEach((series, c) => {
      ctx.beginPath(); ctx.strokeStyle = colors[c]; ctx.lineWidth = 1.4 * scale;
      series.forEach((count, i) => {
        const x = i / (series.length - 1) * w;
        const y = h - 5 * scale - count / max * (h - 12 * scale);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }); ctx.stroke();
    });
  }

  function calculatePixels(imageData, width, height, originalWidth, originalHeight) {
    const d = imageData.data;
    const hist = [new Uint32Array(64), new Uint32Array(64), new Uint32Array(64)];
    const lum = new Uint32Array(256);
    let sum = 0, square = 0, low = 0, high = 0, edge = 0, pairs = 0;
    const rowLength = width * 4;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * rowLength + x * 4;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const l = Math.max(0, Math.min(255, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)));
        hist[0][Math.min(63, r >> 2)]++; hist[1][Math.min(63, g >> 2)]++; hist[2][Math.min(63, b >> 2)]++;
        lum[l]++; sum += l; square += l * l;
        if (l <= 4) low++; if (l >= 251) high++;
        if (x + 1 < width) { const j = i + 4; const next = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2]; if (Math.abs(l - next) >= 24) edge++; pairs++; }
        if (y + 1 < height) { const j = i + rowLength; const next = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2]; if (Math.abs(l - next) >= 24) edge++; pairs++; }
      }
    }
    const count = width * height, mean = sum / count;
    let entropy = 0;
    for (const frequency of lum) if (frequency) { const p = frequency / count; entropy -= p * Math.log2(p); }
    return { width: originalWidth, height: originalHeight, sampleWidth: width, sampleHeight: height, meanLuminance: mean, deviation: Math.sqrt(Math.max(0, square / count - mean * mean)), entropy, lowClip: low / count, highClip: high / count, clippingRate: (low + high) / count, edgeRate: edge / Math.max(1, pairs), histogram: Array.from(hist, (series) => Array.from(series)), sampleData: imageData };
  }

  function md5(buffer) {
    const inputBytes = new Uint8Array(buffer), bitLength = inputBytes.length * 8;
    const length = Math.ceil((inputBytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(length); padded.set(inputBytes); padded[inputBytes.length] = 0x80;
    const view = new DataView(padded.buffer); view.setUint32(length - 8, bitLength >>> 0, true); view.setUint32(length - 4, Math.floor(bitLength / 0x100000000), true);
    const shifts = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    const constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let offset = 0; offset < length; offset += 64) {
      let a = a0, b = b0, c = c0, d = d0;
      for (let i = 0; i < 64; i++) {
        let f, g;
        if (i < 16) { f = (b & c) | (~b & d); g = i; }
        else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        const word = view.getUint32(offset + g * 4, true);
        const sum = (a + f + constants[i] + word) >>> 0;
        const rotated = ((sum << shifts[i]) | (sum >>> (32 - shifts[i]))) >>> 0;
        a = d; d = c; c = b; b = (b + rotated) >>> 0;
      }
      a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
    }
    return [a0,b0,c0,d0].map((word) => [0,8,16,24].map((shift) => ((word >>> shift) & 255).toString(16).padStart(2,"0")).join("")).join("");
  }

  function perceptualHash(sourceCanvas) {
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 32;
    const ctx = canvas.getContext("2d", { willReadFrequently: true }); ctx.drawImage(sourceCanvas, 0, 0, 32, 32);
    const pixels = ctx.getImageData(0, 0, 32, 32).data, gray = new Float64Array(1024);
    for (let i = 0; i < gray.length; i++) gray[i] = .2126 * pixels[i*4] + .7152 * pixels[i*4+1] + .0722 * pixels[i*4+2];
    const values = [];
    for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) {
      let sum = 0;
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) sum += gray[y*32+x] * Math.cos((2*x+1)*u*Math.PI/64) * Math.cos((2*y+1)*v*Math.PI/64);
      values.push(sum);
    }
    const sorted = values.slice(1).sort((a,b) => a-b), median = sorted[Math.floor(sorted.length/2)];
    let output = "";
    for (let i = 0; i < 64; i += 4) {
      let nibble = 0; for (let j = 0; j < 4; j++) if (values[i+j] > median) nibble |= 1 << (3-j);
      output += nibble.toString(16);
    }
    return output;
  }

  function renderPhashComparison(entry) {
    const other = state.entries.filter((item) => item.id !== entry.id && item.phash);
    if (!entry.phash) { byId("phashComparison").textContent = "Perceptual hash is being calculated locally."; return; }
    if (!other.length) { byId("phashComparison").textContent = "Add another image to compare visual hash distance in this session."; return; }
    let best = null;
    for (const candidate of other) {
      let bits = 0; for (let i = 0; i < entry.phash.length; i++) { let n = parseInt(entry.phash[i],16) ^ parseInt(candidate.phash[i],16); while (n) { bits++; n &= n-1; } }
      if (!best || bits < best.bits) best = { candidate, bits };
    }
    byId("phashComparison").textContent = "Nearest queued image: " + best.candidate.file.name + " · Hamming distance " + best.bits + "/64. Similarity is a visual lead, not identity.";
  }

  function renderComparisonPage() {
    const list = byId("comparisonPairs");
    if (!list) return;
    const ready = state.entries.filter((entry) => entry.analysis && entry.phash);
    list.replaceChildren();
    byId("comparisonEmpty").hidden = ready.length >= 2;
    if (ready.length < 2) return;
    let pairNumber = 0;
    for (let i = 0; i < ready.length; i++) for (let j = i + 1; j < ready.length; j++) {
      const first = ready[i], second = ready[j]; let distance = 0;
      for (let k = 0; k < first.phash.length; k++) { let bits = parseInt(first.phash[k], 16) ^ parseInt(second.phash[k], 16); while (bits) { distance++; bits &= bits - 1; } }
      pairNumber++;
      const card = document.createElement("article"); card.className = "comparison-pair";
      const top = document.createElement("div"); top.className = "comparison-pair-top";
      const index = document.createElement("span"); index.textContent = "PAIR / " + String(pairNumber).padStart(2, "0");
      const score = document.createElement("strong"); score.textContent = distance + " / 64 BIT DIFFERENCE"; top.append(index, score);
      const sources = document.createElement("div"); sources.className = "comparison-sources";
      for (const [entry, side] of [[first, "A"], [second, "B"]]) {
        const source = document.createElement("div"); source.className = "comparison-source";
        const image = document.createElement("img"); image.src = entry.url; image.alt = ""; image.loading = "lazy";
        const info = document.createElement("div"); info.className = "comparison-source-info";
        const label = document.createElement("span"); label.textContent = "IMAGE " + side;
        const name = document.createElement("strong"); name.textContent = entry.file.name;
        const hash = document.createElement("code"); hash.textContent = entry.phash;
        info.append(label, name, hash); source.append(image, info); sources.append(source);
      }
      const footer = document.createElement("div"); footer.className = "comparison-pair-foot";
      const note = document.createElement("p"); note.textContent = "Perceptual hash distance is a visual-similarity lead. It does not prove identical image contents.";
      const open = document.createElement("button"); open.className = "small-action"; open.type = "button"; open.textContent = "INSPECT IMAGE A ↗";
      open.addEventListener("click", () => { navigatePage("analysis"); void selectEntry(first.id); });
      footer.append(note, open); card.append(top, sources, footer); list.append(card);
    }
  }

  function inspectJpeg(bytesData) {
    const names = { 0xe0:"JFIF",0xe1:"EXIF / XMP",0xe2:"ICC profile",0xed:"Photoshop / IPTC",0xfe:"Comment",0xdb:"Quantization table",0xc0:"Baseline frame",0xc1:"Extended sequential frame",0xc2:"Progressive frame",0xc4:"Huffman table",0xdd:"Restart interval",0xda:"Scan" };
    const markers = [], quantization = []; let width = 0, height = 0, progressive = false, scans = 0, pos = 2;
    if (bytesData[0] !== 0xff || bytesData[1] !== 0xd8) return { error:"Missing JPEG start marker", markers:[] };
    while (pos < bytesData.length) {
      if (bytesData[pos] !== 0xff) { pos++; continue; }
      const start = pos; while (bytesData[pos] === 0xff) pos++;
      const marker = bytesData[pos++]; if (marker === 0x00) continue;
      if (marker === 0xd9) { markers.push({ marker:"FFD9", name:"End of image", offset:start, bytes:2 }); break; }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { markers.push({ marker:"FF"+marker.toString(16).toUpperCase().padStart(2,"0"), name:names[marker]||"Standalone marker", offset:start, bytes:2 }); continue; }
      if (pos + 2 > bytesData.length) break;
      const segmentLength = (bytesData[pos] << 8) | bytesData[pos+1];
      if (segmentLength < 2 || pos + segmentLength > bytesData.length) break;
      const payload = pos + 2, payloadLength = segmentLength - 2;
      let name = names[marker] || "Marker";
      if (marker === 0xda) { scans++; name = "Scan " + scans; }
      if (marker === 0xc2) progressive = true;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && payloadLength >= 6) { height = (bytesData[payload+1]<<8)|bytesData[payload+2]; width=(bytesData[payload+3]<<8)|bytesData[payload+4]; }
      if (marker === 0xdb) { let p=payload; while (p < payload+payloadLength) { const precision=bytesData[p]>>4, id=bytesData[p]&15; quantization.push("T"+id+"/"+(precision?16:8)+"-bit"); p += 1 + (precision ? 128 : 64); } }
      markers.push({ marker:"FF"+marker.toString(16).toUpperCase().padStart(2,"0"), name, offset:start, bytes:segmentLength+2 });
      pos += segmentLength;
      if (marker === 0xda) {
        while (pos < bytesData.length - 1) { if (bytesData[pos] === 0xff && bytesData[pos+1] !== 0x00 && !(bytesData[pos+1]>=0xd0&&bytesData[pos+1]<=0xd7)) break; pos++; }
      }
    }
    return { width, height, progressive, scans, quantization, markers };
  }

  function renderJpeg(entry) {
    const card = byId("jpegTool"), available = fileKind(entry.file) === "JPEG";
    card.hidden = !available;
    if (!available) return;
    if (!entry.jpeg) { byId("jpegState").textContent = "READING"; return; }
    const info = entry.jpeg;
    byId("jpegState").textContent = info.error ? "READ ERROR" : (info.progressive ? "PROGRESSIVE" : "BASELINE / OTHER");
    byId("jpegSummary").textContent = info.error || (info.width.toLocaleString()+" × "+info.height.toLocaleString()+" px · "+info.scans+" scan(s) · "+(info.quantization.length?"quantization tables "+info.quantization.join(", "):"no quantization table parsed")+". Markers describe encoding structure, not an exact edit history.");
    byId("jpegMarkers").textContent = info.markers.map((m)=>m.marker+"  "+m.name+"  offset "+m.offset+"  segment "+m.bytes+" B").join("\n");
  }

  function renderToolAvailability(entry) {
    const ready = entry.status === "Ready" && entry.analysis;
    ["runCloneButton","runNoiseButton","runPcaButton","runSobelButton","runAiDetectorButton"].forEach((id)=>{ byId(id).disabled = !ready; });
  }

  function renderStoredTools(entry) {
    const pairs=[["clone","cloneCanvas","cloneState","cloneSummary","SCANNED"],["noise","noiseCanvas","noiseState","noiseSummary","CALCULATED"],["pca","pcaCanvas","pcaState","pcaSummary","CALCULATED"],["sobel","sobelCanvas","sobelState","sobelSummary","CALCULATED"]];
    for(const [key,canvasId,stateId,summaryId,label] of pairs){const item=entry.toolResults[key];if(item?.visual){const canvas=byId(canvasId);canvas.width=item.visual.width;canvas.height=item.visual.height;canvas.getContext("2d").putImageData(item.visual,0,0);byId(stateId).textContent=label;byId(summaryId).textContent=item.summary;}}
    if(entry.toolResults.aiDetector){byId("aiDetectorState").textContent="MODEL RAN";byId("aiDetectorResult").textContent=entry.toolResults.aiDetectorSummary||"Model result is available in the exported report.";}
    else if(entry.toolResults.aiDetectorError){byId("aiDetectorState").textContent="UNAVAILABLE";byId("aiDetectorResult").textContent=entry.toolResults.aiDetectorError;}
  }

  async function analyze(entry) {
    if (entry.status === "Analyzing" || entry.analysis) return;
    entry.status = "Analyzing"; entry.stage = "Validating file and decoding image"; entry.error = ""; renderQueue(); showPanel(entry);
    setStatus("Analyzing " + entry.file.name + " locally…");
    try {
      if (entry.file.size > MAX_BYTES) throw new Error("This file exceeds the 25 MB per-file limit.");
      await validateSignature(entry.file);
      entry.stage = "Signature confirmed · decoding image"; renderQueue(); showPanel(entry);
      const bitmap = await createImageBitmap(entry.file);
      const imageWidth = bitmap.width, imageHeight = bitmap.height;
      if (imageWidth * imageHeight > MAX_PIXELS) { bitmap.close(); throw new Error("This image exceeds the 24 megapixel limit."); }
      entry.dimensions = { width: imageWidth, height: imageHeight }; entry.stage = "Sampling " + imageWidth.toLocaleString() + " × " + imageHeight.toLocaleString() + " pixels"; renderQueue(); showPanel(entry);
      const ratio = Math.min(1, SAMPLE_EDGE / Math.max(imageWidth, imageHeight));
      const width = Math.max(1, Math.round(imageWidth * ratio));
      const height = Math.max(1, Math.round(imageHeight * ratio));
      const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) { bitmap.close(); throw new Error("This browser could not create a local pixel-analysis canvas."); }
      ctx.drawImage(bitmap, 0, 0, width, height); bitmap.close();
      const data = ctx.getImageData(0, 0, width, height);
      entry.analysis = calculatePixels(data, width, height, imageWidth, imageHeight);
      entry.analysis.sampleCanvas = canvas;
      entry.stage = "Fingerprinting source bytes"; renderQueue(); showPanel(entry);
      const buffer = await entry.file.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      entry.hash = hex(digest);
      entry.md5 = md5(buffer);
      entry.phash = perceptualHash(entry.analysis.sampleCanvas);
      if (fileKind(entry.file) === "JPEG") entry.jpeg = inspectJpeg(new Uint8Array(buffer));
      entry.status = "Ready"; entry.stage = "Image ready for inspection";
      setStatus("Live pixel measurements and fingerprints complete. File data stayed in this browser.");
      renderQueue();
      showPanel(entry);
      logActivity("Image analyzed", entry.file.name + " · " + imageWidth.toLocaleString() + " × " + imageHeight.toLocaleString() + " px");
    } catch (error) {
      entry.status = "Error"; entry.stage = "Could not analyze image"; entry.error = error instanceof Error ? error.message : "The browser could not analyze this file.";
      setStatus(entry.error, true); renderQueue(); showPanel(entry);
    }
  }

  async function selectEntry(id) {
    const changed = state.activeId !== id;
    state.activeId = id;
    if (changed) { state.viewerLayer = "source"; setViewer(1, 0, 0); }
    const entry = activeEntry();
    renderQueue(); showPanel(entry);
    if (entry && entry.status === "Queued") await analyze(entry);
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let added = 0, rejected = 0;
    for (const file of files) {
      if (!(file.type.startsWith("image/") || /\.(jpe?g|png|webp|gif|tiff?)$/i.test(file.name)) || !["JPEG", "PNG", "WEBP", "GIF", "TIFF"].includes(fileKind(file))) { rejected++; continue; }
      const entry = { id: state.nextId++, file, url: URL.createObjectURL(file), status: "Queued", stage: "Queued for local analysis", analysis: null, hash: "", md5: "", phash: "", jpeg: null, ela: null, metadata: null, metadataLoading: false, thumbnailUrl: "", c2pa: null, c2paLoading: false, error: "", toolResults: {} };
      state.entries.push(entry); added++;
    }
    if (!added) { setStatus("No supported image files were selected. Choose JPEG, PNG, WEBP, TIFF, or GIF.", true); return; }
    setStatus(added + " image" + (added === 1 ? "" : "s") + " added locally" + (rejected ? "; " + rejected + " unsupported file" + (rejected === 1 ? " was" : "s were") + " skipped." : "."));
    renderQueue();
    logActivity("Evidence added", added + " image" + (added === 1 ? "" : "s") + " added" + (rejected ? " · " + rejected + " unsupported skipped" : ""));
    if (!state.activeId) selectEntry(state.entries[0].id);
  }

  function showEla(entry) {
    const card = byId("elaCard");
    card.hidden = !entry || !entry.analysis;
    if (!entry || !entry.analysis) return;
    const jpeg = fileKind(entry.file) === "JPEG";
    byId("runElaButton").disabled = !jpeg || entry.status !== "Ready";
    byId("qualityRange").disabled = !jpeg;
    byId("elaStatus").textContent = jpeg ? "Optional experiment. The pixel differences depend on source, quality, resampling, and browser encoder." : "JPEG recompression comparison is available only for JPEG input.";
    byId("elaPlaceholder").hidden = Boolean(entry.ela);
    if (entry.ela) {
      byId("elaScore").textContent = fmt(entry.ela.mean, 2);
      byId("elaStatus").textContent = "Mean absolute residual at quality " + entry.ela.quality + ". This value is descriptive and is not a manipulation score.";
      renderElaRegions(entry.ela.regions);
      paintEla(entry.ela.imageData);
    } else {
      byId("elaScore").textContent = "—";
      byId("elaRegions").replaceChildren();
      const ctx = byId("elaCanvas").getContext("2d"); ctx.clearRect(0, 0, byId("elaCanvas").width, byId("elaCanvas").height);
    }
  }

  async function runEla() {
    const entry = activeEntry();
    if (!entry || !entry.analysis || fileKind(entry.file) !== "JPEG") return;
    const button = byId("runElaButton"); button.disabled = true; button.textContent = "COMPARING…";
    try {
      const sourceCanvas = entry.analysis.sampleCanvas;
      const quality = Number(byId("qualityRange").value);
      const compressed = await new Promise((resolve) => sourceCanvas.toBlob(resolve, "image/jpeg", quality / 100));
      if (!compressed) throw new Error("The browser JPEG encoder is unavailable.");
      const bitmap = await createImageBitmap(compressed);
      const canvas = document.createElement("canvas"); canvas.width = sourceCanvas.width; canvas.height = sourceCanvas.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true }); ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
      const recompressed = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const original = entry.analysis.sampleData.data, changed = recompressed.data;
      const heat = new ImageData(canvas.width, canvas.height);
      const regionSums = new Float64Array(9), regionCounts = new Uint32Array(9);
      let total = 0;
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4;
        const diff = (Math.abs(original[i] - changed[i]) + Math.abs(original[i + 1] - changed[i + 1]) + Math.abs(original[i + 2] - changed[i + 2])) / 3;
        const shown = Math.min(255, Math.round(diff * 4));
        heat.data[i] = shown; heat.data[i + 1] = Math.round(shown * .38); heat.data[i + 2] = Math.round(255 - shown * .72); heat.data[i + 3] = 255;
        total += diff;
        const col = Math.min(2, Math.floor(x / canvas.width * 3)); const row = Math.min(2, Math.floor(y / canvas.height * 3));
        const region = row * 3 + col; regionSums[region] += diff; regionCounts[region]++;
      }
      entry.ela = { quality, mean: total / (canvas.width * canvas.height), regions: Array.from(regionSums, (v, i) => regionCounts[i] ? v / regionCounts[i] : 0), imageData: heat };
      showEla(entry); byId("elaPlaceholder").hidden = true;
      showViewerLayer(entry, "ela");
      setStatus("JPEG recompression residual calculated locally. Interpret with image context.");
      logActivity("JPEG residual comparison", entry.file.name + " · quality " + quality);
    } catch (error) {
      byId("elaStatus").textContent = error instanceof Error ? error.message : "Could not run the JPEG comparison.";
      setStatus("The optional JPEG experiment could not run.", true);
    } finally {
      button.disabled = fileKind(entry.file) !== "JPEG"; button.textContent = "RUN COMPARISON ↗";
    }
  }

  function paintEla(imageData) {
    const canvas = byId("elaCanvas"); canvas.width = imageData.width; canvas.height = imageData.height;
    canvas.getContext("2d").putImageData(imageData, 0, 0);
  }
  function renderElaRegions(values) {
    const grid = byId("elaRegions"); grid.replaceChildren();
    for (const value of values) { const cell = document.createElement("span"); cell.textContent = fmt(value, 1); grid.append(cell); }
  }

  function metadataValue(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value).slice(0, 500);
    if (Array.isArray(value)) return value.slice(0, 24).map(metadataValue).join(", ").slice(0, 500);
    if (typeof value === "object") {
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) return "[embedded binary data]";
      try { return JSON.stringify(value).slice(0, 500); } catch { return "[metadata value]"; }
    }
    return String(value).slice(0, 500);
  }

  function flattenMetadata(node, group, fields, depth) {
    if (!node || depth > 7) return;
    if (Array.isArray(node)) {
      node.slice(0, 60).forEach((item, index) => flattenMetadata(item, group + " / " + (index + 1), fields, depth + 1));
      return;
    }
    if (typeof node !== "object" || node instanceof Blob || node instanceof ArrayBuffer || ArrayBuffer.isView(node)) return;
    if (Object.prototype.hasOwnProperty.call(node, "value") || Object.prototype.hasOwnProperty.call(node, "description")) {
      const parts = group.split(" / ");
      const key = parts.pop() || "TAG";
      const parent = parts.join(" / ") || "METADATA";
      const raw = metadataValue(node.value);
      const description = node.description && typeof node.description === "string" ? node.description : raw;
      fields.push({ group: parent, key, value: description && raw !== "—" && raw !== description ? description + " (raw: " + raw + ")" : description });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (/^(image|base64|data)$/i.test(key)) continue;
      flattenMetadata(value, group ? group + " / " + key : key, fields, depth + 1);
    }
  }

  function locateThumbnail(node, path, depth) {
    if (!node || depth > 8 || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) { const found = locateThumbnail(item, path, depth + 1); if (found) return found; }
      return null;
    }
    if (/thumbnail|preview/i.test(path) && (node.image || node.base64 || node.data)) return node;
    for (const [key, value] of Object.entries(node)) {
      if (/^(image|base64|data)$/i.test(key)) continue;
      const found = locateThumbnail(value, path ? path + " / " + key : key, depth + 1);
      if (found) return found;
    }
    return null;
  }

  function thumbnailBlob(tag) {
    if (!tag) return null;
    const mime = tag.mimeType || tag.type || "image/jpeg";
    const image = tag.image || tag.data;
    if (image instanceof Blob) return image;
    if (image instanceof ArrayBuffer || ArrayBuffer.isView(image)) return new Blob([image], { type: mime });
    if (Array.isArray(image)) return new Blob([new Uint8Array(image)], { type: mime });
    if (typeof tag.base64 === "string") {
      if (tag.base64.startsWith("data:")) return null;
      try {
        const raw = atob(tag.base64.replace(/\s/g, ""));
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return new Blob([bytes], { type: mime });
      } catch { return null; }
    }
    return null;
  }

  function renderMetadata(entry) {
    if (!entry) return;
    const stateNode = byId("metadataState");
    stateNode.classList.toggle("is-error", Boolean(entry.metadata && entry.metadata.status === "error"));
    if (entry.metadataLoading) stateNode.textContent = "READING";
    else if (!entry.metadata) stateNode.textContent = "WAITING";
    else if (entry.metadata.status === "error") stateNode.textContent = "READ ERROR";
    else stateNode.textContent = entry.metadata.fields.length ? entry.metadata.fields.length + " TAGS" : "NO TAGS FOUND";
    byId("metadataMessage").textContent = entry.metadataLoading ? "Reading embedded EXIF, IPTC, XMP, and related metadata in this browser…" : entry.metadata?.error || (entry.metadata ? (entry.metadata.fields.length ? "Metadata was read from the selected file. Values are displayed as supplied by the file." : "The parser found no supported metadata tags in this file.") : "Metadata inspection has not run yet.");
    const fields = byId("metadataFields"); fields.replaceChildren();
    if (entry.metadata && entry.metadata.status === "complete" && entry.metadata.fields.length) {
      const query = (byId("metadataSearch").value || "").trim().toLowerCase();
      const filtered = entry.metadata.fields.filter((item) => (item.group + " " + item.key + " " + item.value).toLowerCase().includes(query));
      const groups = new Map();
      for (const item of filtered.slice(0, 300)) {
        const name = item.group.split(" / ")[0] || "OTHER";
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(item);
      }
      for (const [name, items] of groups) {
        const section = document.createElement("details"); section.className = "metadata-group"; section.open = groups.size === 1 || !query && fields.childElementCount === 0;
        const summary = document.createElement("summary"); summary.textContent = name.toUpperCase() + " · " + items.length + " TAG" + (items.length === 1 ? "" : "S");
        const list = document.createElement("div"); list.className = "metadata-group-list";
        for (const item of items) {
          const row = document.createElement("div"); row.className = "metadata-field";
          const label = document.createElement("span"); label.textContent = (item.group.replace(name + " / ", "") + (item.group === name ? "" : " / ") + item.key).toUpperCase();
          const value = document.createElement("strong"); value.textContent = item.value;
          row.append(label, value); list.append(row);
        }
        section.append(summary, list); fields.append(section);
      }
      if (!filtered.length) { const none = document.createElement("p"); none.className = "metadata-no-match"; none.textContent = "No tags match this search."; fields.append(none); }
      fields.hidden = false;
    } else fields.hidden = true;
    byId("copyMetadataButton").disabled = !entry.metadata || entry.metadata.status !== "complete" || !entry.metadata.fields.length;
    const thumb = byId("thumbnailBlock");
    thumb.hidden = !entry.thumbnailUrl;
    if (entry.thumbnailUrl) { byId("thumbnailImage").src = entry.thumbnailUrl; compareThumbnail(entry); }
    const gps = entry.metadata?.gps;
    byId("geoBlock").hidden = !gps;
    if (gps) {
      byId("geoCoordinates").textContent = gps.latitude.toFixed(6) + ", " + gps.longitude.toFixed(6);
      byId("geoAltitude").textContent = gps.altitude === null ? "Altitude not recorded" : "Altitude tag: " + gps.altitude.toFixed(1) + " m";
      byId("geoMapLink").href = "https://www.openstreetmap.org/?mlat=" + encodeURIComponent(gps.latitude) + "&mlon=" + encodeURIComponent(gps.longitude) + "#map=15/" + encodeURIComponent(gps.latitude) + "/" + encodeURIComponent(gps.longitude);
    }
  }

  async function inspectMetadata(entry) {
    if (!entry || entry.metadataLoading || (entry.metadata && entry.metadata.status === "complete")) return;
    entry.metadataLoading = true; renderMetadata(entry); renderAiSignals(entry);
    try {
      if (!state.exifModule) {
        const module = await import("https://cdn.jsdelivr.net/npm/exifreader@4.59.0/+esm");
        state.exifModule = module.default || module;
      }
      const tags = await state.exifModule.load(entry.file, { expanded: true });
      const fields = [];
      for (const [group, value] of Object.entries(tags || {})) flattenMetadata(value, group, fields, 0);
      if (entry.thumbnailUrl) { URL.revokeObjectURL(entry.thumbnailUrl); entry.thumbnailUrl = ""; }
      const thumbTag = locateThumbnail(tags, "", 0);
      const blob = thumbnailBlob(thumbTag);
      if (blob && blob.size) entry.thumbnailUrl = URL.createObjectURL(blob);
      entry.metadata = { status: "complete", fields: fields.slice(0, 300), thumbnailFound: Boolean(blob && blob.size), gps: gpsFromTags(tags), error: "" };
    } catch (error) {
      entry.metadata = { status: "error", fields: [], thumbnailFound: false, gps: null, error: "Metadata parser could not read this file. " + (error instanceof Error ? error.message : "Check your connection and try again.") };
    } finally {
      entry.metadataLoading = false;
      if (activeEntry()?.id === entry.id) { renderMetadata(entry); renderAiSignals(entry); }
      logActivity("Metadata inspection", entry.file.name + " · " + (entry.metadata?.fields.length || 0) + " tags" + (entry.metadata?.gps ? " · GPS present" : ""));
    }
  }

  function walkValues(value, path, output, depth) {
    if (depth > 9 || value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      output.push({ path, value: String(value).slice(0, 350) }); return;
    }
    if (Array.isArray(value)) { value.slice(0, 80).forEach((item, index) => walkValues(item, path + "[" + index + "]", output, depth + 1)); return; }
    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (/^(image|base64|data)$/i.test(key)) continue;
        walkValues(child, path ? path + " / " + key : key, output, depth + 1);
      }
    }
  }

  function aiSignalItems(entry) {
    const found = [];
    const seen = new Set();
    const add = (title, detail) => {
      const key = title + "|" + detail;
      if (seen.has(key) || found.length >= 12) return;
      seen.add(key); found.push({ title, detail });
    };
    const patterns = [
      [/trainedAlgorithmicMedia/i, "Metadata identifies trained algorithmic media"],
      [/compositeSynthetic/i, "Metadata identifies composite synthetic media"],
      [/Adobe\s*Firefly|generative\s*(fill|expand)|Firefly/i, "Metadata names Adobe Firefly or a generative feature"],
      [/DALL.?E|GPT[- ]?Image|Midjourney|Stable\s*Diffusion|ComfyUI|AUTOMATIC1111|NovelAI|SynthID/i, "Metadata names a known AI image tool or marker"],
      [/AI[- ]generated|generated\s*with\s*AI|synthetic\s*media/i, "Metadata contains an AI-generation statement"]
    ];
    for (const item of entry.metadata?.fields || []) {
      const haystack = item.group + " / " + item.key + ": " + item.value;
      for (const [pattern, title] of patterns) if (pattern.test(haystack)) add(title, "Metadata text match: " + haystack.slice(0, 230));
    }
    if (entry.c2pa?.found) {
      const values = [];
      walkValues(entry.c2pa.store, "C2PA", values, 0);
      for (const item of values) {
        const haystack = item.path + ": " + item.value;
        if (/trainedAlgorithmicMedia/i.test(haystack)) add("C2PA source type: trained algorithmic media", haystack.slice(0, 230));
        else if (/compositeSynthetic/i.test(haystack)) add("C2PA source type: composite synthetic media", haystack.slice(0, 230));
        else if (/c2pa\.ai|aiGenerated|generative|synthetic/i.test(haystack) && /action|source|assertion|digital|c2pa/i.test(item.path)) add("C2PA includes an AI-related assertion", haystack.slice(0, 230));
      }
    }
    return found;
  }

  function renderAiSignals(entry) {
    if (!entry) return;
    const box = byId("aiSignals"); box.replaceChildren();
    if (!entry.metadata && !entry.c2pa) {
      const note = document.createElement("p"); note.textContent = entry.metadataLoading ? "Reading metadata for supported provenance markers…" : "Metadata scan has not run yet."; box.append(note); return;
    }
    const signals = aiSignalItems(entry);
    if (!signals.length) {
      const note = document.createElement("p");
      note.textContent = entry.metadataLoading || entry.c2paLoading ? "Checking available metadata and credential signals…" : "No supported AI-generation marker was found in the metadata inspected. This does not show that the image is human-made.";
      box.append(note); return;
    }
    for (const signal of signals) {
      const row = document.createElement("div"); row.className = "ai-signal";
      const content = document.createElement("div");
      const title = document.createElement("strong"); title.textContent = signal.title;
      const detail = document.createElement("span"); detail.textContent = signal.detail;
      content.append(title, detail); row.append(content); box.append(row);
    }
  }

  function findManifestText(root, pattern) {
    const values = [];
    walkValues(root, "", values, 0);
    const match = values.find((item) => pattern.test(item.path) && item.value && item.value !== "null");
    return match ? match.value : "Not provided";
  }

  function validationMessages(root) {
    const results = [];
    const visit = (value, depth) => {
      if (!value || depth > 9) return;
      if (Array.isArray(value)) { value.forEach((item) => visit(item, depth + 1)); return; }
      if (typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key.toLowerCase() === "validation_status" && Array.isArray(child)) {
          for (const item of child.slice(0, 12)) results.push(typeof item === "string" ? item : [item.code, item.explanation, item.url].filter(Boolean).join(" — "));
        } else visit(child, depth + 1);
      }
    };
    visit(root, 0);
    return Array.from(new Set(results)).slice(0, 8);
  }

  function renderC2pa(entry) {
    if (!entry) return;
    const stateNode = byId("c2paState"); stateNode.classList.toggle("is-error", Boolean(entry.c2pa?.error));
    const button = byId("inspectC2paButton"); button.disabled = Boolean(entry.c2paLoading);
    button.textContent = entry.c2paLoading ? "CHECKING CREDENTIALS…" : "INSPECT CREDENTIALS ↗";
    const summary = byId("c2paSummary"); summary.replaceChildren();
    const details = byId("c2paDetails");
    if (entry.c2paLoading) {
      stateNode.textContent = "VALIDATING";
      const note = document.createElement("p"); note.textContent = "Loading the C2PA browser verifier and checking embedded Content Credentials locally…"; summary.append(note);
      details.hidden = true;
    } else if (!entry.c2pa) {
      stateNode.textContent = "NOT CHECKED";
      const note = document.createElement("p"); note.textContent = "Choose “Inspect credentials” to check for an embedded Content Credential."; summary.append(note);
      details.hidden = true;
    } else if (entry.c2pa.error) {
      stateNode.textContent = "CHECK ERROR";
      const note = document.createElement("p"); note.textContent = entry.c2pa.error; summary.append(note);
      details.hidden = true;
    } else if (!entry.c2pa.found) {
      stateNode.textContent = "NO CREDENTIAL";
      const note = document.createElement("p"); note.textContent = "No embedded C2PA Content Credential was found by the browser SDK. This does not prove the image is original or AI-free."; summary.append(note);
      details.hidden = true;
    } else {
      stateNode.textContent = "CREDENTIAL FOUND";
      const active = entry.c2pa.active || {};
      const values = [
        ["TITLE", active.title || findManifestText(active, /title/i)],
        ["CLAIM GENERATOR", active.claim_generator || findManifestText(active, /claim.?generator/i)],
        ["SIGNER / ISSUER", findManifestText(active, /issuer|organization|common.?name/i)],
        ["SIGNING TIME", findManifestText(active, /signing.?time|timestamp|created/i)]
      ];
      const grid = document.createElement("div"); grid.className = "c2pa-summary-grid";
      for (const [labelText, valueText] of values) { const cell = document.createElement("div"); const label = document.createElement("span"); label.textContent = labelText; const value = document.createElement("strong"); value.textContent = metadataValue(valueText); cell.append(label, value); grid.append(cell); }
      summary.append(grid);
      const statuses = validationMessages(entry.c2pa.store);
      const status = document.createElement("p");
      const flagged = statuses.some((item) => /invalid|mismatch|untrusted|error|fail/i.test(item));
      status.className = "c2pa-validation" + (flagged ? " is-error" : "");
      status.textContent = statuses.length ? "SDK validation: " + statuses.join(" · ") : "Credential found. No validation status text was returned; inspect the manifest details before drawing conclusions.";
      summary.append(status);
      details.hidden = false; byId("c2paJson").textContent = JSON.stringify(entry.c2pa.store, null, 2);
    }
    renderAiSignals(entry);
  }

  async function inspectC2pa() {
    const entry = activeEntry();
    if (!entry || entry.c2paLoading || (entry.c2pa && !entry.c2pa.error)) return;
    entry.c2paLoading = true; renderC2pa(entry);
    try {
      const module = await import("https://cdn.jsdelivr.net/npm/@contentauth/c2pa-web@0.17.5/+esm");
      if (!state.c2paRuntime) {
        state.c2paRuntime = await module.createC2pa({ wasmSrc: "https://cdn.jsdelivr.net/npm/@contentauth/c2pa-web@0.17.5/dist/resources/c2pa_bg.wasm" });
      }
      const context = new module.Context({ verify: { verifyAfterReading: true, verifyTrust: true, verifyTimestampTrust: true, ocspFetch: false, remoteManifestFetch: false } });
      const reader = await module.Reader.fromBlob(state.c2paRuntime, entry.file.type || undefined, entry.file, context);
      if (!reader) entry.c2pa = { found: false, error: "" };
      else {
        try {
          const storeResult = await reader.manifestStore();
          const store = typeof storeResult === "string" ? JSON.parse(storeResult) : storeResult;
          entry.c2pa = { found: true, store, active: await reader.activeManifest(), error: "" };
        }
        finally { await reader.free(); }
      }
    } catch (error) {
      entry.c2pa = { found: false, error: "C2PA inspection could not finish. " + (error instanceof Error ? error.message : "Check your connection and try again.") };
    } finally {
      entry.c2paLoading = false;
      if (activeEntry()?.id === entry.id) renderC2pa(entry);
      logActivity("Credential inspection", entry.file.name + " · " + (entry.c2pa?.found ? "credential found" : entry.c2pa?.error ? "inspection error" : "no embedded credential found"));
    }
  }

  function grayImageData(imageData) {
    const data = imageData.data, width = imageData.width, height = imageData.height, gray = new Float32Array(width*height);
    for (let i=0;i<gray.length;i++) gray[i] = .2126*data[i*4]+.7152*data[i*4+1]+.0722*data[i*4+2];
    return { gray, width, height };
  }

  function paintToolCanvas(id, source, imageData) {
    const canvas = byId(id); canvas.width = source.width; canvas.height = source.height;
    const ctx = canvas.getContext("2d"); if (imageData) ctx.putImageData(imageData,0,0); else ctx.drawImage(source,0,0);
    return ctx;
  }

  function runClone() {
    const entry=activeEntry(); if(!entry?.analysis)return;
    const base=entry.analysis.sampleCanvas, side=256, reduced=document.createElement("canvas"); reduced.width=reduced.height=side;
    const rctx=reduced.getContext("2d",{willReadFrequently:true}); rctx.drawImage(base,0,0,side,side);
    const {gray}=grayImageData(rctx.getImageData(0,0,side,side)), block=16, blocks=[];
    for(let by=0;by<=side-block;by+=block) for(let bx=0;bx<=side-block;bx+=block){
      let mean=0; for(let y=0;y<block;y++)for(let x=0;x<block;x++)mean+=gray[(by+y)*side+bx+x]; mean/=block*block;
      let variance=0;for(let y=0;y<block;y++)for(let x=0;x<block;x++){const d=gray[(by+y)*side+bx+x]-mean;variance+=d*d;} variance/=block*block;
      if(variance<28)continue;
      const vector=[];
      for(let v=0;v<4;v++)for(let u=0;u<4;u++){if(!u&&!v)continue;let sum=0;for(let y=0;y<block;y++)for(let x=0;x<block;x++)sum+=(gray[(by+y)*side+bx+x]-mean)*Math.cos((2*x+1)*u*Math.PI/(2*block))*Math.cos((2*y+1)*v*Math.PI/(2*block));vector.push(sum);}
      const norm=Math.sqrt(vector.reduce((s,n)=>s+n*n,0)); if(norm>1e-6)blocks.push({x:bx,y:by,v:vector.map(n=>n/norm)});
    }
    const matches=[];
    for(let i=0;i<blocks.length;i++)for(let j=i+1;j<blocks.length;j++){
      const a=blocks[i],b=blocks[j]; if(Math.abs(a.x-b.x)<block*2&&Math.abs(a.y-b.y)<block*2)continue;
      let dot=0;for(let k=0;k<a.v.length;k++)dot+=a.v[k]*b.v[k];
      if(dot>.94)matches.push({a,b,score:dot});
    }
    matches.sort((a,b)=>b.score-a.score); const selected=matches.slice(0,12), ctx=paintToolCanvas("cloneCanvas",base);
    const sx=base.width/side,sy=base.height/side; ctx.lineWidth=Math.max(2,base.width/320); ctx.font="12px monospace";
    selected.forEach((m,i)=>{const color=i%2?"#e3b878":"#72e0ba";ctx.strokeStyle=color;ctx.fillStyle=color;for(const p of [m.a,m.b]){ctx.strokeRect(p.x*sx,p.y*sy,block*sx,block*sy);ctx.fillText(String(i+1),p.x*sx+3,p.y*sy+12);}});
    entry.toolResults.clone={matches:selected.length,candidates:matches.length,visual:ctx.getImageData(0,0,base.width,base.height)};
    byId("cloneState").textContent="SCANNED";
    entry.toolResults.clone.summary=selected.length?selected.length+" possible paired region(s) marked from "+blocks.length+" textured blocks; strongest feature cosine similarity "+fmt(selected[0].score,3)+". Repeated patterns can occur naturally; this scan does not establish deliberate cloning.":"No distant block pairs exceeded the display threshold in this sample. This does not establish that cloning is absent.";byId("cloneSummary").textContent=entry.toolResults.clone.summary;
    logActivity("Clone detection", entry.file.name + " · " + selected.length + " candidate pair(s)");
    showViewerLayer(entry, "clone");
  }

  function runNoise() {
    const entry=activeEntry();if(!entry?.analysis)return;const source=entry.analysis.sampleCanvas,{gray,width,height}=grayImageData(entry.analysis.sampleData),out=new ImageData(width,height),residual=[];let sum=0;
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      let blur=0,n=0;for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const xx=Math.max(0,Math.min(width-1,x+dx)),yy=Math.max(0,Math.min(height-1,y+dy));blur+=gray[yy*width+xx];n++;}
      const diff=gray[y*width+x]-blur/n;residual.push(diff);sum+=Math.abs(diff);
    }
    const sorted=residual.slice().sort((a,b)=>a-b),median=sorted[Math.floor(sorted.length/2)],deviations=residual.map(v=>Math.abs(v-median)).sort((a,b)=>a-b),sigma=1.4826*deviations[Math.floor(deviations.length/2)];
    const gain=Math.min(12,65/Math.max(1,sigma));for(let i=0;i<residual.length;i++){const value=Math.max(0,Math.min(255,128+residual[i]*gain)),k=i*4;out.data[k]=value;out.data[k+1]=Math.max(0,Math.min(255,128+residual[i]*gain*.72));out.data[k+2]=Math.max(0,Math.min(255,128-residual[i]*gain*.8));out.data[k+3]=255;}
    paintToolCanvas("noiseCanvas",source,out);entry.toolResults.noise={meanAbsolute:sum/residual.length,robustSigma:sigma,visual:out};byId("noiseState").textContent="CALCULATED";entry.toolResults.noise.summary="Mean absolute high-pass residual "+fmt(sum/residual.length,2)+" · robust scale estimate "+fmt(sigma,2)+" (sample levels). Demosaicing, denoising, texture, resize and compression all affect this pattern.";byId("noiseSummary").textContent=entry.toolResults.noise.summary;
    logActivity("Noise residual", entry.file.name + " · local high-pass view calculated");
    showViewerLayer(entry, "noise");
  }

  function eigen3(matrix) {
    const a=matrix.map(row=>row.slice()),v=[[1,0,0],[0,1,0],[0,0,1]];
    for(let iter=0;iter<30;iter++){let p=0,q=1,max=Math.abs(a[0][1]);for(const [i,j] of [[0,2],[1,2]])if(Math.abs(a[i][j])>max){max=Math.abs(a[i][j]);p=i;q=j;}if(max<1e-8)break;
      const angle=.5*Math.atan2(2*a[p][q],a[q][q]-a[p][p]),c=Math.cos(angle),s=Math.sin(angle),app=c*c*a[p][p]-2*s*c*a[p][q]+s*s*a[q][q],aqq=s*s*a[p][p]+2*s*c*a[p][q]+c*c*a[q][q];
      for(let k=0;k<3;k++)if(k!==p&&k!==q){const akp=a[k][p],akq=a[k][q];a[k][p]=a[p][k]=c*akp-s*akq;a[k][q]=a[q][k]=s*akp+c*akq;}a[p][p]=app;a[q][q]=aqq;a[p][q]=a[q][p]=0;
      for(let k=0;k<3;k++){const vp=v[k][p],vq=v[k][q];v[k][p]=c*vp-s*vq;v[k][q]=s*vp+c*vq;}
    }
    return [0,1,2].map(i=>({value:Math.max(0,a[i][i]),vector:[v[0][i],v[1][i],v[2][i]]})).sort((x,y)=>y.value-x.value);
  }

  function runPca() {
    const entry=activeEntry();if(!entry?.analysis)return;const data=entry.analysis.sampleData.data,count=entry.analysis.sampleWidth*entry.analysis.sampleHeight,mean=[0,0,0];
    for(let i=0;i<count;i++)for(let c=0;c<3;c++)mean[c]+=data[i*4+c]/count;
    const cov=[[0,0,0],[0,0,0],[0,0,0]];for(let i=0;i<count;i++){const d=[data[i*4]-mean[0],data[i*4+1]-mean[1],data[i*4+2]-mean[2]];for(let a=0;a<3;a++)for(let b=0;b<3;b++)cov[a][b]+=d[a]*d[b]/count;}
    const comps=eigen3(cov),total=comps.reduce((s,c)=>s+c.value,0),component=Number(byId("pcaComponent").value),vec=comps[component].vector;let min=Infinity,max=-Infinity;
    const projected=new Float32Array(count);for(let i=0;i<count;i++){const p=(data[i*4]-mean[0])*vec[0]+(data[i*4+1]-mean[1])*vec[1]+(data[i*4+2]-mean[2])*vec[2];projected[i]=p;min=Math.min(min,p);max=Math.max(max,p);}
    const image=new ImageData(entry.analysis.sampleWidth,entry.analysis.sampleHeight);for(let i=0;i<count;i++){const value=Math.round((projected[i]-min)/Math.max(1e-9,max-min)*255),k=i*4;image.data[k]=image.data[k+1]=image.data[k+2]=value;image.data[k+3]=255;}
    paintToolCanvas("pcaCanvas",entry.analysis.sampleCanvas,image);entry.toolResults.pca={varianceFractions:comps.map(c=>c.value/Math.max(1e-9,total)),component,visual:image};byId("pcaState").textContent="CALCULATED";entry.toolResults.pca.summary="PC "+(component+1)+" explains "+fmt(comps[component].value/Math.max(1e-9,total)*100,2)+"% of sampled RGB variance. PC1/2/3: "+comps.map(c=>fmt(c.value/Math.max(1e-9,total)*100,1)+"%").join(" / ")+". PCA highlights statistical color structure; it does not identify a forgery.";byId("pcaSummary").textContent=entry.toolResults.pca.summary;
    logActivity("PCA projection", entry.file.name + " · component " + (component + 1));
    showViewerLayer(entry, "pca");
  }

  function runSobel() {
    const entry=activeEntry();if(!entry?.analysis)return;const {gray,width,height}=grayImageData(entry.analysis.sampleData),values=new Float32Array(width*height);let max=0,sum=0;
    for(let y=1;y<height-1;y++)for(let x=1;x<width-1;x++){const i=y*width+x,gx=-gray[i-width-1]+gray[i-width+1]-2*gray[i-1]+2*gray[i+1]-gray[i+width-1]+gray[i+width+1],gy=-gray[i-width-1]-2*gray[i-width]-gray[i-width+1]+gray[i+width-1]+2*gray[i+width]+gray[i+width+1],mag=Math.hypot(gx,gy);values[i]=mag;max=Math.max(max,mag);sum+=mag;}
    const image=new ImageData(width,height);for(let i=0;i<values.length;i++){const v=Math.round(values[i]/Math.max(1,max)*255),k=i*4;image.data[k]=v;image.data[k+1]=Math.min(255,v*.85);image.data[k+2]=Math.min(255,v*.64);image.data[k+3]=255;}
    paintToolCanvas("sobelCanvas",entry.analysis.sampleCanvas,image);entry.toolResults.sobel={meanMagnitude:sum/values.length,maxMagnitude:max,visual:image};byId("sobelState").textContent="CALCULATED";entry.toolResults.sobel.summary="Mean gradient magnitude "+fmt(sum/values.length,2)+" · max "+fmt(max,1)+" on sampled pixels. Edges follow brightness transitions and do not identify manipulated objects.";byId("sobelSummary").textContent=entry.toolResults.sobel.summary;
    logActivity("Sobel edge map", entry.file.name + " · brightness transitions calculated");
    showViewerLayer(entry, "sobel");
  }

  function drawLevels(entry) {
    if(!entry?.analysis)return;const low=Number(byId("levelLow").value),high=Math.max(low+1,Number(byId("levelHigh").value));
    if(Number(byId("levelLow").value)>=high)byId("levelLow").value=String(high-1);
    byId("levelLowValue").textContent=byId("levelLow").value;byId("levelHighValue").textContent=String(high);
    const src=entry.analysis.sampleData.data,w=entry.analysis.sampleWidth,h=entry.analysis.sampleHeight,out=new ImageData(w,h);let below=0,above=0;
    for(let i=0;i<w*h;i++){const k=i*4,gray=.2126*src[k]+.7152*src[k+1]+.0722*src[k+2];if(gray<low)below++;if(gray>high)above++;const mapped=Math.round(Math.max(0,Math.min(255,(gray-low)*255/(high-low))));out.data[k]=out.data[k+1]=out.data[k+2]=mapped;out.data[k+3]=255;}
    paintToolCanvas("levelCanvas",entry.analysis.sampleCanvas,out);entry.toolResults.levelSweep={visual:out,low:Number(byId("levelLow").value),high};syncViewerLayerOptions(entry);byId("levelSummary").textContent="Mapped range "+byId("levelLow").value+"–"+high+" to display range 0–255 · below range "+fmt(below/(w*h)*100,2)+"% · above range "+fmt(above/(w*h)*100,2)+"%. Mapping changes display only.";
  }

  async function createAiDetectorCropUrl(entry) {
    const source=entry.analysis.sampleCanvas,side=Math.min(source.width,source.height),sx=Math.floor((source.width-side)/2),sy=Math.floor((source.height-side)/2),crop=document.createElement("canvas");
    crop.width=384;crop.height=384;crop.getContext("2d").drawImage(source,sx,sy,side,side,0,0,384,384);
    const blob=await new Promise((resolve)=>crop.toBlob(resolve,"image/png"));
    if(!blob)throw new Error("The browser could not prepare the model’s 384 × 384 center crop.");
    return URL.createObjectURL(blob);
  }

  async function runAiDetector() {
    const entry=activeEntry();if(!entry?.analysis)return;const button=byId("runAiDetectorButton");let cropUrl="";button.disabled=true;byId("aiDetectorState").textContent="LOADING MODEL";byId("aiDetectorResult").textContent="Preparing a 384 × 384 center crop and loading the model locally. The image remains in this browser tab…";
    try{
      if(!state.aiPipeline){const module=await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm");state.aiPipeline=await module.pipeline("image-classification","onnx-community/CommunityForensics-DeepfakeDet-ViT-ONNX",{dtype:"q4"});const processor=state.aiPipeline.processor?.image_processor??state.aiPipeline.processor;if(!processor)throw new Error("The local model did not expose its image processor.");processor.do_center_crop=true;processor.crop_size={height:384,width:384};}
      cropUrl=await createAiDetectorCropUrl(entry);
      const output=await state.aiPipeline(cropUrl),results=Array.isArray(output)?output:[output];entry.toolResults.aiDetector=results.map(item=>({label:String(item.label??"model output"),score:Number(item.score)}));entry.toolResults.aiDetectorSummary="Uncalibrated model output from a 384 × 384 center crop: "+results.map(item=>String(item.label??"score")+" "+(Number.isFinite(Number(item.score))?(Number(item.score)*100).toFixed(2)+"%":String(item.score))).join(" · ")+". This learned pattern score is a fallible lead, not proof of AI origin or authenticity; resized, edited, or unfamiliar images can affect it.";
      if(activeEntry()?.id===entry.id){byId("aiDetectorState").textContent="MODEL RAN";byId("aiDetectorState").classList.remove("is-error");byId("aiDetectorResult").textContent=entry.toolResults.aiDetectorSummary;}
    }catch(error){entry.toolResults.aiDetectorError=error instanceof Error?error.message:"Check the connection and try again.";if(activeEntry()?.id===entry.id){byId("aiDetectorState").textContent="UNAVAILABLE";byId("aiDetectorState").classList.add("is-error");byId("aiDetectorResult").textContent="The local model could not load or run. "+entry.toolResults.aiDetectorError;}}
    finally{if(cropUrl)URL.revokeObjectURL(cropUrl);if(activeEntry()?.id===entry.id)button.disabled=false;logActivity("AI model analysis", entry.file.name + (entry.toolResults.aiDetectorError ? " · unavailable" : " · model completed"));}
  }

  function coordinateNumber(value) {
    if(typeof value==="number")return value;
    if(value&&typeof value==="object"&&Number.isFinite(value.numerator))return value.numerator/(value.denominator||1);
    if(Array.isArray(value)){const n=value.map(coordinateNumber);return n[0]+n[1]/60+n[2]/3600;}
    if(typeof value==="string"){const parsed=value.match(/-?\d+(?:\.\d+)?/g);if(parsed?.length>=3)return Number(parsed[0])+Number(parsed[1])/60+Number(parsed[2])/3600;if(parsed?.length)return Number(parsed[0]);}
    return NaN;
  }

  function findMetadataTag(node, name) {
    if(!node||typeof node!=="object")return null;
    for(const [key,value] of Object.entries(node)){if(key.toLowerCase()===name.toLowerCase())return value;if(value&&typeof value==="object"){const found=findMetadataTag(value,name);if(found)return found;}}
    return null;
  }

  function gpsFromTags(tags) {
    const latTag=findMetadataTag(tags,"GPSLatitude"),lonTag=findMetadataTag(tags,"GPSLongitude");if(!latTag||!lonTag)return null;
    const lat=coordinateNumber(latTag.value??latTag.description),lon=coordinateNumber(lonTag.value??lonTag.description);if(!Number.isFinite(lat)||!Number.isFinite(lon))return null;
    const latRef=metadataValue(findMetadataTag(tags,"GPSLatitudeRef")?.description??findMetadataTag(tags,"GPSLatitudeRef")?.value).toUpperCase(),lonRef=metadataValue(findMetadataTag(tags,"GPSLongitudeRef")?.description??findMetadataTag(tags,"GPSLongitudeRef")?.value).toUpperCase();
    const latitude=latRef.includes("S")?-Math.abs(lat):Math.abs(lat),longitude=lonRef.includes("W")?-Math.abs(lon):Math.abs(lon),altTag=findMetadataTag(tags,"GPSAltitude"),altitude=altTag?coordinateNumber(altTag.value??altTag.description):NaN;
    const altRef=metadataValue(findMetadataTag(tags,"GPSAltitudeRef")?.description??findMetadataTag(tags,"GPSAltitudeRef")?.value);
    return {latitude,longitude,altitude:Number.isFinite(altitude)?(altRef.includes("1")?-altitude:altitude):null};
  }

  function compareThumbnail(entry) {
    if(!entry.thumbnailUrl||!entry.analysis)return;
    const thumb=new Image();thumb.onload=()=>{const side=96,a=document.createElement("canvas"),b=document.createElement("canvas");a.width=b.width=side;a.height=b.height=side;const ac=a.getContext("2d",{willReadFrequently:true}),bc=b.getContext("2d",{willReadFrequently:true});ac.drawImage(entry.analysis.sampleCanvas,0,0,side,side);bc.drawImage(thumb,0,0,side,side);const aa=ac.getImageData(0,0,side,side).data,bb=bc.getImageData(0,0,side,side).data,diff=new ImageData(side,side);let total=0;for(let i=0;i<side*side;i++){const k=i*4,delta=(Math.abs(aa[k]-bb[k])+Math.abs(aa[k+1]-bb[k+1])+Math.abs(aa[k+2]-bb[k+2]))/3;total+=delta;diff.data[k]=Math.min(255,delta*3);diff.data[k+1]=Math.max(0,80-delta);diff.data[k+2]=Math.max(0,255-delta*2);diff.data[k+3]=255;}const canvas=byId("thumbnailDifference");canvas.width=side;canvas.height=side;canvas.getContext("2d").putImageData(diff,0,0);byId("thumbnailComparison").textContent="Mean pixel difference after both images are stretched to 96 × 96: "+fmt(total/(side*side),2)+" / 255. Different crops, orientation or resizing can change this value.";};thumb.src=entry.thumbnailUrl;
  }

  function exportReport() {
    const entry = activeEntry();
    if (!entry || !entry.analysis) return;
    const a = entry.analysis;
    const report = {
      product: "PIXINT Web", version: "0.6", generated_at_utc: new Date().toISOString(),
      processing: "browser-local; source image bytes are not uploaded or stored by PIXINT Web",
      evidence: { filename: entry.file.name, mime_type: entry.file.type || "unknown", size_bytes: entry.file.size, width_px: a.width, height_px: a.height, sha256: entry.hash || null, md5: entry.md5 || null, perceptual_hash: entry.phash || null, exif_gps: entry.metadata?.gps || null, last_modified: entry.file.lastModified ? new Date(entry.file.lastModified).toISOString() : null },
      measurements: { mean_luminance_0_255: a.meanLuminance, tonal_standard_deviation: a.deviation, shannon_entropy_bits: a.entropy, edge_response_fraction: a.edgeRate, near_black_fraction: a.lowClip, near_white_fraction: a.highClip, rgb_histogram_64_bins: a.histogram },
      metadata: entry.metadata ? { status: entry.metadata.status, tags: entry.metadata.fields, embedded_thumbnail_found: Boolean(entry.metadata.thumbnailFound), error: entry.metadata.error || null } : { status: "not inspected" },
      content_credentials: entry.c2pa ? { status: entry.c2pa.error ? "inspection error" : entry.c2pa.found ? "credential found" : "no embedded credential found", validation_and_manifest_store: entry.c2pa.store || null, error: entry.c2pa.error || null } : { status: "not inspected" },
      ai_provenance_signals: aiSignalItems(entry),
      forensic_tools: { jpeg_structure: entry.jpeg || null, clone_detection: entry.toolResults.clone ? { matches: entry.toolResults.clone.matches, candidates: entry.toolResults.clone.candidates, summary: entry.toolResults.clone.summary } : null, noise_residual: entry.toolResults.noise ? { mean_absolute: entry.toolResults.noise.meanAbsolute, robust_sigma: entry.toolResults.noise.robustSigma, summary: entry.toolResults.noise.summary } : null, pca: entry.toolResults.pca ? { variance_fractions: entry.toolResults.pca.varianceFractions, component: entry.toolResults.pca.component, summary: entry.toolResults.pca.summary } : null, sobel: entry.toolResults.sobel ? { mean_magnitude: entry.toolResults.sobel.meanMagnitude, max_magnitude: entry.toolResults.sobel.maxMagnitude, summary: entry.toolResults.sobel.summary } : null, ai_detector: entry.toolResults.aiDetector ? { outputs: entry.toolResults.aiDetector, summary: entry.toolResults.aiDetectorSummary } : (entry.toolResults.aiDetectorError || null), level_sweep: { low: Number(byId("levelLow").value), high: Number(byId("levelHigh").value) }, embedded_thumbnail_comparison: entry.metadata?.thumbnailFound ? byId("thumbnailComparison").textContent : null },
      jpeg_recompression_experiment: entry.ela ? { quality: entry.ela.quality, mean_absolute_residual_0_255: entry.ela.mean, regional_mean_absolute_residual_3_by_3: entry.ela.regions } : null,
      limitations: ["These are descriptive measurements and embedded claims, not an authenticity verdict.", "No supported AI marker found does not establish that an image was human-made.", "C2PA remote-manifest fetching and OCSP lookups are disabled in this browser-local edition.", "JPEG recompression residuals depend on the source image and browser encoder and are not proof of manipulation.", "Perceptual hash, clone scan, noise residual, PCA, Sobel, level sweep and AI detector results are visual or statistical leads only.", "GPS values are file metadata and do not establish capture location."]
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const link = document.createElement("a"); link.href = URL.createObjectURL(blob);
    const safeName = entry.file.name.replace(/[^a-z0-9._-]+/gi, "_").replace(/\.[^.]+$/, "");
    link.download = "pixint-" + (safeName || "image") + "-report.json";
    document.body.append(link); link.click(); link.remove();
    const reportUrl = link.href; window.setTimeout(() => URL.revokeObjectURL(reportUrl), 1000);
    setStatus("JSON report created in your browser and downloaded locally.");
    logActivity("Image report exported", entry.file.name);
  }

  function exportSessionReport() {
    if (!state.entries.length) return;
    const entries = state.entries.map((entry) => ({
      evidence: { filename: entry.file.name, mime_type: entry.file.type || "unknown", size_bytes: entry.file.size, width_px: entry.analysis?.width ?? null, height_px: entry.analysis?.height ?? null, sha256: entry.hash || null, md5: entry.md5 || null, perceptual_hash: entry.phash || null, status: entry.status },
      measurements: entry.analysis ? { mean_luminance_0_255: entry.analysis.meanLuminance, tonal_standard_deviation: entry.analysis.deviation, shannon_entropy_bits: entry.analysis.entropy, edge_response_fraction: entry.analysis.edgeRate, near_black_fraction: entry.analysis.lowClip, near_white_fraction: entry.analysis.highClip } : null,
      metadata: entry.metadata ? { status: entry.metadata.status, tags: entry.metadata.fields, gps: entry.metadata.gps, embedded_thumbnail_found: Boolean(entry.metadata.thumbnailFound), error: entry.metadata.error || null } : { status: "not inspected" },
      content_credentials: entry.c2pa ? { status: entry.c2pa.error ? "inspection error" : entry.c2pa.found ? "credential found" : "no embedded credential found", validation_and_manifest_store: entry.c2pa.store || null, error: entry.c2pa.error || null } : { status: "not inspected" },
      tool_results: { jpeg_structure: entry.jpeg || null, clone_detection: entry.toolResults.clone?.summary || null, noise_residual: entry.toolResults.noise?.summary || null, pca: entry.toolResults.pca?.summary || null, sobel: entry.toolResults.sobel?.summary || null, ai_detector: entry.toolResults.aiDetectorSummary || entry.toolResults.aiDetectorError || null }
    }));
    const report = { product: "PIXINT Web", version: "0.6", generated_at_utc: new Date().toISOString(), processing: "browser-local; source image bytes are not uploaded or stored by PIXINT Web", evidence_count: entries.length, evidence: entries, activity: state.history.map((item) => ({ event: item.label, detail: item.detail, occurred_at: item.time.toISOString() })), limitations: ["These are descriptive measurements and embedded claims, not an authenticity verdict.", "GPS values are file metadata and do not establish capture location.", "C2PA remote-manifest fetching and OCSP lookups are disabled.", "The report excludes image bytes and is generated locally in this browser."] };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const link = document.createElement("a"); link.href = URL.createObjectURL(blob); link.download = "pixint-session-report-" + new Date().toISOString().slice(0, 10) + ".json"; document.body.append(link); link.click(); link.remove();
    const reportUrl = link.href; window.setTimeout(() => URL.revokeObjectURL(reportUrl), 1000);
    setStatus("Session JSON report created and downloaded locally."); logActivity("Session report exported", entries.length + " evidence file" + (entries.length === 1 ? "" : "s"));
  }

  function clearSession() {
    for (const entry of state.entries) { URL.revokeObjectURL(entry.url); if (entry.thumbnailUrl) URL.revokeObjectURL(entry.thumbnailUrl); }
    state.entries = []; state.activeId = null; state.history = []; renderQueue(); renderHistory(); showPanel(null); setStatus("Session cleared. No evidence was stored."); input.value = ""; logActivity("Session cleared", "Evidence removed from this browser tab");
  }

  byId("pickButton").addEventListener("click", () => input.click());
  byId("emptyChoose").addEventListener("click", () => input.click());
  input.addEventListener("change", () => { addFiles(input.files); input.value = ""; });
  dropzone.addEventListener("click", (event) => { if (!event.target.closest("#pickButton")) input.click(); });
  dropzone.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); input.click(); } });
  ["dragenter", "dragover"].forEach((name) => dropzone.addEventListener(name, (event) => { event.preventDefault(); dropzone.classList.add("is-over"); }));
  ["dragleave", "drop"].forEach((name) => dropzone.addEventListener(name, (event) => { event.preventDefault(); dropzone.classList.remove("is-over"); }));
  dropzone.addEventListener("drop", (event) => addFiles(event.dataTransfer.files));
  byId("clearButton").addEventListener("click", clearSession);
  byId("exportButton").addEventListener("click", exportReport);
  byId("exportSessionButton").addEventListener("click", exportSessionReport);
  byId("runElaButton").addEventListener("click", runEla);
  byId("runCloneButton").addEventListener("click", runClone);
  byId("runNoiseButton").addEventListener("click", runNoise);
  byId("runPcaButton").addEventListener("click", runPca);
  byId("runSobelButton").addEventListener("click", runSobel);
  byId("runAiDetectorButton").addEventListener("click", runAiDetector);
  byId("pcaComponent").addEventListener("change", () => { const entry=activeEntry();if(entry?.toolResults.pca)runPca(); });
  ["levelLow","levelHigh"].forEach((id)=>byId(id).addEventListener("input",()=>{const entry=activeEntry();drawLevels(entry);if(state.viewerLayer==="levels")showViewerLayer(entry,"levels");}));
  byId("viewerLayer").addEventListener("change",()=>showViewerLayer(activeEntry(),byId("viewerLayer").value));
  byId("inspectMetadataButton").addEventListener("click", () => { const entry = activeEntry(); if (entry) void inspectMetadata(entry); });
  byId("inspectC2paButton").addEventListener("click", () => { void inspectC2pa(); });
  byId("metadataSearch").addEventListener("input", () => renderMetadata(activeEntry()));
  byId("copyMetadataButton").addEventListener("click", async () => {
    const entry = activeEntry(); if (!entry?.metadata?.fields.length) return;
    const text = JSON.stringify({ filename: entry.file.name, tags: entry.metadata.fields, gps: entry.metadata.gps }, null, 2);
    try { await navigator.clipboard.writeText(text); setStatus("Metadata copied to the clipboard."); logActivity("Metadata copied", entry.file.name); }
    catch { setStatus("Clipboard access is unavailable in this browser context.", true); }
  });
  byId("qualityRange").addEventListener("input", () => { byId("qualityValue").textContent = byId("qualityRange").value; });
  byId("magnification").addEventListener("input", () => drawMagnifier(activeEntry()));
  byId("magnifierEnhancement").addEventListener("change", () => drawMagnifier(activeEntry()));
  byId("viewerZoom").addEventListener("input", () => setViewer(Number(byId("viewerZoom").value) / 100));
  byId("zoomIn").addEventListener("click", () => setViewer(state.viewerScale + .25));
  byId("zoomOut").addEventListener("click", () => setViewer(state.viewerScale - .25));
  byId("fitImage").addEventListener("click", () => setViewer(1, 0, 0));
  const stage = byId("imageStage");
  stage.addEventListener("pointerdown", (event) => {
    if (state.viewerScale <= 1.01 || event.target.closest("button")) return;
    state.dragging = true; state.dragStart = { x: event.clientX, y: event.clientY, offsetX: state.viewerX, offsetY: state.viewerY };
    stage.classList.add("is-panning"); stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener("pointermove", (event) => {
    if (state.dragging) setViewer(state.viewerScale, state.dragStart.offsetX + event.clientX - state.dragStart.x, state.dragStart.offsetY + event.clientY - state.dragStart.y);
    else if (event.target === byId("previewImage")) drawMagnifier(activeEntry(), event.clientX, event.clientY);
  });
  ["pointerup", "pointercancel", "lostpointercapture"].forEach((type) => stage.addEventListener(type, () => { state.dragging = false; stage.classList.remove("is-panning"); }));
  byId("navToggle").addEventListener("click", () => {
    const open = !byId("appNavigation").classList.contains("is-open");
    byId("appNavigation").classList.toggle("is-open", open); byId("navScrim").classList.toggle("is-visible", open);
    byId("navToggle").setAttribute("aria-expanded", String(open)); byId("navToggle").setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
  });
  byId("navScrim").addEventListener("click", () => byId("navToggle").click());
  document.querySelectorAll(".app-nav-link").forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault(); navigatePage(link.dataset.page);
  }));
  document.querySelectorAll("[data-app-page]").forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault(); navigatePage(link.dataset.appPage);
  }));
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && byId("appNavigation").classList.contains("is-open")) byId("navToggle").click(); });
  window.addEventListener("resize", () => { const entry = activeEntry(); if (entry && entry.analysis) paintHistogram(entry.analysis.histogram); });
  window.addEventListener("pagehide", () => { try { state.c2paRuntime?.dispose?.(); } catch {} });
  buildForensicLayout();
  buildAppPages();
  showPanel(activeEntry());
  renderQueue();
  renderHistory();
  const initialPage = window.location.hash.slice(1);
  navigatePage(["workspace", "evidence", "analysis", "metadata", "comparison", "history", "reports"].includes(initialPage) ? initialPage : "workspace", { replace: true });
  window.addEventListener("popstate", () => navigatePage(window.location.hash.slice(1), { push: false }));
})();

