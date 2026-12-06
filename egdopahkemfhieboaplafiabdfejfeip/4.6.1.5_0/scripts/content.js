(() => {
  if (window.__APBD_INSTALLED__) return;
  window.__APBD_INSTALLED__ = true;

  const state = { running: false, downloaded: 0, toggledOnce: false, lastKey: null, isPro: false };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ===== PANEL (minimal) =====
  function ensurePanel() {
    const existing = document.getElementById("apbd-panel");
    if (existing) existing.remove();
    const wrap = document.createElement("div");
    wrap.id = "apbd-panel";
    Object.assign(wrap.style, {
      position: "fixed", bottom: "16px", right: "16px", zIndex: "2147483647",
      background: "rgba(17,24,39,.98)", color: "#fff", padding: "12px 14px",
      borderRadius: "12px", boxShadow: "0 10px 30px rgba(0,0,0,.3)",
      fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, Noto Sans, sans-serif",
      minWidth: "220px"
    });
    wrap.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
        <div style="width:10px;height:10px;border-radius:999px;background:#22c55e"></div>
        <div style="font-weight:700">Amazon Photo Bulk Downloader</div>
      </div>
      <div id="apbd-status" style="font-size:13px;font-weight:700">Downloaded: 0</div>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
        <button id="apbd-stop" style="background:#ef4444;border:none;color:#fff;padding:8px 10px;border-radius:10px;font-weight:600;cursor:pointer">Stop</button>
        <button id="apbd-hide" style="background:#374151;border:none;color:#fff;padding:8px 10px;border-radius:10px;font-weight:600;cursor:pointer">Hide</button>
      </div>
    `;
    document.documentElement.appendChild(wrap);
    wrap.querySelector("#apbd-hide").onclick = () => wrap.remove();
    wrap.querySelector("#apbd-stop").onclick = () => { state.running = false; };
    return wrap;
  }
  function updateCounter() {
    const el = document.getElementById("apbd-status");
    if (el) el.textContent = `Downloaded: ${state.downloaded}`;
  }

  // ===== UNLOCK MODAL =====
  // Replace your current showUnlockModal() with this version (adds a Cancel button)
function showUnlockModal() {
  return new Promise((resolve) => {
    let resolved = false;
    const done = (val) => {
      if (resolved) return;
      resolved = true;
      ov.remove();
      resolve(val);
    };

    const ov = document.createElement('div');
    Object.assign(ov.style, {
      position:'fixed', inset:'0', background:'rgba(0,0,0,.55)', zIndex:2147483647,
      display:'flex', alignItems:'center', justifyContent:'center'
    });
    ov.innerHTML = `
      <div style="background:#fff; color:#111827; width:min(92vw, 420px); border-radius:14px; box-shadow:0 20px 60px rgba(0,0,0,.35); overflow:hidden; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto;">
        <div style="padding:14px 16px; background:#111827; color:#fff; font-weight:700;">Unlock PRO</div>
        <div style="padding:16px; display:grid; gap:10px;">
          <div>You reached the FREE limit (25 downloads). Enter your unlock code to continue unlimited, or purchase a code.</div>
          <label style="display:grid; gap:6px; font-size:12px;">
            <span>Unlock code</span>
            <input id="apbd-code" type="text" placeholder="Enter code here" style="padding:10px; border:1px solid #d1d5db; border-radius:10px; font-size:14px;" />
          </label>
          <div id="apbd-err" style="color:#b91c1c; font-size:12px; min-height:16px;"></div>
          <div style="display:flex; gap:10px; justify-content:flex-end; margin-top:6px;">
            <a href="https://store.payproglobal.com/checkout?products[1][id]=118226" target="_blank" rel="noopener" style="text-decoration:none;">
              <button style="background:#374151; color:#fff; border:none; border-radius:10px; padding:10px 12px; font-weight:700; cursor:pointer;">Purchase</button>
            </a>
            <button id="apbd-cancel" style="background:#9ca3af; color:#111827; border:none; border-radius:10px; padding:10px 12px; font-weight:700; cursor:pointer;">Cancel</button>
            <button id="apbd-submit" style="background:#2563eb; color:#fff; border:none; border-radius:10px; padding:10px 12px; font-weight:700; cursor:pointer;">Submit</button>
          </div>
        </div>
      </div>
    `;
    document.documentElement.appendChild(ov);

    const input = ov.querySelector('#apbd-code');
    const err = ov.querySelector('#apbd-err');
    const submit = ov.querySelector('#apbd-submit');
    const cancel = ov.querySelector('#apbd-cancel');

    const check = () => {
      const val = (input.value || "").trim();
      if (val === "AMZ84599215") {
        chrome.storage.local.set({ apbd_is_pro: true }, () => {});
        done(true); // unlock success
      } else {
        err.textContent = "Invalid code. Please try again.";
        input.focus();
      }
    };

    submit.addEventListener('click', check);
    cancel.addEventListener('click', () => done(false)); // close modal without unlocking
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); });

    input.focus();
  });
}


  // ===== HELPERS =====
  function findDownloadButton() {
    const selectors = [
     
'ul.node-options>li>button.download'


    ];
    for (const sel of selectors) {
      const b = document.querySelector(sel);
      if (b && b.offsetParent !== null) return b;
    }
    return null;
  }
  function findNextButton() {
    return document.querySelector('[aria-label="Next"], [aria-label="Successiva"], button[title*="Next"], button[title*="Successiva"]');
  }
  function inViewer() { return !!(document.querySelector('a.next')); }

// Replace your current mediaKeyFromUrl() with this more general version
function mediaKeyFromUrl() {
  const u = new URL(location.href);
  const p = u.pathname;

  // Support gallery / album / people / places / folders (and also "albums" just in case)
  const m = p.match(/\/(gallery|album|albums|people|places|folders)\/([^/?#]+)/i);
  if (m) {
    const cat = m[1].toLowerCase();

    // Start with the first ID after the category
    let id = m[2];

    // If URL has deeper segments (e.g., /album/<albumId>/.../<assetId>), prefer the last id-like token
    const tail = p.slice(m.index + m[0].length);
    const tailSegs = tail.split('/').filter(Boolean);
    if (tailSegs.length) {
      const last = tailSegs[tailSegs.length - 1];
      if (/^[A-Za-z0-9._-]{6,}$/.test(last)) id = last;
    }

    // If there’s an explicit query param for the asset, prefer it
    const qp =
      u.searchParams.get('photoId') ||
      u.searchParams.get('nodeId')  ||
      u.searchParams.get('assetId') ||
      u.searchParams.get('id');
    if (qp) id = qp;

    // Prefix with category so keys don't collide across sections
    return `${cat}:${id}`;
  }

  // Fallback: last id-like path segment, or the whole pathname if nothing matches
  const segs = p.split('/').filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) {
    if (/^[A-Za-z0-9._-]{6,}$/.test(segs[i])) return segs[i];
  }
  return p || null;
}




  async function waitForBack(timeoutMs=8000){
    const t0=Date.now();
    while(Date.now()-t0<timeoutMs){ if(inViewer()) return true; await sleep(100); }
    return false;
  }
  async function openFirstPhoto() {
    if (inViewer()) return true;
    const sels = [
      '.thumbnail-selection-link a.node-link',
      'a.node-link[href^="/photos/"]',
      'a[href^="/photos/"]',
      '[data-testid*="photo"] a',
      '[data-testid*="thumbnail"] a',
      '.photo-grid a',
      '.gallery a'
    ];
    for (const sel of sels) {
      const a = document.querySelector(sel);
      if (a) {
        a.scrollIntoView({ behavior: "instant", block: "center" });
        a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        break;
      }
    }
    return await waitForBack(8000);
  }
  async function clickToggleOnce() {
    if (state.toggledOnce) return true;
    const tries = 15;
    for (let i=0;i<tries && !state.toggledOnce;i++){
      const btn =
        document.querySelector('div.expandable-nav.more > button.toggle') ||
        document.querySelector('div.expandable-nav > button.toggle') ||
        document.querySelector('button.toggle') ||
        document.querySelector('.expandable-nav .toggle');
      if (btn && btn.offsetParent !== null) {
        btn.scrollIntoView({ behavior: "instant", block: "center" });
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        btn.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
        btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        btn.click();
        state.toggledOnce = true;
        return true;
      }
      await sleep(120);
    }
    return false;
  }
  async function downloadCurrent() {
    const btn = findDownloadButton();
    if (!btn) return false;
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    btn.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    btn.click();
    await sleep(120);
    return true;
  }
  async function goNextFast() {
    const before = mediaKeyFromUrl();
    const nxt = findNextButton();
    if (nxt) nxt.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', keyCode: 39, bubbles: true }));
    for (let i=0;i<8;i++){ await sleep(60); const after=mediaKeyFromUrl(); if(before && after && after!==before) return true; }
    return false;
  }

  // ===== MAIN =====
  async function runForever(opts){
    // Load PRO/FREE state
    const conf = await new Promise((resolve)=> chrome.storage.local.get({ apbd_is_pro: false }, resolve));
    state.isPro = !!conf.apbd_is_pro;

    const delayNext = Math.max(100, Math.min((opts && opts.delayMs) || 500, 800));
    if (!(await openFirstPhoto())) return;
    await clickToggleOnce(); await sleep(150);

    state.running = true;
    state.downloaded = 0;
    state.lastKey = null;
    updateCounter();

    while(state.running){
      // FREE limit: 25 per run (until PRO)
if (!state.isPro && state.downloaded >= 25) {
  const ok = await showUnlockModal();
  if (ok) {
    state.isPro = true;
    // assicurati di riapplicare il toggle dopo lo sblocco
    state.toggledOnce = false;
    await sleep(150);
    await clickToggleOnce();
    await sleep(150);
  } else {
    break;
  }
}

      const key = mediaKeyFromUrl();
      if (!key || key !== state.lastKey){
        const ok = await downloadCurrent();
        if (ok){ state.downloaded++; state.lastKey = key || state.lastKey; updateCounter(); }
      }
      await sleep(delayNext);
      await goNextFast();
    }
  }

  async function start(opts){
    ensurePanel();
    state.running = true;
    state.toggledOnce = false;
    state.downloaded = 0;
    state.lastKey = null;
    updateCounter();
    await runForever(opts || {});
  }

  chrome.runtime.onMessage.addListener((msg)=>{
    if (msg && msg.type === "APBD_START") start(msg.settings || {});
  });

  ensurePanel();
  updateCounter();
})();
