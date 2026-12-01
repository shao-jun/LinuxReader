'use strict';
// PDF 权限处理：有些 PDF 带「禁止复制」权限位，Chrome/PDFium 会照着执行，
// 表现为正文选不中、Ctrl+C 没反应。这里检测并（可选地）用 ghostscript 重写一份
// 没有权限位的副本，阅读器优先显示这份副本——只在本机生成，不动原文件。
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const store = require('./store');

const UNLOCKED = 'book.open.pdf';

/** 读 PDF 尾部（xmp/encrypt 都在尾部附近），判断是否加密、是否允许复制 */
function inspect(file) {
  let buf;
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 2 * 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
  } catch (e) {
    return { encrypted: false, canCopy: true, reason: 'unreadable' };
  }
  const s = buf.toString('latin1');
  if (!/\/Encrypt/.test(s)) return { encrypted: false, canCopy: true };
  const m = s.match(/\/P\s+(-?\d+)/);
  const flags = m ? Number(m[1]) : 0;
  // 权限位：bit5(16)=复制或提取文本，bit4(8)=修改内容
  const canCopy = flags === 0 ? true : (flags & 16) !== 0;
  return { encrypted: true, canCopy, flags };
}

/** ghostscript 是否可用 */
let gsCache = null;
function hasGs() {
  if (gsCache !== null) return gsCache;
  try {
    execFileSync('gs', ['--version'], { stdio: 'ignore', timeout: 8000 });
    gsCache = true;
  } catch (e) {
    gsCache = false;
  }
  return gsCache;
}

function unlockedPath(id) { return path.join(store.bookDir(id), UNLOCKED); }

function sourcePath(id) {
  const dir = store.bookDir(id);
  for (const n of ['book.pdf', 'book.epub']) {
    const f = path.join(dir, n);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** 已生成的副本是否比原文件新（原文件换了就重做） */
function unlockedFresh(id) {
  const out = unlockedPath(id);
  const src = sourcePath(id);
  try {
    if (!src || !fs.existsSync(out)) return false;
    const a = fs.statSync(out), b = fs.statSync(src);
    return a.size > 1024 && a.mtimeMs >= b.mtimeMs;
  } catch (e) {
    return false;
  }
}

const running = new Map();   // id -> Promise

/**
 * 保证 PDF 可复制：已经可复制就什么也不做；
 * 有「禁止复制」权限位且装了 ghostscript，就在后台重写一份副本。
 * 返回 { state: 'ok' | 'running' | 'no-gs' | 'failed', file }
 */
function prepare(id, onDone) {
  const src = sourcePath(id);
  if (!src || path.extname(src).toLowerCase() !== '.pdf') return { state: 'na', file: src };
  if (unlockedFresh(id)) return { state: 'ok', file: unlockedPath(id) };

  const info = inspect(src);
  if (info.canCopy) return { state: 'ok', file: src };
  if (!hasGs()) return { state: 'no-gs', file: src };
  if (running.has(id)) return { state: 'running', file: src };

  const out = unlockedPath(id);
  const tmp = out + '.tmp-' + process.pid;
  const p = new Promise((resolve) => {
    const child = spawn('gs', [
      '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER',
      '-sDEVICE=pdfwrite', '-dPDFSETTINGS=/prepress',
      '-sOutputFile=' + tmp, src
    ], { stdio: 'ignore' });
    const finish = (ok) => {
      running.delete(id);
      if (ok) {
        try { fs.renameSync(tmp, out); } catch (e) { ok = false; }
      }
      if (!ok) { try { fs.unlinkSync(tmp); } catch (e) {} }
      if (typeof onDone === 'function') onDone({ id, ok, file: ok ? out : src });
      resolve(ok);
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 1024));
  });
  running.set(id, p);
  return { state: 'running', file: src };
}

/** 给阅读器用的最终文件：优先可复制的副本 */
function readable(id) {
  if (unlockedFresh(id)) return unlockedPath(id);
  return sourcePath(id);
}

module.exports = { inspect, prepare, readable, unlockedFresh, hasGs, UNLOCKED };
