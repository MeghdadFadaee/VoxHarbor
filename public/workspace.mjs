import { clientCommand, joinChannel, getParticipantVolume, setParticipantVolume, connectTo, connectionAvailability } from './protocol.mjs';
import { orderChannels } from './channel-order.mjs';
import { resolvePage, recentChannels, channelPath, matchesChannel, sameDestination } from './workspace-model.mjs';
const $ = id => document.getElementById(id);
let selected, state, previousOwnChannel, privatePeer, privatePeerUid, workspaceCsrf, preferences, selectedBookmark;
let activeServer, serverEpoch = 0;
let connected = false, connectionActive = false, sequence = 0, sending = false, workspaceEpoch = 0, preferenceBusy = false;
let activeSpeakers = new Set(); const messages = []; const drafts = new Map(); let draftKey; const threads = new Map(); const unread = new Map(); let recent = [];
let page = 'connections', editorDirty = false, routeGeneration = 0, signedIn = false;
let theme = 'system'; const themes = ['system', 'light', 'dark'];
const pageCopy = { connections: 'Connections', connection: 'Connection settings', identity: 'TeamSpeak identity', console: 'Current room', channels: 'Channels', conversation: 'Direct messages', audio: 'Audio settings', profile: 'Account settings', diagnostics: 'Diagnostics' };
const phoneLayout = matchMedia('(max-width: 780px)');
function setMenu(open) {
  $('workspace-toggle').setAttribute('aria-expanded', String(open));
  $('lab').classList.toggle('menu-open', open);
}
phoneLayout.addEventListener('change', () => setMenu(false));
$('workspace-toggle').addEventListener('click', () => setMenu($('workspace-toggle').getAttribute('aria-expanded') !== 'true'));
$('lab').addEventListener('keydown', event => {
  if (event.key === 'Escape' && phoneLayout.matches && $('lab').classList.contains('menu-open') && !event.target.closest('dialog')) {
    setMenu(false);
    $('workspace-toggle').focus();
  }
});
async function workspaceApi(path, body) {
  const response = await fetch(path, { signal: AbortSignal.timeout(15000), method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': workspaceCsrf }, body: JSON.stringify(body) }) });
  if (response.status === 401) window.dispatchEvent(new Event('voxharbor-owner-expired'));
  const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Workspace storage is unavailable.'); return result;
}
let confirmResolve;
function confirmAction(title, description, accept = 'Continue') {
  if (confirmResolve) return Promise.resolve(false);
  $('confirm-title').textContent = title; $('confirm-description').textContent = description; $('confirm-accept').textContent = accept;
  $('confirm-dialog').showModal(); return new Promise(resolve => { confirmResolve = resolve; });
}
function finishConfirm(value) { const resolve = confirmResolve; confirmResolve = undefined; $('confirm-dialog').close(); resolve?.(value); }
$('confirm-form').addEventListener('submit', event => { event.preventDefault(); finishConfirm(true); });
$('confirm-cancel').addEventListener('click', () => finishConfirm(false));
$('confirm-dialog').addEventListener('cancel', event => { event.preventDefault(); finishConfirm(false); });
async function navigate(next, { replace = false, fromHistory = false, force = false } = {}) {
  next = resolvePage('#' + next); const generation = ++routeGeneration;
  if (!signedIn) return false;
  if (page === 'connection' && next !== page && document.querySelector('.editor-fields').disabled) {
    if (fromHistory) history.replaceState(null, '', '#' + page);
    return false;
  }
  if (!force && page === 'connection' && next !== page && editorDirty && !await confirmAction('Discard unsaved changes?', 'Your saved connection has not changed. Leave this editor and discard the changes?', 'Discard changes')) {
    if (fromHistory) history.replaceState(null, '', '#' + page); return false;
  }
  if (generation !== routeGeneration || !signedIn) return false;
  if (page === 'connection' && next !== page) {
    populateEditor(preferences?.bookmarks.find(item => item.id === selectedBookmark));
  }
  page = next;
  setMenu(false);
  if (page === 'conversation' && privatePeer && connected && $('chat-scope').querySelector('option[value=private]')) $('chat-scope').value = 'private';
  if (page === 'console' && scope() === 'private') { $('chat-scope').value = 'channel'; renderMessages(); }
  for (const section of document.querySelectorAll('section[data-page]:not(#lab)')) section.hidden = section.dataset.page !== page;
  $('lab').dataset.page = page; $('page-breadcrumb').textContent = pageCopy[page];
  for (const button of document.querySelectorAll('.top-actions [data-route], .rail-home, #account-label')) { if (button.dataset.route === page) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); }
  (page === 'conversation' ? $('direct-chat-slot') : $('console-chat-slot')).append($('chat-panel'));
  if (!fromHistory && location.hash !== '#' + page) history[replace ? 'replaceState' : 'pushState'](null, '', '#' + page);
  document.title = `VoxHarbor · ${pageCopy[page]}`;
  const section = document.querySelector(`section[data-page="${page}"]:not(#lab)`); section.id ||= `page-${page}`;
  $('workspace-content').scrollTop = 0; section.querySelector('h1')?.focus({ preventScroll: true });
  if (page === 'channels') renderBrowser(); if (page === 'conversation' || page === 'console') renderMessages();
  return true;
}
window.addEventListener('hashchange', () => void navigate(resolvePage(location.hash), { fromHistory: true }));
for (const button of document.querySelectorAll('[data-route]')) button.addEventListener('click', event => { event.preventDefault(); void navigate(button.dataset.route); });
function clearEditorSecrets() { $('ts3-password').value = ''; $('ts3-channel-password').value = ''; $('bookmark-clear-passwords').checked = false; }
function applyConnection(connection) {
  clearEditorSecrets();
  $('ts3-host').value = connection?.host || ''; $('ts3-port').value = String(connection?.port || 9987); $('ts3-nickname').value = connection?.nickname || preferences?.nickname || '';
  $('ts3-channel').value = connection?.channelId ? String(connection.channelId) : '';
  $('ts3-password').placeholder = connection?.hasPassword ? 'Saved · leave blank to keep' : 'Optional';
  $('ts3-channel-password').placeholder = connection?.hasChannelPassword ? 'Saved · leave blank to keep' : 'Optional';
}
function populateEditor(connection) {
  selectedBookmark = connection?.id;
  applyConnection(connection);
  $('editor-title').textContent = selectedBookmark ? 'Edit connection' : 'Add server';
  $('bookmark-name').value = connection?.name || ''; $('bookmark-delete').hidden = !selectedBookmark;
  $('bookmark-passwords').checked = true; $('editor-status').textContent = ''; editorDirty = false;
}
async function editConnection(connection) {
  if (preferenceBusy) return;
  if (page === 'connection' && editorDirty && !await confirmAction('Discard unsaved changes?', 'Open another destination and discard the current edits?', 'Discard changes')) return;
  populateEditor(connection);
  await navigate('connection');
}
async function startConnection(connection, passwords = {}, { reopen = true } = {}) {
  const epoch = workspaceEpoch;
  const bookmarkId = preferences?.bookmarks.find(item => item.id === connection.id)?.id;
  if (reopen && isActiveServer(connection, bookmarkId)) {
    await navigate('console');
    return;
  }
  const availability = connectionAvailability();
  if (availability !== 'ready') {
    if (availability === 'identity') await navigate('identity');
    else $('notice').textContent = availability === 'saving' ? 'Wait for the connection settings to finish saving.' : 'Connection service is unavailable or still loading.';
    return;
  }
  if (preferenceBusy) { $('notice').textContent = 'Wait for your connection edits to finish saving.'; return; }
  if (!await navigate('console') || epoch !== workspaceEpoch || connectionAvailability() !== 'ready') return;
  activeServer = { ...connection, bookmarkId };
  void connectTo(activeServer, passwords);
}
function isActiveServer(connection, bookmarkId) {
  if (!connectionActive || !sameDestination(activeServer, connection)) return false;
  if (bookmarkId) return bookmarkId === activeServer.bookmarkId;
  return !preferences?.bookmarks.some(item => item.id === activeServer.bookmarkId && sameDestination(item, activeServer));
}
function destinationRow(connection, { bookmark = false } = {}) {
  const name = connection.name || `${connection.host}:${connection.port}`;
  const active = isActiveServer(connection, bookmark ? connection.id : undefined);
  const row = node('article', undefined, 'destination-row');
  row.classList.toggle('active-destination', active);
  const info = node('div', undefined, 'destination-info');
  const heading = node('div', undefined, 'destination-heading');
  heading.append(node('h3', name));
  if (active) heading.append(node('span', 'Current session', 'session-label'));
  const details = node('p', undefined, 'destination-meta');
  if (bookmark) details.append(node('span', `${connection.host}:${connection.port}`, 'server-address'));
  details.append(node('span', connection.nickname));
  info.append(heading, details);
  const actions = node('div', undefined, 'row');
  const connect = node('button', active ? 'Open room' : bookmark ? 'Connect' : 'Reconnect', 'secondary');
  connect.append(icon('arrow'));
  connect.disabled = !active && connectionAvailability() === 'saving';
  connect.setAttribute('aria-label', `${active ? 'Open room for' : 'Connect to'} ${name}`);
  connect.addEventListener('click', () => void startConnection(connection));
  actions.append(connect);
  if (bookmark) {
    const edit = node('button', 'Edit', 'quiet');
    edit.setAttribute('aria-label', `Edit ${name}`);
    edit.addEventListener('click', () => void editConnection(connection));
    actions.append(edit);
  }
  const mark = node('span', serverInitials(connection), 'server-mark');
  mark.setAttribute('aria-hidden', 'true');
  row.append(mark, info, actions);
  return row;
}
function renderBookmarks() {
  $('editor-connect').disabled = preferenceBusy || !preferences || connectionAvailability() !== 'ready';
  if (!preferences) return;
  const bookmarks = preferences.bookmarks;
  const last = preferences.connection;
  const activeBookmark = bookmarks.some(item => isActiveServer(item, item.id));
  const recent = last && (!bookmarks.some(item => sameDestination(item, last)) || (connectionActive && !activeBookmark)) ? last : undefined;
  const focused = document.activeElement?.dataset.serverKey;
  const rail = document.createDocumentFragment();
  for (const connection of recent ? [...bookmarks, recent] : bookmarks) {
    const bookmarkId = bookmarks.includes(connection) ? connection.id : undefined;
    const active = isActiveServer(connection, bookmarkId);
    const name = connection.name || `${connection.host}:${connection.port}`;
    const button = node('button', serverInitials(connection), 'rail-button');
    button.dataset.serverKey = bookmarkId ? `bookmark:${bookmarkId}` : 'last';
    button.title = name;
    button.setAttribute('aria-label', `${active ? 'Open room for' : 'Connect to'} ${name}`);
    if (active) button.setAttribute('aria-current', 'true');
    button.disabled = !active && connectionAvailability() === 'saving';
    button.addEventListener('click', () => void (active ? navigate('console') : startConnection(connection)));
    rail.append(button);
  }
  $('server-list').replaceChildren(rail);
  if (focused) [...$('server-list').children].find(button => button.dataset.serverKey === focused)?.focus({ preventScroll: true });
  const rows = bookmarks.map(connection => destinationRow(connection, { bookmark: true }));
  if (!rows.length) {
    const empty = node('div', undefined, 'destinations-empty');
    const mark = node('span', undefined, 'room-mark');
    mark.append(icon('servers'));
    empty.append(mark, node('h3', 'No saved servers'), node('p', 'Add a server to keep it in your workspace for next time.', 'hint'));
    rows.push(empty);
  }
  $('saved-count').textContent = String(bookmarks.length);
  $('bookmarks').replaceChildren(...rows);
  $('recent-section').hidden = !recent;
  $('recent-connection').replaceChildren(...(recent ? [destinationRow(recent)] : []));
  $('workspace-loading').hidden = true;
}
function applyTheme() { document.documentElement.dataset.theme = theme === 'system' ? 'dark' : theme; $('theme-toggle').textContent = `Theme: ${theme}`; }
export async function loadWorkspace(token) {
  const epoch = ++workspaceEpoch; workspaceCsrf = token; preferences = undefined; signedIn = true; editorDirty = false;
  await navigate(resolvePage(location.hash), { replace: true, force: true });
  try {
    const value = await workspaceApi('/api/preferences'); if (epoch !== workspaceEpoch) return;
    preferences = value; theme = value.theme; applyTheme();
    if (page === 'connection' && !editorDirty) applyConnection();
    $('profile-nickname').value = value.nickname;
    $('bookmark-save').disabled = false; renderBookmarks();
  } catch (error) { if (epoch === workspaceEpoch) { $('workspace-loading').textContent = 'Destinations could not be loaded. Reload to try again.'; $('preferences-status').textContent = error.message; } }
}
export function resetWorkspace() {
  ++workspaceEpoch; signedIn = false; preferences = undefined; workspaceCsrf = undefined; selectedBookmark = undefined; preferenceBusy = false; editorDirty = false;
  document.querySelector('.editor-fields').disabled = false;
  clearEditorSecrets(); activeServer = undefined; $('server-list').replaceChildren(); $('connection-form').reset(); $('profile-nickname').value = ''; $('bookmarks').replaceChildren(); $('saved-count').textContent = ''; $('workspace-loading').hidden = false; $('workspace-loading').textContent = 'Loading your connections…'; $('recent-section').hidden = true; $('recent-connection').replaceChildren();
  $('editor-status').textContent = ''; $('preferences-status').textContent = '';
  if (confirmResolve) finishConfirm(false); history.replaceState(null, '', '#connections');
}
async function savePreferences(value) {
  if (!preferences || preferenceBusy) throw new Error('Wait for your destinations to finish loading or saving.');
  const epoch = workspaceEpoch; preferenceBusy = true; $('bookmark-save').disabled = true; $('editor-connect').disabled = true;
  try { const result = await workspaceApi('/api/preferences', value); if (epoch !== workspaceEpoch) return; preferences = result; return result; }
  finally { if (epoch === workspaceEpoch) { preferenceBusy = false; $('bookmark-save').disabled = false; renderBookmarks(); } }
}
window.addEventListener('voxharbor-connection-saved', ({ detail }) => { if (!workspaceCsrf) return; preferences = detail; renderBookmarks(); });
window.addEventListener('voxharbor-capabilities', renderBookmarks);
function node(tag, text, className) { const element = document.createElement(tag); if (text !== undefined) element.textContent = text; if (className) element.className = className; return element; }
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}
function initials(name) {
  return name.trim().split(/\s+/, 2).map(word => [...word][0]).join('').toUpperCase() || '—';
}
function serverInitials(connection) {
  return connection.name ? initials(connection.name) : connection.host.slice(0, 2).toUpperCase();
}
function avatar(name) {
  const mark = node('span', initials(name), 'initials');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}
function scope() { return $('chat-scope').value; }
function own() { return state?.participants.find(client => client.id === state.ownClientId); }
function scopeKey(message) { return message.target === 'private' || message.target === 'poke' ? `private:${message.peerUid || (message.peerId ?? message.clientId)}` : message.target === 'channel' ? `channel:${message.channelId}` : 'server'; }
function activeKey() { return scope() === 'private' ? `private:${privatePeerUid || privatePeer}` : scope() === 'channel' ? `channel:${own()?.channelId}` : 'server'; }
function renderMessages() {
  const nextDraftKey = activeKey();
  if (draftKey !== nextDraftKey) {
    if (draftKey) { if ($('message-input').value) drafts.set(draftKey, $('message-input').value); else drafts.delete(draftKey); }
    if (drafts.size > 40) drafts.delete(drafts.keys().next().value);
    $('message-input').value = drafts.get(nextDraftKey) || ''; draftKey = nextDraftKey;
  }
  const list = $('messages'); const oldScroll = list.scrollTop; const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const fragment = document.createDocumentFragment();
  for (const message of (page === 'conversation' && scope() !== 'private' ? [] : messages.filter(message => scopeKey(message) === activeKey()))) {
    const row = node('li', undefined, `message${message.outgoing ? ' own-message' : ''}`);
    row.dataset.message = String(message.id);
    const body = node('div', undefined, 'message-content');
    const heading = node('div', undefined, 'message-heading');
    const date = new Date(message.at);
    const time = node('time', date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    time.dateTime = date.toISOString();
    heading.append(node('strong', message.name), time);
    body.append(heading, node('p', message.message));
    row.append(avatar(message.name), body); fragment.append(row);
  }
  list.replaceChildren(fragment);
  $('chat-empty').hidden = list.children.length > 0;
  $('chat-empty-label').textContent = page === 'conversation' && scope() !== 'private' ? 'Choose a participant to start a conversation.' : !connected ? 'Connect to a server to send messages.' : 'No messages yet.';
  list.scrollTop = pinned ? list.scrollHeight : oldScroll;
  const channel = state?.channels.find(channel => channel.id === own()?.channelId);
  const peer = state?.participants.find(client => client.id === privatePeer && (!privatePeerUid || client.uid === privatePeerUid));
  $('chat-context').textContent = scope() === 'private' ? `Private conversation with ${peer?.name || 'a disconnected participant'}` : scope() === 'server' ? 'Visible to the server. Messages are not saved.' : channel ? `Current channel · ${channel.name}` : 'Messages stay in this browser session.';
  $('message-input').disabled = !connected || (scope() === 'private' && !peer);
  $('message-send').disabled = $('message-input').disabled || sending;
  for (const button of document.querySelectorAll('[data-chat-scope]')) button.setAttribute('aria-pressed', String(button.dataset.chatScope === scope()));
  $('private-chat').setAttribute('aria-pressed', String(scope() === 'private'));

  $('message-input').placeholder = scope() === 'private' ? `Message ${peer?.name || 'participant'}…` : scope() === 'server' ? 'Message the server…' : channel ? `Message ${channel.name}…` : 'Message this room…';
  renderThreads();
  $('poke-open').hidden = scope() !== 'private'; $('poke-open').disabled = !connected || !peer;
}
function appendMessage(message) {
  const duplicate = messages.some(previous => previous.outgoing !== message.outgoing && previous.clientId === message.clientId && scopeKey(previous) === scopeKey(message) && previous.message === message.message && Math.abs(previous.at - message.at) < 5000);
  if (duplicate) return;
  messages.push({ ...message, id: ++sequence }); if (messages.length > 200) messages.shift(); renderMessages();
}
function openPrivate(client) {
  unread.delete(client.uid || String(client.id));
  privatePeer = client.id;
  privatePeerUid = client.uid || undefined;
  let option = $('chat-scope').querySelector('option[value="private"]');
  if (!option) { option = new Option('', 'private'); $('chat-scope').add(option); }
  option.textContent = `Private · ${client.name}`; $('chat-scope').value = 'private';
  threads.set(client.uid || String(client.id), { ...client }); renderMessages(); void navigate('conversation').then(() => $('message-input').focus());
}

function emptyRoom() {
  $('voice-room-name').textContent = 'No room joined';
  $('selected-channel-name').textContent = 'Current room';
  $('channel-context').textContent = '';
  $('selected-channel-topic').textContent = '';
  $('mixer-count').textContent = '';
  $('subscription-toggle').hidden = true;
  $('member-list').replaceChildren(node('p', 'Connect to see room participants.', 'hint'));
}
function renderChannel() {
  renderRooms();
  if (!state) return;
  const channel = state.channels.find(channel => channel.id === own()?.channelId);
  if (!channel) { emptyRoom(); return; }
  const peers = state.participants.filter(client => client.channelId === channel.id && client.id !== state.ownClientId);
  $('selected-channel-name').textContent = channel.name;
  $('voice-room-name').textContent = channel.name;
  $('selected-channel-topic').textContent = channel.topic || '';
  $('channel-context').textContent = channel.codec === 4 || channel.codec === 5 ? 'Opus voice' : 'Unsupported audio codec';
  $('subscription-toggle').hidden = false; $('subscription-toggle').disabled = !connected;
  $('subscription-toggle').textContent = channel.subscribed ? 'Unsubscribe' : 'Subscribe';
  const fragment = document.createDocumentFragment();
  for (const client of peers) {
    const card = node('div', undefined, 'member'); card.dataset.member = String(client.id);
    card.classList.toggle('speaking', activeSpeakers.has(client.id));
    const baseStatus = client.awayMessage !== null && client.awayMessage !== undefined ? `Away${client.awayMessage ? ` · ${client.awayMessage}` : ''}` : client.outputMuted ? 'Output muted' : client.inputMuted ? 'Microphone muted' : 'Listening';
    const status = node('span', activeSpeakers.has(client.id) ? 'Speaking' : baseStatus, 'hint'); status.dataset.baseStatus = baseStatus;
    const header = node('div', undefined, 'member-heading');
    const info = node('div', undefined, 'member-info'); info.append(node('strong', client.name), status);
    header.append(avatar(client.name), info); card.append(header);
    const volumeLabel = node('label', 'Volume', 'member-volume');
    const value = Math.round(getParticipantVolume(client.id) * 100);
    const volume = node('input'); volume.type = 'range'; volume.min = '0'; volume.max = '200'; volume.value = String(value); volume.disabled = !connected;
    volume.dataset.volumeClient = String(client.id); volume.setAttribute('aria-label', `Playback volume for ${client.name}`); volume.setAttribute('aria-valuetext', `${value} percent`);
    volume.addEventListener('input', () => setParticipantVolume(client.id, Number(volume.value) / 100));
    const output = node('output', `${value}%`); output.dataset.volumeReadout = String(client.id);
    volumeLabel.append(volume, output); card.append(volumeLabel);
    const actions = node('div', undefined, 'member-actions');
    const message = node('button', 'Message', 'quiet'); message.disabled = !connected; message.addEventListener('click', () => openPrivate(client));
    const poke = node('button', 'Poke', 'quiet'); poke.disabled = !connected; poke.addEventListener('click', () => { openPrivate(client); $('poke-open').click(); });
    actions.append(message, poke); card.append(actions); fragment.append(card);
  }
  if (!fragment.childNodes.length) fragment.append(node('p', 'No other visible participants.', 'hint'));
  const focused = document.activeElement?.dataset.volumeClient; const scroll = $('member-list').scrollTop;
  $('member-list').replaceChildren(fragment); $('member-list').scrollTop = scroll;
  if (focused) $('member-list').querySelector(`[data-volume-client="${focused}"]`)?.focus({ preventScroll: true });
  $('mixer-count').textContent = String(peers.length);
}
window.addEventListener('voxharbor-volume', ({ detail }) => {
  for (const input of document.querySelectorAll('[data-volume-client]')) if (Number(input.dataset.volumeClient) === detail.id) { input.value = String(Math.round(detail.volume * 100)); input.setAttribute('aria-valuetext', `${input.value} percent`); }
  for (const output of document.querySelectorAll('[data-volume-readout]')) if (Number(output.dataset.volumeReadout) === detail.id) { output.textContent = `${Math.round(detail.volume * 100)}%`; }
});

$('subscription-toggle').addEventListener('click', async () => {
  const channel = state?.channels.find(channel => channel.id === own()?.channelId); if (!channel) return;
  $('subscription-toggle').disabled = true;
  try { await clientCommand({ type: 'subscribe', channelId: channel.id, subscribed: !channel.subscribed }); }
  catch (error) { $('notice').textContent = error.message; }
  finally { renderChannel(); }
});
$('nickname-update').addEventListener('click', async () => {
  const session = serverEpoch;
  $('nickname-update').disabled = true;
  try {
    await clientCommand({ type: 'nickname', name: $('profile-nickname').value.trim() });
    if (session === serverEpoch) $('profile-status').textContent = 'Nickname updated.';
  }
  catch (error) { if (session === serverEpoch) $('profile-status').textContent = error.message; }
  finally { if (session === serverEpoch) $('nickname-update').disabled = !connected; }
});
$('away-toggle').addEventListener('click', async () => {
  const session = serverEpoch;
  $('away-toggle').disabled = true;
  try {
    if (new TextEncoder().encode($('away-message').value).length > 500) throw new Error('Keep the away message within 500 UTF-8 bytes.');
    await clientCommand({ type: 'away', away: own()?.awayMessage === null || own()?.awayMessage === undefined, message: $('away-message').value });
    if (session === serverEpoch) $('profile-status').textContent = 'Status updated.';
  }
  catch (error) { if (session === serverEpoch) $('profile-status').textContent = error.message; }
  finally { if (session === serverEpoch) $('away-toggle').disabled = !connected; }
});
$('poke-open').addEventListener('click', () => { const peer = state?.participants.find(client => client.id === privatePeer && (!privatePeerUid || client.uid === privatePeerUid)); if (!peer) return; $('poke-recipient').textContent = peer.name; $('poke-message').value = ''; $('poke-status').textContent = ''; $('poke-dialog').showModal(); });
$('poke-form').addEventListener('submit', async event => {
  event.preventDefault(); const id = privatePeer; const uid = privatePeerUid;
  if (!connected || !state?.participants.some(client => client.id === id && (!uid || client.uid === uid))) { $('poke-status').textContent = 'This participant is no longer connected.'; return; }
  if (new TextEncoder().encode($('poke-message').value).length > 500) { $('poke-status').textContent = 'Keep the poke within 500 UTF-8 bytes.'; return; }
  let message = $('poke-message').value; $('poke-message').value = ''; $('poke-submit').disabled = true;
  try { await clientCommand({ type: 'poke', clientId: id, ...(uid ? { clientUid: uid } : {}), message }); $('poke-dialog').close(); $('message-status').textContent = 'Poke sent.'; }
  catch (error) { $('poke-status').textContent = error.message; }
  finally { message = ''; $('poke-submit').disabled = false; }
});
$('poke-dialog').addEventListener('close', () => { $('poke-message').value = ''; });
for (const button of document.querySelectorAll('[data-chat-scope]')) button.addEventListener('click', () => { $('chat-scope').value = button.dataset.chatScope; $('chat-scope').dispatchEvent(new Event('change')); });
$('chat-scope').addEventListener('change', () => { $('message-status').textContent = ''; renderMessages(); });
$('message-form').addEventListener('submit', async event => {
  event.preventDefault(); if (sending) return; const message = $('message-input').value.trim(); if (!message) return;
  if (new TextEncoder().encode(message).length > 1000) { $('message-status').textContent = 'Message is too long. Keep it within 1,000 UTF-8 bytes.'; return; }
  const epoch = workspaceEpoch; const session = serverEpoch; const requestDraftKey = activeKey(); const target = scope(); const peerId = privatePeer; const peerUid = privatePeerUid; const channelId = own()?.channelId; const sender = own();
  sending = true; $('message-send').disabled = true; $('message-status').textContent = 'Sending…';
  try {
    await clientCommand({ type: 'text_message', target, ...(target === 'channel' ? { channelId } : {}), ...(target === 'private' ? { clientId: peerId, ...(peerUid ? { clientUid: peerUid } : {}) } : {}), message });
    if (epoch !== workspaceEpoch || session !== serverEpoch) return;
    appendMessage({ target, peerId, peerUid, channelId, clientId: sender.id, name: sender.name, message, outgoing: true, at: Date.now() });
    drafts.delete(requestDraftKey); if (activeKey() === requestDraftKey && $('message-input').value.trim() === message) $('message-input').value = ''; $('message-status').textContent = 'Sent.';
  } catch (error) { if (epoch === workspaceEpoch && session === serverEpoch) $('message-status').textContent = error.message; }
  finally { if (epoch === workspaceEpoch && session === serverEpoch) { sending = false; renderMessages(); } }
});

function renderRooms() {
  const fragment = document.createDocumentFragment();
  for (const channel of recentChannels(state?.channels || [], own()?.channelId, recent)) {
    const row = node('li'); const button = node('button');
    button.setAttribute('aria-current', String(channel.id === own()?.channelId)); button.setAttribute('aria-label', `Preview channel ${channel.name}`);
    button.append(icon('wave'), node('span', channel.name, 'room-tab-name'), node('span', String(state.participants.filter(client => client.channelId === channel.id).length), 'count'));
    button.addEventListener('click', () => { selected = channel.id; void navigate('channels'); }); row.append(button); fragment.append(row);
  }
  $('room-tabs').parentElement.hidden = !fragment.childNodes.length;
  $('room-tabs').replaceChildren(fragment);
}
function renderBrowser() {
  const fragment = document.createDocumentFragment(); const query = $('channel-search').value; let count = 0;
  for (const { channel, depth } of orderChannels(state?.channels || [])) {
    if (!matchesChannel(channel, state.channels, state.participants, query)) continue;
    count++; const row = node('li'); row.dataset.channel = String(channel.id); row.dataset.depth = String(Math.min(depth, 4));
    const button = node('button', undefined, 'channel-result'); button.setAttribute('aria-pressed', String(selected === channel.id));
    const text = node('div', undefined, 'channel-result-label'); text.append(node('strong', channel.name), node('span', channelPath(channel, state.channels) || 'Top-level channel', 'hint'));
    const people = state.participants.filter(person => person.channelId === channel.id);
    const matching = query.trim() ? people.filter(person => person.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(person => person.name).join(', ') : '';
    if (matching) text.append(node('span', `People: ${matching}`, 'hint'));
    button.classList.toggle('joined-channel', channel.id === own()?.channelId);
    const occupancy = node('span', String(people.length), 'channel-occupancy count');
    occupancy.title = `${people.length} ${people.length === 1 ? 'participant' : 'participants'}`;
    button.setAttribute('aria-label', `Preview ${channel.name}, ${occupancy.title}${channel.passwordProtected ? ', password required' : ''}`);
    button.append(icon(channel.passwordProtected ? 'lock' : 'wave'), text, occupancy);
    if (channel.id === own()?.channelId) button.setAttribute('aria-current', 'location');
    button.addEventListener('click', async () => {
      if (page !== 'channels' && !await navigate('channels')) return;
      selected = channel.id; $('join-password').value = ''; $('join-status').textContent = ''; renderBrowser();
      $('channel-detail').focus({ preventScroll: true });
      $('channel-detail').scrollIntoView({ block: 'nearest' });
    }); row.append(button); fragment.append(row);
  }
  const focus = document.activeElement?.closest('[data-channel]')?.dataset.channel; const scroll = $('ts3-channels').scrollTop;
  $('ts3-channels').replaceChildren(fragment); $('ts3-channels').scrollTop = scroll;
  if (focus) $('ts3-channels').querySelector(`[data-channel="${focus}"] button`)?.focus({ preventScroll: true });
  $('channel-count').textContent = state?.channels.length ? query.trim() ? `${count} / ${state.channels.length}` : String(state.channels.length) : '';
  $('tree-empty').hidden = Boolean(state?.channels.length); $('search-empty').hidden = !state?.channels.length || count > 0;
  const channel = state?.channels.find(channel => channel.id === selected);
  $('browse-channel-name').textContent = channel?.name || 'Choose a channel'; $('browse-channel-topic').textContent = channel?.topic || '';
  $('browse-channel-meta').textContent = channel ? `${channelPath(channel, state.channels) || 'Top-level channel'}${channel.passwordProtected ? ' / Password required' : ''}${!connected ? ' / Last received state' : ''}` : 'Select a room to preview its participants.';
  const people = state?.participants.filter(person => person.channelId === selected) || [];
  $('browse-participants').replaceChildren(...people.map(person => {
    const item = node('li');
    const label = node('div', undefined, 'preview-person');
    label.append(avatar(person.name), node('span', person.name));
    item.append(label);
    if (person.id !== state.ownClientId) {
      const message = node('button', 'Message', 'quiet');
      message.disabled = !connected;
      message.addEventListener('click', () => openPrivate(person));
      item.append(message);
    }
    return item;
  }));
  $('browse-empty').hidden = !channel || people.length > 0;
  $('join-form').hidden = !channel || channel.id === own()?.channelId; $('browse-return').hidden = !channel || channel.id !== own()?.channelId;
  $('join-password').hidden = !channel?.passwordProtected; $('join-password-label').hidden = !channel?.passwordProtected; $('join-password').required = Boolean(channel?.passwordProtected);
  $('join-submit').disabled = !connected;
}
function renderThreads() {
  const fragment = document.createDocumentFragment();
  const totalUnread = [...unread.values()].reduce((sum, count) => sum + count, 0); $('messages-nav').textContent = totalUnread ? `Direct messages (${totalUnread})` : 'Direct messages';
  const peers = state?.participants.filter(person => person.id !== state.ownClientId) || [];
  for (const person of peers) { const key = person.uid || String(person.id); if (!threads.has(key)) threads.set(key, person); }
  for (const [key, person] of threads) {
    const current = peers.find(peer => (peer.uid || String(peer.id)) === key);
    const button = node('button', undefined, 'thread');
    const text = node('span', undefined, 'thread-info');
    text.append(node('strong', person.name), node('span', `${unread.get(key) ? `${unread.get(key)} unread · ` : ''}${current && connected ? 'Available' : 'Disconnected'}`, 'hint'));
    button.append(avatar(person.name), text);
    button.setAttribute('aria-pressed', String(Boolean(current && privatePeer === current.id))); button.disabled = !current || !connected;
    button.addEventListener('click', () => openPrivate(current)); fragment.append(button);
  }
  if (!fragment.childNodes.length) fragment.append(node('p', 'Connected participants will appear here.', 'hint'));
  $('conversation-threads').replaceChildren(fragment);
  const peer = state?.participants.find(person => person.id === privatePeer && (!privatePeerUid || person.uid === privatePeerUid));
  $('direct-chat-name').textContent = peer?.name || 'Conversation';
  $('direct-name').textContent = peer?.name || 'Choose someone'; $('direct-status').textContent = peer ? state.channels.find(channel => channel.id === peer.channelId)?.name || 'Connected participant' : 'Choose a participant to start a private conversation.';
  $('direct-volume').disabled = !peer || !connected; $('direct-poke').disabled = !peer || !connected;
  $('direct-volume').value = String(Math.round(getParticipantVolume(peer?.id) * 100)); $('direct-volume-value').textContent = `${$('direct-volume').value}% / Range 0–200%`;
  if (page === 'conversation' && scope() !== 'private') { $('message-input').disabled = true; $('message-send').disabled = true; $('chat-context').textContent = 'Choose a participant to open a private conversation.'; }
}
$('direct-volume').addEventListener('input', () => { if (privatePeer) { setParticipantVolume(privatePeer, Number($('direct-volume').value) / 100); $('direct-volume-value').textContent = `${$('direct-volume').value}% / Range 0–200%`; } });
$('direct-poke').addEventListener('click', () => $('poke-open').click());
for (const button of document.querySelectorAll('[data-return-scope]')) button.addEventListener('click', () => { $('chat-scope').value = button.dataset.returnScope; renderMessages(); void navigate('console'); });
$('private-chat').addEventListener('click', () => { void navigate('conversation'); });
$('channel-search').addEventListener('input', renderBrowser);
$('join-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = selected;
  const session = serverEpoch;
  let password = $('join-password').value; $('join-password').value = ''; $('join-submit').disabled = true;
  try {
    await joinChannel(id, password);
    if (session === serverEpoch && page === 'channels' && selected === id) { $('join-status').textContent = ''; await navigate('console'); }
  } catch (error) {
    if (session === serverEpoch && selected === id) $('join-status').textContent = error.message;
  } finally { password = ''; if (session === serverEpoch) $('join-submit').disabled = !connected; }
});
$('connection-add').addEventListener('click', () => void editConnection());
for (const button of document.querySelectorAll('[data-add-server]')) button.addEventListener('click', () => void editConnection());
$('connection-form').addEventListener('input', () => { editorDirty = true; });
async function saveEditor(connect) {
  if (!$('connection-form').reportValidity() || preferenceBusy) return;
  if (connect && connectionAvailability() !== 'ready') { $('editor-status').textContent = 'Set up your identity and wait for any connection to finish saving.'; return; }
  const epoch = workspaceEpoch; const id = selectedBookmark || crypto.randomUUID();
  const connectionPasswords = {}; if ($('ts3-password').value) connectionPasswords.password = $('ts3-password').value; if ($('ts3-channel-password').value) connectionPasswords.channelPassword = $('ts3-channel-password').value; if ($('bookmark-clear-passwords').checked) { connectionPasswords.password = ''; connectionPasswords.channelPassword = ''; }
  const bookmark = { id, name: $('bookmark-name').value.trim(), host: $('ts3-host').value.trim(), port: Number($('ts3-port').value), nickname: $('ts3-nickname').value.trim(), channelId: $('ts3-channel').value ? Number($('ts3-channel').value) : null };
  if ($('bookmark-passwords').checked) { if ($('ts3-password').value) bookmark.password = $('ts3-password').value; if ($('ts3-channel-password').value) bookmark.channelPassword = $('ts3-channel-password').value; }
  if ($('bookmark-clear-passwords').checked) { bookmark.password = ''; bookmark.channelPassword = ''; }
  $('editor-status').textContent = 'Saving your destination…';
  document.querySelector('.editor-fields').disabled = true;
  try {
    const result = await savePreferences({ ...preferences, nickname: bookmark.nickname, theme, bookmarks: selectedBookmark ? preferences.bookmarks.map(item => item.id === id ? bookmark : item) : [...preferences.bookmarks, bookmark] });
    if (!result || epoch !== workspaceEpoch) return;
    document.querySelector('.editor-fields').disabled = false;
    editorDirty = false; selectedBookmark = id; clearEditorSecrets();
    $('editor-status').textContent = 'Connection saved.';
    if (connect) await startConnection(result.bookmarks.find(item => item.id === id), connectionPasswords, { reopen: false }); else await navigate('connections');
  } catch (error) { if (epoch === workspaceEpoch) $('editor-status').textContent = error.message; }
  finally {
    connectionPasswords.password = ''; connectionPasswords.channelPassword = ''; bookmark.password = ''; bookmark.channelPassword = '';
    if (epoch === workspaceEpoch) document.querySelector('.editor-fields').disabled = false;
  }
}
$('connection-form').addEventListener('submit', event => { event.preventDefault(); void saveEditor(true); });
$('bookmark-save').addEventListener('click', () => void saveEditor(false));
$('bookmark-delete').addEventListener('click', async () => {
  if (!selectedBookmark || !preferences || preferenceBusy) return;
  const id = selectedBookmark;
  if (!await confirmAction('Delete this saved connection?', 'This removes only the saved destination. Your account and TeamSpeak identity are kept.', 'Delete connection')) return;
  try { const result = await savePreferences({ ...preferences, bookmarks: preferences.bookmarks.filter(item => item.id !== id) }); if (!result) return; editorDirty = false; await navigate('connections'); }
  catch (error) { $('editor-status').textContent = error.message; }
});
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => $(button.dataset.close).close());
$('message-input').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!$('message-send').disabled) $('message-form').requestSubmit(); } });
$('theme-toggle').addEventListener('click', async () => { theme = themes[(themes.indexOf(theme) + 1) % themes.length]; applyTheme(); if (preferences) try { await savePreferences({ ...preferences, theme }); } catch (error) { $('notice').textContent = error.message; } });
window.addEventListener('voxharbor-speaking', ({ detail }) => { activeSpeakers = new Set(detail); for (const card of $('member-list').querySelectorAll('[data-member]')) { const active = activeSpeakers.has(Number(card.dataset.member)); card.classList.toggle('speaking', active); const status = card.querySelector('[data-base-status]'); if (status) status.textContent = active ? 'Speaking' : status.dataset.baseStatus; } });
window.addEventListener('voxharbor-state', ({ detail }) => {
  state = detail; const current = own()?.channelId;
  if (previousOwnChannel && previousOwnChannel !== current && scope() === 'channel') { $('message-input').value = ''; $('message-status').textContent = 'Channel changed. The previous draft was cleared.'; }
  if (previousOwnChannel !== current) recent = [current, ...recent].filter(Boolean).slice(0, 4);
  if (!selected || !state.channels.some(channel => channel.id === selected)) selected = current;
  previousOwnChannel = current; if (document.activeElement !== $('profile-nickname')) $('profile-nickname').value = own()?.name || '';
  $('away-toggle').textContent = own()?.awayMessage !== null && own()?.awayMessage !== undefined ? 'Return from away' : 'Set away';
  $('server-name').textContent = state.server.name; renderChannel(); renderBrowser(); renderMessages();
});
window.addEventListener('voxharbor-connection', ({ detail }) => {
  connected = detail.state === 'connected'; connectionActive = ['connected', 'connecting', 'retrying', 'offline'].includes(detail.state);
  $('lab').dataset.connection = detail.state;
  $('connection-badge').textContent = ({connected:'Connected',connecting:'Connecting',retrying:'Reconnecting',stopped:'Offline',offline:'Network offline',failed:'Connection failed',expired:'Signed out'})[detail.state] || detail.state;
  $('connection-badge').dataset.state = detail.state;
  if (detail.state === 'connecting' && activeServer) $('server-name').textContent = activeServer.name || activeServer.host;
  if (['stopped', 'expired'].includes(detail.state)) $('server-name').textContent = 'TeamSpeak workspace';
  $('nickname-update').disabled = !connected; $('away-toggle').disabled = !connected;
  if (!connected) { privatePeer = undefined; privatePeerUid = undefined; $('chat-scope').querySelector('option[value="private"]')?.remove(); if (scope() === 'private') $('chat-scope').value = 'channel'; $('message-input').value = ''; }
  if (detail.state === 'stopped') {
    ++serverEpoch;
    messages.length = 0; drafts.clear(); draftKey = undefined; threads.clear(); unread.clear(); sending = false;
    previousOwnChannel = undefined; activeSpeakers.clear();
    $('chat-scope').value = 'channel'; $('message-status').textContent = '';
    $('join-password').value = ''; $('join-status').textContent = ''; $('channel-search').value = '';
    $('away-message').value = ''; $('profile-status').textContent = '';
  }
  if (['stopped','failed','expired'].includes(detail.state)) { state = undefined; selected = undefined; recent = []; emptyRoom(); }
  renderBookmarks(); renderChannel(); renderBrowser(); renderMessages();
});
window.addEventListener('voxharbor-message', ({ detail }) => {
  if ((detail.target === 'private' || detail.target === 'poke') && detail.clientId !== state?.ownClientId && !(page === 'conversation' && privatePeer === detail.clientId)) { const key = detail.uid || String(detail.clientId); unread.set(key, (unread.get(key) || 0) + 1); }
  const outgoing = detail.clientId === state?.ownClientId; const peerId = outgoing ? detail.targetClientId : detail.clientId;
  const peerUid = (outgoing ? detail.targetUid : detail.uid) || state?.participants.find(client => client.id === peerId)?.uid;
  appendMessage({ ...detail, peerId, peerUid, at: Date.now(), outgoing });
  if ((detail.target === 'private' || detail.target === 'poke') && scope() !== 'private') $('message-status').textContent = `New ${detail.target === 'poke' ? 'poke' : 'private message'} from ${detail.name}. Open Private to read it.`;
});
window.addEventListener('voxharbor-reset', () => {
  ++serverEpoch;
  state = undefined; connected = false; connectionActive = false; selected = undefined; recent = []; privatePeer = undefined; privatePeerUid = undefined; previousOwnChannel = undefined;
  messages.length = 0; drafts.clear(); draftKey = undefined; threads.clear(); unread.clear(); sending = false; activeSpeakers.clear();
  $('chat-scope').querySelector('option[value="private"]')?.remove(); $('chat-scope').value = 'channel';
  for (const id of ['message-input', 'channel-search', 'join-password', 'away-message', 'poke-message']) $(id).value = '';
  for (const id of ['message-status', 'join-status', 'profile-status']) $(id).textContent = '';
  $('server-name').textContent = 'TeamSpeak workspace'; $('connection-badge').textContent = 'Offline'; $('lab').dataset.connection = 'stopped';
  emptyRoom(); renderRooms(); renderBrowser(); renderMessages();
  for (const dialog of document.querySelectorAll('dialog[open]')) if (dialog.id !== 'confirm-dialog') dialog.close();
});
applyTheme();

$('room-members-toggle').addEventListener('click', () => {
  const toggle = $('room-members-toggle');
  toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
});
$('direct-tools-toggle').addEventListener('click', () => { const expanded = $('direct-tools-toggle').getAttribute('aria-expanded') !== 'true'; $('direct-tools-toggle').setAttribute('aria-expanded', String(expanded)); $('direct-grid').classList.toggle('show-direct-controls', expanded); });
