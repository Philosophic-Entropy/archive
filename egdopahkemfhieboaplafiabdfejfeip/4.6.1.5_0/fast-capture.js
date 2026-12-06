(() => {
  // Archive.org BookReader metadata-based capture. No page-turning or alteration of manual scanner.
  if (globalThis.__archiveFastCaptureInstalled) return;
  globalThis.__archiveFastCaptureInstalled = true;

  function isArchiveUrl(raw) {
    try { const u = new URL(raw, location.href); return u.protocol === 'https:' && (u.hostname === 'archive.org' || u.hostname.endsWith('.archive.org')); }
    catch { return false; }
  }

  function decodeEntities(value) {
    const el = document.createElement('textarea');
    el.innerHTML = value;
    return el.value;
  }

  function normalizedArchiveUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      let value = raw.trim();
      if (value.startsWith('//')) value = 'https:' + value;
      else if (!/^https?:\/\//i.test(value) && !value.startsWith('/')) {
        value = /^([\w.-]+\.archive\.org)\//i.test(value) ? 'https://' + value : new URL(value, location.href).href;
      }
      const url = new URL(value, location.href);
      if (url.protocol === 'http:') url.protocol = 'https:';
      return isArchiveUrl(url.href) ? url.href : null;
    } catch { return null; }
  }

  function bookIdentifier() {
    const segments = new URL(location.href).pathname.split('/').filter(Boolean);
    if (!['details','embed','stream'].includes(segments[0])) return null;
    const id = segments[1];
    return id && /^[a-zA-Z0-9_\-.]+$/.test(id) ? id : null;
  }

  function getConfig() {
    const input = document.querySelector('input.js-bookreader');
    if (input?.value) {
      for (const raw of [input.value, decodeEntities(input.value)]) {
        try {
          const parsed = JSON.parse(raw);
          const url = normalizedArchiveUrl(parsed.url);
          if (url) return { url, vars: parsed };
        } catch (_) { /* Older pages use entity-escaped JSON. */ }
      }
    }
    // Older details pages serialize IA.vars in an inline script.
    const script = Array.from(document.scripts).find(s => s.textContent?.includes('IA.vars'));
    const varsText = script?.textContent?.match(/IA\.vars\s*=\s*(\{[\s\S]*?\});/)?.[1];
    if (!varsText) return null;
    try {
      const vars = JSON.parse(varsText);
      if (!vars.server || !vars.identifier) return null;
      const params = new URLSearchParams({
        id: vars.identifier, itemPath: vars.itemPath || '', server: vars.server,
        format: 'jsonp', subPrefix: vars.subPrefix || vars.identifier,
        requestUri: '/details/' + vars.identifier
      });
      const url = normalizedArchiveUrl(`https://${vars.server}/BookReader/BookReaderJSIA.php?${params}`);
      return url ? {url,vars} : null;
    } catch { return null; }
  }

  // Parse JSON and JSONP as data; don't execute remote BookReader scripts.
  function parseBookReader(text) {
    if (typeof text !== 'string') throw new Error('Empty BookReader response');
    try { return JSON.parse(text); } catch (_) {}
    const start = text.indexOf('{');
    if (start < 0) throw new Error('BookReader returned non-JSON content');
    let depth = 0, quoted = false, escaped = false;
    for (let i=start; i<text.length; i++) {
      const c = text[i];
      if (escaped) { escaped=false; continue; }
      if (quoted && c === '\\') { escaped=true; continue; }
      if (c === '"') { quoted=!quoted; continue; }
      if (!quoted) {
        if (c === '{') depth++;
        if (c === '}' && --depth === 0) return JSON.parse(text.slice(start,i+1));
      }
    }
    throw new Error('Incomplete BookReader response');
  }

  async function readBookData(url) {
    const safeUrl=normalizedArchiveUrl(url);
    if (!safeUrl) throw new Error('BookReader metadata is not hosted on archive.org');
    const res=await fetch(safeUrl,{credentials:'include',cache:'no-store'});
    if (!res.ok) throw new Error(`Metadata HTTP ${res.status}`);
    return parseBookReader(await res.text());
  }

  // BookReaderJSIA, BookReaderJSON and IA book manifests represent the same
  // pages differently. Resolve real leaf numbers rather than guessing a range.
  function extractPages(data, configVars={}) {
    const candidates=[];
    const visited=new Set();
    const nodeQueue=[{node:data,depth:0}];
    while(nodeQueue.length) {
      const {node,depth}=nodeQueue.shift();
      if (!node || typeof node!=='object' || visited.has(node) || depth>7) continue;
      visited.add(node);
      if(Array.isArray(node)) {
        const flattened=node.flat(2);
        const valid=flattened.filter(p=>p && typeof p==='object' && !Array.isArray(p)
          && (p.leafNum!=null || p.uri || p.imageUrl || p.url || p.pageUrl));
        if(valid.length) candidates.push({kind:'pages',list:valid,depth});
        if(depth<7) node.slice(0,12).forEach(v=>nodeQueue.push({node:v,depth:depth+1}));
      } else {
        if(Array.isArray(node.leafNums) && node.leafNums.length) {
          const leafs=node.leafNums.map((v,i)=>({leafNum:v,pageNum:node.pageNums?.[i]??i+1}));
          candidates.push({kind:'leaves',list:leafs,depth,info:node});
        }
        const priority=['data','brOptions','pages','pageData','page','pageList','images','bookData','manifest'];
        for(const k of priority) if(node[k] && typeof node[k]==='object') nodeQueue.push({node:node[k],depth:depth+1});
      }
    }
    candidates.sort((a,b)=>b.list.length-a.list.length || a.depth-b.depth);
    if(!candidates.length) return [];
    const picked=candidates[0];

    const infoCandidates=[
      picked.info,
      data?.data?.brOptions, data?.brOptions,
      data?.data?.bookData, data?.data,
      data?.bookData, data,
      configVars
    ];
    // Choose each field independently (the manifest often contains just leafNums,
    // while server, zip and prefix reside in brOptions).
    const getOpt=(name)=>infoCandidates.find(x=>x && x[name]!=null)?.[name];
    let server=getOpt('server');
    let zip=getOpt('zip');
    let subPrefix=getOpt('subPrefix')||getOpt('identifier')||getOpt('itemId');
    let fmt=String(getOpt('imageFormat')||'').toLowerCase();
    if(!fmt){
      const zipMatch=String(zip||'').match(/_(jp2|jpg|jpeg|tif|tiff)\.(?:zip|tar)$/i);
      fmt=zipMatch ? zipMatch[1].toLowerCase() : 'jp2';
    }
    if(fmt==='jpeg')fmt='jpg';
    if(fmt==='tiff')fmt='tif';
    const host=normalizedArchiveUrl(typeof server==='string' ? (server.startsWith('http')?server:'https://'+server) : '');
    server=host ? new URL(host).hostname : null;
    const result=[];
    const seen=new Set();
    for(const page of picked.list) {
      if (page.hidden || page.addToAccessFormats===false) continue;
      const direct=normalizedArchiveUrl(page.uri||page.imageUrl||page.pageUrl||page.url);
      const leaf=page.leafNum;
      let url=direct;
      if (server && zip && subPrefix && leaf!=null && /^\d+$/.test(String(leaf))) {
        const file=`${subPrefix}_${fmt}/${subPrefix}_${String(leaf).padStart(4,'0')}.${fmt}`;
        const params=new URLSearchParams({zip:String(zip),file,id:String(subPrefix),scale:'1',rotate:'0'});
        url=`https://${server}/BookReader/BookReaderImages.php?${params}`;
      }
      if(url && isArchiveUrl(url) && !seen.has(url)) {
        seen.add(url);
        result.push({url,pageNum:page.pageNum??result.length+1});
      }
    }
    return result;
  }
  
  // Stessa logica di content.js: la chiave AES è il path dell'URL (senza host),
// il counter viene dal header X-Obfuscate come base64. SHA-1 della chiave,
// primi 16 byte come chiave AES-CTR a 64 bit di counter.
async function decryptImageBuffer(buffer, aesKey, counter) {
  const aesKeyArr = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(aesKey)
  );

  const key = await crypto.subtle.importKey(
    "raw",
    aesKeyArr.slice(0, 16),
    "AES-CTR",
    false,
    ["decrypt"]
  );

  const counterBytes = new Uint8Array(
    atob(counter).split('').map(char => char.charCodeAt(0))
  );

  return await crypto.subtle.decrypt(
    {
      name: "AES-CTR",
      length: 64,
      counter: counterBytes,
    },
    key,
    buffer
  );
}
  

  async function getPageList() {
    const cfg=getConfig();
    if(!cfg) throw new Error('BookReader information unavailable. Open the book details page.');
    const errors=[];
    let result=null;
    let pages=[];
    try {
      result=await readBookData(cfg.url);
      pages=extractPages(result,cfg.vars);
    } catch(e) {errors.push(`BookReader: ${e.message}`);}

    // Current BookReader versions can publish metadata without the nested
    // data.data page array. Try the separate JSON book manifest endpoint.
    if(!pages.length) {
      const cfgUrl=new URL(cfg.url);
      const opts=[result?.data?.brOptions,result?.brOptions,result?.data,result,cfg.vars];
      const opt=(name)=>opts.find(o=>o && o[name]!=null)?.[name];
      const identifier=cfgUrl.searchParams.get('id')||cfgUrl.searchParams.get('itemId')
        ||opt('identifier')||opt('itemId')||bookIdentifier();
      let server=cfgUrl.searchParams.get('server')||opt('server');
      let itemPath=cfgUrl.searchParams.get('itemPath')||opt('itemPath')||opt('dir');
      // Some BookReader configurations include the ZIP's absolute data-node
      // path but omit itemPath. The directory component is the correct path.
      if (!itemPath) {
        const zip=opt('zip');
        if (typeof zip==='string' && zip.startsWith('/') && zip.lastIndexOf('/')>0)
          itemPath=zip.slice(0,zip.lastIndexOf('/'));
      }
      const validServer=(s)=>typeof s==='string' && /^(?:[a-z0-9-]+\.)+archive\.org$/i.test(s);
      if (server && typeof server==='string' && server.startsWith('https://')) {
        try { server=new URL(server).hostname; } catch {server=null;}
      }
      if ((!validServer(server)||!itemPath) && identifier) {
        try {
          const meta=await readBookData(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
          if(!validServer(server))server=meta.server;
          if(!itemPath)itemPath=meta.dir;
        } catch(e) {errors.push(`Item metadata: ${e.message}`);}
      }
      if (identifier && validServer(server) && itemPath) {
        const args=new URLSearchParams({server,itemPath,itemId:identifier});
        const manifestUrl=`https://${server}/BookReader/BookReaderJSON.php?${args}`;
        try {
          const manifest=await readBookData(manifestUrl);
          pages=extractPages(manifest,{...cfg.vars,identifier,server});
        } catch(e) {errors.push(`Book manifest: ${e.message}`);}
      }
    }
    if (!pages.length) {
      const hint=errors.length ? ' ('+errors.join('; ').slice(0,230)+')' : '';
      throw new Error('No page list in BookReader metadata or book manifest'+hint+'. Try Manual Scan.');
    }
    const title=document.querySelector('span.breaker-breaker[itemprop="name"]')?.textContent?.trim()
      ||cfg.vars?.title||document.querySelector('meta[property="og:title"]')?.content
      ||document.title||'Archive Book';
    return {pages,title:String(title).slice(0,200)};
  }

async function getPageImage(url) {
  if (!isArchiveUrl(url)) throw new Error('Invalid image origin');
  const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  // Prendiamo l'header come in content.js riga ~467
  const obfuscationHeader = res.headers.get('X-Obfuscate');

  let bytes = new Uint8Array(await res.arrayBuffer());

  // Invece di lanciare, decodifichiamo i primi 1024 byte (come in content.js)
  if (obfuscationHeader) {
    const [version, counter] = obfuscationHeader.split('|');
    if (version !== '1') {
      console.warn('X-Obfuscate version non supportata:', version);
    } else if (counter) {
      try {
        // La chiave è il path dell'URL (es. /BookReader/BookReaderImages.php?...)
        const aesKey = url.replace(/https?:\/\/.*?\//, '/');

        const decrypted = await decryptImageBuffer(
          bytes.slice(0, 1024).buffer, // stesso "slice(0,1024)" di content.js
          aesKey,
          counter
        );

        // Riscriviamo solo i primi 1024 byte (come in content.js)
        bytes.set(new Uint8Array(decrypted), 0);
      } catch (e) {
        throw new Error(`Decryption failed: ${e.message}`);
      }
    }
  }

  // Verifiche magic bytes: identiche a prima
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png  = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (!jpeg && !png) {
    throw new Error('Image is inaccessible or uses an unsupported format');
  }

  const type = png ? 'image/png' : 'image/jpeg';
  const chunk = 32768;
  let binary = '';
  for (let pos = 0; pos < bytes.length; pos += chunk) {
    binary += String.fromCharCode(...bytes.subarray(pos, pos + chunk));
  }
  return `data:${type};base64,${btoa(binary)}`;
}


  chrome.runtime.onMessage.addListener((request,sender,reply)=>{
    if(request.action==='archiveFastList') {
      getPageList().then(result=>reply({ok:true,...result})).catch(e=>reply({ok:false,error:e.message}));
      return true;
    }
    if(request.action==='archiveFastImage') {
      getPageImage(request.url).then(dataUrl=>reply({ok:true,dataUrl})).catch(e=>reply({ok:false,error:e.message}));
      return true;
    }
  });
})();
