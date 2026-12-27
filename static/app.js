document.querySelectorAll("[data-map]").forEach((button) => {
  button.hidden = false;
  button.addEventListener("click", () => {
    const frame = document.createElement("iframe");
    frame.title = button.dataset.mapTitle;
    frame.referrerPolicy = "no-referrer";
    frame.src = button.dataset.map;
    button.replaceWith(frame);
    frame.focus();
  });
});

const viewer = document.querySelector("[data-viewer]");
if (viewer) {
  const zoom = viewer.querySelector("[data-zoom]");
  const viewport = viewer.querySelector(".zoom-viewport");
  const image = viewport.querySelector("img");
  const readout = viewer.querySelector("output");
  const layer = viewer.querySelector("[data-layer]");
  const layerToggle = viewer.querySelector("[data-layer-toggle]");
  const status = viewer.querySelector("[data-image-status]");
  const magnification = viewer.querySelector("[data-lens-zoom]");
  const enhancement = viewer.querySelector("[data-enhancement]");
  const lens = viewer.querySelector("[data-lens]");
  const context = lens.getContext("2d");
  const sample = document.createElement("canvas");
  const pixels = sample.getContext("2d", { willReadFrequently: true });
  const pixelReadout = viewer.querySelector("[data-pixel]");
  const tool = viewer.querySelector("[data-tool-select]");
  const forms = viewer.querySelectorAll("[data-method]");
  const previewStatus = viewer.querySelector("[data-preview-status]");
  const liveLayer = document.createElement("option");
  let point = null;
  let pinned = false;
  let loading = false;
  let pendingFrame = 0;
  let previousLayer = layer.options[1]?.value;
  let pinnedPosition = null;

  let previewTimer = 0;
  let previewBusy = false;
  let pendingPreview = null;
  let previewGeneration = 0;

  function cancelPreview() {
    previewGeneration += 1;
    pendingPreview = null;
    clearTimeout(previewTimer);
    previewTimer = 0;
    previewStatus.textContent = "";
  }

  function schedulePreview(form) {
    if (!form?.dataset.previewUrl) return;
    pendingPreview = form;
    if (!previewBusy && !previewTimer) previewTimer = setTimeout(refreshPreview, 75);
  }

  async function refreshPreview() {
    previewTimer = 0;
    const form = pendingPreview;
    pendingPreview = null;
    if (!form) return;
    const generation = previewGeneration;
    const selectedView = form.elements.preview_view?.selectedOptions[0];
    const name = form.querySelector("h3").textContent;
    previewBusy = true;
    previewStatus.textContent = "Updating preview…";
    try {
      const response = await fetch(form.dataset.previewUrl, {
        method: "POST",
        body: new FormData(form),
      });
      if (!response.ok || response.headers.get("Content-Type") !== "image/png") {
        throw new Error("Preview unavailable");
      }
      const blob = await response.blob();
      if (generation !== previewGeneration) return;
      const oldUrl = liveLayer.value;
      liveLayer.textContent = `Live preview · ${name}${selectedView ? " · " + selectedView.textContent : ""}`;
      liveLayer.value = URL.createObjectURL(blob);
      if (!liveLayer.parentElement) layer.add(liveLayer, 1);
      layer.value = liveLayer.value;
      loadLayer(true);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
      previewStatus.textContent = "Select Run analysis to save at analysis resolution.";
    } catch {
      if (generation === previewGeneration) {
        previewStatus.textContent = "Live preview unavailable. Try again or select Run analysis.";
      }
    } finally {
      previewBusy = false;
      if (pendingPreview) previewTimer = setTimeout(refreshPreview, 75);
    }
  }

  function updateTool() {
    forms.forEach((form) => { form.hidden = form.dataset.method !== tool.value; });
  }

  forms.forEach((form) => {
    form.addEventListener("input", (event) => {
      const slider = event.target;
      if (slider.matches("[data-setting]")) {
        slider.parentElement.querySelector("output").value = slider.value;
      }
      schedulePreview(form);
    });
  });

  function updateZoom() {
    const percent = Number(zoom.value);
    readout.value = percent + "%";
    zoom.setAttribute("aria-valuetext", percent + "% of fit size");
    if (!image.naturalWidth || loading) return;
    const centerX = (viewport.scrollLeft + viewport.clientWidth / 2) / viewport.scrollWidth;
    const centerY = (viewport.scrollTop + viewport.clientHeight / 2) / viewport.scrollHeight;
    const maxHeight = Number.parseFloat(getComputedStyle(viewport).maxHeight);
    const fitWidth = Math.min(image.naturalWidth, viewport.offsetWidth,
      maxHeight * image.naturalWidth / image.naturalHeight);
    image.style.width = fitWidth * percent / 100 + "px";
    viewport.scrollLeft = centerX * viewport.scrollWidth - viewport.clientWidth / 2;
    viewport.scrollTop = centerY * viewport.scrollHeight - viewport.clientHeight / 2;
  }

  function enhance(patch) {
    const mode = enhancement.value;
    if (mode === "none") return;
    const values = patch.data;
    const bins = Array.from({ length: mode === "channels" ? 3 : 1 }, () => new Uint32Array(256));
    for (let i = 0; i < values.length; i += 4) {
      for (let channel = 0; channel < 3; channel += 1) {
        bins[mode === "channels" ? channel : 0][values[i + channel]] += 1;
      }
    }
    const maps = bins.map((histogram) => {
      const low = histogram.findIndex((count) => count > 0);
      const high = histogram.findLastIndex((count) => count > 0);
      let cumulative = 0;
      const range = mode === "equalize" ? values.length * 0.75 - histogram[low] : high - low;
      return Uint8ClampedArray.from(histogram, (count, value) => {
        cumulative += count;
        if (!range) return value;
        const relative = mode === "equalize" ? cumulative - histogram[low] : value - low;
        return 255 * relative / range;
      });
    });
    for (let i = 0; i < values.length; i += 4) {
      for (let channel = 0; channel < 3; channel += 1) {
        values[i + channel] = maps[mode === "channels" ? channel : 0][values[i + channel]];
      }
    }
  }

  function renderLens() {
    pendingFrame = 0;
    context.clearRect(0, 0, lens.width, lens.height);
    if (!point || loading || !image.naturalWidth) {
      pixelReadout.textContent = "Move over the image to inspect pixels.";
      return;
    }
    const scale = Number(magnification.value);
    const width = Math.min(image.naturalWidth, 2 * Math.ceil(lens.width / (2 * scale)) + 1);
    const height = Math.min(image.naturalHeight, 2 * Math.ceil(lens.height / (2 * scale)) + 1);
    const left = Math.max(0, Math.min(image.naturalWidth - width, point.x - Math.floor(width / 2)));
    const top = Math.max(0, Math.min(image.naturalHeight - height, point.y - Math.floor(height / 2)));
    if (sample.width !== width || sample.height !== height) {
      sample.width = width;
      sample.height = height;
    }
    pixels.clearRect(0, 0, width, height);
    pixels.drawImage(image, left, top, width, height, 0, 0, width, height);
    const patch = pixels.getImageData(0, 0, width, height);
    const x = point.x - left;
    const y = point.y - top;
    const index = (y * width + x) * 4;
    const rgb = Array.from(patch.data.slice(index, index + 3));
    pixelReadout.textContent = `${pinned ? "Pinned · " : ""}(${point.x}, ${point.y}) · RGB ${rgb.join(", ")}`;
    enhance(patch);
    pixels.putImageData(patch, 0, 0);
    context.imageSmoothingEnabled = false;
    context.drawImage(sample, lens.width / 2 - (x + 0.5) * scale,
      lens.height / 2 - (y + 0.5) * scale, width * scale, height * scale);
    context.strokeStyle = "#000";
    context.lineWidth = 3;
    context.strokeRect((lens.width - scale) / 2, (lens.height - scale) / 2, scale, scale);
    context.strokeStyle = "#fff";
    context.lineWidth = 1;
    context.strokeRect((lens.width - scale) / 2, (lens.height - scale) / 2, scale, scale);
  }

  function queueLens() {
    if (!pendingFrame) pendingFrame = requestAnimationFrame(renderLens);
  }

  function setPoint(x, y) {
    point = {
      x: Math.max(0, Math.min(image.naturalWidth - 1, Math.floor(x))),
      y: Math.max(0, Math.min(image.naturalHeight - 1, Math.floor(y))),
    };
    queueLens();
  }

  function pointFromPointer(event) {
    const rect = image.getBoundingClientRect();
    setPoint((event.clientX - rect.left) * image.naturalWidth / rect.width,
      (event.clientY - rect.top) * image.naturalHeight / rect.height);
  }

  function loadLayer(keepPin = false) {
    if (keepPin && pinned && point && image.naturalWidth) {
      pinnedPosition = [(point.x + 0.5) / image.naturalWidth, (point.y + 0.5) / image.naturalHeight];
    } else if (!keepPin) {
      pinnedPosition = null;
    }
    loading = true;
    point = null;
    pinned = false;
    if (layer.selectedIndex) previousLayer = layer.value;
    layerToggle.hidden = !previousLayer;
    layerToggle.disabled = true;
    layerToggle.textContent = layer.selectedIndex ? "Show working image" : "Show analysis layer";
    status.textContent = "Loading image layer…";
    image.src = layer.value;
    queueLens();
  }

  viewport.addEventListener("wheel", (event) => {
    if (tool.value !== "levels" || event.ctrlKey || event.deltaY === 0) return;
    const form = viewer.querySelector('[data-method="levels"]');
    const center = form.elements.sweep_center;
    event.preventDefault();
    center.value = Math.max(0, Math.min(255, Number(center.value) + Math.sign(event.deltaY) * 4));
    center.parentElement.querySelector("output").value = center.value;
    schedulePreview(form);
  }, { passive: false });

  image.addEventListener("pointermove", (event) => {
    if (!pinned && !loading && image.naturalWidth) pointFromPointer(event);
  });
  image.addEventListener("pointerleave", () => {
    if (pinned) return;
    point = null;
    queueLens();
  });
  image.addEventListener("click", (event) => {
    if (loading || !image.naturalWidth) return;
    viewport.focus({ preventScroll: true });
    pinned = true;
    pointFromPointer(event);
  });
  viewport.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      pinned = false;
      point = null;
      queueLens();
      return;
    }
    const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (!Object.hasOwn(offsets, event.key) || loading || !image.naturalWidth) return;
    event.preventDefault();
    const [dx, dy] = offsets[event.key];
    pinned = true;
    setPoint((point?.x ?? image.naturalWidth / 2) + dx, (point?.y ?? image.naturalHeight / 2) + dy);
  });
  image.addEventListener("load", () => {
    loading = false;
    status.textContent = `${layer.selectedOptions[0].textContent.trim()} · ${image.naturalWidth} × ${image.naturalHeight} px`;
    updateZoom();
    layerToggle.disabled = false;
    if (pinnedPosition) {
      const [x, y] = pinnedPosition;
      pinnedPosition = null;
      pinned = true;
      setPoint(x * image.naturalWidth, y * image.naturalHeight);
    }
  });
  image.addEventListener("error", () => {
    loading = false;
    pinnedPosition = null;
    layerToggle.disabled = false;
    status.textContent = "Image layer unavailable. Select another layer or check evidence integrity.";
  });
  layer.addEventListener("change", () => {
    cancelPreview();
    loadLayer();
  });
  layerToggle.addEventListener("click", () => {
    cancelPreview();
    layer.value = layer.selectedIndex ? layer.options[0].value : previousLayer;
    loadLayer(true);
  });
  magnification.addEventListener("change", queueLens);
  enhancement.addEventListener("change", queueLens);
  tool.addEventListener("change", () => {
    cancelPreview();
    updateTool();
    schedulePreview(Array.from(forms).find((form) => !form.hidden));
  });
  zoom.addEventListener("input", updateZoom);
  window.addEventListener("resize", updateZoom);
  viewer.querySelectorAll("[data-interactive]").forEach((element) => { element.hidden = false; });
  updateTool();
  loadLayer();
}

document.querySelectorAll("canvas[data-series]").forEach((histogram) => {
  const context = histogram.getContext("2d");
  const series = JSON.parse(histogram.dataset.series);
  const colors = ["#ff8d96", "#79eab4", "#83baff", "#dce4ec"];
  const peak = Math.max(1, ...series.flat());
  const baseline = histogram.height - 25;
  const left = 24;
  const right = histogram.width - 24;
  context.strokeStyle = "#334353";
  context.beginPath();
  context.moveTo(left, baseline);
  context.lineTo(right, baseline);
  context.stroke();
  context.fillStyle = "#a6b4c1";
  context.font = "14px system-ui";
  context.fillText("0", left, baseline + 18);
  context.fillText("255", right - 22, baseline + 18);
  series.forEach((bins, channel) => {
    context.beginPath();
    context.strokeStyle = colors[channel];
    context.lineWidth = 1.5;
    bins.forEach((count, intensity) => {
      const x = left + (right - left) * intensity / 255;
      const y = baseline - (baseline - 15) * count / peak;
      if (intensity === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.stroke();
  });
});
