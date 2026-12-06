document.addEventListener('DOMContentLoaded', async function () {
  // Chrome native extension localization. Technical selectors, BookReader
  // commands and identifiers intentionally remain in English.
  // Chrome's built-in i18n follows browser language. Explicit popup override
  // loads the packaged messages.json without changing manifest localization.
  const LANGUAGE_KEY = 'archivePdfPreferredLanguage';
  const AVAILABLE_LANGUAGES = new Set(['en', 'it', 'fr', 'de', 'es', 'pt_BR', 'pt_PT', 'nl', 'pl']);
  const langSelect = document.getElementById('languageSelect');
  let selectedMessages = null;

  function t(key, values) {
    const args = values == null ? [] : (Array.isArray(values) ? values : [values]).map(String);
    if (selectedMessages?.[key]?.message) {
      const message = selectedMessages[key];
      // Chrome's $1..$9 substitutions; $$ is a literal dollar sign.
      let value = message.message.replace(/\$\$|\$([1-9])/g, (match, digit) =>
        digit ? (args[Number(digit) - 1] ?? '') : '$');
      // Also honor named placeholder declarations, if added in future translations.
      if (message.placeholders) {
        value = value.replace(/\$([A-Za-z][A-Za-z0-9_]*)\$/g, (match, name) => {
          const placeholder = Object.entries(message.placeholders)
            .find(([k]) => k.toLowerCase() === name.toLowerCase());
          if (!placeholder) return match;
          return placeholder[1].content.replace(/\$([1-9])/g,
            (_, n) => args[Number(n) - 1] ?? '');
        });
      }
      return value;
    }
    return chrome.i18n.getMessage(key, args.length ? args : undefined) || key;
  }

  async function loadPreferredLanguage(lang) {
    if (!AVAILABLE_LANGUAGES.has(lang)) {
      selectedMessages = null;
      return;
    }
    const url = chrome.runtime.getURL(`_locales/${lang}/messages.json`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Language file unavailable: ${lang}`);
    selectedMessages = await response.json();
  }

  function applyPopupTranslations() {
    for (const element of document.querySelectorAll('[data-i18n]')) {
      element.textContent = t(element.dataset.i18n);
    }
    for (const element of document.querySelectorAll('[data-i18n-placeholder]')) {
      element.setAttribute('placeholder', t(element.dataset.i18nPlaceholder));
    }
    for (const element of document.querySelectorAll('[data-i18n-aria-label]')) {
      element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel));
    }
    document.documentElement.lang =
      selectedMessages ? langSelect.value.replace('_', '-') : chrome.i18n.getUILanguage();
  }

  const { [LANGUAGE_KEY]: savedLanguage } = await chrome.storage.local.get(LANGUAGE_KEY);
  const initialLanguage = AVAILABLE_LANGUAGES.has(savedLanguage) ? savedLanguage : 'auto';
  if (langSelect) langSelect.value = initialLanguage;
  try { await loadPreferredLanguage(initialLanguage); }
  catch (error) { selectedMessages = null; console.warn('Language selection unavailable:', error); }
  applyPopupTranslations();

  if (langSelect) {
    langSelect.addEventListener('change', async () => {
      const preferred = langSelect.value;
      try {
        await loadPreferredLanguage(preferred);
        await chrome.storage.local.set({ [LANGUAGE_KEY]: preferred });
        // Reload the popup so existing status messages, event listeners,
        // and all localized text are initialized consistently.
        location.reload();
      } catch (error) {
        console.error('Cannot change language:', error);
      }
    });
  }

  // -----------------------------
  // Stato globale popup
  // -----------------------------
  let flipbookImages = [];                 // si riempie progressivamente
  let jsPDF;
 
  let isProVersion = false;
  const urlSeenInPopup = new Set();        // dedup per URL
  window.__thumbSeen = new Set();          // fallback dedup su dataURL
  let saveImagesTimer = null;
  let saveImagesPending = false;
  const PAGE_PREFIX = 'archivePdfPage_';
  const MANIFEST_KEY = 'archivePdfManifest';
  const MAX_PREVIEWS = 24;
  let fastScanActive = false;
  let fastRunId = 0;
  let fastCompleted = 0;
  let fastTotal = 0;
  let pageWriteQueue = Promise.resolve();

  // -----------------------------
  // Listener per slider velocità
  // -----------------------------
  const speedSlider = document.getElementById('scanSpeed');
  const speedValue = document.getElementById('speedValue');
  
  speedSlider.addEventListener('input', (e) => {
    speedValue.textContent = `${e.target.value}ms`;
  });

  // -----------------------------
  // Opzione refresh pagina all'avvio scan
  // -----------------------------
  const refreshOnScanCheckbox = document.getElementById('refreshOnScan');
  if (refreshOnScanCheckbox) {
    const { refreshOnScan } = await chrome.storage.local.get('refreshOnScan');
    // Default: true, quindi solo false disattiva il refresh
    refreshOnScanCheckbox.checked = refreshOnScan !== false;

    refreshOnScanCheckbox.addEventListener('change', async (e) => {
      await chrome.storage.local.set({ refreshOnScan: e.target.checked });
    });
  }

  // -----------------------------
  // Opzione PDF con pagine adattate alle immagini
  // -----------------------------
  const autoPageSizeCheckbox = document.getElementById('autoPageSize');
  if (autoPageSizeCheckbox) {
    const { autoPageSize } = await chrome.storage.local.get('autoPageSize');
    // Default: true, così le pagine mantengono proporzioni/dimensioni originali e non vengono tagliate
    autoPageSizeCheckbox.checked = autoPageSize !== false;

    autoPageSizeCheckbox.addEventListener('change', async (e) => {
      await chrome.storage.local.set({ autoPageSize: e.target.checked });
    });
  }

  // -----------------------------
  // Recovery a memoria limitata
  // -----------------------------
  function pageKey(index) {
    return `${PAGE_PREFIX}${String(index).padStart(6, '0')}`;
  }

  async function readPage(ref) {
    if (!ref) return null;
    if (typeof ref === 'string' && ref.startsWith(PAGE_PREFIX)) {
      const obj = await chrome.storage.local.get(ref);
      return obj[ref] || null;
    }
    return ref;
  }

  async function writeManifest() {
    await chrome.storage.local.set({
      [MANIFEST_KEY]: { refs: flipbookImages.filter(Boolean).sort(), updatedAt: Date.now() }
    });
  }

  async function persistPage(data, index = null) {
    const targetIndex = (typeof index === 'number' && index >= 0) ? index : flipbookImages.length;
    const key = pageKey(targetIndex);
    await chrome.storage.local.set({ [key]: data });
    flipbookImages[targetIndex] = key;
    await writeManifest();
    return key;
  }

  function enqueuePersistPage(data, index = null) {
    const task = pageWriteQueue.then(() => persistPage(data, index));
    pageWriteQueue = task.catch(() => {});
    return task;
  }

  async function migrateLegacySavedImages() {
    const { savedImages } = await chrome.storage.local.get('savedImages');
    if (!Array.isArray(savedImages) || !savedImages.length) return false;
    const refs = [];
    for (let i = 0; i < savedImages.length; i++) {
      if (!savedImages[i]) continue;
      const key = pageKey(i);
      await chrome.storage.local.set({ [key]: savedImages[i] });
      refs[i] = key;
      if (i % 20 === 19) await new Promise(r => setTimeout(r, 0));
    }
    flipbookImages = refs;
    await writeManifest();
    await chrome.storage.local.remove('savedImages');
    return true;
  }

  async function rebuildManifestFromPages() {
    const all = await chrome.storage.local.get(null);
    const refs = Object.keys(all).filter(k => k.startsWith(PAGE_PREFIX) && all[k]).sort();
    if (refs.length) {
      flipbookImages = refs;
      await writeManifest();
    }
    return refs;
  }

  async function appendPreview(ref, index = null) {
    const preview = document.getElementById('preview');
    if (!preview) return;
    const src = await readPage(ref);
    if (!src) return;
    const img = document.createElement('img');
    img.src = src;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.style.border = '2px solid #444';
    img.style.boxSizing = 'border-box';
    img.style.padding = '2px';
    img.style.background = '#1a1a1a';
    if (typeof index === 'number') img.dataset.index = String(index);
    const following = typeof index === 'number' ? Array.from(preview.children).find(el => Number(el.dataset.index) > index) : null;
    if (following) preview.insertBefore(img, following);
    else preview.appendChild(img);
    while (preview.children.length > MAX_PREVIEWS) preview.firstElementChild?.remove();
  }

  async function loadSavedImages() {
    try {
      let { [MANIFEST_KEY]: manifest } = await chrome.storage.local.get(MANIFEST_KEY);
      if (!manifest?.refs?.length) {
        await migrateLegacySavedImages();
        ({ [MANIFEST_KEY]: manifest } = await chrome.storage.local.get(MANIFEST_KEY));
      }
      if (manifest?.refs?.length) flipbookImages = manifest.refs.filter(Boolean).sort();
      else await rebuildManifestFromPages();

      if (flipbookImages.length) {
        const startAt = Math.max(0, flipbookImages.length - MAX_PREVIEWS);
        for (let i = startAt; i < flipbookImages.length; i++) await appendPreview(flipbookImages[i], i);
        const statusEl = document.getElementById('status');
        if (statusEl) {
          statusEl.textContent = t('recoveredPages', flipbookImages.filter(Boolean).length);
          setTimeout(() => { statusEl.textContent = ''; }, 3000);
        }
      }
    } catch (error) {
      console.error('Error loading saved images:', error);
    }
  }

  await loadSavedImages();

  async function flushImagesToStorage() {
    try { await writeManifest(); }
    catch (error) { console.error('Error saving session manifest:', error); }
  }

  function saveImagesToStorage() {
    saveImagesPending = true;
    if (saveImagesTimer) return;
    saveImagesTimer = setTimeout(async () => {
      saveImagesTimer = null;
      saveImagesPending = false;
      await flushImagesToStorage();
    }, 250);
  }

  async function clearStoredPages() {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter(k => k.startsWith(PAGE_PREFIX));
    if (keys.length) await chrome.storage.local.remove(keys);
    await chrome.storage.local.remove([MANIFEST_KEY, 'savedImages', 'archivePdfBookTitle']);
  }

  // -----------------------------
  
  // -----------------------------
 

  
  const { isProVersion: savedPro } = await chrome.storage.local.get('isProVersion');
  if (savedPro) {
    isProVersion = true;
    const lic = document.getElementById('licenseSection');
    if (lic) lic.style.display = 'none';
  }

  // -----------------------------
  // Utils
  // -----------------------------
  function resetUI() {
    // Non cancelliamo più flipbookImages - viene gestito dal pulsante CLEAR
    urlSeenInPopup.clear();
    window.__thumbSeen = new Set();
    const s = document.getElementById('status');
    if (s) s.textContent = '';
  }
  
  async function clearAll() {
    // Let any already-started page write finish before deleting storage.
    await pageWriteQueue;
    if (saveImagesTimer) { clearTimeout(saveImagesTimer); saveImagesTimer = null; }
    saveImagesPending = false;
    flipbookImages = [];
    urlSeenInPopup.clear();
    window.__thumbSeen = new Set();
    const preview = document.getElementById('preview');
    if (preview) preview.innerHTML = '';
    const s = document.getElementById('status');
    if (s) s.textContent = '';
    
    // Cancella anche dallo storage
    await clearStoredPages();
  }

  async function loadJsPDF() {
    try {
      if (typeof window.jspdf !== 'undefined') return window.jspdf.jsPDF;
      const jsPDFModule = await import(chrome.runtime.getURL('lib/jspdf.umd.min.js'));
      return jsPDFModule.jsPDF || jsPDFModule.default || window.jspdf?.jsPDF;
    } catch (error) {
      console.error('Failed to load jsPDF:', error);
      return null;
    }
  }

  // Load one page for jsPDF. For network images use Uint8Array instead of base64:
  // this avoids the ~33% base64 expansion and a second large string copy per page.
  async function loadImageForPdf(src) {
    if (typeof src === 'string' && src.startsWith('data:')) {
      const m = /^data:image\/(png|jpe?g)/i.exec(src);
      return { data: src, format: m && m[1].toLowerCase() === 'png' ? 'PNG' : 'JPEG' };
    }

    const res = await fetch(src, { credentials: 'include', cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || '').toLowerCase();
    const bytes = new Uint8Array(await res.arrayBuffer());
    let format = type.includes('png') ? 'PNG' : 'JPEG';
    if (!type) {
      if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) format = 'PNG';
    }
    return { data: bytes, format };
  }

  function createLoadingIndicator(totalPages) {
    const existing = document.getElementById('pdfLoadingDiv');
    if (existing) existing.remove();

    const div = document.createElement('div');
    div.id = 'pdfLoadingDiv';
    div.style.position = 'fixed';
    div.style.top = '20px';
    div.style.right = '20px';
    div.style.backgroundColor = 'rgba(0,0,0,0.9)';
    div.style.color = 'white';
    div.style.padding = '15px';
    div.style.borderRadius = '8px';
    div.style.zIndex = '10000';
    div.style.boxShadow = '0 2px 10px rgba(0,0,0,0.5)';
    div.style.width = '250px';

    div.innerHTML = `
      <div style="font-weight:bold; margin-bottom:8px;">${t('pdfCreating')}</div>
      <div id="pdfProgressText" style="margin-bottom:8px;">${t('pdfProcessing', [1, totalPages])}</div>
      <div style="background:#444; border-radius:4px; height:6px; overflow:hidden;">
        <div id="pdfProgressBar" style="background:#8cb39a; height:100%; width:0%; border-radius:4px; transition:width 0.3s"></div>
      </div>
      <div id="pdfFinalizeSection" style="display:none; margin-top:14px;">
        <div id="pdfFinalizeText" style="font-size:12px; margin-bottom:8px; line-height:1.4;">${t('pdfFinalizing')}</div>
        <div style="background:#444; height:7px; border-radius:4px; overflow:hidden;">
          <div id="pdfFinalizeBar" class="pdf-finalize-busy"></div>
        </div>
      </div>
    `;
    return div;
  }

  // Watermark measured in PDF page units, not a fixed point size.
  // This keeps DEMO VERSION readable on both A4 and large auto-sized pages,
  // without reducing or recompressing the captured image.
  function addWatermark(pdf) {
    if (isProVersion) return;
    const totalPages = pdf.internal.getNumberOfPages();
    const text = 'DEMO VERSION';
    for (let i = 1; i <= totalPages; i++) {
      pdf.setPage(i);
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(100);
      const measuredWidth = pdf.getTextWidth(text);
      if (!Number.isFinite(measuredWidth) || measuredWidth <= 0) continue;

      // Size the diagonal text as a percentage of the shorter page side,
      // leaving room for the glyph height, including on landscape pages.
      // jsPDF's rotated "align: center" isn't centered on the visual page;
      // position the LEFT endpoint explicitly along the 45-degree diagonal.
      const shortSide = Math.min(pageW, pageH);
      const diagonalFit = Math.SQRT2 * shortSide * 0.70;
      const fontSize = 100 * diagonalFit / measuredWidth;
      pdf.setFontSize(fontSize);
      const actualTextWidth = pdf.getTextWidth(text);
      const halfDiagonalProjection = 0.5 * Math.SQRT1_2 * actualTextWidth;
      const x = pageW / 2 - halfDiagonalProjection + shortSide * 0.035;
      const y = pageH / 2 + halfDiagonalProjection;
      pdf.setTextColor(38, 38, 38);
      pdf.text(text, x, y, { angle: 45, align: 'left', baseline: 'middle' });
    }
  }

  // -----------------------------
  // Carica jsPDF subito
  // -----------------------------
  jsPDF = await loadJsPDF();
  if (!jsPDF) {
    console.error('jsPDF non è stato caricato correttamente');
    const saveBtn = document.getElementById('save');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.title = t('pdfLibFailed');
    }
  }

  // -----------------------------
  // SCAN
  // -----------------------------
  document.getElementById('scan').addEventListener('click', async () => {
    if (fastScanActive) { alert(t('manualBusy')); return; }
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs[0];
      // Start each new scan from a clean list.
      // Previously saved pages were kept in flipbookImages and the new scan was appended,
      // which could produce PDF sequences like 29-30-31-32-33-29-30-31-32-33.
      await clearAll();
      
      // Controlla se high quality è selezionato
      const highQuality = document.getElementById('highQuality').checked;
      
      // Ottieni velocità di scan
      const scanSpeed = parseInt(document.getElementById('scanSpeed').value);

      // Opzione refresh pagina prima dello scan (persistente)
      const refreshOnScan = document.getElementById('refreshOnScan')?.checked !== false;
      chrome.storage.local.set({ refreshOnScan });
      
      startScan(tab.id, highQuality, scanSpeed, refreshOnScan);
    });
  });

  function startScan(tabId, highQuality, scanSpeed, refreshOnScan) {
    chrome.storage.local.set({ 
      stopScan: false,
      highQualityMode: highQuality,
      scanSpeed: scanSpeed,
      refreshOnScan: refreshOnScan
    });

    const sendScanMessage = () => {
      chrome.tabs.sendMessage(tabId, { 
        action: "scanFlipbookProgressive",
        highQuality: highQuality,
        scanSpeed: scanSpeed
      }, (response) => {
        // Con libri molto lunghi la risposta può non arrivare o essere troncata
        if (chrome.runtime.lastError) return;
        if (response && Array.isArray(response.images) && response.images.length) {
          const preview = document.getElementById('preview');
          const frag = document.createDocumentFragment();
          for (const src of response.images) {
            if (urlSeenInPopup.has(src) || window.__thumbSeen.has(src)) continue;
            if (typeof src === 'string' && src.startsWith('data:')) {
              window.__thumbSeen.add(src);
            } else {
              urlSeenInPopup.add(src);
            }
            flipbookImages.push(src);
            const img = document.createElement('img');
            img.src = src;
            img.loading = 'lazy';
            img.decoding = 'async';
            img.style.border = '2px solid #444';
            img.style.boxSizing = 'border-box';
            img.style.padding = '2px';
            img.style.background = '#1a1a1a';
            frag.appendChild(img);
          }
          preview.appendChild(frag);
          
          // Salva nello storage per persistenza
          saveImagesToStorage();
        }
      });
    };

    if (refreshOnScan) {
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: () => { window.location.reload(); }
      });

      setTimeout(sendScanMessage, 3200);
    } else {
      setTimeout(sendScanMessage, 150);
    }
  }

  document.getElementById('stop').addEventListener('click', () => {
    chrome.storage.local.set({ stopScan: true });
  });

  // -----------------------------
  // CLEAR BUTTON
  // -----------------------------
  document.getElementById('clear').addEventListener('click', async () => {
    cancelFastScan();
    await chrome.storage.local.set({ stopScan: true });
    if (flipbookImages.length === 0) {
      alert(t('clearNone'));
      return;
    }
    
    const confirmed = confirm(t('clearConfirm', flipbookImages.length));
    if (confirmed) {
      await clearAll();
      const statusEl = document.getElementById('status');
      if (statusEl) {
        statusEl.textContent = t('cleared');
        setTimeout(() => { statusEl.textContent = ''; }, 2000);
      }
    }
  });

  // -----------------------------
  // SAVE PDF
  // -----------------------------
  function getUniquePagesForPdf() {
    const uniquePages = [];
    const seen = new Set();

    for (const src of (flipbookImages || []).filter(Boolean)) {
      if (seen.has(src)) continue;
      seen.add(src);
      uniquePages.push(src);
    }

    return uniquePages;
  }

  document.getElementById('save').addEventListener('click', async () => {
    const pages = getUniquePagesForPdf(); // compatta array sparso + rimuove duplicati identici
    if (!pages.length) {
      alert(t('noImagesPdf'));
      return;
    }

    if (!jsPDF) {
      jsPDF = await loadJsPDF();
      if (!jsPDF) {
        alert(t('pdfLibMissing'));
        return;
      }
    }

    try {
      const autoPageSize = document.getElementById('autoPageSize')?.checked === true;
      await chrome.storage.local.set({ autoPageSize });

      const loadingDiv = createLoadingIndicator(pages.length);
      document.body.appendChild(loadingDiv);
      const progressBar = loadingDiv.querySelector('#pdfProgressBar');
      const progressText = loadingDiv.querySelector('#pdfProgressText');

      let pdf = null;

      for (let i = 0; i < pages.length; i++) {
        try {
          if (progressText) progressText.textContent = t('pdfProcessing', [i + 1, pages.length]);

          const storedPage = await readPage(pages[i]);
          if (!storedPage) continue;
          const loadedImage = await loadImageForPdf(storedPage);
          const imgData = loadedImage.data;
          const fmt = loadedImage.format;
          const imgProps = (pdf || new jsPDF({ unit: 'px', format: [100, 100] })).getImageProperties(imgData);
          const imgW = imgProps.width;
          const imgH = imgProps.height;

          if (autoPageSize) {
            // PDF pages match the captured image proportions/dimensions instead of forcing A4.
            const pageOrientation = imgW >= imgH ? 'landscape' : 'portrait';

            if (!pdf) {
              pdf = new jsPDF({
                orientation: pageOrientation,
                unit: 'px',
                format: [imgW, imgH]
              });
            } else {
              pdf.addPage([imgW, imgH], pageOrientation);
            }

            pdf.setFillColor(255, 255, 255);
            pdf.rect(0, 0, imgW, imgH, 'F');
            pdf.addImage(imgData, fmt, 0, 0, imgW, imgH, undefined, 'FAST');
          } else {
            if (!pdf) {
              const orientation = document.querySelector('input[name="orientation"]:checked').value;
              pdf = new jsPDF({
                orientation: orientation, // 'portrait' o 'landscape'
                unit: 'mm',
                format: 'a4'
              });
            } else {
              pdf.addPage();
            }

            // dimensioni pagina A4
            const pageWidth  = pdf.internal.pageSize.getWidth();
            const pageHeight = pdf.internal.pageSize.getHeight();

            // modalità: 'contain' (adatta senza crop) o 'cover' (riempie con possibile crop)
            const scaleMode = (document.querySelector('input[name="scaleMode"]:checked')?.value) || 'contain';

            // NESSUN MARGINE: il box target è l’intera pagina
            const maxW = pageWidth;
            const maxH = pageHeight;

            // scala: contain = dentro il box, cover = riempie il box
            const scale = (scaleMode === 'cover')
              ? Math.max(maxW / imgW, maxH / imgH)
              : Math.min(maxW / imgW, maxH / imgH);

            const imgWidth  = imgW * scale;
            const imgHeight = imgH * scale;

            // centratura
            const x = (pageWidth  - imgWidth)  / 2;
            const y = (pageHeight - imgHeight) / 2;

            // sfondo bianco a tutta pagina (utile per PNG trasparenti)
            pdf.setFillColor(255, 255, 255);
            pdf.rect(0, 0, pageWidth, pageHeight, 'F');

            pdf.addImage(imgData, fmt, x, y, imgWidth, imgHeight, undefined, 'FAST');
          }

          if (progressBar) progressBar.style.width = `${Math.round(((i + 1) / pages.length) * 100)}%`;
          await new Promise((r) => requestAnimationFrame(r));
        } catch (error) {
          console.error(`Error processing page ${i + 1}:`, error);
          continue;
        }
      }

      if (!pdf) {
        throw new Error(t('pdfNoValid'));
      }

      // Image processing has reached 100%, but jsPDF still has to serialize
      // the complete document. Keep a SECOND, indeterminate progress bar
      // visible throughout this expensive operation.
      const finalizeSection = loadingDiv.querySelector('#pdfFinalizeSection');
      const finalizeText = loadingDiv.querySelector('#pdfFinalizeText');
      const finalizeBar = loadingDiv.querySelector('#pdfFinalizeBar');
      if (progressText) progressText.textContent = t('pdfReadyPages', pages.length);
      if (finalizeSection) finalizeSection.style.display = 'block';
      // Allow the new progress stage to be painted BEFORE synchronous PDF output.
      await new Promise(resolve => setTimeout(resolve, 90));

      if (!isProVersion) addWatermark(pdf);
      if (finalizeText) finalizeText.textContent = t('pdfFinalizing');
      await new Promise(resolve => setTimeout(resolve, 30));
      const blob = pdf.output('blob');
      if (!blob || !blob.size) throw new Error(t('pdfEmpty'));

      if (finalizeBar) {
        finalizeBar.classList.remove('pdf-finalize-busy');
        finalizeBar.style.width = '100%';
        finalizeBar.style.background = '#82c18c';
      }
      if (finalizeText) finalizeText.textContent = t('pdfDownloading');
      saveBlob(blob, 'flipbook.pdf');
      // Chrome doesn't expose disk-download completion to ordinary popup code.
      // The indicator stays visible until the download has been requested.
      await new Promise(resolve => setTimeout(resolve, 900));
      loadingDiv.remove();
    } catch (error) {
      console.error('PDF creation failed:', error);
      alert(t('pdfError', error.message));
      document.getElementById('pdfLoadingDiv')?.remove();
    }
  });

  // -----------------------------
  
  // -----------------------------
document.getElementById('activateLicense').addEventListener('click', async () => {
  const licenseKey = document.getElementById('licenseKey').value.trim().toUpperCase();

  if (licenseKey.startsWith('AFPD') || licenseKey.startsWith('EXT')) {
    isProVersion = true;

    const lic = document.getElementById('licenseSection');
    if (lic) lic.style.display = 'none';

    await chrome.storage.local.set({ isProVersion: true });

    alert(t('licenseOk'));
  } else {
    alert(t('licenseInvalid'));
  }
});

  // -----------------------------
  // Listener messaggi progressivi
  // -----------------------------
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const preview = document.getElementById('preview');

    // crea/inserisce #status se non esiste
    const statusEl = document.getElementById('status') || (function () {
      const d = document.createElement('div');
      d.id = 'status';
      d.className = 'status';
      preview?.parentNode?.insertBefore(d, preview);
      return d;
    })();

    // ---- STATO (fuori dal grid) ----
    if (request.action === 'updateScanningStatus' || request.action === 'scanningStatus') {
      statusEl.textContent = request.page ? t('manualScanning', request.page) : (request.text === 'Activating single page mode…' ? t('activatingSingle') : request.text === 'Single page mode activated' ? t('singleActivated') : request.text || t('manualScanStatus'));
      return;
    }
    if (request.action === 'removeScanningStatus' || request.action === 'scanComplete') {
      statusEl.textContent = '';
      if (request.action === 'scanComplete') flushImagesToStorage();
      return;
    }

    // ---- IMMAGINE SINGOLA PROGRESSIVA ----
    if (request.action === 'pageImage' && request.dataUrl) {
      if (fastScanActive) return; // Ignore late messages from a stopped manual scan.
      // Dedup robusto: controlla sia URL sorgente sia dataURL.
      // Alcune scansioni inviano srcUrl + dataUrl, mentre le immagini salvate in storage
      // vengono ricaricate solo come dataUrl: se controlliamo solo srcUrl, il PDF può duplicare pagine.
      if (request.srcUrl && urlSeenInPopup.has(request.srcUrl)) return;
      if (window.__thumbSeen.has(request.dataUrl)) return;

      if (request.srcUrl) urlSeenInPopup.add(request.srcUrl);
      window.__thumbSeen.add(request.dataUrl);

      const targetIndex = (typeof request.index === 'number') ? request.index : flipbookImages.length;
      enqueuePersistPage(request.dataUrl, targetIndex).then((ref) => appendPreview(ref, targetIndex))
        .catch(err => console.error('Error persisting scanned page:', err));
      return;
    }

    // ---- RISULTATI PARZIALI (APPEND + riempi array) ----
    if (request.action === 'partialScanResult' && Array.isArray(request.images)) {
      (async () => {
        for (const src of request.images) {
          if (urlSeenInPopup.has(src) || window.__thumbSeen.has(src)) continue;
          if (typeof src === 'string' && src.startsWith('data:')) window.__thumbSeen.add(src);
          else urlSeenInPopup.add(src);
          const idx = flipbookImages.length;
          const ref = await enqueuePersistPage(src, idx);
          await appendPreview(ref, idx);
        }
      })().catch(err => console.error('Error persisting partial result:', err));
      return;
    }
  });

  // ----------------------------------------------------------------------
  // Fast Scan: BookReader image list -> concurrent page fetching -> same
  // per-page durable storage / previews / PDF used by Manual Scan.
  // ----------------------------------------------------------------------
  const fastTab = document.getElementById('fastTab');
  const manualTab = document.getElementById('manualTab');
  const fastPanel = document.getElementById('fastPanel');
  const manualPanel = document.getElementById('manualPanel');
  const fastBtn = document.getElementById('fastScan');
  const fastStopBtn = document.getElementById('fastStop');
  const fastProgressText = document.getElementById('fastProgress');
  const fastProgressBar = document.getElementById('fastProgressBar');

  function selectTab(name) {
    const fast = name === 'fast';
    fastPanel.hidden = !fast;
    manualPanel.hidden = fast;
    fastTab.classList.toggle('active', fast);
    manualTab.classList.toggle('active', !fast);
    fastTab.setAttribute('aria-selected', String(fast));
    manualTab.setAttribute('aria-selected', String(!fast));
    chrome.storage.local.set({ archivePdfSelectedTab: name }).catch(console.warn);
  }
  fastTab.addEventListener('click', () => selectTab('fast'));
  manualTab.addEventListener('click', () => selectTab('manual'));
  const { archivePdfSelectedTab } = await chrome.storage.local.get('archivePdfSelectedTab');
  selectTab(archivePdfSelectedTab === 'manual' ? 'manual' : 'fast');

  function showFastProgress(message, completed = 0, total = 0) {
    fastProgressText.textContent = message;
    fastProgressBar.style.width = total > 0 ? `${Math.min(100, Math.round(100 * completed / total))}%` : '0%';
  }

  function cancelFastScan() {
    if (!fastScanActive) return;
    fastRunId++;
    fastScanActive = false;
    fastStopBtn.disabled = true;
    fastBtn.disabled = false;
    showFastProgress(t('fastStopped', [fastCompleted, fastTotal]), fastCompleted, fastTotal);
  }
  fastStopBtn.addEventListener('click', cancelFastScan);

  function tabMessage(tabId, message, timeoutMs = 55000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error(t('requestTimeout'))); }
      }, timeoutMs);
      chrome.tabs.sendMessage(tabId, message, response => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else if (!response?.ok) reject(new Error(response?.error || t('noBookReaderResponse')));
        else resolve(response);
      });
    });
  }

  fastBtn.addEventListener('click', async () => {
    if (fastScanActive) return;
    fastScanActive = true;
    const thisRun = ++fastRunId;
    fastBtn.disabled = true;
    fastStopBtn.disabled = false;
    fastCompleted = 0;
    fastTotal = 0;
    showFastProgress(t('fastReading'));
    let errors = 0;
    let captured = 0;
    let firstError = '';
    try {
      const tabs = await chrome.tabs.query({ active:true, currentWindow:true });
      const tab = tabs[0];
      if (!tab?.id || !/^https:\/\/archive\.org\/(details|embed)\//.test(tab.url || '')) {
        throw new Error(t('fastOpenBook'));
      }
      // Check the visible Archive.org lending controls before starting Fast Scan.
      // Do not infer this from 'protected' metadata: a book can remain protected
      // even during an active, authorized loan.
      const borrowCheck = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          // Archive.org action buttons may live in nested open Shadow DOMs.
          const roots = [document];
          for (let i = 0; i < roots.length; i++) {
            for (const el of roots[i].querySelectorAll('*')) {
              if (el.shadowRoot) roots.push(el.shadowRoot);
            }
          }
          const isVisible = el => {
            if (!el || el.closest('[hidden], [aria-hidden="true"]')) return false;
            const st = getComputedStyle(el);
            return st.display !== 'none' && st.visibility !== 'hidden'
              && el.getClientRects().length > 0;
          };
          const getLabel = el => (el.getAttribute('aria-label') || el.value || el.innerText || el.textContent || '')
            .replace(/\s+/g, ' ').trim();
          const controls = roots.flatMap(root => Array.from(root.querySelectorAll(
            '.actiongroup button.ia-button, button, a, [role="button"], input[type="button"], input[type="submit"]'
          ))).filter(isVisible);
          const hasReturn = controls.some(el => /^(?:return(?: this)? book|return loan|renew(?: this)? loan|extend(?: this)? loan)$/i.test(getLabel(el)));
          const hasBorrow = controls.some(el => /^(?:borrow|borrow this book|borrow book|borrow for \d+ (?:hour|hours|day|days))$/i.test(getLabel(el)));
          return { needsBorrow: hasBorrow && !hasReturn };
        }
      });
      if (borrowCheck?.[0]?.result?.needsBorrow) {
        showFastProgress(t('borrowNeeded'));
        return;
      }
      // Stop any manual scan before using the shared persisted image list.
      await chrome.storage.local.set({ stopScan: true });
      // Re-injection also supports tabs opened before the extension was installed/updated.
      await chrome.scripting.executeScript({ target:{ tabId:tab.id }, files:['fast-capture.js'] });
      const { pages, title } = await tabMessage(tab.id, {action:'archiveFastList'}, 35000);
      if (thisRun !== fastRunId) return;
      if (!pages?.length) throw new Error(t('noPages'));
      await clearAll();
      if (thisRun !== fastRunId) return;
      await chrome.storage.local.set({ archivePdfBookTitle: title || 'Archive Book' });
      fastTotal = pages.length;
      showFastProgress(t('fastDownloading', [0, fastTotal]), 0, fastTotal);
      const concurrency = 3;
      let nextIndex = 0;
      const workers = Array.from({length:Math.min(concurrency,pages.length)}, async () => {
        while (thisRun === fastRunId) {
          const index = nextIndex++;
          if (index >= pages.length) break;
          try {
            let dataUrl;
            for (let attempt=0;attempt<2;attempt++) {
              try {
                const result = await tabMessage(tab.id,{action:'archiveFastImage',url:pages[index].url},55000);
                dataUrl = result.dataUrl;
                break;
              } catch (e) {
                if (attempt===1 || /protected|unsupported|inaccessible/i.test(e.message)) throw e;
                await new Promise(r=>setTimeout(r,800));
              }
            }
            if (thisRun !== fastRunId) break;
            // Only store real downloaded image bytes; URL-only storage would not survive restricted sessions.
            const key = await enqueuePersistPage(dataUrl, index);
            if (thisRun !== fastRunId) break;
            await appendPreview(key, index);
            captured++;
          } catch (err) {
            errors++;
            if (!firstError) firstError = err.message;
            console.warn('Fast Scan page', index+1, err);
          }
          if (thisRun === fastRunId) {
            fastCompleted++;
            showFastProgress(t('fastDownloaded', [captured, pages.length]) + (errors ? ' • ' + t('fastFailed', errors) : ''), fastCompleted, pages.length);
          }
        }
      });
      await Promise.all(workers);
      await pageWriteQueue;
      if (thisRun === fastRunId) {
        await writeManifest();
        showFastProgress(
          captured ? t('fastCompleted', [captured, pages.length]) + (errors ? ' (' + t('fastUnavailable', errors) + ')' : '')
                   : t('fastNoDownloaded', firstError || t('notAccessible')),
          fastCompleted, pages.length
        );
      }
    } catch (error) {
      if (thisRun === fastRunId) {
        showFastProgress(t('fastError', error.message));
        console.error('Fast Scan error:', error);
      }
    } finally {
      if (thisRun === fastRunId) {
        fastScanActive = false;
        fastStopBtn.disabled = true;
        fastBtn.disabled = false;
      }
    }
  });

  // ----------------------------------------------------------------------
  // EPUB 3 image-based export. The PDF branch remains unchanged.
  // ----------------------------------------------------------------------
  function escapeXml(value) {
    return String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
  }
  function safeFileName(name) {
    return String(name || 'flipbook').replace(/[\\/:*?"<>|\x00-\x1F]/g,'_').trim().slice(0,95) || 'flipbook';
  }
  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const epubBtn = document.getElementById('saveEpub');
  epubBtn.addEventListener('click', async () => {
    // Wait for fast/manual progressive image writes to finish before exporting.
    await pageWriteQueue;
    const pages = getUniquePagesForPdf();
    if (!pages.length) { alert(t('epubNone')); return; }
    if (typeof JSZip === 'undefined') { alert(t('epubLibMissing')); return; }
    epubBtn.disabled = true;
    const popupStatus = document.getElementById('status');
    const {archivePdfBookTitle} = await chrome.storage.local.get('archivePdfBookTitle');
    const title = archivePdfBookTitle || 'Archive Book';
    const zip = new JSZip();
    try {
      zip.file('mimetype','application/epub+zip',{compression:'STORE'});
      zip.file('META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
      const manifest = ['<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'];
      const spine = [];
      const navigation = [];
      let added=0;
      for (let i=0;i<pages.length;i++) {
        if (popupStatus) popupStatus.textContent=t('epubPreparing', [i+1, pages.length]);
        try {
          const stored = await readPage(pages[i]);
          if (!stored) continue;
          const image = await loadImageForPdf(stored);
          const mediaType=image.format === 'PNG' ? 'image/png' : 'image/jpeg';
          const ext=image.format === 'PNG' ? 'png' : 'jpg';
          const seq=String(++added).padStart(5,'0');
          const imagePath=`images/page-${seq}.${ext}`;
          const pagePath=`pages/page-${seq}.xhtml`;
          if (typeof image.data==='string' && image.data.startsWith('data:')) {
            zip.file(`OEBPS/${imagePath}`,image.data.split(',')[1],{base64:true});
          } else {
            zip.file(`OEBPS/${imagePath}`,image.data,{binary:true});
          }
          const mark = isProVersion ? '' : '<div class="demo">DEMO VERSION</div>';
          zip.file(`OEBPS/${pagePath}`, `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en"><head><title>Page ${added}</title>
<meta charset="utf-8"/><style>html,body{margin:0;padding:0;background:#fff;width:100%;height:100%;} .sheet{position:relative;width:100%;}img{display:block;width:100%;height:auto;margin:0 auto;} .demo{position:absolute;top:42%;left:0;right:0;transform:rotate(-30deg);text-align:center;color:rgba(0,0,0,.38);font:bold 7vw sans-serif;pointer-events:none;}</style></head>
<body><div class="sheet"><img src="../${imagePath}" alt="Page ${added}"/>${mark}</div></body></html>`);
          manifest.push(`<item id="img-${seq}" href="${imagePath}" media-type="${mediaType}"/>`);
          manifest.push(`<item id="page-${seq}" href="${pagePath}" media-type="application/xhtml+xml"/>`);
          spine.push(`<itemref idref="page-${seq}"/>`);
          navigation.push(`<li><a href="${pagePath}">Page ${added}</a></li>`);
        } catch (error) {
          console.error(`EPUB page ${i+1}:`,error);
        }
        // Yield to the popup; avoid monopolizing the UI while processing images.
        if (i % 5 === 0) await new Promise(r=>setTimeout(r,0));
      }
      if (!added) throw new Error(t('epubNoValid'));
      zip.file('OEBPS/nav.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc" id="toc"><h1>${escapeXml(title)}</h1><ol>${navigation.join('')}</ol></nav></body></html>`);
      const id=(crypto.randomUUID ? crypto.randomUUID() : `book-${Date.now()}`);
      const modified=new Date().toISOString().replace(/\.\d{3}Z$/,'Z');
      zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="en">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">urn:uuid:${id}</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">${modified}</meta></metadata>
<manifest>${manifest.join('')}</manifest><spine>${spine.join('')}</spine></package>`);
      const epub=await zip.generateAsync({type:'blob',mimeType:'application/epub+zip',compression:'DEFLATE',compressionOptions:{level:3}},metadata=>{
        if (popupStatus) popupStatus.textContent=t('epubCreating', Math.round(metadata.percent));
      });
      saveBlob(epub,safeFileName(title)+'.epub');
      if(popupStatus) popupStatus.textContent=t('epubReady', added);
    } catch(error) {
      console.error('EPUB creation failed:',error);
      alert(t('epubError', error.message));
      if(popupStatus) popupStatus.textContent='';
    } finally {
      epubBtn.disabled=false;
    }
  });

});
