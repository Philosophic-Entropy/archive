// background.js (MV3) — rename only Amazon-origin downloads based on BaseFolder from popup

let currentBaseFolder = "AmazonPhotos";

// Load saved base folder at SW start
chrome.storage.local.get({ apbd_base_folder: "AmazonPhotos" }, (res) => {
  currentBaseFolder = String(res.apbd_base_folder || "AmazonPhotos").trim() || "AmazonPhotos";
});

// Receive base folder from popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "SET_BASE_FOLDER") {
    currentBaseFolder = String(msg.baseFolder || "").trim() || "AmazonPhotos";
    chrome.storage.local.set({ apbd_base_folder: currentBaseFolder }, () => {
      sendResponse({ ok: true, base: currentBaseFolder });
    });
    return true; // async
  }
});

function onDetermineFilename(item, suggest) {
  try {
    const url = String(item.finalUrl || item.url || "");
    const initiator = String(item.initiator || "");
    const referrer = String(item.referrer || "");
    const isAmazon =
      /amazon\./i.test(url) || /amazon\./i.test(initiator) || /amazon\./i.test(referrer);

    if (!isAmazon) {
      suggest({ filename: item.filename, conflictAction: "uniquify" });
      return;
    }

    const leaf = String(item.filename || "file").split(/[\\/]/).pop();
    const folder = (currentBaseFolder || "AmazonPhotos").replace(/^\/+|\/+$/g, "");
    const filename = (folder ? folder + "/" : "") + leaf;

    suggest({ filename, conflictAction: "uniquify" });
  } catch (e) {
    suggest({ filename: item.filename, conflictAction: "uniquify" });
  }
}

// Avoid duplicate listeners
try {
  if (chrome.downloads.onDeterminingFilename.hasListener(onDetermineFilename)) {
    chrome.downloads.onDeterminingFilename.removeListener(onDetermineFilename);
  }
} catch {}
chrome.downloads.onDeterminingFilename.addListener(onDetermineFilename);
