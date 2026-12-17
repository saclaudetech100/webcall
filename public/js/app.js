import { api } from './api.js';
import { Signaling } from './signaling.js';
import { tones, unlockAudio } from './tones.js';
import { CallSession, screenShareSupport } from './call.js';

// ====================================================================== DOM helpers

const $ = (id) => document.getElementById(id);
const el = {
  insecureBanner: $('insecure-banner'),
  authView: $('auth-view'),
  authForm: $('auth-form'),
  authUsername: $('auth-username'),
  authPassword: $('auth-password'),
  authHint: $('auth-hint'),
  authError: $('auth-error'),
  authSubmit: $('auth-submit'),
  appView: $('app-view'),
  wsStatus: $('ws-status'),
  meAvatar: $('me-avatar'),
  meName: $('me-name'),
  notifyBtn: $('notify-btn'),
  logoutBtn: $('logout-btn'),
  replacedBanner: $('replaced-banner'),
  reclaimBtn: $('reclaim-btn'),
  onlineCount: $('online-count'),
  userSearch: $('user-search'),
  userList: $('user-list'),
  userEmpty: $('user-empty'),
  historyList: $('history-list'),
  historyEmpty: $('history-empty'),
  idlePanel: $('idle-panel'),
  micWarning: $('mic-support-warning'),
  callPanel: $('call-panel'),
  callAvatar: $('call-avatar'),
  callPeerName: $('call-peer-name'),
  callStatus: $('call-status'),
  callTimer: $('call-timer'),
  callQuality: $('call-quality'),
  peerMuted: $('peer-muted'),
  shareBanner: $('share-banner'),
  shareBannerText: $('share-banner-text'),
  shareStats: $('share-stats'),
  shareStopBtn: $('share-stop-btn'),
  screenContainer: $('screen-container'),
  remoteScreen: $('remote-screen'),
  screenWaiting: $('screen-waiting'),
  screenLabel: $('screen-label-text'),
  fullscreenBtn: $('fullscreen-btn'),
  callVisual: $('call-visual'),
  callBigAvatar: $('call-big-avatar'),
  callVisualText: $('call-visual-text'),
  muteBtn: $('mute-btn'),
  shareBtn: $('share-btn'),
  hangupBtn: $('hangup-btn'),
  shareUnsupported: $('share-unsupported'),
  incomingModal: $('incoming-modal'),
  incomingAvatar: $('incoming-avatar'),
  incomingTitle: $('incoming-title'),
  acceptBtn: $('accept-btn'),
  rejectBtn: $('reject-btn'),
  shareDialog: $('share-dialog'),
  shareForm: $('share-form'),
  shareAudioRow: $('share-audio-row'),
  shareAudio: $('share-audio'),
  shareAudioUnsupported: $('share-audio-unsupported'),
  shareCancel: $('share-cancel'),
  shareConfirm: $('share-confirm'),
  toasts: $('toasts'),
  remoteAudio: $('remote-audio'),
};

function toast(message, type = 'info', ms = 4500) {
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.textContent = message;
  el.toasts.appendChild(t);
  while (el.toasts.children.length > 4) el.toasts.firstChild.remove();
  setTimeout(() => t.remove(), ms);
}

function hueFor(name) {
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function paintAvatar(node, name) {
  node.textContent = (name || '?').slice(0, 1);
  node.style.setProperty('--hue', String(hueFor(name || '?')));
}

function formatDuration(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatWhen(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now.getTime() - 86_400_000).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return time;
  if (yesterday) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

const sameName = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// ====================================================================== state

const state = {
  me: null, // { id, username }
  signaling: null,
  users: [], // [{ username, status }] other users online
  history: [],
  /**
   * The current call, or null. phase:
   *   'outgoing'  we are calling, waiting for answer
   *   'incoming'  someone is calling us, popup shown
   *   'accepting' we clicked Accept and are getting the mic / waiting for the server
   *   'active'    the call was answered; c.session is the CallSession
   */
  call: null,
  screenWaiter: null,
  muted: false,
  notification: null,
  titleTimer: null,
};

const shareSupport = screenShareSupport();

// ====================================================================== auth view

let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode;
  for (const tab of document.querySelectorAll('.tab')) {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  el.authSubmit.textContent = mode === 'login' ? 'Log in' : 'Create account';
  el.authPassword.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  el.authHint.hidden = mode === 'login';
  el.authError.hidden = true;
}

function showAuth(message) {
  el.appView.hidden = true;
  el.authView.hidden = false;
  if (message) {
    el.authError.textContent = message;
    el.authError.hidden = false;
  }
  el.authUsername.focus();
}

async function onAuthSubmit(event) {
  event.preventDefault();
  const username = el.authUsername.value.trim();
  const password = el.authPassword.value;
  el.authError.hidden = true;
  if (authMode === 'register') {
    if (!/^[A-Za-z0-9_.-]{3,24}$/.test(username)) {
      el.authError.textContent = 'Username: 3-24 characters, letters, digits, dot, dash or underscore.';
      el.authError.hidden = false;
      return;
    }
    if (password.length < 8) {
      el.authError.textContent = 'Password must be at least 8 characters.';
      el.authError.hidden = false;
      return;
    }
  }
  el.authSubmit.disabled = true;
  try {
    const { user } = authMode === 'login' ? await api.login(username, password) : await api.register(username, password);
    el.authPassword.value = '';
    showApp(user);
  } catch (err) {
    el.authError.textContent = err.message;
    el.authError.hidden = false;
  } finally {
    el.authSubmit.disabled = false;
  }
}

// ====================================================================== app view

function showApp(user) {
  state.me = user;
  el.authView.hidden = true;
  el.appView.hidden = false;
  el.meName.textContent = user.username;
  paintAvatar(el.meAvatar, user.username);
  updateNotifyButton();
  renderUsers();
  refreshHistory();

  if (state.signaling) state.signaling.close();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sig = new Signaling(`${proto}://${location.host}/ws`);
  state.signaling = sig;
  sig.addEventListener('status', (e) => onSignalingStatus(e.detail));
  sig.addEventListener('message', (e) => onSignal(e.detail));
  sig.addEventListener('replaced', () => {
    el.replacedBanner.hidden = false;
    setWsStatus('Disconnected', 'bad');
    state.users = [];
    renderUsers();
    finishCall('WebCall was opened in another tab, so this call ended here.', 'warn');
  });
  sig.addEventListener('unauthorized', () => {
    finishCall(null);
    sig.close();
    showAuth('Your session has expired. Please log in again.');
  });
  sig.connect();
}

function setWsStatus(text, kind) {
  el.wsStatus.textContent = text;
  el.wsStatus.className = `pill pill-${kind}`;
}

function onSignalingStatus(status) {
  if (status === 'connected') setWsStatus('Online', 'ok');
  else if (status === 'offline') setWsStatus('No network', 'bad');
  else setWsStatus(status === 'connecting' ? 'Connecting…' : 'Reconnecting…', 'warn');

  if (status !== 'connected') {
    // We no longer know who is online.
    state.users = [];
    renderUsers();
  }
  const c = state.call;
  if (c && c.phase === 'active') {
    el.callQuality.textContent = status === 'connected' ? el.callQuality.textContent : 'Server connection lost, reconnecting (audio continues)';
  }
}

function renderUsers() {
  const filter = el.userSearch.value.trim().toLowerCase();
  const users = state.users.filter((u) => !filter || u.username.toLowerCase().includes(filter));
  el.onlineCount.textContent = String(state.users.length);
  el.userList.replaceChildren();
  for (const u of users) {
    const li = document.createElement('li');
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    paintAvatar(avatar, u.username);
    const info = document.createElement('div');
    info.className = 'grow';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = u.username;
    const sub = document.createElement('div');
    sub.className = 'sub';
    const dot = document.createElement('span');
    dot.className = `status-dot status-${u.status}`;
    sub.append(dot, document.createTextNode(u.status === 'busy' ? 'In a call' : 'Available'));
    info.append(name, sub);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-call';
    btn.textContent = 'Call';
    btn.disabled = u.status === 'busy' || !!state.call;
    btn.title = u.status === 'busy' ? `${u.username} is in another call` : `Call ${u.username}`;
    btn.addEventListener('click', () => startCall(u.username));
    li.append(avatar, info, btn);
    el.userList.appendChild(li);
  }
  el.userEmpty.hidden = users.length > 0;
  el.userEmpty.textContent = filter && state.users.length
    ? 'No online user matches your search.'
    : 'No one else is online right now. Open this site in another browser or device and log in as a second user to test.';
}

function historyLabel(h) {
  if (h.status === 'answered') return ['Answered', 'answered'];
  if (h.status === 'rejected') return [h.direction === 'incoming' ? 'Declined' : 'Declined by them', 'missed'];
  if (h.status === 'busy') return [h.direction === 'incoming' ? 'Missed (you were busy)' : 'Busy', 'missed'];
  if (h.direction === 'incoming') return ['Missed', 'missed'];
  if (h.endReason === 'offline') return ['Offline', 'missed'];
  if (h.endReason === 'cancelled') return ['Cancelled', 'missed'];
  return ['No answer', 'missed'];
}

async function refreshHistory() {
  try {
    const { calls } = await api.history(50);
    state.history = calls;
  } catch (err) {
    if (err.status === 401) return;
    console.warn('history failed', err);
  }
  renderHistory();
}

function renderHistory() {
  el.historyList.replaceChildren();
  for (const h of state.history) {
    const li = document.createElement('li');
    const dir = document.createElement('span');
    dir.className = 'dir';
    dir.textContent = h.direction === 'outgoing' ? '↗' : '↙';
    dir.title = h.direction === 'outgoing' ? 'Outgoing' : 'Incoming';
    const info = document.createElement('div');
    info.className = 'grow';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = h.peer;
    const sub = document.createElement('div');
    sub.className = 'sub';
    const [label, kind] = historyLabel(h);
    const tag = document.createElement('span');
    tag.className = `tag tag-${kind}`;
    tag.textContent = label;
    sub.append(document.createTextNode(formatWhen(h.startedAt)), tag);
    if (h.status === 'answered') sub.append(document.createTextNode(formatDuration(h.durationSec)));
    if (h.screenShared) {
      const s = document.createElement('span');
      s.className = 'tag tag-screen';
      s.textContent = 'Screen shared';
      sub.append(s);
    }
    info.append(name, sub);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-call';
    btn.textContent = 'Call';
    btn.disabled = !!state.call;
    btn.title = `Call ${h.peer}`;
    btn.addEventListener('click', () => startCall(h.peer));
    li.append(dir, info, btn);
    el.historyList.appendChild(li);
  }
  el.historyEmpty.hidden = state.history.length > 0;
}

// ====================================================================== notifications

function updateNotifyButton() {
  el.notifyBtn.hidden = !('Notification' in window) || Notification.permission !== 'default';
}

function notifyIncoming(from) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  try {
    const n = new Notification('Incoming call', {
      body: `${from} is calling you`,
      tag: 'webcall-incoming',
      requireInteraction: true,
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
    state.notification = n;
  } catch {
    /* some mobile browsers only allow notifications from a service worker */
  }
}

function startTitleFlash(text) {
  stopTitleFlash();
  let on = false;
  state.titleTimer = setInterval(() => {
    on = !on;
    document.title = on ? text : 'WebCall';
  }, 1000);
}

function stopTitleFlash() {
  clearInterval(state.titleTimer);
  state.titleTimer = null;
  document.title = 'WebCall';
}

// ====================================================================== media helpers

class UserFacingError extends Error {}

async function getMicrophone() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new UserFacingError(window.isSecureContext
      ? 'This browser does not support microphone access.'
      : 'Microphone access needs HTTPS. Open the site with https://.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (err) {
    switch (err.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        throw new UserFacingError('Microphone access was blocked. Allow it with the icon in the address bar, then try again.');
      case 'NotFoundError':
      case 'OverconstrainedError':
        throw new UserFacingError('No microphone was found. Connect one and try again.');
      case 'NotReadableError':
      case 'AbortError':
        throw new UserFacingError('Your microphone is in use by another app or could not be started.');
      default:
        throw new UserFacingError(`Could not open the microphone: ${err.message || err.name}`);
    }
  }
}

/** Testing aid: run  localStorage.setItem('webcall.forceRelay', '1')  in the browser console
 *  to send all media through TURN (remove the item to go back to normal). */
function forceRelay() {
  try {
    return localStorage.getItem('webcall.forceRelay') === '1';
  } catch {
    return false;
  }
}

async function fetchIceServers() {
  try {
    const { iceServers } = await api.turn();
    return iceServers || [];
  } catch (err) {
    console.warn('TURN credentials unavailable', err);
    return [];
  }
}

// ====================================================================== call UI

function showCallPanel(peer, statusText) {
  el.idlePanel.hidden = true;
  el.callPanel.hidden = false;
  el.callPeerName.textContent = peer;
  paintAvatar(el.callAvatar, peer);
  paintAvatar(el.callBigAvatar, peer);
  el.callBigAvatar.classList.add('pulse');
  el.callVisualText.textContent = '';
  setCallStatus(statusText, 'warn');
  el.callTimer.hidden = true;
  el.callQuality.textContent = '';
  el.peerMuted.hidden = true;
  state.muted = false;
  updateControls();
  updateScreenUI();
  renderUsers();
  renderHistory();
}

function showIdle() {
  el.callPanel.hidden = true;
  el.idlePanel.hidden = false;
  renderUsers();
  renderHistory();
}

function setCallStatus(text, kind) {
  el.callStatus.textContent = text;
  el.callStatus.className = `pill pill-${kind}`;
}

function updateControls() {
  const c = state.call;
  const active = !!c && c.phase === 'active' && !!c.session;
  el.muteBtn.disabled = !active;
  el.muteBtn.setAttribute('aria-pressed', String(state.muted));
  el.muteBtn.querySelector('.ctrl-label').textContent = state.muted ? 'Unmute' : 'Mute';

  const sharing = active && c.session.isSharing();
  el.shareBtn.disabled = !active || !shareSupport.ok;
  el.shareBtn.classList.toggle('active', sharing);
  el.shareBtn.querySelector('.ctrl-label').textContent = sharing ? 'Stop sharing' : 'Share screen';
  el.shareBtn.title = shareSupport.ok ? '' : shareSupport.reason;
  el.shareUnsupported.hidden = shareSupport.ok || !active;
  el.shareUnsupported.textContent = shareSupport.reason;

  el.hangupBtn.querySelector('.ctrl-label').textContent =
    c && (c.phase === 'outgoing') ? 'Cancel' : 'Hang up';
}

function updateScreenUI() {
  const c = state.call;
  const session = c && c.session;
  const sharing = !!session && session.isSharing();
  el.shareBanner.hidden = !sharing;
  if (!sharing) el.shareStats.textContent = '';

  const remote = c && c.remoteSharing;
  el.screenContainer.hidden = !remote;
  el.callVisual.hidden = !!remote;
  if (remote) {
    el.screenLabel.textContent = `${remote.by}'s screen${remote.hasAudio ? ' · with audio' : ''}`;
    const track = session && session.remoteScreenTrack;
    const current = el.remoteScreen.srcObject && el.remoteScreen.srcObject.getVideoTracks()[0];
    if (track && current !== track) {
      el.screenWaiting.hidden = false;
      el.remoteScreen.srcObject = new MediaStream([track]);
      el.remoteScreen.play().catch(() => {});
    }
  } else {
    if (el.remoteScreen.srcObject) el.remoteScreen.srcObject = null;
    el.screenWaiting.hidden = false;
    if (document.fullscreenElement === el.screenContainer) document.exitFullscreen().catch(() => {});
  }
  updateControls();
}

let timerInterval = null;
function startCallTimer(startedAt) {
  clearInterval(timerInterval);
  el.callTimer.hidden = false;
  const tick = () => { el.callTimer.textContent = formatDuration((Date.now() - startedAt) / 1000); };
  tick();
  timerInterval = setInterval(tick, 1000);
}

function showIncoming(from) {
  paintAvatar(el.incomingAvatar, from);
  el.incomingTitle.textContent = from;
  el.incomingModal.hidden = false;
  el.acceptBtn.focus();
}

function hideIncoming() {
  el.incomingModal.hidden = true;
  if (state.notification) {
    state.notification.close();
    state.notification = null;
  }
  stopTitleFlash();
}

// ====================================================================== call flow

async function startCall(to) {
  unlockAudio();
  if (state.call) {
    toast('You are already in a call.', 'warn');
    return;
  }
  if (!state.signaling || !state.signaling.isOpen()) {
    toast('Not connected to the server yet. Please wait a moment.', 'error');
    return;
  }
  const c = { phase: 'outgoing', peer: to, callId: null, stream: null, earlySignals: [] };
  state.call = c;
  showCallPanel(to, 'Starting…');
  el.callVisualText.textContent = 'Getting your microphone…';

  try {
    c.stream = await getMicrophone();
  } catch (err) {
    if (state.call === c) state.call = null;
    showIdle();
    toast(err.message, 'error', 7000);
    return;
  }
  if (state.call !== c) { stopStream(c.stream); return; }
  c.iceServers = await fetchIceServers();
  if (state.call !== c) { stopStream(c.stream); return; }

  if (!state.signaling.send({ type: 'call-request', to }, { queue: false })) {
    finishCall('Lost the connection to the server. Try again in a moment.', 'error');
    return;
  }
  c.requested = true;
  setCallStatus('Calling…', 'warn');
  el.callVisualText.textContent = `Calling ${to}…`;
  // The server enforces the 30 s timeout; this is only a fallback if its message is lost.
  c.safetyTimer = setTimeout(() => {
    if (state.call === c && c.phase === 'outgoing') {
      if (c.callId) state.signaling.send({ type: 'hangup', callId: c.callId });
      finishCall(`${to} did not answer.`, 'warn');
    }
  }, 45_000);
}

async function acceptCall() {
  unlockAudio();
  const c = state.call;
  if (!c || c.phase !== 'incoming') return;
  tones.stop();
  hideIncoming();
  c.phase = 'accepting';
  showCallPanel(c.peer, 'Connecting…');
  el.callVisualText.textContent = 'Getting your microphone…';

  try {
    c.stream = await getMicrophone();
  } catch (err) {
    if (state.call === c) {
      state.signaling.send({ type: 'hangup', callId: c.callId, reason: 'media-error' });
      finishCall(err.message, 'error');
    }
    return;
  }
  if (state.call !== c) { stopStream(c.stream); return; } // caller gave up meanwhile
  c.iceServers = await fetchIceServers();
  if (state.call !== c) { stopStream(c.stream); return; }
  el.callVisualText.textContent = 'Connecting…';
  state.signaling.send({ type: 'call-accept', callId: c.callId });
}

function rejectCall() {
  const c = state.call;
  if (!c || c.phase !== 'incoming') return;
  state.signaling.send({ type: 'call-reject', callId: c.callId });
  state.call = null;
  tones.stop();
  hideIncoming();
  showIdle();
  refreshHistory();
}

function hangup() {
  const c = state.call;
  if (!c) return;
  if (c.callId) state.signaling.send({ type: 'hangup', callId: c.callId });
  finishCall(c.phase === 'outgoing' ? 'Call cancelled.' : 'Call ended.', 'info');
}

/** Starts WebRTC once the server has confirmed the call was answered. */
function beginSession(c, { polite, isCaller }) {
  c.phase = 'active';
  c.remoteSharing = null;
  const session = new CallSession({
    callId: c.callId,
    peer: c.peer,
    polite,
    isCaller,
    localStream: c.stream,
    iceServers: c.iceServers,
    send: (msg) => state.signaling.send(msg),
    refreshIceServers: fetchIceServers,
    audioContainer: el.remoteAudio,
    forceRelay: forceRelay(),
  });
  c.session = session;

  session.addEventListener('connection', ({ detail }) => {
    if (state.call !== c) return;
    if (detail.state === 'connected') {
      setCallStatus(c.route ? `Connected · ${c.route}` : 'Connected', 'ok');
      el.callBigAvatar.classList.remove('pulse');
      el.callVisualText.textContent = 'Voice call in progress';
    } else if (detail.state === 'reconnecting') {
      setCallStatus('Reconnecting…', 'warn');
      el.callVisualText.textContent = 'Connection interrupted, trying to recover…';
    } else {
      setCallStatus('Connecting…', 'warn');
    }
  });
  session.addEventListener('route', ({ detail }) => {
    if (state.call !== c) return;
    c.route = detail.relay ? 'Relay (TURN)' : 'Direct';
    if (c.session.pc.connectionState === 'connected') setCallStatus(`Connected · ${c.route}`, 'ok');
    const parts = [];
    if (detail.rtt != null) parts.push(`${detail.rtt} ms`);
    if (detail.protocol) parts.push(detail.protocol.toUpperCase());
    if (state.signaling.isOpen()) el.callQuality.textContent = parts.join(' · ');
  });
  session.addEventListener('remote-video', () => {
    if (state.call === c) updateScreenUI();
  });
  session.addEventListener('screen-stats', ({ detail }) => {
    const res = detail.width ? ` · ${detail.width}×${detail.height}` : '';
    el.shareStats.textContent = `${(detail.kbps / 1000).toFixed(1)} Mbps · ${detail.fps ?? '?'} fps${res}`;
  });
  session.addEventListener('screen-ended', ({ detail }) => {
    if (state.call !== c) return;
    state.signaling.send({ type: 'screen-stop', callId: c.callId });
    updateScreenUI();
    if (detail.reason === 'ended') toast('Screen sharing stopped.', 'info');
  });
  session.addEventListener('fatal', ({ detail }) => {
    if (state.call !== c) return;
    const reason = detail.reason === 'network' ? 'network' : 'media-error';
    state.signaling.send({ type: 'hangup', callId: c.callId, reason });
    finishCall(detail.reason === 'network'
      ? 'The call dropped: the network connection was lost and could not be recovered.'
      : 'Could not set up the audio connection. One of you may be behind a strict firewall, or the TURN server is unreachable.',
    'error', 9000);
  });

  session.start();
  for (const m of c.earlySignals.splice(0)) session.handleSignal(m);

  tones.stop();
  setCallStatus('Connecting…', 'warn');
  el.callVisualText.textContent = 'Connecting audio…';
  startCallTimer(Date.now());
  updateControls();
  updateScreenUI();
}

function stopStream(stream) {
  if (stream) for (const t of stream.getTracks()) t.stop();
}

/** Tears down the current call (if any) and returns to the idle screen. */
function finishCall(message, type = 'info', ms) {
  const c = state.call;
  if (!c) return;
  state.call = null;
  clearTimeout(c.safetyTimer);
  clearInterval(timerInterval);
  if (state.screenWaiter) state.screenWaiter.resolve({ ok: false, reason: 'ended' });
  if (el.shareDialog.open) el.shareDialog.close();
  if (c.session) c.session.close();
  else stopStream(c.stream);
  tones.stop();
  if (c.phase === 'active') tones.ended();
  hideIncoming();
  c.remoteSharing = null;
  if (el.remoteScreen.srcObject) el.remoteScreen.srcObject = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  showIdle();
  if (message) toast(message, type, ms);
  refreshHistory();
}

function endMessage(c, reason, by) {
  const peer = c.peer;
  const byMe = sameName(by, state.me && state.me.username);
  const wasIncoming = c.phase === 'incoming' || c.phase === 'accepting';
  switch (reason) {
    case 'hangup': return byMe ? 'Call ended.' : `${peer} hung up.`;
    case 'rejected': return wasIncoming ? 'Call declined.' : `${peer} declined the call.`;
    case 'cancelled': return wasIncoming ? `Missed call from ${peer}.` : 'Call cancelled.';
    case 'timeout': return wasIncoming ? `Missed call from ${peer}.` : `${peer} did not answer.`;
    case 'peer-offline': return byMe ? 'You were offline too long, so the call ended.' : `${peer} went offline.`;
    case 'network': return byMe ? 'The call dropped because of a network problem.' : `The call dropped: ${peer} lost their connection.`;
    case 'media-error': return byMe ? 'The call ended because of a media error.' : `${peer} could not start their audio.`;
    case 'server-shutdown': return 'The server restarted, so the call ended.';
    default: return 'Call ended.';
  }
}

// ====================================================================== screen sharing

function onShareClick() {
  unlockAudio();
  const c = state.call;
  if (!c || !c.session) return;
  if (c.session.isSharing()) {
    c.session.stopScreen('user');
    return;
  }
  if (!shareSupport.ok) {
    toast(shareSupport.reason, 'warn', 7000);
    return;
  }
  if (c.remoteSharing) {
    toast(`${c.remoteSharing.by} is already sharing. Only one person can share at a time.`, 'warn');
    return;
  }
  el.shareAudioRow.hidden = !shareSupport.audio;
  el.shareAudioUnsupported.hidden = shareSupport.audio;
  el.shareDialog.showModal();
}

function requestScreenSlot(c, hasAudio) {
  return new Promise((resolve) => {
    if (state.screenWaiter) state.screenWaiter.resolve({ ok: false, reason: 'superseded' });
    const timer = setTimeout(() => {
      // The server may have granted it and the reply got lost: release the slot.
      state.signaling.send({ type: 'screen-stop', callId: c.callId });
      waiter.resolve({ ok: false, reason: 'timeout' });
    }, 8000);
    const waiter = {
      callId: c.callId,
      resolve: (result) => {
        clearTimeout(timer);
        if (state.screenWaiter === waiter) state.screenWaiter = null;
        resolve(result);
      },
    };
    state.screenWaiter = waiter;
    if (!state.signaling.send({ type: 'screen-start', callId: c.callId, hasAudio }, { queue: false })) {
      waiter.resolve({ ok: false, reason: 'offline' });
    }
  });
}

async function startSharing(profile, withAudio) {
  const c = state.call;
  if (!c || !c.session) return;
  let stream;
  try {
    // First await in the click handler, so the browser still sees the user gesture.
    stream = await CallSession.captureScreen({ profile, withAudio });
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
      toast('Screen sharing was cancelled or blocked.', 'info');
    } else {
      toast(`Could not start screen sharing: ${err.message || err.name}`, 'error');
    }
    return;
  }
  const abort = (msg, type = 'warn') => {
    stopStream(stream);
    if (msg) toast(msg, type, 6000);
  };
  if (state.call !== c || !c.session) return abort(null);
  if (c.remoteSharing) return abort(`${c.remoteSharing.by} started sharing first. Only one person can share at a time.`);

  const hasAudio = stream.getAudioTracks().length > 0;
  const result = await requestScreenSlot(c, hasAudio);
  if (state.call !== c) return abort(null);
  if (!result.ok) {
    const msg = {
      'peer-sharing': `${result.by || c.peer} is already sharing. Only one person can share at a time.`,
      'rate-limited': 'You started sharing too often. Wait a minute and try again.',
      offline: 'Not connected to the server. Try again in a moment.',
      timeout: 'The server did not answer. Try again.',
    }[result.reason] || 'Screen sharing is not possible right now.';
    return abort(msg);
  }

  try {
    await c.session.publishScreen(stream, profile);
  } catch (err) {
    state.signaling.send({ type: 'screen-stop', callId: c.callId });
    return abort(`Could not share the screen: ${err.message}`, 'error');
  }
  const surface = stream.getVideoTracks()[0].getSettings().displaySurface;
  const what = { browser: 'a browser tab', window: 'a window', monitor: 'your entire screen' }[surface] || 'your screen';
  el.shareBannerText.textContent = `You are sharing ${what}${hasAudio ? ' with audio' : ''}`;
  if (withAudio && !hasAudio) {
    toast('No audio is being shared. In the picker, turn on "Share tab audio" or "Share system audio".', 'warn', 8000);
  }
  updateScreenUI();
  return undefined;
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else if (el.screenContainer.requestFullscreen) {
    el.screenContainer.requestFullscreen().catch(() => {});
  } else if (el.remoteScreen.webkitEnterFullscreen) {
    el.remoteScreen.webkitEnterFullscreen(); // iOS Safari: only <video> can go fullscreen
  }
}

// ====================================================================== signaling messages

function onSignal(msg) {
  const c = state.call;
  const ours = !!c && !!msg.callId && c.callId === msg.callId;

  switch (msg.type) {
    case 'hello': {
      el.replacedBanner.hidden = true;
      const sc = msg.call;
      if (sc) {
        if (c && c.callId === sc.callId) {
          // Same call survived a signaling reconnect.
          if (c.phase === 'active') el.callQuality.textContent = '';
          c.remoteSharing = sc.screenSharer && !sameName(sc.screenSharer, state.me.username)
            ? (c.remoteSharing || { by: sc.screenSharer, hasAudio: false })
            : null;
          if (c.phase === 'active') updateScreenUI();
        } else if (c && c.phase === 'outgoing' && !c.callId && sc.role === 'caller' && sameName(sc.peer, c.peer)) {
          c.callId = sc.callId;
        } else {
          // A call this page does not know (e.g. left over from before a reload): end it.
          state.signaling.send({ type: 'hangup', callId: sc.callId });
        }
      } else if (c && c.callId) {
        finishCall('The call ended while you were disconnected.', 'warn');
      } else if (c && c.phase === 'outgoing' && c.requested) {
        // Our call-request may have been lost in the outage.
        finishCall('The call could not be placed. Please try again.', 'warn');
      }
      break;
    }

    case 'presence':
      state.users = msg.users.filter((u) => !sameName(u.username, state.me.username));
      renderUsers();
      break;

    case 'call-ringing':
      if (!c || c.phase !== 'outgoing' || (c.callId && c.callId !== msg.callId) || !sameName(c.peer, msg.to)) {
        state.signaling.send({ type: 'hangup', callId: msg.callId });
        break;
      }
      c.callId = msg.callId;
      setCallStatus('Ringing…', 'warn');
      el.callVisualText.textContent = `Ringing ${c.peer}…`;
      tones.ringback();
      updateControls();
      break;

    case 'call-failed': {
      if (!c || c.phase !== 'outgoing' || c.callId) break;
      const who = msg.to || c.peer;
      const text = {
        busy: `${who} is in another call. Try again later.`,
        offline: `${who} is offline.`,
        'not-found': `There is no user called ${who}.`,
        self: 'You cannot call yourself.',
        'already-in-call': 'You are already in a call (maybe in another tab).',
        'rate-limited': 'You are calling too often. Wait a minute and try again.',
      }[msg.reason] || 'The call could not be placed.';
      finishCall(text, 'warn');
      tones.busy();
      break;
    }

    case 'incoming-call':
      if (c) {
        // We think we are busy but the server does not; decline to stay consistent.
        state.signaling.send({ type: 'call-reject', callId: msg.callId });
        break;
      }
      state.call = { phase: 'incoming', peer: msg.from, callId: msg.callId, stream: null, earlySignals: [] };
      showIncoming(msg.from);
      tones.ring();
      notifyIncoming(msg.from);
      startTitleFlash(`📞 ${msg.from} is calling`);
      renderUsers();
      renderHistory();
      break;

    case 'call-accepted':
      if (!ours) {
        state.signaling.send({ type: 'hangup', callId: msg.callId });
        break;
      }
      if (c.phase === 'outgoing' && !msg.polite) beginSession(c, { polite: false, isCaller: true });
      else if (c.phase === 'accepting' && msg.polite) beginSession(c, { polite: true, isCaller: false });
      break;

    case 'sdp':
    case 'ice':
      if (!ours) break;
      if (c.session) c.session.handleSignal(msg);
      else c.earlySignals.push(msg); // arrived before our RTCPeerConnection exists
      break;

    case 'call-ended':
      if (!ours) break;
      {
        const text = endMessage(c, msg.reason, msg.by);
        const type = ['hangup', 'cancelled'].includes(msg.reason) ? 'info' : 'warn';
        const keepBusyTone = c.phase === 'outgoing';
        finishCall(text, type);
        if (keepBusyTone && (msg.reason === 'timeout' || msg.reason === 'rejected')) tones.busy();
      }
      break;

    case 'screen-granted':
    case 'screen-denied':
      if (state.screenWaiter && state.screenWaiter.callId === msg.callId) {
        state.screenWaiter.resolve({ ok: msg.type === 'screen-granted', reason: msg.reason, by: msg.by });
      }
      break;

    case 'screen-started':
      if (!ours || !c.session) break;
      c.remoteSharing = { by: msg.by, hasAudio: msg.hasAudio };
      updateScreenUI();
      toast(`${msg.by} is sharing their screen.`, 'info');
      break;

    case 'screen-stopped':
      if (!ours) break;
      c.remoteSharing = null;
      updateScreenUI();
      toast(`${msg.by} stopped sharing.`, 'info');
      break;

    case 'peer-media-state':
      if (!ours) break;
      el.peerMuted.textContent = `${c.peer} is muted`;
      el.peerMuted.hidden = !msg.muted;
      break;

    case 'peer-connection':
      if (!ours || c.phase !== 'active') break;
      el.callQuality.textContent = msg.state === 'reconnecting'
        ? `${c.peer} lost the server connection, waiting…`
        : '';
      break;

    case 'error':
      if (msg.code === 'call-not-found' && ours) {
        finishCall('This call is no longer available.', 'warn');
      } else if (msg.code === 'rate-limited') {
        console.warn('signaling rate limited');
      } else {
        console.warn('server error', msg);
      }
      break;

    default:
      break;
  }
}

// ====================================================================== wiring

function wire() {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => setAuthMode(tab.dataset.mode));
  }
  el.authForm.addEventListener('submit', onAuthSubmit);

  for (const tab of document.querySelectorAll('.side-tab')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('.side-tab')) t.classList.toggle('active', t === tab);
      for (const p of document.querySelectorAll('.side-panel')) p.hidden = p.id !== tab.dataset.panel;
      if (tab.dataset.panel === 'history-panel') refreshHistory();
    });
  }
  el.userSearch.addEventListener('input', renderUsers);

  el.logoutBtn.addEventListener('click', async () => {
    if (state.call && !confirm('Log out and end the current call?')) return;
    hangup();
    try { await api.logout(); } catch { /* ignore */ }
    if (state.signaling) state.signaling.close();
    location.reload();
  });

  el.notifyBtn.addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch { /* ignore */ }
    updateNotifyButton();
  });

  el.reclaimBtn.addEventListener('click', () => {
    el.replacedBanner.hidden = true;
    state.signaling.connect();
  });

  el.acceptBtn.addEventListener('click', acceptCall);
  el.rejectBtn.addEventListener('click', rejectCall);
  el.hangupBtn.addEventListener('click', hangup);

  el.muteBtn.addEventListener('click', () => {
    const c = state.call;
    if (!c || !c.session) return;
    state.muted = !state.muted;
    c.session.setMuted(state.muted);
    updateControls();
  });

  el.shareBtn.addEventListener('click', onShareClick);
  el.shareStopBtn.addEventListener('click', () => {
    const c = state.call;
    if (c && c.session) c.session.stopScreen('user');
  });
  el.shareCancel.addEventListener('click', () => el.shareDialog.close());
  el.shareConfirm.addEventListener('click', (event) => {
    event.preventDefault();
    const data = new FormData(el.shareForm);
    const profile = data.get('profile') === 'motion' ? 'motion' : 'detail';
    const withAudio = shareSupport.audio && el.shareAudio.checked;
    el.shareDialog.close();
    startSharing(profile, withAudio); // called synchronously inside the click (user gesture)
  });

  el.fullscreenBtn.addEventListener('click', toggleFullscreen);
  el.remoteScreen.addEventListener('dblclick', toggleFullscreen);
  const framesArrived = () => { el.screenWaiting.hidden = true; };
  el.remoteScreen.addEventListener('playing', framesArrived);
  el.remoteScreen.addEventListener('resize', framesArrived);
  document.addEventListener('fullscreenchange', () => {
    el.fullscreenBtn.textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
  });

  // Browsers only allow audio playback after a user gesture.
  for (const evt of ['pointerdown', 'keydown']) {
    document.addEventListener(evt, unlockAudio, { capture: true, passive: true });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.call && state.call.phase === 'incoming') rejectCall();
  });

  // Best effort: tell the server we are leaving so the peer is not kept waiting.
  window.addEventListener('pagehide', () => {
    const c = state.call;
    if (c && c.callId && state.signaling) {
      state.signaling.send({ type: c.phase === 'incoming' ? 'call-reject' : 'hangup', callId: c.callId }, { queue: false });
    }
  });
}

async function init() {
  wire();
  if (!window.isSecureContext) {
    el.insecureBanner.hidden = false;
    el.micWarning.textContent = 'Calls are disabled until the site is opened over HTTPS.';
    el.micWarning.hidden = false;
  }
  try {
    const { user } = await api.me();
    showApp(user);
  } catch {
    showAuth();
  }
}

init();
