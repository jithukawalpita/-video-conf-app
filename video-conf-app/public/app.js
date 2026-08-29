// app.js — client logic for the AI video conferencing app.
//
// Architecture: mesh WebRTC. Every participant opens one RTCPeerConnection
// per other participant, and audio/video/screen tracks flow directly
// peer-to-peer. A lightweight WebSocket "signaling" server only relays
// session descriptions and ICE candidates, plus chat text.
//
// Practical limit: mesh scales to roughly 4-6 participants comfortably
// (each browser uploads N-1 streams). Beyond that you'd want an SFU
// (e.g. LiveKit/mediasoup) — see README.

const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
// NOTE: STUN alone is enough when both sides have "open" NATs. For
// reliable connections across arbitrary networks (corporate firewalls,
// symmetric NATs) you need a TURN server too. See README for options.

const els = {
  joinScreen: document.getElementById('join-screen'),
  callScreen: document.getElementById('call-screen'),
  nameInput: document.getElementById('name-input'),
  roomInput: document.getElementById('room-input'),
  joinBtn: document.getElementById('join-btn'),
  newRoomBtn: document.getElementById('new-room-btn'),
  joinError: document.getElementById('join-error'),
  previewVideo: document.getElementById('preview-video'),
  previewMic: document.getElementById('preview-mic'),
  previewCam: document.getElementById('preview-cam'),

  roomNameDisplay: document.getElementById('room-name-display'),
  participantCount: document.getElementById('participant-count'),
  copyLinkBtn: document.getElementById('copy-link-btn'),
  videoGrid: document.getElementById('video-grid'),
  sidePanel: document.getElementById('side-panel'),

  chatLog: document.getElementById('chat-log'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),

  captionsLog: document.getElementById('captions-log'),
  summarizeBtn: document.getElementById('summarize-btn'),
  notesStatus: document.getElementById('notes-status'),
  notesOutput: document.getElementById('notes-output'),

  toggleMic: document.getElementById('toggle-mic'),
  toggleCam: document.getElementById('toggle-cam'),
  toggleShare: document.getElementById('toggle-share'),
  toggleRecord: document.getElementById('toggle-record'),
  toggleChat: document.getElementById('toggle-chat'),
  toggleCaptions: document.getElementById('toggle-captions'),
  leaveBtn: document.getElementById('leave-btn'),

  toggleSettings: document.getElementById('toggle-settings'),
  settingsOverlay: document.getElementById('settings-overlay'),
  settingsClose: document.getElementById('settings-close'),
  cameraSelect: document.getElementById('camera-select'),
  micSelect: document.getElementById('mic-select'),
  speakerSelect: document.getElementById('speaker-select'),

  toggleReactions: document.getElementById('toggle-reactions'),
  reactionsPopover: document.getElementById('reactions-popover'),
  toggleHand: document.getElementById('toggle-hand'),
  toggleView: document.getElementById('toggle-view'),
};

let localStream = null;
let screenStream = null;
let ws = null;
let myId = null;
let myName = 'Guest';
let roomId = null;
const peers = new Map(); // clientId -> { pc, name, tile, videoEl }
let micOn = true;
let camOn = true;
let sharingScreen = false;
let handRaised = false;
let speakerMode = false;
let pinnedId = null; // null = local user is "pinned" by default in speaker mode

let mediaRecorder = null;
let recordedChunks = [];

let recognition = null;
let recognizing = false;
const transcriptLines = []; // { name, text, ts }

// ---------------------------------------------------------------
// Device preview on the join screen
// ---------------------------------------------------------------
async function initPreview() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    els.previewVideo.srcObject = localStream;
  } catch (err) {
    showJoinError('Camera/microphone access is required. ' + (err.message || ''));
  }
}

function showJoinError(msg) {
  els.joinError.textContent = msg;
  els.joinError.hidden = false;
}

els.previewMic.addEventListener('click', () => {
  micOn = !micOn;
  localStream?.getAudioTracks().forEach((t) => (t.enabled = micOn));
  els.previewMic.dataset.on = String(micOn);
});
els.previewCam.addEventListener('click', () => {
  camOn = !camOn;
  localStream?.getVideoTracks().forEach((t) => (t.enabled = camOn));
  els.previewCam.dataset.on = String(camOn);
});

els.newRoomBtn.addEventListener('click', () => {
  els.roomInput.value = 'room-' + Math.random().toString(36).slice(2, 8);
});

// pre-fill room from URL (?room=xyz), e.g. shared invite link
const urlParams = new URLSearchParams(location.search);
if (urlParams.get('room')) els.roomInput.value = urlParams.get('room');

els.joinBtn.addEventListener('click', joinCall);

async function joinCall() {
  if (roomId) return; // already joined — ignore extra clicks
  const name = els.nameInput.value.trim() || 'Guest';
  const room = els.roomInput.value.trim();
  if (!room) return showJoinError('Enter a room code (or generate one).');
  if (!localStream) return showJoinError('Waiting for camera/microphone permission — allow access and try again.');

  els.joinBtn.disabled = true;
  myName = name;
  roomId = room;

  els.joinScreen.hidden = true;
  els.callScreen.hidden = false;
  els.roomNameDisplay.textContent = roomId;

  addLocalTile();
  connectSignaling();
}

// ---------------------------------------------------------------
// Signaling (WebSocket)
// ---------------------------------------------------------------
function connectSignaling() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'join', room: roomId, name: myName }));
  });

  ws.addEventListener('message', async (event) => {
    const msg = JSON.parse(event.data);

    switch (msg.type) {
      case 'joined':
        myId = msg.clientId;
        updateParticipantCount(msg.peers.length + 1);
        // connect to everyone already in the room; we are the offerer
        for (const peerId of msg.peers) {
          await createPeerConnection(peerId, true, null);
        }
        break;

      case 'peer-joined':
        // a new participant appeared; wait for their offer (they'll create one to us)
        updateParticipantCount(peers.size + 2);
        await createPeerConnection(msg.clientId, false, msg.name);
        break;

      case 'signal':
        await handleSignal(msg.from, msg.name, msg.data);
        break;

      case 'peer-left':
        removePeer(msg.clientId);
        updateParticipantCount(peers.size + 1);
        break;

      case 'chat':
        appendChatLine(msg.name, msg.text, msg.ts, msg.from === myId);
        break;

      case 'transcript-line':
        appendCaptionLine(msg.name, msg.text, msg.ts);
        transcriptLines.push({ name: msg.name, text: msg.text, ts: msg.ts });
        break;

      case 'reaction':
        showFloatingReaction(msg.from, msg.emoji);
        break;

      case 'hand':
        setHandBadge(msg.from, msg.on);
        break;

      default:
        break;
    }
  });

  ws.addEventListener('close', () => {
    // signaling dropped — existing P2P connections keep working,
    // but no new peers can join/leave-notify until it reconnects.
  });
}

function sendSignal(to, data) {
  ws.send(JSON.stringify({ type: 'signal', to, data }));
}

// ---------------------------------------------------------------
// WebRTC mesh
// ---------------------------------------------------------------
async function createPeerConnection(peerId, isOfferer, name) {
  if (peers.has(peerId)) return peers.get(peerId);

  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  const tile = createVideoTile(peerId, name || 'Guest');
  const entry = { pc, name: name || 'Guest', tile, videoEl: tile.querySelector('video') };
  peers.set(peerId, entry);

  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));

  pc.ontrack = (event) => {
    entry.videoEl.srcObject = event.streams[0];
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal(peerId, { candidate: event.candidate });
  };

  pc.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
      // leave the tile in place briefly; peer-left from the server will clean it up
    }
  };

  if (isOfferer) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendSignal(peerId, { sdp: offer });
  }

  return entry;
}

async function handleSignal(fromId, name, data) {
  let entry = peers.get(fromId);
  if (!entry) {
    entry = await createPeerConnection(fromId, false, name);
  }
  const { pc } = entry;

  if (data.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    if (data.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendSignal(fromId, { sdp: answer });
    }
  } else if (data.candidate) {
    try {
      await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch (err) {
      console.warn('ICE candidate error', err);
    }
  }
}

function removePeer(peerId) {
  const entry = peers.get(peerId);
  if (!entry) return;
  entry.pc.close();
  entry.tile.remove();
  peers.delete(peerId);
  if (pinnedId === peerId) pinnedId = null;
  applyLayout();
}

// ---------------------------------------------------------------
// Video tiles
// ---------------------------------------------------------------
function addLocalTile() {
  const tile = document.createElement('div');
  tile.className = 'video-tile mirrored';
  tile.dataset.self = 'true';
  tile.innerHTML = `
    <video autoplay muted playsinline></video>
    <div class="name-tag"><span class="mute-dot"></span><span>${escapeHtml(myName)} (you)</span></div>
    <div class="hand-badge">✋</div>
    <div class="pin-hint">Click to pin</div>
  `;
  tile.querySelector('video').srcObject = localStream;
  tile.addEventListener('click', () => setPinned(null));
  els.videoGrid.appendChild(tile);
  applyLayout();
}

function createVideoTile(peerId, name) {
  const tile = document.createElement('div');
  tile.className = 'video-tile';
  tile.dataset.peerId = peerId;
  tile.innerHTML = `
    <video autoplay playsinline></video>
    <div class="name-tag"><span class="mute-dot"></span><span class="peer-name">${escapeHtml(name)}</span></div>
    <div class="hand-badge">✋</div>
    <div class="pin-hint">Click to pin</div>
  `;
  tile.addEventListener('click', () => setPinned(peerId));
  els.videoGrid.appendChild(tile);
  applyLayout();
  return tile;
}

function updateParticipantCount(n) {
  els.participantCount.textContent = `${n} in room`;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ---------------------------------------------------------------
// Controls: mic / camera / screen share / leave
// ---------------------------------------------------------------
els.toggleMic.addEventListener('click', () => {
  micOn = !micOn;
  localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
  els.toggleMic.dataset.on = String(micOn);
  document.querySelector('[data-self="true"] .mute-dot')?.parentElement.parentElement
    .setAttribute('data-muted', String(!micOn));
});

els.toggleCam.addEventListener('click', () => {
  camOn = !camOn;
  localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
  els.toggleCam.dataset.on = String(camOn);
});

els.toggleShare.addEventListener('click', async () => {
  if (!sharingScreen) {
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    } catch {
      return; // user cancelled the picker
    }
    const screenTrack = screenStream.getVideoTracks()[0];
    replaceOutgoingVideoTrack(screenTrack);
    screenTrack.onended = () => stopScreenShare(); // user clicked browser's built-in "Stop sharing"
    sharingScreen = true;
    els.toggleShare.classList.add('active-toggle');
  } else {
    stopScreenShare();
  }
});

function stopScreenShare() {
  const camTrack = localStream.getVideoTracks()[0];
  replaceOutgoingVideoTrack(camTrack);
  screenStream?.getTracks().forEach((t) => t.stop());
  screenStream = null;
  sharingScreen = false;
  els.toggleShare.classList.remove('active-toggle');
}

function replaceOutgoingVideoTrack(newTrack) {
  for (const { pc } of peers.values()) {
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) sender.replaceTrack(newTrack);
  }
  // also update our own local preview tile
  const localVideoEl = document.querySelector('[data-self="true"] video');
  const previewStream = new MediaStream([newTrack, ...localStream.getAudioTracks()]);
  localVideoEl.srcObject = previewStream;
}

els.leaveBtn.addEventListener('click', () => {
  for (const peerId of [...peers.keys()]) removePeer(peerId);
  ws?.close();
  localStream?.getTracks().forEach((t) => t.stop());
  screenStream?.getTracks().forEach((t) => t.stop());
  if (recognizing) recognition.stop();
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  location.reload();
});

els.copyLinkBtn.addEventListener('click', async () => {
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomId)}`;
  try {
    await navigator.clipboard.writeText(link);
    els.copyLinkBtn.textContent = 'Link copied!';
    setTimeout(() => (els.copyLinkBtn.textContent = 'Copy invite link'), 1800);
  } catch {
    prompt('Copy this link:', link);
  }
});

// ---------------------------------------------------------------
// Local recording (MediaRecorder). This records what's on YOUR
// screen tiles isn't mixed server-side — it's a simple local
// capture of your own mic + camera, good for personal notes.
// For a mixed multi-party recording you'd need a server-side
// media pipeline (see README).
// ---------------------------------------------------------------
els.toggleRecord.addEventListener('click', () => {
  if (!mediaRecorder || mediaRecorder.state === 'inactive') {
    startRecording();
  } else {
    mediaRecorder.stop();
  }
});

function startRecording() {
  recordedChunks = [];
  const stream = new MediaStream([
    ...localStream.getVideoTracks(),
    ...localStream.getAudioTracks(),
  ]);
  mediaRecorder = new MediaRecorder(stream, { mimeType: pickSupportedMime() });
  mediaRecorder.ondataavailable = (e) => e.data.size && recordedChunks.push(e.data);
  mediaRecorder.onstop = () => {
    const blob = new Blob(recordedChunks, { type: 'video/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `recording-${roomId}-${Date.now()}.webm`;
    a.click();
    URL.revokeObjectURL(url);
    els.toggleRecord.classList.remove('active-toggle');
  };
  mediaRecorder.start();
  els.toggleRecord.classList.add('active-toggle');
}

function pickSupportedMime() {
  const options = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return options.find((o) => MediaRecorder.isTypeSupported(o)) || 'video/webm';
}

// ---------------------------------------------------------------
// Side panel: chat / captions / notes tabs
// ---------------------------------------------------------------
els.toggleChat.addEventListener('click', () => openSidePanel('chat'));
els.toggleCaptions.addEventListener('click', () => openSidePanel('captions'));

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab));
});

function openSidePanel(tab) {
  els.sidePanel.hidden = false;
  activateTab(tab);
}

function activateTab(tab) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => (p.hidden = p.dataset.panel !== tab));
  if (tab === 'captions' && !recognizing) startCaptions();
}

els.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.chatInput.value.trim();
  if (!text) return;
  ws.send(JSON.stringify({ type: 'chat', text }));
  appendChatLine(myName, text, Date.now(), true);
  els.chatInput.value = '';
});

function appendChatLine(name, text, ts, isMine) {
  const div = document.createElement('div');
  div.className = 'entry';
  div.innerHTML = `<span class="who" style="color:${isMine ? 'var(--live)' : 'var(--accent)'}">${escapeHtml(name)}</span>${escapeHtml(text)}<span class="ts">${formatTime(ts)}</span>`;
  els.chatLog.appendChild(div);
  els.chatLog.scrollTop = els.chatLog.scrollHeight;
}

function appendCaptionLine(name, text, ts) {
  const div = document.createElement('div');
  div.className = 'entry';
  div.innerHTML = `<span class="who">${escapeHtml(name)}</span>${escapeHtml(text)}<span class="ts">${formatTime(ts)}</span>`;
  els.captionsLog.appendChild(div);
  els.captionsLog.scrollTop = els.captionsLog.scrollHeight;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ---------------------------------------------------------------
// AI meeting assistant: live captions (Web Speech API) + summary
// ---------------------------------------------------------------
function startCaptions() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    els.captionsLog.innerHTML = '<p class="hint">Live captions need Chrome or Edge (Web Speech API not available in this browser).</p>';
    return;
  }
  recognition = new SpeechRecognition();
  recognition.continuous = true;
  recognition.interimResults = false;
  recognition.lang = 'en-US';

  recognition.onresult = (event) => {
    const result = event.results[event.results.length - 1];
    if (!result.isFinal) return;
    const text = result[0].transcript.trim();
    if (!text) return;
    const ts = Date.now();
    appendCaptionLine(myName, text, ts);
    transcriptLines.push({ name: myName, text, ts });
    ws?.send(JSON.stringify({ type: 'transcript-line', text }));
  };

  recognition.onerror = (e) => {
    if (e.error === 'not-allowed') {
      els.captionsLog.innerHTML = '<p class="hint">Microphone permission is needed for live captions.</p>';
    }
  };

  recognition.onend = () => {
    // browsers auto-stop recognition periodically; restart while captions tab is active
    if (recognizing) recognition.start();
  };

  recognizing = true;
  recognition.start();
}

els.summarizeBtn.addEventListener('click', async () => {
  if (transcriptLines.length === 0) {
    els.notesStatus.textContent = 'No transcript yet — turn on live captions during the call first.';
    return;
  }
  els.notesStatus.textContent = 'Generating summary…';
  els.summarizeBtn.disabled = true;

  const transcript = transcriptLines
    .sort((a, b) => a.ts - b.ts)
    .map((l) => `[${formatTime(l.ts)}] ${l.name}: ${l.text}`)
    .join('\n');

  try {
    const res = await fetch('/api/summarize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    els.notesStatus.textContent = '';
    els.notesOutput.innerHTML = markdownToHtml(data.notes);
  } catch (err) {
    els.notesStatus.textContent = 'Could not generate summary: ' + err.message;
  } finally {
    els.summarizeBtn.disabled = false;
  }
});

// Minimal Markdown -> HTML for the notes panel (headings, bullets, checkboxes, bold)
function markdownToHtml(md) {
  const lines = md.split('\n');
  let html = '';
  let inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('## ')) {
      if (inList) { html += '</ul>'; inList = false; }
      html += `<h2>${escapeHtml(line.slice(3))}</h2>`;
    } else if (line.startsWith('- ')) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${escapeHtml(line.slice(2))}</li>`;
    } else if (line) {
      if (inList) { html += '</ul>'; inList = false; }
      html += `<p>${escapeHtml(line)}</p>`;
    }
  }
  if (inList) html += '</ul>';
  return html;
}

// ---------------------------------------------------------------
// Device settings: switch camera / microphone / speaker
// ---------------------------------------------------------------
async function populateDeviceLists() {
  // labels are only populated after permission has been granted once,
  // which is already true by the time someone opens this modal
  const devices = await navigator.mediaDevices.enumerateDevices();
  fillSelect(els.cameraSelect, devices.filter((d) => d.kind === 'videoinput'), 'Camera');
  fillSelect(els.micSelect, devices.filter((d) => d.kind === 'audioinput'), 'Microphone');
  fillSelect(els.speakerSelect, devices.filter((d) => d.kind === 'audiooutput'), 'Speaker');

  const currentCamId = localStream.getVideoTracks()[0]?.getSettings().deviceId;
  const currentMicId = localStream.getAudioTracks()[0]?.getSettings().deviceId;
  if (currentCamId) els.cameraSelect.value = currentCamId;
  if (currentMicId) els.micSelect.value = currentMicId;
}

function fillSelect(selectEl, list, kindLabel) {
  selectEl.innerHTML = '';
  if (list.length === 0) {
    const opt = document.createElement('option');
    opt.textContent = `No ${kindLabel.toLowerCase()} found`;
    selectEl.appendChild(opt);
    selectEl.disabled = true;
    return;
  }
  selectEl.disabled = false;
  list.forEach((d, i) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `${kindLabel} ${i + 1}`;
    selectEl.appendChild(opt);
  });
}

els.toggleSettings.addEventListener('click', async () => {
  await populateDeviceLists();
  els.settingsOverlay.hidden = false;
});
els.settingsClose.addEventListener('click', () => (els.settingsOverlay.hidden = true));
els.settingsOverlay.addEventListener('click', (e) => {
  if (e.target === els.settingsOverlay) els.settingsOverlay.hidden = true;
});

els.cameraSelect.addEventListener('change', async () => {
  await switchDevice('videoinput', els.cameraSelect.value);
});
els.micSelect.addEventListener('change', async () => {
  await switchDevice('audioinput', els.micSelect.value);
});
els.speakerSelect.addEventListener('change', () => {
  applySpeakerDevice(els.speakerSelect.value);
});

async function switchDevice(kind, deviceId) {
  const constraints = kind === 'videoinput'
    ? { video: { deviceId: { exact: deviceId } } }
    : { audio: { deviceId: { exact: deviceId } } };

  let newStream;
  try {
    newStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    console.warn('Could not switch device', err);
    return;
  }

  const newTrack = kind === 'videoinput' ? newStream.getVideoTracks()[0] : newStream.getAudioTracks()[0];
  const oldTrack = kind === 'videoinput' ? localStream.getVideoTracks()[0] : localStream.getAudioTracks()[0];

  // swap the track on every active peer connection (unless we're mid screen-share for video)
  if (!(kind === 'videoinput' && sharingScreen)) {
    for (const { pc } of peers.values()) {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === oldTrack.kind);
      if (sender) sender.replaceTrack(newTrack);
    }
  }

  // keep localStream's track list in sync so future features (mute, recording) use the right track
  oldTrack.stop();
  localStream.removeTrack(oldTrack);
  localStream.addTrack(newTrack);
  newTrack.enabled = kind === 'videoinput' ? camOn : micOn;

  if (kind === 'videoinput' && !sharingScreen) {
    const localVideoEl = document.querySelector('[data-self="true"] video');
    localVideoEl.srcObject = localStream;
  }
}

function applySpeakerDevice(deviceId) {
  document.querySelectorAll('.video-tile:not([data-self]) video').forEach((videoEl) => {
    if (typeof videoEl.setSinkId === 'function') {
      videoEl.setSinkId(deviceId).catch((err) => console.warn('setSinkId failed', err));
    }
  });
}

// ---------------------------------------------------------------
// Reactions
// ---------------------------------------------------------------
els.toggleReactions.addEventListener('click', () => {
  els.reactionsPopover.hidden = !els.reactionsPopover.hidden;
});

document.querySelectorAll('.reaction-emoji').forEach((btn) => {
  btn.addEventListener('click', () => {
    const emoji = btn.dataset.emoji;
    showFloatingReaction(myId, emoji);
    ws?.send(JSON.stringify({ type: 'reaction', emoji }));
    els.reactionsPopover.hidden = true;
  });
});

function showFloatingReaction(fromId, emoji) {
  const tile = fromId === myId
    ? document.querySelector('[data-self="true"]')
    : document.querySelector(`[data-peer-id="${fromId}"]`);
  if (!tile) return;
  const span = document.createElement('span');
  span.className = 'floating-reaction';
  span.textContent = emoji;
  tile.appendChild(span);
  setTimeout(() => span.remove(), 1700);
}

// ---------------------------------------------------------------
// Raise hand
// ---------------------------------------------------------------
els.toggleHand.addEventListener('click', () => {
  handRaised = !handRaised;
  els.toggleHand.dataset.on = String(handRaised);
  els.toggleHand.classList.toggle('active-toggle', handRaised);
  setHandBadge(myId, handRaised);
  ws?.send(JSON.stringify({ type: 'hand', on: handRaised }));
});

function setHandBadge(fromId, on) {
  const tile = fromId === myId
    ? document.querySelector('[data-self="true"]')
    : document.querySelector(`[data-peer-id="${fromId}"]`);
  if (!tile) return;
  tile.dataset.hand = String(on);
}

// ---------------------------------------------------------------
// Speaker / pinned view — one large "stage" tile plus a filmstrip
// ---------------------------------------------------------------
els.toggleView.addEventListener('click', () => {
  speakerMode = !speakerMode;
  els.toggleView.classList.toggle('active-toggle', speakerMode);
  applyLayout();
});

function setPinned(peerId) {
  if (!speakerMode) return; // pinning only matters in speaker view
  pinnedId = peerId;
  applyLayout();
}

function applyLayout() {
  const grid = els.videoGrid;
  grid.classList.toggle('speaker-mode', speakerMode);

  // tear down any previous stage/filmstrip wrapper divs, moving tiles back to the grid
  const existingStage = grid.querySelector('.main-stage');
  const existingFilmstrip = grid.querySelector('.filmstrip');
  if (existingStage || existingFilmstrip) {
    const tiles = [...grid.querySelectorAll('.video-tile')];
    tiles.forEach((t) => grid.appendChild(t));
    existingStage?.remove();
    existingFilmstrip?.remove();
  }

  document.querySelectorAll('.video-tile').forEach((t) => t.classList.remove('pinned'));

  if (!speakerMode) return;

  const tiles = [...grid.querySelectorAll('.video-tile')];
  if (tiles.length === 0) return;

  const pinnedSelector = pinnedId === null ? '[data-self="true"]' : `[data-peer-id="${pinnedId}"]`;
  const stageTile = grid.querySelector(pinnedSelector) || tiles[0];
  stageTile.classList.add('pinned');

  const stage = document.createElement('div');
  stage.className = 'main-stage';
  const filmstrip = document.createElement('div');
  filmstrip.className = 'filmstrip';

  tiles.forEach((t) => {
    (t === stageTile ? stage : filmstrip).appendChild(t);
  });

  grid.appendChild(stage);
  grid.appendChild(filmstrip);
}

// ---------------------------------------------------------------
// Kick things off
// ---------------------------------------------------------------
initPreview();
