import { __dirname } from './utils.js';
import * as db from './database-interface.js';
import { resolve } from 'path';
import { scrapeComments } from './scrape-data.js';
import { downloadSpecificContent } from './download-content.js';
import { handleLogin, username } from './login.js';
import open from 'open';
import { pathToFileURL } from 'url';
import { isSafeExternalUrl, normalizeSubmissionUrl } from './sanitize.js';
import { galleryPageWithPreviews, startPreviewBackfill } from './previews.js';
import { DOWNLOAD_DIR } from './constants.js';

const contentDir = resolve(DOWNLOAD_DIR);
const galleryLink = pathToFileURL(resolve(__dirname, './html/gallery.html')).href;
const contentPath = pathToFileURL(resolve('file://', '../fa_gallery_downloader/downloaded_content')).href;

let page = null;

async function sendData() {
  const data = {
    favUsernames: await db.getAllFavUsernames(),
    usernames: await db.getAllUsernames(),
  };
  await page.evaluate(`window.setPageInfo?.(${JSON.stringify(data)})`);
}
export async function initGallery(browser) {
  if (page) return;
  page = await browser.newPage();
  await page.bringToFront();
  // trifecta of hacks to prevent tabs from reopening.
  // TODO: Figure out a lower level solution to this x3
  await Promise.all((await browser.pages()).map(async p => {
    if (p !== page) {
      const pageUrl = p.url();
      if (!pageUrl.includes('startup.html')) {
        await p.close();
      }
    }
  }));
  
  page.on('close', () => page = null);
  
  // Rebrowser-puppeteer compatibility: use CDP bindings instead of exposeFunction
  // TODO: This is a mess, refactor later (chatgpt shitass code for complex binding testing)
  const cdpSession = await page.createCDPSession();
  await cdpSession.send('Runtime.enable');
  
  // Set up all binding listeners
  cdpSession.on('Runtime.bindingCalled', async ({ name, payload }) => {
    const { callId, data } = JSON.parse(payload);
    let result;
    
    if (name === '__getGalleryPageBinding') {
      result = await galleryPageWithPreviews(contentDir, data);
    } else if (name === '__getSubmissionPageBinding') {
      result = /^\d+$/.test(String(data)) ? await db.getSubmissionPage(data) : { submission: undefined, comments: [] };
    } else if (name === '__downloadCommentsBinding') {
      if (!username) await handleLogin(browser);
      if (!username) result = false;
      else {
        const commentsUrl = normalizeSubmissionUrl(data?.url);
        const isComplete = (commentsUrl && /^\d+$/.test(String(data.id))) ? await scrapeComments(null, String(data.id), commentsUrl) : false;
        result = !!isComplete;
      }
    } else if (name === '__downloadContentBinding') {
      if (!username) await handleLogin(browser);
      if (!username) result = false;
      else {
        const isComplete = await downloadSpecificContent(data);
        result = !!isComplete;
      }
    } else if (name === '__openUrlBinding') {
      if (isSafeExternalUrl(data)) open(data);
      return;
    } else if (name === '__getContentPathBinding') {
      result = contentPath;
    }
        await page.evaluate((callId, result) => {
      if (window.__bindingCallbacks && window.__bindingCallbacks[callId]) {
        window.__bindingCallbacks[callId](result);
        delete window.__bindingCallbacks[callId];
      }
    }, callId, result);
  });
  
  // Create all CDP bindings
  await cdpSession.send('Runtime.addBinding', { name: '__getGalleryPageBinding' });
  await cdpSession.send('Runtime.addBinding', { name: '__getSubmissionPageBinding' });
  await cdpSession.send('Runtime.addBinding', { name: '__downloadCommentsBinding' });
  await cdpSession.send('Runtime.addBinding', { name: '__downloadContentBinding' });
  await cdpSession.send('Runtime.addBinding', { name: '__openUrlBinding' });
  await cdpSession.send('Runtime.addBinding', { name: '__getContentPathBinding' });
  
  // Inject wrapper functions
  await page.evaluateOnNewDocument(() => {
    let callIdCounter = 0;
    window.__bindingCallbacks = {};
    
    // Helper to create async wrapper functions
    const createAsyncWrapper = (bindingName) => {
      return (data) => {
        return new Promise((resolve) => {
          const callId = callIdCounter++;
          window.__bindingCallbacks[callId] = resolve;
          window[bindingName](JSON.stringify({ callId, data }));
        });
      };
    };
    
    // Create wrapper functions for each binding
    window.getGalleryPage = (params = {}) => createAsyncWrapper('__getGalleryPageBinding')(params);
    window.getSubmissionPage = (id) => createAsyncWrapper('__getSubmissionPageBinding')(id);
    window.downloadComments = (id, url) => createAsyncWrapper('__downloadCommentsBinding')({ id, url });
    window.downloadContent = (contentInfo) => createAsyncWrapper('__downloadContentBinding')(contentInfo);
    window.openUrl = (url) => {
      window.__openUrlBinding(JSON.stringify({ callId: -1, data: url }));
    };
    window.getContentPath = () => createAsyncWrapper('__getContentPathBinding')(null);
  });
  
  page.on('domcontentloaded', sendData);
  startPreviewBackfill(contentDir);
  await page.goto(galleryLink);
  page.on('console', msg => {
    const text = msg.text();
    if(/you are running/i.test(text)) return;
    if (msg.type() === 'error'){
      const locStr = Object.values(msg.location()).toString();
      // prevents log spam for 404s on missing avatars
      if (/404/i.test(text) && /a\.furaffinity\.net\/.*\.gif/i.test(locStr)) return;
      // fix the incorrect path in the error TODO: investigate further what's causing this
      const parts = locStr.split('fa_gallery_downloader');
      const errorLoc = parts.length > 1
        ? `.../fa_gallery_downloader${parts.pop()}`
        : locStr;
      console.error(`[Gallery] ${text}:\n${errorLoc}`);
    } else console.log(`[Gallery] ${text}`)
  });
}
