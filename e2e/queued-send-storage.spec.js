const { test, expect } = require('@playwright/test');

test.use({ viewport: { width: 1280, height: 800 } });

const OLD_LIST = 'openmessage.pendingSends.v1';
const PREFIX = 'openmessage.pendingSend.v2.';
const SEND_TEXT = /\/api\/(send|v1\/outbox\/messages)$/;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAEElEQVR42mOQCVmAjBgI8AF3Aw/xEHXJlwAAAABJRU5ErkJggg==', 'base64');
const unique = text => `${text} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
// Bytes after the end of a PNG are ignored, so each photo can differ.
const newPhoto = () => Buffer.concat([png, Buffer.from(unique('photo'))]);
const bubble = (page, text) => page.locator('#messages-area .msg').filter({ hasText: text });

// Opens Sarah Chen's thread and returns its ID.
async function openThread(page) {
  await page.goto('/');
  const name = page.locator('#conversation-list .convo-name').getByText('Sarah Chen', { exact: true }).first();
  await name.click();
  await expect(page.locator('#chat-header-name')).toHaveText('Sarah Chen');
  return name.evaluate(el => el.closest('.convo-item').dataset.id);
}

const goOffline = page => page.evaluate(() => window.dispatchEvent(new Event('offline')));
const goOnline = page => page.evaluate(() => window.dispatchEvent(new Event('online')));

async function queueText(page, text) {
  await page.locator('#compose-input').fill(text);
  await page.locator('#send-btn').click();
  await expect(bubble(page, text)).toHaveCount(1);
}

// The records this page saved, by ID.
const records = page => page.evaluate(prefix => Object.fromEntries(Object.keys(localStorage)
  .filter(key => key.startsWith(prefix))
  .map(key => [key.slice(prefix.length), JSON.parse(localStorage.getItem(key))])), PREFIX);

// How many times the server has each text.
async function delivered(page, threadID, texts) {
  const response = await page.request.get(`/api/conversations/${encodeURIComponent(threadID)}/messages?limit=200`);
  const messages = await response.json();
  return texts.map(text => messages.filter(message => message.Body === text).length);
}

// Whether a message in the thread has exactly these bytes attached.
async function hasAttachment(page, threadID, bytes) {
  const response = await page.request.get(`/api/conversations/${encodeURIComponent(threadID)}/messages?limit=200`);
  for (const message of (await response.json()).filter(message => message.MediaID)) {
    const media = await page.request.get(`/api/media/${encodeURIComponent(message.MessageID)}`);
    if (media.ok() && bytes.equals(await media.body())) return true;
  }
  return false;
}

// A message as the page before this change stores it, and that page's save.
const oldItem = (threadID, name, fields) => ({
  id: `tmp_${Date.now().toString(36)}_${name}`, conversation_id: threadID, platform: 'sms', type: 'text', body: '',
  timestamp_ms: Date.now(), status: 'pending', ...fields,
});
const oldPageSaves = (page, items) => page.evaluate(([key, value]) => localStorage.setItem(key, value), [OLD_LIST, JSON.stringify(items)]);

// Every attachment key in the page's database. removeStrings then deletes the
// string keys, as the old page's cleanup does, and add stores one under its ID,
// as the old page does.
const attachmentKeys = (page, { removeStrings = false, add = null } = {}) => page.evaluate(async ({ removeStrings, add }) => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('openmessage-pending-sends', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction('files', 'readwrite');
  const store = tx.objectStore('files');
  if (add) store.put(new Blob([Uint8Array.from(atob(add.data), c => c.charCodeAt(0))], { type: 'image/png' }), add.id);
  const keys = await new Promise(resolve => { store.getAllKeys().onsuccess = event => resolve(event.target.result); });
  if (removeStrings) keys.filter(key => typeof key === 'string').forEach(key => store.delete(key));
  await new Promise(resolve => { tx.oncomplete = resolve; });
  db.close();
  return keys;
}, { removeStrings, add });

test('a tab keeps the messages other tabs queued', async ({ page, context }) => {
  const other = await context.newPage();
  const texts = [unique('other tab'), unique('this tab'), unique('this tab again')];
  const threadID = await openThread(page);
  await openThread(other);
  await goOffline(page);
  await goOffline(other);
  await queueText(other, texts[0]);
  await queueText(page, texts[1]);
  await other.close();
  await queueText(page, texts[2]);
  expect(Object.values(await records(page)).map(item => item.body).sort()).toEqual([...texts].sort());

  // Records the page can't read don't hold up the others. The browser lists keys
  // in no set order, so add enough that some come before a good one.
  const damaged = Array.from({ length: 20 }, (_, n) => `${PREFIX}${n}`);
  await page.evaluate(keys => keys.forEach(key => localStorage.setItem(key, '{')), damaged);
  await page.reload();
  await expect.poll(() => delivered(page, threadID, texts)).toEqual([1, 1, 1]);
  await page.evaluate(keys => keys.forEach(key => localStorage.removeItem(key)), damaged);
  await expect.poll(() => records(page)).toEqual({});
});

test('a tab still running the old page and this one keep each other\'s messages', async ({ page }) => {
  const texts = [unique('old one'), unique('old two'), unique('new one'), unique('new two')];
  const threadID = await openThread(page);
  const old = texts.slice(0, 2).map((body, n) => oldItem(threadID, `old${n}`, { body }));
  await goOffline(page);
  await queueText(page, texts[2]);
  await oldPageSaves(page, old.slice(0, 1));
  await queueText(page, texts[3]);
  await oldPageSaves(page, old);
  await page.reload();
  await expect.poll(() => delivered(page, threadID, texts)).toEqual([1, 1, 1, 1]);
  await expect.poll(async () => Object.values(await records(page)).filter(item => item.status !== 'done')).toEqual([]);

  // The old page's list is its own. Messages this page sent from it stay sent.
  expect(await page.evaluate(key => localStorage.getItem(key), OLD_LIST)).toBe(JSON.stringify(old));
  let sends = 0;
  await page.route(SEND_TEXT, route => { sends += 1; return route.continue(); });
  await page.reload();
  await expect(bubble(page, texts[3])).toHaveCount(1);
  await page.waitForTimeout(1000);
  expect(sends).toBe(0);

  await oldPageSaves(page, []);
  await page.reload();
  await expect.poll(() => records(page)).toEqual({});
});

test('a message two tabs hold is delivered once', async ({ page, context }) => {
  const text = unique('both tabs');
  const threadID = await openThread(page);
  await goOffline(page);
  await queueText(page, text);

  // The other tab loads the message, and its send reaches the server last.
  const other = await context.newPage();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await other.route(SEND_TEXT, async route => { await held; await route.continue(); });
  const second = other.waitForRequest(SEND_TEXT);
  await openThread(other);
  await second;
  await goOnline(page);
  await expect.poll(() => delivered(page, threadID, [text])).toEqual([1]);
  await expect.poll(() => records(page)).toEqual({});
  const answered = other.waitForResponse(SEND_TEXT);
  release();
  expect((await answered).ok()).toBe(true);
  await expect.poll(() => records(other)).toEqual({});
  expect(await delivered(page, threadID, [text])).toEqual([1]);
  await expect(bubble(other, text)).toHaveCount(1);
});

test('queued attachments survive the old page\'s cleanup, and old ones still send', async ({ page }) => {
  const threadID = await openThread(page);
  const [photo, oldPhoto] = [newPhoto(), newPhoto()];
  await goOffline(page);
  await page.locator('#file-input').setInputFiles({ name: 'new-photo.png', mimeType: 'image/png', buffer: photo });
  await page.locator('#send-btn').click();
  await expect(page.locator('#messages-area .msg img[src^="blob:"]')).toHaveCount(1);
  await expect.poll(async () => (await attachmentKeys(page, { removeStrings: true })).length).toBe(1);

  const old = oldItem(threadID, 'photo', { type: 'media', file_name: 'old-photo.png', mime_type: 'image/png', file_size: oldPhoto.length });
  await attachmentKeys(page, { add: { id: old.id, data: oldPhoto.toString('base64') } });
  await oldPageSaves(page, [old]);

  await page.reload();
  await expect.poll(() => hasAttachment(page, threadID, photo)).toBe(true);
  await expect.poll(() => hasAttachment(page, threadID, oldPhoto)).toBe(true);
  await expect.poll(() => attachmentKeys(page)).toEqual([]);
});

test('a failed copy in this tab does not cancel another tab\'s retry', async ({ page }) => {
  const text = unique('retried elsewhere');
  const threadID = await openThread(page);
  const item = oldItem(threadID, 'retry', { body: text, status: 'failed', last_error: 'Send failed' });
  const save = status => page.evaluate(([key, value]) => localStorage.setItem(key, value), [PREFIX + item.id, JSON.stringify({ ...item, status })]);
  await save('failed');
  let sentFromPhone = false;
  await page.route(url => url.pathname.startsWith('/api/conversations/') && url.pathname.endsWith('/messages'), async route => {
    const response = await route.fetch();
    const messages = await response.json();
    const echo = { MessageID: 'phone-copy', ConversationID: threadID, Body: text, IsFromMe: true, TimestampMS: Date.now(), Status: 'OUTGOING_COMPLETE', SourcePlatform: 'sms' };
    await route.fulfill({ response, json: sentFromPhone ? [echo, ...messages] : messages });
  });
  await page.reload();
  await expect(bubble(page, text).locator('.status-failed')).toBeVisible();

  // Another tab retries it while this one still shows it as failed. Then the
  // same text arrives from the phone, which this tab takes for its own copy.
  await save('pending');
  sentFromPhone = true;
  await page.evaluate(id => window.__openMessageTestHooks.scheduleThreadRefresh(id), threadID);
  await expect(page.locator('[data-msg-id="phone-copy"]')).toBeVisible();
  await expect(bubble(page, text)).toHaveCount(1);
  expect((await records(page))[item.id]?.status).toBe('pending');
});
