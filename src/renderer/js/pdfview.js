/* PDF 阅读：用 pdf.js 自己渲染，不用 Chromium 内嵌插件。
   内嵌插件是独立进程，页面拿不到它的选区，右键也收不到；换成 pdf.js 后正文是普通 DOM——能选中、
   能右键、能高亮，和 EPUB 的交互一致。 */
(function () {
  const HOST_ID = 'pdf-host';
  let doc = null, page = 1, pages = 0, zoom = 1, task = null;
  let renderSeq = 0, outline = null, currentPage = null;
  let onPageCb = null, marksFn = null;

  pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';

  function host() { return document.getElementById(HOST_ID); }
  function scroller() { return document.getElementById('pdf-scroll'); }
  function pageBox() { return document.getElementById('pdf-page'); }
  function canvas() { return document.getElementById('pdf-canvas'); }
  function textLayer() { return document.getElementById('pdf-text'); }

  function mount() {
    const h = host();
    h.innerHTML =
      '<div class="pdf-note"><span id="pdf-note-title">PDF</span><span id="pdf-note-hint">翻页与缩放在阅读区内完成</span></div>' +
      '<div class="pdf-scroll" id="pdf-scroll">' +
        '<div class="pdf-page" id="pdf-page">' +
          '<canvas id="pdf-canvas"></canvas>' +
          '<div class="textLayer" id="pdf-text"></div>' +
          '<div class="pdf-marks" id="pdf-marks"></div>' +
        '</div>' +
      '</div>' +
      '<div class="pdf-hud" id="pdf-hud"></div>';
  }

  function setHint(title, hint) {
    const t = document.getElementById('pdf-note-title');
    const h = document.getElementById('pdf-note-hint');
    if (t && title) t.textContent = title;
    if (h && hint) h.textContent = hint;
  }

  function cssW() {
    const s = scroller();
    return Math.max(240, (s ? s.clientWidth : 800) - 48);
  }

  function fitScale(view, extra) {
    const avail = cssW();
    return (avail / view[2]) * (extra || 1);   // view = [x0,y0,x1,y1]
  }

  async function draw(n) {
    if (!doc) return;
    n = Math.max(1, Math.min(n || 1, pages));
    const seq = ++renderSeq;
    const pg = await doc.getPage(n);
    if (seq !== renderSeq) return;
    currentPage = pg;
    page = n;

    const view = pg.view;
    const baseScale = fitScale(view, zoom);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vp = pg.getViewport({ scale: baseScale });

    const cv = canvas();
    cv.width = Math.floor(vp.width * dpr);
    cv.height = Math.floor(vp.height * dpr);
    cv.style.width = Math.floor(vp.width) + 'px';
    cv.style.height = Math.floor(vp.height) + 'px';

    const box = pageBox();
    box.style.width = Math.floor(vp.width) + 'px';
    box.style.height = Math.floor(vp.height) + 'px';

    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);   // 设备像素比缩放（pdf.js 无 transform 参数时用 setTransform）
    await pg.render({ canvasContext: ctx, viewport: vp }).promise;
    if (seq !== renderSeq) return;

    // 文本层：可选中、可复制
    const layer = textLayer();
    layer.innerHTML = '';
    layer.style.setProperty('--scale-factor', String(vp.scale));
    layer.style.width = Math.floor(vp.width) + 'px';
    layer.style.height = Math.floor(vp.height) + 'px';
    const tc = await pg.getTextContent();
    if (seq !== renderSeq) return;
    const textDivs = [];
    const tlTask = pdfjsLib.renderTextLayer({
      textContent: tc, container: layer, viewport: vp,
      textDivs, enhanceTextSelection: true
    });
    if (tlTask && tlTask.promise) await tlTask.promise;

    renderMarks();
    const hud = document.getElementById('pdf-hud');
    if (hud) hud.textContent = '第 ' + page + ' / ' + pages + ' 页';
    if (onPageCb) onPageCb(page, pages);
  }

  /* 高亮：按选区在页面里的相对位置存矩形，缩放后按比例重画 */
  function renderMarks() {
    const box = document.getElementById('pdf-marks');
    if (!box) return;
    box.innerHTML = '';
    box.style.width = pageBox().style.width;
    box.style.height = pageBox().style.height;
    const all = marksFn ? (marksFn() || []) : [];
    const list = all.filter((h) => h.page === page);
    list.forEach((h) => {
      (h.rects || []).forEach((r) => {
        const d = document.createElement('div');
        d.className = 'pdf-mark';
        d.style.left = r[0] * 100 + '%';
        d.style.top = r[1] * 100 + '%';
        d.style.width = r[2] * 100 + '%';
        d.style.height = r[3] * 100 + '%';
        d.style.background = h.color || '#ffd60a';
        box.appendChild(d);
      });
    });
  }

  function selectionInfo() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const box = pageBox().getBoundingClientRect();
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
    return { text, rects };
  }

  function clearSelection() {
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
  }

  async function open(bookId, opts) {
    mount();
    onPageCb = (opts && opts.onPage) || null;
    setHint((opts && opts.title) || '', (opts && opts.hint) || '');
    zoom = 1;
    page = 1;
    const url = 'linuxreader://local/book/' + bookId + '/file';
    doc = await pdfjsLib.getDocument({ url, isEvalSupported: false }).promise;
    pages = doc.numPages;
    const hud = document.getElementById('pdf-hud');
    if (hud) hud.textContent = '第 1 / ' + pages + ' 页';
    await draw(1);
    try { outline = await doc.getOutline(); } catch (err) { outline = null; }
    return { pages };
  }

  async function resolveOutline() {
    if (!doc) return [];
    if (!outline) return [];
    const out = [];
    const walk = async (items, level) => {
      for (const it of items) {
        let p = 0;
        try {
          const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest;
          if (dest && dest[0]) {
            const idx = await doc.getPageIndex(dest[0]);
            p = idx + 1;
          }
        } catch (err) { p = 0; }
        out.push({ label: it.title || '', page: p, level });
        if (it.items && it.items.length) await walk(it.items, level + 1);
      }
    };
    await walk(outline, 0);
    return out;
  }

  async function goPage(n) {
    if (!doc) return;
    await draw(n);
    const s = scroller();
    if (s) s.scrollTop = 0;
  }

  function next() { if (page < pages) goPage(page + 1); }
  function prev() { if (page > 1) goPage(page - 1); }

  function setZoom(z) {
    zoom = Math.max(0.5, Math.min(3, z));
    draw(page);
  }

  function resize() { if (doc) draw(page); }

  window.PDFView = {
    open, goPage, next, prev, setZoom, resize, draw,
    setMarksSource: (fn) => { marksFn = fn; },
    selectionInfo, clearSelection,
    get page() { return page; },
    get pages() { return pages; },
    get zoom() { return zoom; },
    get doc() { return doc; },
    resolveOutline,
    renderMarks,
    isOpen: () => !!doc,
    close: () => { doc = null; page = 1; pages = 0; if (task) { try { task.destroy(); } catch (e) {} } task = null; }
  };
})();
