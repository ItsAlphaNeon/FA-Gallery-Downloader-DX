// Gallery previews: made from real images in a throw-away content folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { attachPreviews, previewName, queuePreview, wantsPreview, PREVIEW_FOLDER } from '../js/previews.js';

const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-previews-test-'));
after(() => fs.rmSync(contentDir, { recursive: true, force: true }));

async function makeImage(account, name, width = 2000, height = 1200) {
  fs.mkdirSync(path.join(contentDir, account), { recursive: true });
  const file = path.join(contentDir, account, name);
  await sharp({ create: { width, height, channels: 3, background: '#3366cc' } }).toFile(file);
  return file;
}

test('only saved images without an FA thumbnail want a preview', () => {
  assert.equal(wantsPreview({ is_content_saved: 1, content_name: 'a.png' }), true);
  assert.equal(wantsPreview({ is_content_saved: 0, content_name: 'a.png' }), false);
  assert.equal(wantsPreview({ is_content_saved: 1, content_name: 'a.mp3' }), false);
  assert.equal(wantsPreview({ is_content_saved: 1, content_name: 'a.png', thumbnail_name: 't.jpg', is_thumbnail_saved: 1 }), false);
  assert.equal(previewName('../x.png'), 'x.png.webp');
});

test('missing previews are made for the requested page and kept small', async () => {
  // Accounts ending in a period are stored in "<name>._" folders
  await makeImage('artist._', '1.artist_big.jpg');
  const results = [
    { id: 1, account_name: 'artist.', content_name: '1.artist_big.jpg', is_content_saved: 1 },
    { id: 2, account_name: 'artist.', content_name: '2.artist_story.txt', is_content_saved: 1 },
    { id: 3, account_name: 'artist.', content_name: '3.artist_gone.png', is_content_saved: 1 },
  ];
  await attachPreviews(results, contentDir, { waitMs: 20000 });
  assert.equal(results[0].preview_name, '1.artist_big.jpg.webp');
  assert.equal(results[1].preview_name, undefined);
  assert.equal(results[2].preview_name, undefined, 'no preview when the file is missing');
  // Accounts ending in a period are stored in "<name>._" folders
  const file = path.join(contentDir, 'artist._', PREVIEW_FOLDER, '1.artist_big.jpg.webp');
  const meta = await sharp(file).metadata();
  assert.equal(meta.format, 'webp');
  assert.ok(Math.max(meta.width, meta.height) <= 400, `${meta.width}x${meta.height}`);
});

test('previews are remade when the original changes, and small images are not enlarged', async () => {
  const src = await makeImage('small', 'tiny.png', 50, 50);
  assert.equal(await queuePreview(contentDir, { account_name: 'small', content_name: 'tiny.png', is_content_saved: 1 }), true);
  const preview = path.join(contentDir, 'small', PREVIEW_FOLDER, 'tiny.png.webp');
  assert.equal((await sharp(preview).metadata()).width, 50);
  const later = new Date(Date.now() + 5000);
  await makeImage('small', 'tiny.png', 80, 40);
  fs.utimesSync(src, later, later);
  await queuePreview(contentDir, { account_name: 'small', content_name: 'tiny.png', is_content_saved: 1 });
  assert.equal((await sharp(preview).metadata()).width, 80);
});

test('a broken file does not throw and gets no preview', async () => {
  fs.mkdirSync(path.join(contentDir, 'broken'), { recursive: true });
  fs.writeFileSync(path.join(contentDir, 'broken', 'bad.png'), 'not an image');
  const results = [{ account_name: 'broken', content_name: 'bad.png', is_content_saved: 1 }];
  await attachPreviews(results, contentDir);
  assert.equal(results[0].preview_name, undefined);
});
