// === DEDUP PER URL (aggiunta) ===
const __seenUrl = new Set();

async function scanAllFlipbookPages(highQuality = false, scanSpeed = 1100, progressiveOnly = false) {
  try { chrome.runtime.sendMessage({ action: 'scanningStatus', text: 'Scanning…' }); } catch(e) {}
  
  // Se modalità high quality, attiva single page view
  if (highQuality) {
    try {
      chrome.runtime.sendMessage({ action: 'scanningStatus', text: 'Activating single page mode…' });
      
      // Cerca il pulsante per la visualizzazione singola pagina
      const singlePageBtn = document.querySelector('button.BRicon.onepg');
      if (singlePageBtn) {
        singlePageBtn.click();
        // Attendi che la modalità sia attivata
        await new Promise(r => setTimeout(r, 1500));
        chrome.runtime.sendMessage({ action: 'scanningStatus', text: 'Single page mode activated' });
      } else {
        console.log('Single page button not found, proceeding with default mode');
      }
    } catch(e) {
      console.error('Error activating single page mode:', e);
    }
  }
  
  const images = []; // retained only for legacy non-progressive callers
  const seenFingerprints = new Set();
  let emittedCount = 0;
  let pageNumber = 1;
  let maxRepeats = 3;
  let repeatCount = 0;
  let lastImageSet = [];

  while (repeatCount < maxRepeats) {
    // Controlla se l'utente ha richiesto l'interruzione
    const stopScan = await new Promise(resolve => {
      chrome.storage.local.get('stopScan', data => {
        resolve(data.stopScan);
      });
    });
    
    if (stopScan) {
      console.log('Scan stopped by user');
      chrome.runtime.sendMessage({ action: "removeScanningStatus" });
      if (!progressiveOnly) chrome.runtime.sendMessage({ action: 'partialScanResult', images });
      return images;
    }

    chrome.runtime.sendMessage({ 
      action: "updateScanningStatus", 
      page: pageNumber 
    });

    console.log(`Scanning page ${pageNumber}...`);
    
    // In modalità high quality usa un delay più lungo per permettere il caricamento completo
    const initialDelay = highQuality ? Math.max(scanSpeed, 1200) : Math.max(scanSpeed * 0.6, 500);
    await new Promise(r => setTimeout(r, initialDelay));

    const pageImgs = document.querySelectorAll('img.BRpageimage, canvas');
    const currentImageSet = [];

    for (const el of pageImgs) {
      try {
        // --- dedup SOLO via URL per <img> ---
        let srcUrl = null;
        if (el.tagName && el.tagName.toLowerCase() === 'img') {
          const raw = el.currentSrc || el.src || '';
          srcUrl = normalizeUrl(raw);
          if (srcUrl && __seenUrl.has(srcUrl)) {
            continue; // già vista, salta
          }
        }

        const imageData = await getImageData(el);
        if (!imageData) continue;

        // Keep only a compact fingerprint for non-URL canvas/blob pages in progressive mode.
        // This prevents the content script from holding a second full copy of hundreds of images.
        const fingerprint = srcUrl || fingerprintDataUrl(imageData);
        currentImageSet.push(fingerprint);

        const alreadySeen = srcUrl ? __seenUrl.has(srcUrl) : seenFingerprints.has(fingerprint);
        if (!alreadySeen) {
          if (!progressiveOnly) images.push(imageData);
          const outIndex = progressiveOnly ? emittedCount++ : images.length - 1;
          console.log(`Added page ${pageNumber}`);
          try {
            chrome.runtime.sendMessage({
              action: 'pageImage',
              index: outIndex,
              dataUrl: imageData,
              srcUrl
            });
          } catch(e) {}

          if (srcUrl) __seenUrl.add(srcUrl);
          else seenFingerprints.add(fingerprint);
        }
      } catch (error) {
        console.error(`Error processing image:`, error);
      }
    }

    // Controlla se siamo bloccati su pagine duplicate
    if (arraysEqual(currentImageSet, lastImageSet)) {
      repeatCount++;
      console.log(`Possible end detected (${repeatCount}/${maxRepeats})`);
    } else {
      repeatCount = 0;
      lastImageSet = currentImageSet;
    }

    pageNumber++;
    await simulateRightArrow();
    
    // Usa la velocità parametrizzata per il delay tra pagine
    await new Promise(r => setTimeout(r, scanSpeed));
  }

  console.log('Scan completed. Pages found:', progressiveOnly ? emittedCount : images.length);
  chrome.runtime.sendMessage({ action: 'scanComplete' });
  chrome.runtime.sendMessage({ action: "removeScanningStatus" });
  return images;
}

async function getImageData(element) {
  try {
    if (element.tagName.toLowerCase() === 'canvas') {
      return await canvasToDataURL(element);
    }
    
    if (element.tagName.toLowerCase() === 'img') {
      const src = element.getAttribute('src');
      
      if (src?.startsWith('blob:')) {
        return await convertBlobImage(element);
      }
      
      if (src && !src.startsWith('blob:')) {
        return normalizeUrl(src); // torniamo la URL normalizzata (serve per dedup + anteprima)
      }
    }
    
    return null;
  } catch (error) {
    console.error('Error processing element:', error);
    return null;
  }
}

async function convertBlobImage(imgElement) {
  return new Promise((resolve) => {
    try {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      
      canvas.width = imgElement.naturalWidth || imgElement.width;
      canvas.height = imgElement.naturalHeight || imgElement.height;
      
      ctx.drawImage(imgElement, 0, 0);
      const dataURL = canvas.toDataURL('image/jpeg', 0.95);
      
      // Clean up
      canvas.width = 1;
      canvas.height = 1;
      
      resolve(dataURL);
    } catch (error) {
      console.error('Blob conversion failed:', error);
      resolve(null);
    }
  });
}

async function canvasToDataURL(canvas) {
  try {
    return canvas.toDataURL('image/png');
  } catch (error) {
    console.error('Canvas conversion failed:', error);
    return null;
  }
}

function normalizeUrl(url) {
  if (!url) return null;
  
  try {
    if (url.startsWith('./')) {
      return new URL(url, window.location.href).href;
    } else if (url.startsWith('/')) {
      return new URL(url, window.location.origin).href;
    } else if (!/^https?:/i.test(url)) {
      return new URL(url, window.location.origin).href;
    }
    return url;
  } catch {
    return null;
  }
}

async function simulateRightArrow() {
  return new Promise(resolve => {
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      code: 'ArrowRight',
      keyCode: 39,
      which: 39,
      bubbles: true
    }));
    setTimeout(resolve, 50);
  });
}

function fingerprintDataUrl(value) {
  if (typeof value !== 'string') return String(value);
  // Fast bounded fingerprint: enough for duplicate/end detection without retaining MB-sized strings.
  const len = value.length;
  const step = Math.max(1, Math.floor(len / 32));
  let h = 2166136261 >>> 0;
  for (let i = 0; i < len; i += step) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${len}:${h.toString(16)}`;
}

function arraysEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((val, i) => val === b[i]);
}

// Gestione dei messaggi dall'estensione
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "scanFlipbook" || request.action === "scanFlipbookProgressive") {
    const highQuality = request.highQuality || false;
    const scanSpeed = request.scanSpeed || 1100;
    const progressiveOnly = request.action === "scanFlipbookProgressive";
    scanAllFlipbookPages(highQuality, scanSpeed, progressiveOnly).then(images => {
      // Legacy compatibility only: progressive mode never sends the full page array back.
      try { if (!progressiveOnly) sendResponse({ images }); } catch(e){}
    });
    return true;
  }
});
