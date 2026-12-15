const { test, expect } = require('@playwright/test');

const at = Date.now() - 60_000;
const conversation = (id, name, number, protocol, extra = {}) => ({
  ConversationID: id, Name: name, IsGroup: false, Participants: JSON.stringify([{ name, number }]),
  LastMessageTS: at, last_message_preview: `Preview of ${id}`, UnreadCount: 0, source_platform: 'sms',
  ...(protocol ? { display_protocol: protocol } : {}), ...extra,
});
const refreshList = page => page.evaluate(() => window.__openMessageTestHooks.scheduleConversationsRefresh());
const row = (page, name) => page.locator('#conversation-list .convo-item').filter({ hasText: name }).first();
const headerSource = page => page.locator('#chat-header-source');
const headerAvatarChips = page => page.locator('#chat-header-avatar .platform-chip');
const tab = (page, id) => headerSource(page).locator(`.chat-route-tab[data-route-id="${id}"]`);

// Serves app.conversations as the list and app.found as every search. Each
// thread holds one message and a notice, which app.notices can set. The newest
// messages come with the label in app.labels, or else the one in the list.
async function serve(page, app) {
  await page.route(/\/api\/conversations\?/, route => route.fulfill({ json: app.conversations }));
  await page.route(/\/api\/search\?/, route => route.fulfill({ json: app.found || [] }));
  await page.route(/\/api\/conversations\/[^/]+\/messages\?/, async route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]);
    if (app.hold && app.hold[id]) await app.hold[id];
    const notice = (app.notices && app.notices[id]) || 'TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT';
    const message = { ConversationID: id, SenderName: 'Someone', source_platform: 'sms' };
    const listed = app.conversations.find(c => c.ConversationID === id);
    const label = app.labels && id in app.labels ? app.labels[id] : listed && (listed.display_protocol || '');
    await route.fulfill({
      headers: label === undefined ? {} : { 'X-Display-Protocol': label },
      json: [
        { ...message, MessageID: `${id}-text`, Body: `Hello from ${id}`, TimestampMS: at, Status: 'INCOMING_COMPLETE' },
        { ...message, MessageID: `${id}-notice`, Body: 'A notice', TimestampMS: at - 1, Status: notice },
      ],
    });
  });
  await page.goto('/');
}

// The server's own stream would refresh the list too, so this one stays closed
// until the test opens it.
const replaceStream = page => page.addInitScript(() => {
  window.EventSource = class extends EventTarget {
    constructor() { super(); window.__stream = this; }
    close() {}
  };
});
const sendEvent = (page, type, data = {}) => page.evaluate(([name, json]) => {
  window.__stream.dispatchEvent(new MessageEvent(name, { data: json }));
}, [type, JSON.stringify(data)]);

test('the list, header, avatar and contact details show the label the server gives', async ({ page }) => {
  await replaceStream(page);
  let release;
  const ann = conversation('ann', 'Ann Lee', '+14155550101', 'RCS');
  const bob = protocol => conversation('bob', 'Bob Ray', '+14155550102', protocol);
  const app = {
    conversations: [ann, bob('')],
    // Each notice says the opposite of the label.
    notices: { bob: 'TOMBSTONE_PROTOCOL_SWITCH_TO_RCS' },
    hold: { bob: new Promise(resolve => { release = resolve; }) },
  };
  await serve(page, app);
  const expectLabel = async (name, label) => {
    await expect(page.locator('#chat-header-name')).toHaveText(name);
    await expect(headerSource(page)).toHaveText(label);
    await expect(headerAvatarChips(page)).toHaveText(label);
    await expect(row(page, name).locator('.platform-chip').first()).toHaveText(label);
  };
  await row(page, 'Ann Lee').click();
  await expect(page.locator('#messages-area')).toContainText('Hello from ann');
  await expectLabel('Ann Lee', 'RCS');

  // Nothing carries over to the next conversation, even before it loads.
  await row(page, 'Bob Ray').click();
  await expect(page.locator('#messages-area')).toContainText('Loading messages');
  await expectLabel('Bob Ray', 'SMS');
  release();
  await expect(page.locator('#messages-area')).toContainText('Hello from bob');
  await expectLabel('Bob Ray', 'SMS');

  // A switch reaches the open conversation with the next list, in both directions.
  app.conversations = [ann, bob('RCS')];
  await refreshList(page);
  await expectLabel('Bob Ray', 'RCS');
  await page.locator('#chat-header-name').click();
  await expect(page.locator('#contact-popover .contact-popover-routes .platform-chip')).toHaveText('RCS');
  app.conversations = [ann, bob('')];
  await refreshList(page);
  await expectLabel('Bob Ray', 'SMS');
});

test('every Google conversation of a person keeps its own label and tab', async ({ page }) => {
  const person = { unified_id: 'person-cara' };
  const whatsApp = conversation('cara-wa', 'Cara Diaz', '+14155550103', '', { ...person, source_platform: 'whatsapp' });
  const text = conversation('cara-sms', 'Cara Diaz', '+14155550107', 'Text', person);
  const rcs = conversation('cara-rcs', 'Cara Diaz', '+14155550103', 'RCS', person);
  const app = { conversations: [whatsApp, text], found: [{ ...rcs, preview: 'An old message' }] };
  await serve(page, app);
  const expectTabs = async open => {
    await expect(tab(page, open)).toHaveClass(/active/);
    await expect(headerSource(page).locator('.chat-route-tab')).toHaveCount(app.conversations.length + (app.conversations.includes(rcs) ? 0 : 1));
    await expect(tab(page, 'cara-rcs')).toContainText('RCS');
    await expect(tab(page, 'cara-sms')).toContainText('SMS');
    await expect(tab(page, 'cara-wa')).toContainText('WhatsApp');
  };

  // The list leaves this one out, and its messages come without a label.
  await page.locator('#search-input').fill('Cara');
  await expect(row(page, 'An old message').locator('.platform-chip--rcs').first()).toBeVisible();
  await row(page, 'An old message').click();
  await expect(page.locator('#messages-area')).toContainText('Hello from cara-rcs');
  await expectTabs('cara-rcs');
  app.conversations = [whatsApp, text, conversation('cara-signal', 'Cara Diaz', '+14155550103', '', { ...person, source_platform: 'signal' })];
  await page.locator('#search-input').fill('');
  await expect(tab(page, 'cara-signal')).toBeVisible();
  await expectTabs('cara-rcs');

  // Now the list has both.
  app.conversations = [whatsApp, text, rcs];
  await refreshList(page);
  await expect(tab(page, 'cara-signal')).toHaveCount(0);
  await expectTabs('cara-rcs');
  for (const id of ['cara-sms', 'cara-rcs']) {
    await tab(page, id).click();
    await expect(page.locator('#messages-area')).toContainText(`Hello from ${id}`);
    await expectTabs(id);
  }
  await page.locator('#chat-header-name').click();
  const chips = page.locator('#contact-popover .contact-popover-routes .platform-chip');
  await expect(chips).toHaveCount(3);
  for (const label of ['RCS', 'SMS', 'WhatsApp']) await expect(chips.filter({ hasText: label })).toHaveCount(1);
});

// A search result keeps the label it was found with, and the list waits until
// the search ends, so only the messages can bring a newer label.
const noNumber = { Participants: '[]' };
for (const [kind, extra, inList] of [
  ['a conversation', {}, true],
  ['a group', { IsGroup: true }, true],
  ['a conversation without a number', noNumber, true],
  ['a conversation that the list leaves out', {}, false],
  ['a group that the list leaves out', { IsGroup: true }, false],
]) {
  test(`the open conversation gets its label with its messages: ${kind}`, async ({ page }) => {
    await replaceStream(page);
    const dana = protocol => conversation('dana', 'Dana Lee', '+14155550109', protocol, extra);
    const other = conversation('eli', 'Eli Poe', '+14155550110', 'RCS');
    const app = { conversations: inList ? [dana('RCS'), other] : [other], found: [{ ...dana('RCS'), preview: 'An old message' }], labels: { dana: 'Text' } };
    await serve(page, app);
    const expectLabel = async label => {
      await expect(headerSource(page)).toHaveText(label);
      await expect(headerAvatarChips(page)).toHaveText(label);
    };
    await row(page, 'Eli Poe').click();
    await expectLabel('RCS');
    await page.locator('#search-input').fill('Dana');
    await row(page, 'An old message').click();
    await expect(page.locator('#chat-header-name')).toHaveText('Dana Lee');
    await expectLabel('SMS');

    // Each switch arrives while the search is still open.
    for (const [stored, shown] of [['RCS', 'RCS'], ['', 'SMS'], ['RCS', 'RCS'], ['Text', 'SMS']]) {
      app.labels.dana = stored;
      await sendEvent(page, 'messages', { conversation_id: 'dana' });
      await expectLabel(shown);
    }
    await expect(page.locator('#search-input')).toHaveValue('Dana');
    await expect(page.locator('#conversation-list .convo-item')).toHaveCount(1);
    await expect(row(page, 'An old message')).toBeVisible();

    // The search ends, and the list refreshes.
    if (inList) app.conversations = [dana('Text'), other];
    await page.locator('#search-input').fill('');
    await expect(row(page, 'Eli Poe')).toBeVisible();
    await expectLabel('SMS');
  });
}

test('New Message shows the label of a conversation it finds', async ({ page }) => {
  const app = { conversations: [
    conversation('dan-google', 'Dan Kim', '+14155550104', 'RCS'),
    conversation('dan-wa', 'Dan Kim', '+14155550104', '', { source_platform: 'whatsapp' }),
  ], labels: { 'eve-google': 'RCS' } };
  await page.route(/\/api\/new-conversation$/, route => route.fulfill({ json: {
    conversation_id: 'eve-google', name: 'Eve New', source_platform: 'sms',
  } }));
  await serve(page, app);
  await page.locator('#new-msg-btn').click();
  await page.locator('#new-msg-phone').fill('+14155550104');
  await expect(page.locator('#new-msg-routes .platform-chip')).toHaveText(['RCS', 'WhatsApp']);
  await expect(page.locator('#new-msg-helper')).toContainText('RCS and WhatsApp');
  await expect(page.locator('#new-msg-go')).toHaveText('Open RCS route');

  // The list leaves this one out, so its label comes with its messages.
  await page.locator('#new-msg-phone').fill('+14155550105');
  await page.locator('#new-msg-go').click();
  await expect(page.locator('#chat-header-name')).toHaveText('Eve New');
  await expect(headerSource(page)).toHaveText('RCS');
});

test('a read-only conversation names the route to reply on by its label', async ({ page }) => {
  const person = { unified_id: 'person-fay' };
  const chat = conversation('fay-chat', 'Fay Hall', '+14155550106', '', { ...person, source_platform: 'gchat' });
  const google = protocol => conversation('fay-google', 'Fay Hall', '+14155550106', protocol, person);
  const app = { conversations: [google('RCS'), chat] };
  await page.route(/\/api\/drafts\?conversation_id=fay-chat/, route => route.fulfill({ json: [
    { DraftID: 'fay-draft', ConversationID: 'fay-chat', Body: 'A draft', CreatedAt: at },
  ] }));
  await serve(page, app);
  await row(page, 'Fay Hall').click();
  await tab(page, 'fay-chat').click();
  const compose = page.locator('#compose-input');
  await expect(compose).toHaveAttribute('placeholder', 'Open the RCS route to reply');
  await expect(page.locator('.draft-send-btn')).toHaveAttribute('title', 'Open the RCS route to send drafts from OpenMessage.');
  app.conversations = [google('Text'), chat];
  await refreshList(page);
  await expect(compose).toHaveAttribute('placeholder', 'Open the SMS route to reply');
});
