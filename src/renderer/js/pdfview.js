/* PDF 阅读：用 pdf.js 自己渲染，不用 Chromium 内嵌插件。
   内嵌插件是独立进程，页面拿不到它的选区，右键也收不到；换成 pdf.js 后正文是普通 DOM——能选中、
   能右键、能高亮，和 EPUB 的交互一致。
   两种模式：
   - paged：一次一页（翻页手感）
   - scroll：所有页竖着排成一条，滚轮无缝上下滚（只渲染视口附近的几页，滚远了释放，896 页也不吃内存） */
(function () {
  const HOST_ID = 'pdf-host';
  const KEEP = 2;                 // 视口前后各留几页不释放
  let doc = null, pages = 0, zoom = 1, mode = 'paged';
  let page = 1, outline = null, marksFn = null, onPageCb = null;
  let sizes = [];                 // 每页 [x0,y0,x1,y1]
  let holders = [];               // 滚动模式下每页的占位
  let live = new Map();           // 已渲染的页
  let offs = [];                  // 每页顶端在滚动容器里的偏移（含页间距）
  let scrollRaf = 0, seq = 0, laying = false;

  pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';

  const $ = (id) => document.getElementById(id);
  const host = () => $('pdf-host');
  const scroller = () => $('pdf-scroll');
  const pageBox = () => $('pdf-page');

  function availWidth() {
    const s = scroller();
    return Math.max(220, (s ? s.clientWidth : 800) - 48);
  }

  function scaleFor(sz) {
    return (availWidth() / sz[2]) * (zoom || 1);
  }

  function heightFor(n) {
    const sz = sizes[n - 1];
    return sz ? Math.round(sz[3] * scaleFor(sz)) : 600;
  }

  const GAP = 18;
  /* 每页顶端偏移：滚动定位、页码判断都靠它，比 offsetTop 稳（flex 布局里 offsetParent 不是滚动容器） */
  function computeOffsets() {
    offs = new Array(pages);
    let y = 0;
    for (let i = 0; i < pages; i++) { offs[i] = y; y += heightFor(i + 1) + GAP; }
  }

  /* 当前视口应该渲染哪几页：视口内 + 前后各 KEEP 页缓冲 */
  function visibleRange() {
    const s = scroller();
    if (!s || !offs.length) return [1, 0];
    const top = s.scrollTop, bottom = top + s.clientHeight;
    let first = pages, last = 1;
    for (let i = 0; i < pages; i++) {
      const h = heightFor(i + 1);
      if (offs[i] + h >= top && offs[i] <= bottom) { if (i + 1 < first) first = i + 1; if (i + 1 > last) last = i + 1; }
    }
    return [Math.max(1, first - KEEP), Math.min(pages, last + KEEP)];
  }

  function pageAt(centerY) {
    let n = 1;
    for (let i = 0; i < pages; i++) { if (offs[i] <= centerY) n = i + 1; else break; }
    return n;
  }

  /* ---------------- 分页模式 ---------------- */
  function mountPaged() {
    host().innerHTML =
      '<div class="pdf-note"><span id="pdf-note-title">PDF</span><span id="pdf-note-hint">翻页与缩放在阅读区内完成</span></div>' +
      '<div class="pdf-scroll pdf-paged" id="pdf-scroll">' +
        '<div class="pdf-page" id="pdf-page">' +
          '<canvas id="pdf-canvas"></canvas>' +
          '<div class="textLayer" id="pdf-text"></div>' +
          '<div class="pdf-marks" id="pdf-marks"></div>' +
        '</div>' +
      '</div>' +
      '<div class="pdf-hud" id="pdf-hud"></div>';
    holders = [];
    live = new Map();
  }

  async function drawPaged(n) {
    if (!doc) return;
    n = Math.max(1, Math.min(n || 1, pages));
    const my = ++seq;
    const pg = await doc.getPage(n);
    if (my !== seq) return;
    page = n;

    const vp = pg.getViewport({ scale: scaleFor(pg.view) });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cv = $('pdf-canvas');
    cv.width = Math.floor(vp.width * dpr);
    cv.height = Math.floor(vp.height * dpr);
    cv.style.width = Math.floor(vp.width) + 'px';
    cv.style.height = Math.floor(vp.height) + 'px';

    const box = pageBox();
    box.style.width = Math.floor(vp.width) + 'px';
    box.style.height = Math.floor(vp.height) + 'px';

    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    await pg.render({ canvasContext: ctx, viewport: vp }).promise;
    if (my !== seq) return;

    const layer = $('pdf-text');
    layer.innerHTML = '';
    layer.style.setProperty('--scale-factor', String(vp.scale));
    layer.style.width = Math.floor(vp.width) + 'px';
    layer.style.height = Math.floor(vp.height) + 'px';
    const tc = await pg.getTextContent();
    if (my !== seq) return;
    const tl = pdfjsLib.renderTextLayer({ textContent: tc, container: layer, viewport: vp, textDivs: [], enhanceTextSelection: true });
    if (tl && tl.promise) await tl.promise;

    renderMarks(box);
    updateHud();
    if (onPageCb) onPageCb(page, pages);
  }

  /* ---------------- 滚动模式 ---------------- */
  function mountScroll() {
    host().innerHTML = '<div class="pdf-note"><span id="pdf-note-title">PDF</span><span id="pdf-note-hint">上下滚动阅读，Ctrl+滚轮缩放</span></div>' +
      '<div class="pdf-scroll pdf-flow" id="pdf-scroll"></div>' +
      '<div class="pdf-hud" id="pdf-hud"></div>';
    // 先把容器插进 DOM，拿到真实宽度再算每页高度，否则占位高度会按默认宽度算、滚动位置全乱
    const s = scroller();
    const frag = document.createDocumentFragment();
    for (let i = 1; i <= pages; i++) {
      const d = document.createElement('div');
      d.className = 'pdf-holder';
      d.dataset.page = String(i);
      d.innerHTML = '<canvas></canvas><div class="textLayer"></div><div class="pdf-marks"></div>';
      frag.appendChild(d);
    }
    s.appendChild(frag);
    holders = [...s.querySelectorAll('.pdf-holder')];
    live = new Map();
    computeOffsets();
    holders.forEach((h, i) => { h.style.height = heightFor(i + 1) + 'px'; });
    s.scrollTop = 0;
    page = 1;
    updateHud();
    s.addEventListener('scroll', onScroll, { passive: true });
    updateVisible();
  }

  /* 只渲染视口附近的页，滚远了释放 canvas（896 页全渲染会吃光内存） */
  function updateVisible() {
    if (mode !== 'scroll' || !holders.length) return;
    const [a, b] = visibleRange();
    for (let n = a; n <= b; n++) if (holders[n - 1].dataset.ready !== '1') renderPage(n);
    live.forEach((holder, n) => {
      if (n < a - KEEP || n > b + KEEP) releasePage(n);
    });
  }

  function releasePage(n) {
    const holder = holders[n - 1];
    if (!holder) return;
    holder.querySelector('canvas').width = 0;
    holder.querySelector('canvas').height = 0;
    holder.querySelector('.textLayer').innerHTML = '';
    holder.querySelector('.pdf-marks').innerHTML = '';
    holder.dataset.ready = '0';
    live.delete(n);
  }

  async function renderPage(n) {
    const holder = holders[n - 1];
    if (!holder || holder.dataset.ready === '1') return;
    holder.dataset.ready = '1';
    const cv = holder.querySelector('canvas');
    const layer = holder.querySelector('.textLayer');
    try {
      const pg = await doc.getPage(n);
      const vp = pg.getViewport({ scale: scaleFor(pg.view) });
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.floor(vp.width * dpr);
      cv.height = Math.floor(vp.height * dpr);
      cv.style.width = Math.floor(vp.width) + 'px';
      cv.style.height = Math.floor(vp.height) + 'px';
      const ctx = cv.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      await pg.render({ canvasContext: ctx, viewport: vp }).promise;

      layer.innerHTML = '';
      layer.style.setProperty('--scale-factor', String(vp.scale));
      layer.style.width = Math.floor(vp.width) + 'px';
      layer.style.height = Math.floor(vp.height) + 'px';
      const tc = await pg.getTextContent();
      const tl = pdfjsLib.renderTextLayer({ textContent: tc, container: layer, viewport: vp, textDivs: [], enhanceTextSelection: true });
      if (tl && tl.promise) await tl.promise;

      renderMarks(holder);
      live.set(n, holder);
    } catch (err) {
      holder.dataset.ready = '0';
    }
  }

  function onScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const s = scroller();
      if (!s || mode !== 'scroll' || laying) return;
      updateVisible();
      const cur = pageAt(s.scrollTop + s.clientHeight / 2);
      if (cur !== page) {
        page = cur;
        updateHud();
        if (onPageCb) onPageCb(page, pages);
      }
    });
  }

  /* ---------------- 公共 ---------------- */
  function updateHud() {
    const el = $('pdf-hud');
    if (el) el.textContent = '第 ' + page + ' / ' + pages + ' 页';
  }

  function renderMarks(box) {
    const target = box || (mode === 'paged' ? pageBox() : holders[page - 1]);
    if (!target) return;
    const mk = target.querySelector('.pdf-marks');
    if (!mk) return;
    mk.innerHTML = '';
    const all = marksFn ? (marksFn() || []) : [];
    const n = Number(target.dataset.page || page);
    all.filter((h) => h.page === n).forEach((h) => {
      (h.rects || []).forEach((r) => {
        const d = document.createElement('div');
        d.className = 'pdf-mark';
        d.style.left = r[0] * 100 + '%';
        d.style.top = r[1] * 100 + '%';
        d.style.width = r[2] * 100 + '%';
        d.style.height = r[3] * 100 + '%';
        d.style.background = h.color || '#ffd60a';
        mk.appendChild(d);
      });
    });
  }

  function renderAllMarks() {
    if (mode === 'paged') { renderMarks(); return; }
    holders.forEach((h) => { if (h.dataset.ready === '1') renderMarks(h); });
  }

  function holderOf(node) {
    let el = node && node.nodeType === 1 ? node : (node && node.parentElement);
    while (el && !(el.classList && el.classList.contains('pdf-holder'))) el = el.parentElement;
    return el;
  }

  function selectionInfo() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const boxEl = mode === 'paged' ? pageBox() : (holderOf(sel.anchorNode) || holders[page - 1]);
    if (!boxEl) return null;
    const box = boxEl.getBoundingClientRect();
    const rects = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const rs = sel.getRangeAt(i).getClientRects();
      for (let j = 0; j < rs.length; j++) {
        const r = rs[j];
        if (!r.width || !r.height) continue;
        rects.push([
          (r.left - box.left) / box.width,
          (r.top - box.top) / box.height,
          r.width / box.width,
          r.height / box.height
        ]);
      }
    }
    return { text, rects, page: Number(boxEl.dataset.page || page) };
  }

  function clearSelection() {
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
  }

  async function loadSizes() {
    sizes = new Array(pages);
    const step = 48;
    for (let i = 1; i <= pages; i += step) {
      const batch = [];
      for (let n = i; n <= Math.min(pages, i + step - 1); n++) {
        batch.push(doc.getPage(n).then((pg) => { sizes[n - 1] = pg.view; }).catch(() => {}));
      }
      await Promise.all(batch);
    }
  }

  async function open(bookId, opts) {
    opts = opts || {};
    mode = opts.mode === 'scroll' ? 'scroll' : 'paged';
    if (opts.marks) marksFn = opts.marks;
    onPageCb = opts.onPage || null;
    zoom = 1;
    page = 1;
    doc = await pdfjsLib.getDocument({ url: 'linuxreader://local/book/' + bookId + '/file', isEvalSupported: false }).promise;
    pages = doc.numPages;
    await loadSizes();
    if (mode === 'scroll') mountScroll(); else mountPaged();
    const t = $('pdf-note-title');
    if (t && opts.title) t.textContent = opts.title;
    const hint = $('pdf-note-hint');
    if (hint && opts.hint) hint.textContent = opts.hint;
    updateHud();
    if (mode === 'paged') await drawPaged(1);
    else { page = 1; if (onPageCb) onPageCb(1, pages); }
    try { outline = await doc.getOutline(); } catch (err) { outline = null; }
    return { pages };
  }

  async function resolveOutline() {
    if (!doc || !outline) return [];
    const out = [];
    const walk = async (items, level) => {
      for (const it of items) {
        let p = 0;
        try {
          const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest;
          if (dest && dest[0]) p = (await doc.getPageIndex(dest[0])) + 1;
        } catch (err) { p = 0; }
        out.push({ label: it.title || '', page: p, level });
        if (it.items && it.items.length) await walk(it.items, level + 1);
      }
    };
    await walk(outline, 0);
    return out;
  }

  function goPage(n) {
    if (!doc) return;
    n = Math.max(1, Math.min(n || 1, pages));
    page = n;
    if (mode === 'paged') { drawPaged(n); return; }
    const s = scroller();
    if (s && offs[n - 1] != null) s.scrollTop = offs[n - 1];
    updateVisible();
    updateHud();
    if (onPageCb) onPageCb(page, pages);
  }

  function next() {
    if (mode === 'scroll') {
      const s = scroller();
      if (s) s.scrollTop += Math.round(s.clientHeight * 0.9);
      return;
    }
    if (page < pages) goPage(page + 1);
  }

  function prev() {
    if (mode === 'scroll') {
      const s = scroller();
      if (s) s.scrollTop -= Math.round(s.clientHeight * 0.9);
      return;
    }
    if (page > 1) goPage(page - 1);
  }

  function resetPages() {
    holders.forEach((h, i) => releasePage(i + 1));
    live = new Map();
  }

  /* 缩放/改窗口尺寸后整条列表要重排，重排期间别再让滚动事件改页码，否则会跳到别处 */
  function relayout() {
    const keep = page;
    laying = true;
    computeOffsets();
    holders.forEach((h, i) => { h.style.height = heightFor(i + 1) + 'px'; });
    resetPages();
    requestAnimationFrame(() => {
      goPage(keep);
      updateVisible();
      laying = false;
    });
  }

  function setZoom(z) {
    zoom = Math.max(0.5, Math.min(3, z));
    if (mode === 'paged') { drawPaged(page); return; }
    relayout();
  }

  function resize() {
    if (!doc) return;
    if (mode === 'paged') { drawPaged(page); return; }
    relayout();
  }

  window.PDFView = {
    open, goPage, next, prev, setZoom, resize,
    renderMarks, renderAllMarks, selectionInfo, clearSelection, resolveOutline,
    setMarksSource: (fn) => { marksFn = fn; },
    get page() { return page; },
    get pages() { return pages; },
    get zoom() { return zoom; },
    get mode() { return mode; },
    isOpen: () => !!doc,
    close: () => {
      doc = null; page = 1; pages = 0; holders = []; live = new Map(); sizes = []; offs = [];
    }
  };
})();
