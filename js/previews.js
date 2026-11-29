// Small WebP previews of downloaded images, used by the gallery grid instead of the full-size files.
//
// Previews live next to the content they come from:
//   downloaded_content/<account>/previews/<content_name>.webp
// so both the desktop app (file:// URLs) and the web server (/content/<account>/previews/<file>)
// can load them the same way they load the originals.
//
// They are made three ways:
//   - right after a file is downloaded (queuePreview)
//   - for the page being viewed, when a gallery page is requested (galleryPageWithPreviews),
//     plus the page after it in the background
//   - in the background for everything else (startPreviewBackfill)
import sharp from 'sharp';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import * as db from './database-interface.js';
import { safeJoin, sanitizeFileName } from './sanitize.js';

export const PREVIEW_FOLDER = 'previews';
// FA's own gallery thumbnails are at most 300px on the long side; leave room for high-DPI screens.
const PREVIEW_SIZE = 400;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
// Wait this long for missing previews of the requested page before answering with the full images.
const DEFAULT_WAIT_MS = 2500;

sharp.cache(false);
const workers = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
sharp.concurrency(Math.max(1, Math.floor(os.cpus().length / workers)));

/** Name of the preview file for a piece of content. */
export function previewName(content_name) {
  const clean = sanitizeFileName(String(content_name || ''), '');
  return clean ? `${clean}.webp` : '';
}

function accountFolder(account_name) {
  return sanitizeFileName(String(account_name || '').replace(/\.$/, '._'), '');
}

/** True when the grid would show this submission's downloaded file (and so wants a preview). */
export function wantsPreview(sub) {
  return !!(sub?.is_content_saved && IMAGE_EXT.test(sub.content_name || '')
    && !(sub.thumbnail_name && sub.is_thumbnail_saved));
}

function locate(contentDir, sub) {
  const folder = accountFolder(sub.account_name);
  const name = previewName(sub.content_name);
  if (!folder || !name) return null;
  const source = safeJoin(contentDir, folder, sanitizeFileName(sub.content_name, ''));
  const preview = safeJoin(contentDir, folder, PREVIEW_FOLDER, name);
  return source && preview ? { source, preview, name } : null;
}

// ---------- work queue: page requests jump ahead of the background backfill ----------

const urgent = [];
const background = [];
const inFlight = new Map(); // preview path -> promise
const failed = new Set(); // preview paths that could not be made this run
let running = 0;

function pump() {
  while (running < workers && (urgent.length || background.length)) {
    const job = urgent.shift() || background.shift();
    running++;
    job.run().finally(() => {
      running--;
      pump();
    });
  }
}

/** Is the preview there and at least as new as the file it was made from? */
async function isFresh(source, preview) {
  const [s, p] = await Promise.all([fs.stat(source).catch(() => null), fs.stat(preview).catch(() => null)]);
  if (!s) return null; // nothing to make it from
  return !!p && p.mtimeMs >= s.mtimeMs;
}

async function render(source, preview) {
  await fs.ensureDir(path.dirname(preview));
  const tmp = `${preview}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await sharp(source, { failOn: 'none', limitInputPixels: false, sequentialRead: true })
      .rotate()
      .resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80, effort: 3 })
      .toFile(tmp);
    await moveIntoPlace(tmp, preview, source);
  } catch (e) {
    await fs.remove(tmp).catch(() => {});
    throw e;
  }
}

// Windows refuses to replace a file that is open or being replaced (another process, e.g. the desktop
// app and the web server, making the same preview at the same time).
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
async function moveIntoPlace(tmp, preview, source) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.move(tmp, preview, { overwrite: true });
    } catch (e) {
      if (!BUSY.has(e.code)) throw e;
      // Someone else finished it first
      if (await isFresh(source, preview)) return;
      if (attempt >= 2) {
        e.transient = true;
        throw e;
      }
      await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
    }
  }
}

/**
 * Makes the preview if it is missing or out of date. Resolves to true when a usable preview exists.
 * Never rejects.
 */
function ensure(source, preview, priority) {
  if (failed.has(preview)) return Promise.resolve(false);
  const existing = inFlight.get(preview);
  if (existing) {
    // Someone is looking at it now: move a queued background job to the front
    if (priority === 'urgent') {
      const i = background.findIndex(j => j.preview === preview);
      if (i !== -1) urgent.push(...background.splice(i, 1));
    }
    return existing;
  }
  let resolve;
  const promise = new Promise(r => resolve = r);
  inFlight.set(preview, promise);
  const job = {
    preview,
    run: async () => {
      let ok = false;
      try {
        const fresh = await isFresh(source, preview);
        if (fresh) ok = true;
        else if (fresh === false) {
          await render(source, preview);
          ok = true;
        }
      } catch (e) {
        // A busy file is tried again next time it's needed; a broken image isn't
        if (!e.transient) failed.add(preview);
        console.log(`[Warn] Could not make a preview of ${path.basename(source)}: ${e.message}`);
      } finally {
        inFlight.delete(preview);
        resolve(ok);
      }
    },
  };
  (priority === 'urgent' ? urgent : background).push(job);
  pump();
  return promise;
}

/** Queues a preview for one submission (e.g. right after its file was downloaded). */
export function queuePreview(contentDir, sub, priority = 'background') {
  if (!wantsPreview(sub)) return Promise.resolve(false);
  const where = locate(contentDir, sub);
  return where ? ensure(where.source, where.preview, priority) : Promise.resolve(false);
}

/**
 * Sets `preview_name` on each result whose preview exists, making missing ones first.
 * Waits at most `waitMs` for those; anything slower keeps being made in the background
 * and is used the next time the page is shown.
 */
export async function attachPreviews(results, contentDir, { waitMs = DEFAULT_WAIT_MS } = {}) {
  if (!Array.isArray(results)) return results;
  const pending = [];
  await Promise.all(results.map(async (r) => {
    if (!wantsPreview(r)) return;
    const where = locate(contentDir, r);
    if (!where) return;
    if (await isFresh(where.source, where.preview)) {
      r.preview_name = where.name;
      return;
    }
    pending.push(ensure(where.source, where.preview, 'urgent').then((ok) => {
      if (ok) r.preview_name = where.name;
    }));
  }));
  if (pending.length) {
    let timer;
    await Promise.race([
      Promise.all(pending),
      new Promise(r => timer = setTimeout(r, waitMs)),
    ]);
    clearTimeout(timer);
  }
  return results;
}

/**
 * db.getGalleryPage with previews attached. Also starts on the next page's previews,
 * so paging forward finds them ready.
 */
export async function galleryPageWithPreviews(contentDir, { offset, count, query, sortOrder, ratingFilter } = {}, options) {
  const results = await db.getGalleryPage(offset, count, query, sortOrder, ratingFilter);
  if (Array.isArray(results) && results.length && results.length >= Number(count)) {
    db.getGalleryPage(Number(offset || 0) + Number(count), count, query, sortOrder, ratingFilter)
      .then(next => next.forEach(sub => queuePreview(contentDir, sub, 'background')))
      .catch(() => {});
  }
  return attachPreviews(results, contentDir, options);
}

let backfill = null;
/**
 * Makes previews for every downloaded image that lacks one, newest first, in the background.
 * Safe to call more than once; only one pass runs at a time.
 */
export function startPreviewBackfill(contentDir) {
  if (backfill) return backfill;
  backfill = (async () => {
    const subs = await db.getAllPreviewCandidates();
    let made = 0;
    let checked = 0;
    // Feed the queue a little at a time so page requests never wait behind thousands of jobs
    for (const sub of subs) {
      const where = locate(contentDir, sub);
      if (!where) continue;
      if (await isFresh(where.source, where.preview) !== false) continue;
      while (background.length >= workers * 2) await new Promise(r => setTimeout(r, 50));
      checked++;
      ensure(where.source, where.preview, 'background').then(ok => { if (ok) made++; });
      if (checked === 1) console.log('[Data] Making gallery previews in the background...');
    }
    while (background.length || running) await new Promise(r => setTimeout(r, 200));
    if (made) console.log(`[Data] Made ${made} gallery previews.`);
  })().catch((e) => {
    console.log(`[Warn] Gallery previews stopped: ${e.message}`);
  }).finally(() => {
    backfill = null;
  });
  return backfill;
}
