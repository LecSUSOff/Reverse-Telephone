/**
 * REVERSE TELEPHONE
 * Zero-backend multiplayer party game.
 * - Networking: Trystero (WebRTC) over Nostr strategy
 * - Audio: Web Audio API + MediaRecorder + WAV encoding
 * - Host-authoritative state with deterministic host election
 */

import { joinRoom, selfId } from 'https://esm.sh/trystero@0.21.0/mqtt';

/* =========================================================
   CONSTANTS
   ========================================================= */
const APP_ID = 'reverse-telephone-party-v1';
const MAX_PLAYERS = 8;
const MIN_PLAYERS_TO_START = 2;
const RECORDING_LIMIT_MS = 5000;
const REPLAY_LIMIT = 3;
const SAMPLE_RATE = 16000; // downsample target
const CHUNK_SIZE = 16000; // bytes per WebRTC chunk
const ROOM_CODE_LENGTH = 4;
const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O to avoid confusion
// Cross-device discovery via Trystero. BroadcastChannel is also used for instant same-device tabs.
const ENABLE_TRYSTERO = true;

/* =========================================================
   UTILITIES
   ========================================================= */
const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'id-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
}

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function randomRoomCode() {
  let out = '';
  const arr = new Uint32Array(ROOM_CODE_LENGTH);
  crypto.getRandomValues(arr);
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    out += ROOM_CODE_CHARS[arr[i] % ROOM_CODE_CHARS.length];
  }
  return out;
}

function normalizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, ROOM_CODE_LENGTH);
}

function sanitizeName(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 18);
  return name || '';
}

function getQueryRoom() {
  try {
    const url = new URL(window.location.href);
    return normalizeRoomCode(url.searchParams.get('room') || '');
  } catch {
    return '';
  }
}

function setQueryRoom(code) {
  const url = new URL(window.location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
}

function buildInviteLink(code) {
  const url = new URL(window.location.href);
  url.searchParams.set('room', code);
  url.hash = '';
  return url.toString();
}

async function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  // Fallback
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'absolute';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  return ok;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function avatarColor(name) {
  // Deterministic pleasant color from name
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash) + name.charCodeAt(i);
  const palette = ['#ff4fd8', '#ffe14d', '#4df0ff', '#7dff7a', '#ff9a5c', '#a78bfa', '#f472b6', '#34d399'];
  return palette[Math.abs(hash) % palette.length];
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function shortName(name, max = 16) {
  const s = String(name || '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function formatSeconds(ms) {
  return (ms / 1000).toFixed(1);
}

/* =========================================================
   TOASTS
   ========================================================= */
function showToast(message, tone = 'info', duration = 3200) {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${tone}`;
  el.textContent = message;
  container.appendChild(el);
  // animate in
  requestAnimationFrame(() => el.classList.add('toast-show'));
  setTimeout(() => {
    el.classList.remove('toast-show');
    el.classList.add('toast-hide');
    el.addEventListener('transitionend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 400);
  }, duration);
}

/* =========================================================
   AUDIO ENGINE
   ========================================================= */
let sharedAudioCtx = null;
let currentPlayback = null; // { audio, url, resolve, reject, onEnded }

function getAudioContext() {
  if (!sharedAudioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    sharedAudioCtx = new Ctx();
  }
  return sharedAudioCtx;
}

async function ensureAudioContext() {
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    try {
      await ctx.resume();
    } catch (err) {
      console.warn('AudioContext resume failed:', err);
    }
  }
  return ctx;
}

function pickRecorderMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  for (const type of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(type)) return type;
  }
  return ''; // let browser choose
}

/**
 * Record from the microphone for up to maxMs.
 * Returns { blob, mimeType }
 * onTick(remainingMs, elapsedMs) is called periodically.
 */
async function recordAudio({ maxMs = RECORDING_LIMIT_MS, onTick, onStream, onController, shouldStop }) {
  await ensureAudioContext();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Microphone access is not supported in this browser.');
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }
  });

  if (onStream) onStream(stream);

  const mimeType = pickRecorderMime();
  const options = mimeType ? { mimeType } : undefined;
  let recorder;
  try {
    recorder = new MediaRecorder(stream, options);
  } catch (err) {
    // Some browsers reject options; try without
    recorder = new MediaRecorder(stream);
  }

  const chunks = [];
  recorder.addEventListener('dataavailable', (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  });

  const startedAt = Date.now();
  let tickTimer = null;
  let stopTimer = null;
  let resolved = false;

  const stopTracks = () => {
    stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
  };

  const result = new Promise((resolve, reject) => {
    recorder.addEventListener('stop', () => {
      if (resolved) return;
      resolved = true;
      clearInterval(tickTimer);
      clearTimeout(stopTimer);
      stopTracks();
      const actualMime = recorder.mimeType || mimeType || 'audio/webm';
      const blob = new Blob(chunks, { type: actualMime });
      resolve({ blob, mimeType: actualMime, durationMs: Math.min(maxMs, Date.now() - startedAt) });
    });

    recorder.addEventListener('error', (e) => {
      if (resolved) return;
      resolved = true;
      clearInterval(tickTimer);
      clearTimeout(stopTimer);
      stopTracks();
      reject(e.error || new Error('Recording failed.'));
    });
  });

  recorder.start(100); // collect in small chunks

  // Tick countdown
  const tick = () => {
    const elapsed = Date.now() - startedAt;
    const remaining = Math.max(0, maxMs - elapsed);
    if (onTick) onTick(remaining, elapsed);
    if (shouldStop && shouldStop()) {
      stopRecording();
    }
  };
  tick();
  tickTimer = setInterval(tick, 50);

  const stopRecording = () => {
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch (_) {}
    }
  };

  stopTimer = setTimeout(() => {
    stopRecording();
  }, maxMs);

  const controller = {
    promise: result,
    stop: stopRecording,
    stream,
    mimeType: recorder.mimeType || mimeType,
  };
  if (onController) onController(controller);
  return controller;
}

/**
 * Decode a recorded blob, downsample to mono 16kHz, return an AudioBuffer.
 */
async function decodeToMono16k(blob) {
  const ctx = await ensureAudioContext();
  const arrayBuf = await blob.arrayBuffer();
  // decodeAudioData may detach the buffer in some browsers; slice is a safety measure
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
  } catch (err) {
    // Some Safari versions are picky; try with a fresh copy and webkit prefix handled by ctx
    throw new Error('Could not decode the recording. Please try again.');
  }

  const duration = decoded.duration;
  if (!duration || duration < 0.05) {
    throw new Error('Recording was too short. Try again!');
  }

  // Clamp to recording limit (plus a tiny buffer)
  const clampedDuration = Math.min(duration, (RECORDING_LIMIT_MS / 1000) + 0.25);
  const frameCount = Math.max(1, Math.ceil(clampedDuration * SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, frameCount, SAMPLE_RATE);

  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);

  const rendered = await offline.startRendering();
  return rendered; // AudioBuffer, 16kHz, mono
}

/**
 * Clone an AudioBuffer's channel data into a new AudioBuffer.
 */
function cloneAudioBuffer(buffer) {
  const ctx = getAudioContext();
  const copy = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    copy.getChannelData(ch).set(buffer.getChannelData(ch));
  }
  return copy;
}

/**
 * Reverse an AudioBuffer (mono) in place and return it.
 */
function reverseAudioBuffer(buffer) {
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    // reverse in place
    let i = 0;
    let j = data.length - 1;
    while (i < j) {
      const tmp = data[i];
      data[i] = data[j];
      data[j] = tmp;
      i++;
      j--;
    }
  }
  return buffer;
}

/**
 * Encode an AudioBuffer (mono, 16kHz) as a 16-bit PCM WAV ArrayBuffer.
 */
function encodeWav(audioBuffer) {
  const numChannels = 1;
  const sampleRate = audioBuffer.sampleRate;
  const samples = audioBuffer.getChannelData(0);
  const bitsPerSample = 16;
  const blockAlign = numChannels * bitsPerSample / 8;
  const dataSize = samples.length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true);  // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    s = Math.max(-1, Math.min(1, s));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    offset += 2;
  }

  return buffer;
}

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Full pipeline: blob -> downsampled mono 16k -> { normalWav, reversedWav }
 */
async function processRecording(blob) {
  const normalBuffer = await decodeToMono16k(blob);
  // Encode normal first
  const normalWav = encodeWav(normalBuffer);
  // Clone then reverse for the reversed version
  const reversedBuffer = cloneAudioBuffer(normalBuffer);
  reverseAudioBuffer(reversedBuffer);
  const reversedWav = encodeWav(reversedBuffer);
  return { normalWav, reversedWav, duration: normalBuffer.duration };
}

/**
 * Play a WAV ArrayBuffer. Returns a controller with stop().
 */
function playWavBuffer(arrayBuffer, { onEnded, onError } = {}) {
  stopPlayback();

  const blob = new Blob([arrayBuffer], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.preload = 'auto';

  let settled = false;
  const cleanup = () => {
    audio.removeEventListener('ended', handleEnded);
    audio.removeEventListener('error', handleError);
    audio.removeEventListener('pause', handlePause);
    URL.revokeObjectURL(url);
    if (currentPlayback && currentPlayback.audio === audio) {
      currentPlayback = null;
    }
  };

  const handleEnded = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (onEnded) onEnded();
  };

  const handleError = (e) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (onError) onError(e);
  };

  // Some browsers fire pause at end; treat as ended only when currentTime reached end
  const handlePause = () => {
    // no-op; we rely on 'ended'
  };

  audio.addEventListener('ended', handleEnded);
  audio.addEventListener('error', handleError);
  audio.addEventListener('pause', handlePause);

  currentPlayback = { audio, url, stop: () => {
    if (settled) return;
    settled = true;
    try { audio.pause(); audio.currentTime = 0; } catch (_) {}
    cleanup();
  }};

  const playPromise = audio.play();
  if (playPromise && typeof playPromise.catch === 'function') {
    playPromise.catch((err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (onError) onError(err);
    });
  }

  return currentPlayback;
}

function stopPlayback() {
  if (currentPlayback && currentPlayback.stop) {
    currentPlayback.stop();
    currentPlayback = null;
  }
}

function isPlaying() {
  return !!(currentPlayback && currentPlayback.audio && !currentPlayback.audio.paused);
}
/* =========================================================
   WAVEFORM VISUALIZER (recording)
   ========================================================= */
class WaveformVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.analyser = null;
    this.source = null;
    this.audioCtx = null;
    this.data = null;
    this.raf = null;
    this.active = false;
    this.stream = null;
  }

  async attachToStream(stream) {
    this.stop();
    this.stream = stream;
    this.audioCtx = await ensureAudioContext();
    this.source = this.audioCtx.createMediaStreamSource(stream);
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.85;
    this.source.connect(this.analyser);
    this.data = new Uint8Array(this.analyser.fftSize);
    this.active = true;
    this.draw();
  }

  draw() {
    if (!this.active) return;
    this.raf = requestAnimationFrame(() => this.draw());
    const { ctx, canvas, analyser, data } = this;
    if (!ctx || !analyser) return;

    analyser.getByteTimeDomainData(data);

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Background
    ctx.fillStyle = '#160d2d';
    ctx.fillRect(0, 0, w, h);

    // Center line
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Waveform
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#ff4fd8';
    ctx.beginPath();
    const sliceWidth = w / data.length;
    let x = 0;
    for (let i = 0; i < data.length; i++) {
      const v = data[i] / 128.0;
      const y = (v * h) / 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += sliceWidth;
    }
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Glow pass
    ctx.save();
    ctx.globalAlpha = 0.25;
    ctx.lineWidth = 8;
    ctx.strokeStyle = '#ff4fd8';
    ctx.stroke();
    ctx.restore();
  }

  stop() {
    this.active = false;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch (_) {}
      this.source = null;
    }
    this.analyser = null;
    this.data = null;
    // clear canvas
    if (this.ctx && this.canvas) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.ctx.fillStyle = '#160d2d';
      this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      // center line
      this.ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      this.ctx.lineWidth = 1;
      this.ctx.beginPath();
      this.ctx.moveTo(0, this.canvas.height / 2);
      this.ctx.lineTo(this.canvas.width, this.canvas.height / 2);
      this.ctx.stroke();
    }
  }
}

/* =========================================================
   NETWORKING (Trystero + chunking)
   ========================================================= */
let room = null;
let roomCode = null;
let myName = '';
let myPeerId = selfId;
let presenceTimer = null;
let bc = null;
let bcPeers = new Set();

const actions = {
  hello: null,      // peer -> host
  sync: null,       // host -> all (lightweight state)
  submit: null,     // peer -> host (chunked audio)
  chainAudio: null, // host -> all (chunked audio for reveal)
  start: null,      // host -> all (start signal / could just use sync)
  playAgain: null,  // host -> all
  ping: null,       // keepalive / presence
};

// Chunk reassembly buffers
function createChunkedAction(actionName) {
  const [sendRaw, getRaw] = room.makeAction(actionName);
  const pending = new Map(); // id -> {meta, total, received, chunks}

  function send(payload, targetPeerId = null) {
    // payload: { meta: object, buffer: ArrayBuffer|null }
    const buffer = payload.buffer || new ArrayBuffer(0);
    const bytes = new Uint8Array(buffer);
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_SIZE));
    const id = uid();

    for (let i = 0; i < total; i++) {
      const start = i * CHUNK_SIZE;
      const end = Math.min(bytes.length, start + CHUNK_SIZE);
      const slice = bytes.slice(start, end);
      const packet = {
        id,
        i,
        t: total,
        m: i === 0 ? (payload.meta || null) : null,
        d: slice.buffer,
      };
      if (targetPeerId) sendRaw(packet, targetPeerId);
      else sendRaw(packet);
    }
  }

  function onReceive(callback) {
    getRaw((packet, peerId) => {
      if (!packet || typeof packet.id !== 'string') return;
      let entry = pending.get(packet.id);
      if (!entry) {
        entry = { meta: packet.m || null, total: packet.t || 1, received: 0, chunks: new Array(packet.t || 1) };
        pending.set(packet.id, entry);
      }
      if (packet.m) entry.meta = packet.m;
      const index = packet.i;
      if (index >= 0 && index < entry.total && !entry.chunks[index]) {
        entry.chunks[index] = packet.d;
        entry.received += 1;
      } else if (index >= 0 && index < entry.total && entry.chunks[index]) {
        // duplicate, ignore
      }

      // Timeout stale entries (simple GC)
      if (!entry._touched) {
        entry._touched = Date.now();
      }

      if (entry.received === entry.total) {
        pending.delete(packet.id);
        // Merge
        let totalBytes = 0;
        for (let k = 0; k < entry.total; k++) {
          const part = entry.chunks[k];
          if (!part) return; // should not happen
          totalBytes += part.byteLength;
        }
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (let k = 0; k < entry.total; k++) {
          const part = new Uint8Array(entry.chunks[k]);
          merged.set(part, offset);
          offset += part.byteLength;
        }
        callback({ meta: entry.meta, buffer: merged.buffer }, peerId);
      }
    });
  }

  // GC stale pending chunks every 30s
  setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of pending.entries()) {
      // if older than 60s, drop
      if (entry._touched && now - entry._touched > 60000) pending.delete(id);
      if (!entry._touched) entry._touched = now;
    }
  }, 30000);

  return [send, onReceive];
}

function stopPresenceLoop() {
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = null;
  }
}

function startPresenceLoop(asHost) {
  stopPresenceLoop();
  const announce = () => {
    if (!room) return;
    try {
      if (asHost) {
        // Host periodically broadcasts sync so late joiners catch up
        if (state && state.roomCode) broadcastSync();
      } else {
        // Guest periodically announces until we're in sync / to keep presence fresh
        if (actions.hello) actions.hello({ name: myName });
      }
    } catch (_) {}
  };
  // Initial burst
  announce();
  setTimeout(announce, 500);
  setTimeout(announce, 1500);
  setTimeout(announce, 3000);
  presenceTimer = setInterval(announce, 4000);
}

function closeBroadcastChannel() {
  if (bc) {
    try { bc.close(); } catch (_) {}
  }
  bc = null;
  bcPeers = new Set();
}

function setupBroadcastChannel(code) {
  closeBroadcastChannel();
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    bc = new BroadcastChannel('rt-room-' + code);
  } catch (_) {
    bc = null;
    return;
  }

  bc.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg || msg.roomCode !== code || msg.from === myPeerId) return;
    const peerId = msg.from;

    // Simulate peer discovery
    if (!bcPeers.has(peerId)) {
      bcPeers.add(peerId);
      // Treat as peer join
      setConnectionStatus('connected', `Connected (${getPeerCount() + bcPeers.size + 1} in room)`);
      if (isHost()) {
        broadcastSync();
      } else {
        try { actions.hello({ name: myName }); } catch (_) {}
      }
      renderAll();
    }

    handleIncomingAction(msg.action, msg.payload, peerId);
  };

  // Announce presence
  bcPost({ action: '__presence__', payload: { name: myName } });
}

function bcPost(message) {
  if (!bc) return;
  try {
    bc.postMessage({
      roomCode,
      from: myPeerId,
      action: message.action,
      payload: message.payload,
    });
  } catch (_) {}
}

function handleIncomingAction(action, payload, peerId) {
  // Dispatch to the same handlers used by Trystero
  switch (action) {
    case '__presence__':
      if (isHost()) {
        const name = sanitizeName(payload && payload.name);
        if (name) {
          upsertPlayer(peerId, name, true);
          broadcastSync();
          sendChainAudioToPeer(peerId);
        }
      } else {
        try { actions.hello({ name: myName }); } catch (_) {}
      }
      break;
    case 'hello':
      if (!isHost()) return;
      {
        const name = sanitizeName(payload && payload.name);
        if (!name) return;
        upsertPlayer(peerId, name, true);
        broadcastSync();
        sendChainAudioToPeer(peerId);
      }
      break;
    case 'sync':
      if (payload) applySync(payload);
      break;
    case 'submit':
      if (!isHost()) return;
      if (payload && payload.meta && payload.buffer) {
        handleSubmitFromPeer(peerId, payload.meta, payload.buffer);
      }
      break;
    case 'chain':
      if (payload && payload.meta && payload.buffer) {
        handleChainAudio(payload.meta, payload.buffer);
      }
      break;
    case 'bye':
      if (isHost()) {
        markPlayerDisconnected(peerId);
        bcPeers.delete(peerId);
        maybeSkipDisconnectedTurn();
        broadcastSync();
        renderAll();
      }
      break;
    default:
      break;
  }
}

function leaveRoom() {
  stopPresenceLoop();
  try { if (bc) bcPost({ action: 'bye', payload: { id: myPeerId } }); } catch (_) {}
  closeBroadcastChannel();
  try {
    if (room) room.leave();
  } catch (_) {}
  room = null;
  roomCode = null;
  resetLocalGameState();
}

function joinGameRoom(code, name, { asHost = false } = {}) {
  leaveRoom();

  roomCode = normalizeRoomCode(code);
  myName = sanitizeName(name);
  myPeerId = selfId || myPeerId || ('local-' + uid());

  // Wire actions (Trystero optional for fast local mode)
  let sendHello = () => {};
  let onHello = () => {};
  let sendSync = () => {};
  let onSync = () => {};
  let sendSubmit = () => {};
  let onSubmit = () => {};
  let sendChainAudio = () => {};
  let onChainAudio = () => {};
  let sendPlayAgain = () => {};
  let onPlayAgain = () => {};
  let sendLeaving = () => {};
  let onLeaving = () => {};

  if (ENABLE_TRYSTERO) {
    if (typeof joinRoom !== 'function') {
      throw new Error('Networking library failed to load. Please refresh the page.');
    }
    // Trystero config.
    room = joinRoom({ appId: APP_ID }, roomCode);

    [sendHello, onHello] = room.makeAction('hello');
    [sendSync, onSync] = room.makeAction('sync');
    [sendSubmit, onSubmit] = createChunkedAction('submit');
    [sendChainAudio, onChainAudio] = createChunkedAction('chain');
    [sendPlayAgain, onPlayAgain] = room.makeAction('again');
    [sendLeaving, onLeaving] = room.makeAction('bye');
  }

  // Wrap sends to also mirror over BroadcastChannel (same-device fallback)
  const wrapSend = (name, fn) => (payload, target) => {
    const r = fn(payload, target);
    // Mirror to BC (only when broadcasting / no specific target, or always for simplicity)
    if (!target) bcPost({ action: name, payload });
    else bcPost({ action: name, payload, target });
    return r;
  };
  const wrapChunkSend = (name, fn) => (payload, target) => {
    const r = fn(payload, target);
    if (!target) bcPost({ action: name, payload });
    else bcPost({ action: name, payload, target });
    return r;
  };

  actions.hello = wrapSend('hello', sendHello);
  actions.sync = wrapSend('sync', sendSync);
  actions.submit = wrapChunkSend('submit', sendSubmit);
  actions.chainAudio = wrapChunkSend('chain', sendChainAudio);
  actions.playAgain = wrapSend('again', sendPlayAgain);
  actions.leaving = wrapSend('bye', sendLeaving);

  // Local player setup
  local.playerId = myPeerId;
  local.playerName = myName;

  // Initialize state
  if (asHost) {
    state = createInitialState(roomCode);
    // Add self as host player
    state.players.push({
      id: myPeerId,
      name: myName,
      connected: true,
      isHost: true,
    });
    local.joined = true;
    local.isHost = true;
  } else {
    // Guest starts with empty state until host syncs
    state = createInitialState(roomCode);
    // Add self optimistically so the lobby isn't empty while waiting for sync
    state.players.push({
      id: myPeerId,
      name: myName,
      connected: true,
      isHost: false,
    });
    local.joined = true;
    local.isHost = false;
    recomputeHostFlags();
  }

  // Handlers
  onHello((payload, peerId) => {
    if (!isHost()) return;
    const name = sanitizeName(payload && payload.name);
    if (!name) return;
    upsertPlayer(peerId, name, true);
    // Send full sync to the new peer (and everyone)
    broadcastSync();
    // Also send chain audio for reveal recovery
    sendChainAudioToPeer(peerId);
  });

  onSync((payload) => {
    if (!payload || typeof payload !== 'object') return;
    // Accept sync from whoever is currently host (lowest connected id)
    // But also accept initial sync from the peer we joined through.
    // We'll apply it and re-evaluate host locally.
    applySync(payload);
  });

  onSubmit(({ meta, buffer }, peerId) => {
    if (!isHost()) return;
    handleSubmitFromPeer(peerId, meta, buffer);
  });

  onChainAudio(({ meta, buffer }, peerId) => {
    // Receive chain audio (host sends this)
    handleChainAudio(meta, buffer);
  });

  onPlayAgain((payload, peerId) => {
    if (!isHost()) return;
    // Only accept from host? no, this is host->all. Guests ignore.
  });

  onLeaving((payload, peerId) => {
    if (!isHost()) return;
    markPlayerDisconnected(peerId);
    broadcastSync();
  });

  if (room) {
    room.onPeerJoin((peerId) => {
      console.log('[room] peer joined', peerId);
      setConnectionStatus('connected', `Connected (${getPeerCount() + 1} in room)`);
      if (isHost()) {
        // Host will wait for hello, but also send sync proactively
        broadcastSync();
      } else {
        // As guest, announce ourselves to host/peers
        sendHello({ name: myName });
      }
      renderAll();
    });

    room.onPeerLeave((peerId) => {
      console.log('[room] peer left', peerId);
      setConnectionStatus(
        getPeerCount() > 0 ? 'connected' : 'waiting',
        getPeerCount() > 0 ? `Connected (${getPeerCount() + 1} in room)` : 'Waiting for players...'
      );
      if (isHost()) {
        markPlayerDisconnected(peerId);
        // If the game is running and it was this player's turn, skip them
        maybeSkipDisconnectedTurn();
        broadcastSync();
        renderAll();
      } else {
        // If host left, lowest-id election will make someone else host.
        // We need to re-evaluate.
        handlePossibleHostMigration();
        renderAll();
      }
    });
  }

  // Same-device fallback transport
  setupBroadcastChannel(roomCode);

  // Announce self / keepalive
  startPresenceLoop(asHost);

  if (!ENABLE_TRYSTERO) {
    setConnectionStatus('connected', 'Local mode (same device). Open another tab to join.');
  } else if (!asHost) {
    setConnectionStatus('waiting', 'Joining room...');
  } else {
    setConnectionStatus('connected', 'Room created. Waiting for players...');
  }

  // Show room UI
  renderAll();
  showScreen('lobby');
}

function getPeerCount() {
  if (!room) return 0;
  try {
    return room.getPeers().length;
  } catch {
    return 0;
  }
}
/* =========================================================
   GAME STATE
   ========================================================= */
function createInitialState(code) {
  return {
    version: 1,
    roomCode: code,
    phase: 'lobby', // 'lobby' | 'turn' | 'reveal'
    players: [],    // { id, name, connected, isHost }
    turnIndex: 0,
    turnDeadline: null,
    chain: [],      // { id, playerId, playerName, durationMs }
    // Audio buffers are stored locally in `audioStore`, not in synced state
  };
}

let state = createInitialState('');
let local = {
  joined: false,
  playerId: selfId,
  playerName: '',
  isHost: false,
  // turn-local
  currentTurnKey: null,
  hasListenedCount: 0,
  isRecording: false,
  isSubmitting: false,
  recordedNormalWav: null,
  recordedReversedWav: null,
  recordedDuration: 0,
  // reveal playback
  chainPlaying: false,
  chainPlayIndex: -1,
};

 // Audio store: key -> ArrayBuffer (WAV)
 // Keys:
 //   "step:<stepId>:normal"
 //   "step:<stepId>:reversed"
const audioStore = new Map();

function resetLocalGameState() {
  state = createInitialState('');
  local = {
    joined: false,
    playerId: selfId,
    playerName: '',
    isHost: false,
    currentTurnKey: null,
    hasListenedCount: 0,
    isRecording: false,
    isSubmitting: false,
    recordedNormalWav: null,
    recordedReversedWav: null,
    recordedDuration: 0,
    chainPlaying: false,
    chainPlayIndex: -1,
  };
  audioStore.clear();
  stopPlayback();
  stopRecordingIfActive();
}

function resetRoundState() {
  state.phase = 'lobby';
  state.turnIndex = 0;
  state.turnDeadline = null;
  state.chain = [];
  audioStore.clear();
  local.currentTurnKey = null;
  local.hasListenedCount = 0;
  local.isRecording = false;
  local.isSubmitting = false;
  local.recordedNormalWav = null;
  local.recordedReversedWav = null;
  local.recordedDuration = 0;
  local.chainPlaying = false;
  local.chainPlayIndex = -1;
  stopPlayback();
  stopRecordingIfActive();
}

function getConnectedPlayers() {
  return state.players.filter((p) => p.connected);
}

function getActivePlayers() {
  // Players eligible for turns: connected players in current order
  return state.players.filter((p) => p.connected);
}

function getPlayerById(id) {
  return state.players.find((p) => p.id === id) || null;
}

function isHost() {
  // Deterministic host election: lowest connected peer ID among players.
  // If no players tracked, fall back to local flag.
  const connected = getConnectedPlayers();
  if (connected.length === 0) return !!local.isHost;
  const ids = connected.map((p) => p.id).sort();
  return ids[0] === myPeerId;
}

function recomputeHostFlags() {
  const connected = getConnectedPlayers();
  const hostId = connected.length > 0 ? connected.map((p) => p.id).sort()[0] : null;
  state.players.forEach((p) => { p.isHost = p.id === hostId; });
  local.isHost = hostId === myPeerId;
}

function upsertPlayer(peerId, name, connected) {
  let p = getPlayerById(peerId);
  if (p) {
    p.name = name || p.name;
    p.connected = connected;
  } else {
    if (state.players.length >= MAX_PLAYERS) {
      // Room full; ignore
      return null;
    }
    p = { id: peerId, name: name || 'Player', connected: !!connected, isHost: false };
    state.players.push(p);
  }
  recomputeHostFlags();
  return p;
}

function markPlayerDisconnected(peerId) {
  const p = getPlayerById(peerId);
  if (p) {
    p.connected = false;
    recomputeHostFlags();
  }
}

function getCurrentTurnPlayer() {
  if (state.phase !== 'turn') return null;
  return state.players[state.turnIndex] || null;
}

function isMyTurn() {
  const p = getCurrentTurnPlayer();
  return !!p && p.id === myPeerId;
}

function getStepAudioKey(stepId, kind) {
  return `step:${stepId}:${kind}`;
}

function hasStepAudio(stepId, kind) {
  return audioStore.has(getStepAudioKey(stepId, kind));
}

function getStepAudio(stepId, kind) {
  return audioStore.get(getStepAudioKey(stepId, kind)) || null;
}

function setStepAudio(stepId, kind, buffer) {
  audioStore.set(getStepAudioKey(stepId, kind), buffer);
}
/* =========================================================
   SYNC / HOST LOGIC
   ========================================================= */
function buildSyncPayload() {
  return {
    v: 1,
    roomCode: state.roomCode,
    phase: state.phase,
    players: state.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: !!p.connected,
    })),
    turnIndex: state.turnIndex,
    chain: state.chain.map((s) => ({
      id: s.id,
      playerId: s.playerId,
      playerName: s.playerName,
      durationMs: s.durationMs || 0,
    })),
  };
}

function broadcastSync() {
  if (!room || !actions.sync) return;
  recomputeHostFlags();
  const payload = buildSyncPayload();
  try {
    actions.sync(payload);
  } catch (err) {
    console.warn('sync send failed', err);
  }
}

function applySync(payload) {
  if (!payload) return;
  // Basic validation
  if (payload.roomCode && roomCode && payload.roomCode !== roomCode) return;

  const prevPhase = state.phase;
  const prevTurnIndex = state.turnIndex;
  const prevChainLen = state.chain.length;

  state.roomCode = payload.roomCode || state.roomCode;
  state.phase = payload.phase || 'lobby';
  state.turnIndex = Number.isInteger(payload.turnIndex) ? payload.turnIndex : 0;

  if (Array.isArray(payload.players)) {
    state.players = payload.players.map((p) => ({
      id: String(p.id || ''),
      name: sanitizeName(p.name || 'Player') || 'Player',
      connected: !!p.connected,
      isHost: false,
    })).filter((p) => p.id);
  }

  if (Array.isArray(payload.chain)) {
    // Merge chain metadata; keep any local audio we already have
    state.chain = payload.chain.map((s) => ({
      id: String(s.id || ''),
      playerId: String(s.playerId || ''),
      playerName: sanitizeName(s.playerName || 'Player') || 'Player',
      durationMs: Number(s.durationMs) || 0,
    })).filter((s) => s.id);
  }

  recomputeHostFlags();

  // If we were kicked out of players list somehow, re-announce
  const me = getPlayerById(myPeerId);
  if (local.joined && !me && actions.hello) {
    try { actions.hello({ name: myName }); } catch (_) {}
  }

  // Detect turn change to reset local turn UI state
  const turnKey = `${state.phase}:${state.turnIndex}:${state.chain.length}`;
  if (turnKey !== local.currentTurnKey) {
    local.currentTurnKey = turnKey;
    local.hasListenedCount = 0;
    local.isRecording = false;
    local.isSubmitting = false;
    local.recordedNormalWav = null;
    local.recordedReversedWav = null;
    local.recordedDuration = 0;
    stopPlayback();
    stopRecordingIfActive();
  }

  // If phase changed to lobby, clear round state audio/meta
  if (prevPhase !== 'lobby' && state.phase === 'lobby') {
    // Keep players but clear chain/audio
    audioStore.clear();
    state.chain = [];
    local.chainPlaying = false;
    local.chainPlayIndex = -1;
  }

  // If we just entered reveal and are missing audio, request? host will push.
  // Also if host, make sure to push audio to everyone.
  if (state.phase === 'reveal' && isHost()) {
    // broadcast chain audio (best effort)
    broadcastChainAudio();
  }

  setConnectionStatus(
    getPeerCount() > 0 || isHost() ? 'connected' : 'waiting',
    isHost()
      ? (getPeerCount() > 0 ? `You're hosting (${getConnectedPlayers().length} in room)` : 'You are the host')
      : (getPeerCount() > 0 ? `Connected (${getConnectedPlayers().length} in room)` : 'Waiting for players...')
  );

  renderAll();

  // If turn changed and it's now my turn, give a little nudge
  if (state.phase === 'turn' && (prevTurnIndex !== state.turnIndex || prevPhase !== state.phase)) {
    if (isMyTurn()) {
      showToast("You're up! Record your take.", 'info', 2600);
      maybePlayTurnChime();
    }
  }

  if (prevPhase !== 'reveal' && state.phase === 'reveal') {
    showToast('The chain is complete! Time to unravel it.', 'success', 3400);
    startConfettiBurst();
  }
}

function handlePossibleHostMigration() {
  // Re-evaluate host based on connected players in our current state.
  const wasHost = local.isHost;
  recomputeHostFlags();
  if (!wasHost && local.isHost) {
    // We became host (previous host left). Take over.
    showToast('The host left — you are now the host.', 'warn', 3500);
    // Clean up disconnected players and fix turn if needed
    pruneDisconnectedPlayers();
    maybeSkipDisconnectedTurn();
    broadcastSync();
    // If in reveal, re-send chain audio
    if (state.phase === 'reveal') broadcastChainAudio();
    renderAll();
  } else {
    // Still not host. Ask new host for sync by saying hello.
    if (actions.hello) {
      try { actions.hello({ name: myName }); } catch (_) {}
    }
  }
}

function pruneDisconnectedPlayers() {
  // Keep disconnected players in list for reveal display? Better remove from lobby, but keep chain names.
  if (state.phase === 'lobby') {
    state.players = state.players.filter((p) => p.connected);
  } else {
    // During game, mark disconnected but keep entries so turn order is stable-ish.
    // We'll skip them on turn.
  }
  recomputeHostFlags();
}

function maybeSkipDisconnectedTurn() {
  if (!isHost()) return;
  if (state.phase !== 'turn') return;
  const total = state.players.length;
  if (total === 0) {
    state.phase = 'lobby';
    state.turnIndex = 0;
    return;
  }
  let safety = 0;
  while (safety < total + 2) {
    const p = state.players[state.turnIndex];
    if (!p) {
      // out of range -> reveal
      finishGameAsHost();
      return;
    }
    if (p.connected) return; // current turn is valid
    // skip disconnected
    advanceTurnAsHost(true);
    safety++;
    if (state.phase !== 'turn') return;
  }
}

function advanceTurnAsHost(skipped = false) {
  // Move to next player. If we've gone past the end, finish.
  state.turnIndex += 1;
  // Skip disconnected players
  let safety = 0;
  while (state.turnIndex < state.players.length && safety < MAX_PLAYERS + 2) {
    const p = state.players[state.turnIndex];
    if (p && p.connected) break;
    // If disconnected, record a skip marker? No, just skip silently.
    state.turnIndex += 1;
    safety++;
  }

  if (state.turnIndex >= state.players.length) {
    finishGameAsHost();
  }
}

function finishGameAsHost() {
  state.phase = 'reveal';
  state.turnIndex = state.players.length;
  broadcastSync();
  broadcastChainAudio();
  renderAll();
  startConfettiBurst();
}

function sendChainAudioToPeer(peerId) {
  if (!isHost()) return;
  // Send every known chain audio buffer to a specific peer
  for (const step of state.chain) {
    const normal = getStepAudio(step.id, 'normal');
    const reversed = getStepAudio(step.id, 'reversed');
    if (normal) {
      try {
        actions.chainAudio({ meta: { stepId: step.id, kind: 'normal' }, buffer: normal }, peerId);
      } catch (err) { console.warn('send chain audio failed', err); }
    }
    if (reversed) {
      try {
        actions.chainAudio({ meta: { stepId: step.id, kind: 'reversed' }, buffer: reversed }, peerId);
      } catch (err) { console.warn('send chain audio failed', err); }
    }
  }
}

function broadcastChainAudio(targetPeerId = null) {
  if (!isHost()) return;
  for (const step of state.chain) {
    const normal = getStepAudio(step.id, 'normal');
    const reversed = getStepAudio(step.id, 'reversed');
    if (normal) {
      try {
        actions.chainAudio({ meta: { stepId: step.id, kind: 'normal' }, buffer: normal }, targetPeerId || undefined);
      } catch (err) { console.warn('broadcast chain normal failed', err); }
    }
    if (reversed) {
      try {
        actions.chainAudio({ meta: { stepId: step.id, kind: 'reversed' }, buffer: reversed }, targetPeerId || undefined);
      } catch (err) { console.warn('broadcast chain reversed failed', err); }
    }
  }
}

function handleChainAudio(meta, buffer) {
  if (!meta || !meta.stepId || !meta.kind) return;
  if (!(buffer instanceof ArrayBuffer)) return;
  setStepAudio(meta.stepId, meta.kind, buffer);
  // If we're on reveal screen, re-render to enable play buttons
  if (state.phase === 'reveal') {
    renderReveal();
  }
  // If it's my turn and this is the reversed audio for the previous step, update UI
  if (state.phase === 'turn' && isMyTurn()) {
    renderTurn();
  }
}
/* =========================================================
   GAME ACTIONS
   ========================================================= */
function canStartGame() {
  return isHost() && state.phase === 'lobby' && getConnectedPlayers().length >= MIN_PLAYERS_TO_START;
}

function startGameAsHost() {
  if (!canStartGame()) {
    if (!isHost()) showToast('Only the host can start the game.', 'warn');
    else showToast(`Need at least ${MIN_PLAYERS_TO_START} players to start.`, 'warn');
    return;
  }
  // Lock in player order as currently listed connected players first
  const connected = state.players.filter((p) => p.connected);
  const disconnected = state.players.filter((p) => !p.connected);
  state.players = [...connected, ...disconnected];
  state.phase = 'turn';
  state.turnIndex = 0;
  state.chain = [];
  audioStore.clear();
  recomputeHostFlags();
  broadcastSync();
  renderAll();
  showToast('Game started! First player, record a phrase.', 'success');
}

function playAgainAsHost() {
  if (!isHost()) {
    showToast('Only the host can start a new round.', 'warn');
    return;
  }
  // Keep players, reset round
  const players = state.players.map((p) => ({ ...p }));
  state = createInitialState(roomCode);
  state.players = players;
  recomputeHostFlags();
  local.currentTurnKey = null;
  local.hasListenedCount = 0;
  local.isRecording = false;
  local.isSubmitting = false;
  local.recordedNormalWav = null;
  local.recordedReversedWav = null;
  local.recordedDuration = 0;
  local.chainPlaying = false;
  local.chainPlayIndex = -1;
  audioStore.clear();
  stopPlayback();
  stopRecordingIfActive();
  broadcastSync();
  renderAll();
}

async function submitMyRecording() {
  if (!isMyTurn() || local.isSubmitting) return;
  if (!local.recordedNormalWav || !local.recordedReversedWav) {
    showToast('Record something first!', 'warn');
    return;
  }

  local.isSubmitting = true;
  renderTurn();

  const meta = {
    roomCode,
    playerId: myPeerId,
    playerName: myName,
    turnIndex: state.turnIndex,
    phase: state.phase,
    stepId: uid(),
    durationMs: Math.round((local.recordedDuration || 0) * 1000),
  };

  try {
    if (isHost()) {
      // Host processes locally (handleSubmitFromPeer stores audio, advances turn, broadcasts).
      handleSubmitFromPeer(myPeerId, meta, local.recordedNormalWav);
      // Ensure our locally-generated reversed buffer is stored (same content, produced by Web Audio pipeline).
      const lastStep = state.chain[state.chain.length - 1];
      if (lastStep) {
        setStepAudio(lastStep.id, 'normal', local.recordedNormalWav);
        setStepAudio(lastStep.id, 'reversed', local.recordedReversedWav);
        // Re-broadcast audio so peers get the canonical buffers.
        broadcastChainAudio();
      }
    } else {
      // Send normal wav to host; host will reverse and distribute.
      actions.submit({ meta, buffer: local.recordedNormalWav });
      // Optimistically keep our own local copies for preview/fallback.
      // (The host will broadcast canonical chain metadata + audio.)
      local._pendingSubmit = { meta, normal: local.recordedNormalWav, reversed: local.recordedReversedWav };
      showToast('Sent! Waiting for the next player...', 'success');
    }
  } catch (err) {
    console.error('submit failed', err);
    showToast('Could not send your recording. Try again.', 'error');
    local.isSubmitting = false;
    renderTurn();
    return;
  }

  // Keep submitting flag true until turn changes via sync
  setTimeout(() => {
    // safety unlock in case sync never comes
    if (local.isSubmitting && state.phase === 'turn') {
      local.isSubmitting = false;
      renderTurn();
    }
  }, 10000);
}

function handleSubmitFromPeer(peerId, meta, normalBuffer) {
  if (!isHost()) return;
  if (state.phase !== 'turn') return;
  if (!(normalBuffer instanceof ArrayBuffer) || normalBuffer.byteLength < 100) return;

  const current = getCurrentTurnPlayer();
  if (!current) return;

  // Only accept from the current turn player
  if (peerId !== current.id) {
    console.warn('Ignoring submission from non-current player', peerId);
    return;
  }

  // Prevent duplicate submissions for same turn
  if (state.chain.length > state.turnIndex) {
    // Already have a submission for this turn index
    return;
  }

  const stepId = (meta && meta.stepId) ? String(meta.stepId) : uid();
  const durationMs = meta && meta.durationMs ? Number(meta.durationMs) : 0;

  // Store normal audio
  setStepAudio(stepId, 'normal', normalBuffer);

  // Reverse the normal buffer to create the reversed version for the next player
  let reversedBuffer;
  try {
    reversedBuffer = reverseWavBuffer(normalBuffer);
  } catch (err) {
    console.error('Failed to reverse submitted audio', err);
    // As a fallback, use the normal buffer (still playable) rather than breaking game
    reversedBuffer = normalBuffer.slice(0);
  }
  setStepAudio(stepId, 'reversed', reversedBuffer);

  // Add to chain
  state.chain.push({
    id: stepId,
    playerId: current.id,
    playerName: current.name,
    durationMs,
  });

  // Advance turn
  advanceTurnAsHost(false);

  // Broadcast state and audio
  broadcastSync();
  broadcastChainAudio();
  renderAll();
}

/**
 * Reverse a 16-bit PCM WAV ArrayBuffer (returns a new ArrayBuffer).
 * Assumes the format produced by our encoder (PCM 16-bit mono).
 */
function reverseWavBuffer(wavBuffer) {
  const src = new DataView(wavBuffer);
  // Basic WAV parsing
  if (readString(src, 0, 4) !== 'RIFF' || readString(src, 8, 4) !== 'WAVE') {
    throw new Error('Not a valid WAV file');
  }
  // Find 'data' chunk
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  let bitsPerSample = 16;
  let numChannels = 1;

  while (offset + 8 <= src.byteLength) {
    const chunkId = readString(src, offset, 4);
    const chunkSize = src.getUint32(offset + 4, true);
    if (chunkId === 'fmt ') {
      numChannels = src.getUint16(offset + 10, true) || 1;
      bitsPerSample = src.getUint16(offset + 22, true) || 16;
    }
    if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2); // chunks are word-aligned
    if (chunkSize === 0) break;
  }

  if (dataOffset < 0) throw new Error('WAV data chunk not found');

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * numChannels;
  const frameCount = Math.floor(dataSize / frameSize);

  const out = wavBuffer.slice(0); // copy whole WAV including header
  const outBytes = new Uint8Array(out);

  // Reverse frames
  for (let i = 0; i < frameCount; i++) {
    const srcFrameStart = dataOffset + i * frameSize;
    const dstFrameStart = dataOffset + (frameCount - 1 - i) * frameSize;
    for (let b = 0; b < frameSize; b++) {
      outBytes[dstFrameStart + b] = new Uint8Array(wavBuffer)[srcFrameStart + b];
    }
  }

  return out;
}

function readString(view, offset, length) {
  let s = '';
  for (let i = 0; i < length; i++) {
    if (offset + i >= view.byteLength) break;
    s += String.fromCharCode(view.getUint8(offset + i));
  }
  return s;
}
/* =========================================================
   UI STATE & RENDERING
   ========================================================= */
const ui = {
  screens: {
    lobby: $('screen-lobby'),
    game: $('screen-game'),
    reveal: $('screen-reveal'),
  },
  // lobby
  nameInput: $('name-input'),
  roomCodeInput: $('room-code-input'),
  createRoomBtn: $('create-room-btn'),
  joinRoomBtn: $('join-room-btn'),
  lobbyCardRoom: $('lobby-card-room'),
  roomCodeValue: $('room-code-value'),
  roomPill: $('room-pill'),
  roomPillCode: $('room-pill-code'),
  copyInviteBtn: $('copy-invite-btn'),
  copyInviteText: $('copy-invite-text'),
  playersList: $('players-list'),
  playersCount: $('players-count'),
  playersHint: $('players-hint'),
  startGameBtn: $('start-game-btn'),
  leaveRoomBtn: $('leave-room-btn'),
  hostNote: $('host-note'),
  connectionBadge: $('connection-badge'),
  connectionText: $('connection-text'),

  // turn
  turnEyebrow: $('turn-eyebrow'),
  turnTitle: $('turn-title'),
  turnSubtitle: $('turn-subtitle'),
  chainProgress: $('chain-progress'),
  turnStateWaiting: $('turn-state-waiting'),
  turnStateYours: $('turn-state-yours'),
  turnStateDone: $('turn-state-done'),
  waitingTitle: $('waiting-title'),
  waitingBody: $('waiting-body'),
  listenPanel: $('listen-panel'),
  listenPrompt: $('listen-prompt'),
  playReversedBtn: $('play-reversed-btn'),
  playReversedIcon: $('play-reversed-icon'),
  playReversedText: $('play-reversed-text'),
  replaysPips: $('replays-pips'),
  listenWave: $('listen-wave'),
  recordPanel: $('record-panel'),
  recordPanelLabel: $('record-panel-label'),
  recordPrompt: $('record-prompt'),
  countdownSeconds: $('countdown-seconds'),
  countdownRingFill: $('countdown-ring-fill'),
  waveformCanvas: $('waveform-canvas'),
  waveformIdle: $('waveform-idle'),
  recordStatusDot: $('record-status-dot'),
  recordStatusText: $('record-status-text'),
  recordBtn: $('record-btn'),
  recordBtnIcon: $('record-btn-icon'),
  recordBtnText: $('record-btn-text'),
  rerecordBtn: $('rerecord-btn'),
  submitRecordingBtn: $('submit-recording-btn'),
  submitRecordingText: $('submit-recording-text'),
  previewRow: $('preview-row'),
  previewNormalBtn: $('preview-normal-btn'),
  doneTitle: $('done-title'),
  doneBody: $('done-body'),
  gameFootnote: $('game-footnote'),

  // reveal
  chainList: $('chain-list'),
  playChainBtn: $('play-chain-btn'),
  playChainIcon: $('play-chain-icon'),
  playChainText: $('play-chain-text'),
  playChainNote: $('play-chain-note'),
  playAgainBtn: $('play-again-btn'),
  backToLobbyBtn: $('back-to-lobby-btn'),
  revealHostNote: $('reveal-host-note'),

  // misc
  soundToggleBtn: $('sound-toggle-btn'),
  logoHomeBtn: $('logo-home-btn'),
};

let waveform = null;
let activeRecorder = null;
let recordTimerInterval = null;
let soundEnabled = true;

function showScreen(name) {
  Object.entries(ui.screens).forEach(([key, el]) => {
    if (!el) return;
    el.classList.toggle('screen-active', key === name);
  });
  // Scroll to top of app on screen change (nice on mobile)
  const top = document.querySelector('.topbar');
  if (top) {
    // gentle scroll
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function setConnectionStatus(kind, text) {
  ui.connectionText.textContent = text;
  ui.connectionBadge.classList.toggle('connected', kind === 'connected');
  ui.connectionBadge.classList.toggle('error', kind === 'error');
}

function renderAll() {
  renderLobby();
  renderTurn();
  renderReveal();
  renderScreenVisibility();
}

function renderScreenVisibility() {
  if (!local.joined) {
    showScreen('lobby');
    return;
  }
  if (state.phase === 'lobby') showScreen('lobby');
  else if (state.phase === 'turn') showScreen('game');
  else if (state.phase === 'reveal') showScreen('reveal');
  else showScreen('lobby');
}

function renderLobby() {
  // Room panel visibility
  const inRoom = local.joined && !!roomCode;
  ui.lobbyCardRoom.classList.toggle('hidden', !inRoom);

  if (inRoom) {
    ui.roomCodeValue.textContent = roomCode;
    ui.roomPill.classList.remove('hidden');
    ui.roomPillCode.textContent = roomCode;
  } else {
    ui.roomPill.classList.add('hidden');
  }

  // Players list
  ui.playersList.innerHTML = '';
  const players = state.players;
  players.forEach((p, index) => {
    const li = document.createElement('li');
    li.className = 'player-item' + (p.id === myPeerId ? ' is-me' : '') + (!p.connected ? ' is-disconnected' : '');
    li.style.animationDelay = `${Math.min(index * 40, 300)}ms`;

    const avatar = document.createElement('div');
    avatar.className = 'player-avatar';
    avatar.style.background = avatarColor(p.name);
    avatar.textContent = initials(p.name);

    const info = document.createElement('div');
    info.className = 'player-info';
    const nameEl = document.createElement('span');
    nameEl.className = 'player-name';
    nameEl.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'player-meta';
    meta.textContent = p.connected ? (p.isHost ? 'Room host' : 'Ready') : 'Disconnected';
    info.appendChild(nameEl);
    info.appendChild(meta);

    const badges = document.createElement('div');
    badges.className = 'player-badges';
    if (p.isHost) {
      const b = document.createElement('span');
      b.className = 'badge badge-host';
      b.textContent = 'Host';
      badges.appendChild(b);
    }
    if (p.id === myPeerId) {
      const b = document.createElement('span');
      b.className = 'badge badge-you';
      b.textContent = 'You';
      badges.appendChild(b);
    }
    if (!p.connected) {
      const b = document.createElement('span');
      b.className = 'badge badge-offline';
      b.textContent = 'Offline';
      badges.appendChild(b);
    }

    li.appendChild(avatar);
    li.appendChild(info);
    li.appendChild(badges);
    ui.playersList.appendChild(li);
  });

  const connectedCount = getConnectedPlayers().length;
  ui.playersCount.textContent = `${connectedCount} / ${MAX_PLAYERS}`;

  if (!inRoom) {
    ui.playersHint.textContent = 'Create a room or join one to get started.';
  } else if (connectedCount < MIN_PLAYERS_TO_START) {
    ui.playersHint.textContent = `Need at least ${MIN_PLAYERS_TO_START} players to start. Share the invite link!`;
  } else if (isHost()) {
    ui.playersHint.textContent = 'Everyone in? Hit start when you\'re ready.';
  } else {
    ui.playersHint.textContent = 'Waiting for the host to start the game...';
  }

  // Start button
  const canStart = canStartGame();
  ui.startGameBtn.disabled = !canStart;
  ui.startGameBtn.classList.toggle('hidden', !inRoom);
  ui.hostNote.classList.toggle('hidden', !inRoom || isHost());
  ui.hostNote.textContent = isHost() ? '' : 'Only the host can start the game.';

  // Leave button visibility
  ui.leaveRoomBtn.classList.toggle('hidden', !inRoom);

  // Copy button label reset (if not in "copied" state)
  if (!ui.copyInviteBtn.dataset.copied) {
    ui.copyInviteText.textContent = 'Copy invite link';
  }
}
function renderTurn() {
  if (state.phase !== 'turn') return;

  const total = state.players.length;
  const turnNum = clamp(state.turnIndex + 1, 1, Math.max(1, total));
  const current = getCurrentTurnPlayer();
  const myTurn = isMyTurn();

  ui.turnEyebrow.textContent = `Turn ${turnNum} of ${total}`;
  if (myTurn) {
    ui.turnTitle.textContent = "It's your turn!";
    ui.turnSubtitle.textContent = state.turnIndex === 0
      ? 'Record a short phrase. Make it weird, make it clear, make it yours.'
      : 'Listen to the reversed clip, then imitate what you hear.';
  } else {
    const name = current ? current.name : 'Someone';
    ui.turnTitle.textContent = `${name} is up`;
    ui.turnSubtitle.textContent = state.turnIndex === 0
      ? 'They\'re recording the original phrase.'
      : 'They\'re listening to the backward clip and trying to imitate it.';
  }

  // Progress track
  renderProgressTrack();

  // Which state panel
  const showWaiting = !myTurn && !local.isSubmitting;
  const showYours = myTurn && !local.isSubmitting;
  const showDone = local.isSubmitting;

  ui.turnStateWaiting.classList.toggle('hidden', !showWaiting);
  ui.turnStateYours.classList.toggle('hidden', !showYours);
  ui.turnStateDone.classList.toggle('hidden', !showDone);

  if (showWaiting) {
    const name = current ? current.name : 'someone';
    ui.waitingTitle.textContent = `Waiting for ${shortName(name, 18)}...`;
    if (state.turnIndex === 0) {
      ui.waitingBody.textContent = "They're recording the original phrase. The chaos starts here.";
    } else {
      ui.waitingBody.textContent = "They're decoding backward gibberish and recording their best imitation.";
    }
  }

  if (showYours) {
    renderTurnYours();
  }

  if (showDone) {
    ui.doneTitle.textContent = isHost() ? 'Passing it along...' : 'Sending your masterpiece...';
    ui.doneBody.textContent = "Your audio is being reversed and handed to the next player.";
  }
}

function renderProgressTrack() {
  ui.chainProgress.innerHTML = '';
  const players = state.players;
  players.forEach((p, i) => {
    const step = document.createElement('div');
    const isDone = i < state.turnIndex;
    const isCurrent = i === state.turnIndex && state.phase === 'turn';
    step.className = 'progress-step' +
      (isDone ? ' is-done' : '') +
      (isCurrent ? ' is-current' : '') +
      (!p.connected ? ' is-offline' : '');
    step.title = p.name;

    const dot = document.createElement('span');
    dot.className = 'progress-dot';
    dot.textContent = isDone ? '✓' : String(i + 1);

    const label = document.createElement('span');
    label.className = 'progress-label';
    label.textContent = shortName(p.name, 10);

    step.appendChild(dot);
    step.appendChild(label);
    ui.chainProgress.appendChild(step);

    if (i < players.length - 1) {
      const line = document.createElement('span');
      line.className = 'progress-line' + (i < state.turnIndex ? ' is-done' : '');
      ui.chainProgress.appendChild(line);
    }
  });
}

function renderTurnYours() {
  const isFirst = state.turnIndex === 0;
  const prevStep = !isFirst && state.chain.length >= state.turnIndex ? state.chain[state.turnIndex - 1] : null;
  const hasReversed = prevStep ? hasStepAudio(prevStep.id, 'reversed') : false;

  // Listen panel
  ui.listenPanel.classList.toggle('hidden', isFirst);
  if (!isFirst) {
    ui.listenPrompt.textContent = `Listen to ${prevStep ? shortName(prevStep.playerName, 18) : 'the previous player'}'s recording — but backward. Imitate the sounds you hear!`;
    ui.playReversedBtn.disabled = !hasReversed || local.isRecording;
    ui.playReversedText.textContent = hasReversed ? 'Play reversed clip' : 'Loading audio...';
    ui.playReversedIcon.textContent = '▶';
    renderReplays();
    ui.listenWave.classList.toggle('is-playing', isPlaying());
  }

  // Record panel
  ui.recordPanelLabel.textContent = isFirst ? 'Record the original phrase' : 'Your imitation';
  ui.recordPrompt.textContent = isFirst
    ? 'Say something short (max 5 seconds). A silly phrase, a song lyric, a secret message — anything goes.'
    : 'Try to mimic the backward sounds as best you can. Don\'t overthink it — the worse it is, the better.';

  updateRecordUI();
}

function renderReplays() {
  const left = Math.max(0, REPLAY_LIMIT - local.hasListenedCount);
  ui.replaysPips.innerHTML = '';
  for (let i = 0; i < REPLAY_LIMIT; i++) {
    const pip = document.createElement('span');
    pip.className = 'pip' + (i < left ? ' pip-full' : ' pip-used');
    ui.replaysPips.appendChild(pip);
  }
  const label = ui.replaysPips.parentElement.querySelector('.replays-meter-label');
  if (label) {
    label.textContent = left > 0 ? 'Replays left:' : 'No replays left:';
  }
}

function updateRecordUI() {
  const hasRecording = !!local.recordedNormalWav;
  const recording = local.isRecording;

  ui.recordBtn.classList.toggle('is-recording', recording);
  ui.recordBtnIcon.textContent = recording ? '■' : '●';
  ui.recordBtnText.textContent = recording ? 'Stop' : (hasRecording ? 'Record again' : 'Record');

  ui.rerecordBtn.classList.toggle('hidden', recording || !hasRecording);
  ui.submitRecordingBtn.classList.toggle('hidden', recording || !hasRecording);
  ui.previewRow.classList.toggle('hidden', recording || !hasRecording);

  if (hasRecording && !recording) {
    ui.recordStatusText.textContent = `Recorded! ${formatSeconds(local.recordedDuration * 1000)}s — preview it or send it.`;
    ui.recordStatusDot.className = 'record-status-dot is-ready';
  } else if (recording) {
    ui.recordStatusText.textContent = 'Recording... say your thing!';
    ui.recordStatusDot.className = 'record-status-dot is-recording';
  } else {
    ui.recordStatusText.textContent = 'Ready when you are';
    ui.recordStatusDot.className = 'record-status-dot';
  }

  ui.submitRecordingText.textContent = state.turnIndex === state.players.length - 1 ? 'Send it to the reveal!' : 'Send it!';
}

function setCountdown(msRemaining, totalMs) {
  const secs = Math.ceil(msRemaining / 1000);
  ui.countdownSeconds.textContent = String(Math.max(0, secs));

  const progress = clamp(1 - (msRemaining / totalMs), 0, 1);
  const circumference = 2 * Math.PI * 52;
  const offset = circumference * (1 - progress);
  ui.countdownRingFill.style.strokeDasharray = `${circumference}`;
  ui.countdownRingFill.style.strokeDashoffset = `${offset}`;
}

function resetCountdown() {
  ui.countdownSeconds.textContent = String(Math.round(RECORDING_LIMIT_MS / 1000));
  const circumference = 2 * Math.PI * 52;
  ui.countdownRingFill.style.strokeDasharray = `${circumference}`;
  ui.countdownRingFill.style.strokeDashoffset = `${circumference}`;
}
/* =========================================================
   REVEAL RENDERING
   ========================================================= */
function renderReveal() {
  if (state.phase !== 'reveal') return;

  ui.chainList.innerHTML = '';
  const chain = state.chain;

  if (chain.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-reveal';
    empty.textContent = 'No recordings in this chain. That was... anticlimactic.';
    ui.chainList.appendChild(empty);
  }

  chain.forEach((step, index) => {
    const card = document.createElement('article');
    card.className = 'chain-card';
    card.style.animationDelay = `${Math.min(index * 80, 600)}ms`;

    const head = document.createElement('div');
    head.className = 'chain-card-head';

    const num = document.createElement('div');
    num.className = 'chain-card-num';
    num.textContent = String(index + 1);

    const who = document.createElement('div');
    who.className = 'chain-card-who';
    const name = document.createElement('p');
    name.className = 'chain-card-name';
    name.textContent = step.playerName || 'Player';
    const role = document.createElement('p');
    role.className = 'chain-card-role';
    role.textContent = index === 0 ? 'The original phrase' : `Imitation #${index}`;
    who.appendChild(name);
    who.appendChild(role);

    const avatar = document.createElement('div');
    avatar.className = 'chain-card-avatar';
    avatar.style.background = avatarColor(step.playerName || '?');
    avatar.textContent = initials(step.playerName || '?');

    head.appendChild(num);
    head.appendChild(who);
    head.appendChild(avatar);

    const body = document.createElement('div');
    body.className = 'chain-card-body';

    // Normal playback
    const normalRow = makeAudioRow({
      label: index === 0 ? 'Original recording' : 'Their imitation',
      icon: '🎤',
      kind: 'normal',
      stepId: step.id,
      accent: 'yellow',
    });

    // Reversed playback
    const reversedRow = makeAudioRow({
      label: 'Reversed version',
      icon: '🔁',
      kind: 'reversed',
      stepId: step.id,
      accent: 'pink',
    });

    body.appendChild(normalRow);
    body.appendChild(reversedRow);

    // Note
    const note = document.createElement('p');
    note.className = 'chain-card-note';
    if (index === 0) {
      note.textContent = 'This is where it all started.';
    } else if (index === chain.length - 1) {
      note.textContent = 'The final mutation. How close is this to the original?';
    } else {
      note.textContent = 'Heard the reversed clip above, then recorded this.';
    }

    card.appendChild(head);
    card.appendChild(body);
    card.appendChild(note);
    ui.chainList.appendChild(card);
  });

  // Play again button visibility
  ui.playAgainBtn.disabled = !isHost();
  ui.revealHostNote.classList.toggle('hidden', isHost());
  ui.revealHostNote.textContent = isHost() ? '' : 'Only the host can start a new round.';

  // Update play chain button
  syncPlayChainButton();
}

function makeAudioRow({ label, icon, kind, stepId, accent }) {
  const row = document.createElement('div');
  row.className = `audio-row audio-row-${accent}`;

  const meta = document.createElement('div');
  meta.className = 'audio-row-meta';
  const iconEl = document.createElement('span');
  iconEl.className = 'audio-row-icon';
  iconEl.textContent = icon;
  const labelEl = document.createElement('span');
  labelEl.className = 'audio-row-label';
  labelEl.textContent = label;
  meta.appendChild(iconEl);
  meta.appendChild(labelEl);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-small btn-secondary audio-row-btn';
  btn.dataset.stepId = stepId;
  btn.dataset.kind = kind;

  const has = hasStepAudio(stepId, kind);
  btn.disabled = !has;
  btn.innerHTML = `<span class="btn-icon" aria-hidden="true">${has ? '▶' : '…'}</span><span class="btn-text">${has ? 'Play' : 'Loading'}</span>`;

  btn.addEventListener('click', () => {
    togglePlayStepAudio(stepId, kind, btn);
  });

  // Mini bars
  const bars = document.createElement('div');
  bars.className = 'audio-bars';
  bars.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 5; i++) {
    const b = document.createElement('span');
    bars.appendChild(b);
  }

  row.appendChild(meta);
  row.appendChild(bars);
  row.appendChild(btn);
  return row;
}

function syncPlayChainButton() {
  ui.playChainIcon.textContent = local.chainPlaying ? '■' : '▶';
  ui.playChainText.textContent = local.chainPlaying ? 'Stop playback' : 'Play the whole chain';
  ui.playChainNote.textContent = local.chainPlaying
    ? `Playing ${Math.max(0, local.chainPlayIndex + 1)} of ${state.chain.length}...`
    : 'Plays every recording in order, start to finish.';
}

function setAudioRowPlaying(stepId, kind, playing) {
  // Update all matching rows
  const rows = $$('.audio-row');
  rows.forEach((row) => {
    const btn = row.querySelector('.audio-row-btn');
    if (!btn) return;
    const match = btn.dataset.stepId === stepId && btn.dataset.kind === kind;
    row.classList.toggle('is-playing', match && playing);
    if (match) {
      btn.innerHTML = `<span class="btn-icon" aria-hidden="true">${playing ? '■' : '▶'}</span><span class="btn-text">${playing ? 'Stop' : 'Play'}</span>`;
    } else if (btn.dataset.stepId && btn.dataset.kind) {
      const has = hasStepAudio(btn.dataset.stepId, btn.dataset.kind);
      btn.disabled = !has;
      btn.innerHTML = `<span class="btn-icon" aria-hidden="true">${has ? '▶' : '…'}</span><span class="btn-text">${has ? 'Play' : 'Loading'}</span>`;
    }
  });
}

function resetAllAudioRowButtons() {
  $$('.audio-row').forEach((row) => {
    row.classList.remove('is-playing');
    const btn = row.querySelector('.audio-row-btn');
    if (!btn) return;
    const has = hasStepAudio(btn.dataset.stepId, btn.dataset.kind);
    btn.disabled = !has;
    btn.innerHTML = `<span class="btn-icon" aria-hidden="true">${has ? '▶' : '…'}</span><span class="btn-text">${has ? 'Play' : 'Loading'}</span>`;
  });
}
/* =========================================================
   PLAYBACK CONTROLS
   ========================================================= */
function togglePlayStepAudio(stepId, kind, btn) {
  // If already playing this exact one, stop
  if (currentPlayback && currentPlayback._stepId === stepId && currentPlayback._kind === kind) {
    stopPlayback();
    resetAllAudioRowButtons();
    return;
  }

  // Stop any chain playback
  if (local.chainPlaying) {
    stopChainPlayback();
  }

  const buf = getStepAudio(stepId, kind);
  if (!buf) {
    showToast('Audio not available yet. Give it a moment.', 'warn');
    return;
  }

  stopPlayback();
  resetAllAudioRowButtons();

  const controller = playWavBuffer(buf, {
    onEnded: () => {
      resetAllAudioRowButtons();
    },
    onError: () => {
      resetAllAudioRowButtons();
      showToast('Could not play that audio.', 'error');
    }
  });
  if (controller) {
    controller._stepId = stepId;
    controller._kind = kind;
  }
  setAudioRowPlaying(stepId, kind, true);
}

async function playChainSequence() {
  if (local.chainPlaying) {
    stopChainPlayback();
    return;
  }

  const chain = state.chain;
  if (chain.length === 0) {
    showToast('No recordings to play.', 'warn');
    return;
  }

  // Make sure we have all normal buffers
  const missing = chain.filter((s) => !hasStepAudio(s.id, 'normal'));
  if (missing.length > 0) {
    showToast('Some audio is still loading. Try again in a moment.', 'warn');
    // Ask host to resend if we are not host
    if (!isHost() && actions.hello) {
      try { actions.hello({ name: myName }); } catch (_) {}
    }
    return;
  }

  local.chainPlaying = true;
  local.chainPlayIndex = 0;
  stopPlayback();
  resetAllAudioRowButtons();
  syncPlayChainButton();

  for (let i = 0; i < chain.length; i++) {
    if (!local.chainPlaying) break;
    local.chainPlayIndex = i;
    syncPlayChainButton();

    const step = chain[i];
    const buf = getStepAudio(step.id, 'normal');
    if (!buf) continue;

    // Highlight the row
    setAudioRowPlaying(step.id, 'normal', true);

    await new Promise((resolve) => {
      const controller = playWavBuffer(buf, {
        onEnded: () => resolve(),
        onError: () => resolve(),
      });
      if (controller) {
        controller._stepId = step.id;
        controller._kind = 'normal';
      }
      // If playWavBuffer failed to start, resolve will be called by onError
    });

    setAudioRowPlaying(step.id, 'normal', false);

    // Small gap between clips
    if (local.chainPlaying && i < chain.length - 1) {
      await wait(450);
    }
  }

  const finished = local.chainPlaying;
  local.chainPlaying = false;
  local.chainPlayIndex = -1;
  stopPlayback();
  resetAllAudioRowButtons();
  syncPlayChainButton();

  if (finished) {
    showToast('That was the whole chain. Beautiful chaos.', 'success', 3000);
  }
}

function stopChainPlayback() {
  local.chainPlaying = false;
  local.chainPlayIndex = -1;
  stopPlayback();
  resetAllAudioRowButtons();
  syncPlayChainButton();
}

/* =========================================================
   TURN: LISTEN / RECORD INTERACTIONS
   ========================================================= */
function getPreviousReversedBuffer() {
  if (state.turnIndex === 0) return null;
  const prevStep = state.chain[state.turnIndex - 1];
  if (!prevStep) return null;
  return getStepAudio(prevStep.id, 'reversed');
}

function playReversedPrompt() {
  if (!isMyTurn() || local.isRecording) return;
  const buf = getPreviousReversedBuffer();
  if (!buf) {
    showToast('The reversed clip is still loading...', 'warn');
    return;
  }

  // If already playing this prompt, stop it
  if (isPlaying() && currentPlayback && currentPlayback._prompt) {
    stopPlayback();
    ui.playReversedIcon.textContent = '▶';
    ui.playReversedText.textContent = 'Play reversed clip';
    ui.listenWave.classList.remove('is-playing');
    return;
  }

  // Enforce replay limit
  if (local.hasListenedCount >= REPLAY_LIMIT && !isPlaying()) {
    showToast('No replays left! Trust your ears.', 'warn');
    return;
  }

  // Count a replay when starting a new play (not when stopping)
  local.hasListenedCount += 1;
  renderReplays();

  stopPlayback();
  const controller = playWavBuffer(buf, {
    onEnded: () => {
      ui.playReversedIcon.textContent = '▶';
      ui.playReversedText.textContent = 'Play reversed clip';
      ui.listenWave.classList.remove('is-playing');
      // Disable button if no replays left
      if (local.hasListenedCount >= REPLAY_LIMIT) {
        ui.playReversedBtn.disabled = true;
        ui.playReversedText.textContent = 'No replays left';
      }
    },
    onError: () => {
      ui.playReversedIcon.textContent = '▶';
      ui.playReversedText.textContent = 'Play reversed clip';
      ui.listenWave.classList.remove('is-playing');
      showToast('Could not play the clip.', 'error');
    }
  });
  if (controller) controller._prompt = true;

  ui.playReversedIcon.textContent = '■';
  ui.playReversedText.textContent = 'Stop playback';
  ui.listenWave.classList.add('is-playing');
}

function stopRecordingIfActive() {
  if (activeRecorder && activeRecorder.stop) {
    try { activeRecorder.stop(); } catch (_) {}
  }
  activeRecorder = null;
  local.isRecording = false;
  if (recordTimerInterval) {
    clearInterval(recordTimerInterval);
    recordTimerInterval = null;
  }
  if (waveform) waveform.stop();
  ui.waveformIdle.classList.remove('hidden');
}

async function toggleRecording() {
  if (!isMyTurn()) return;

  if (local.isRecording) {
    // Stop
    stopRecordingIfActive();
    return;
  }

  // Start recording
  await startRecording();
}

async function startRecording() {
  if (local.isRecording) return;
  stopPlayback();
  ui.listenWave.classList.remove('is-playing');
  ui.playReversedIcon.textContent = '▶';
  ui.playReversedText.textContent = local.hasListenedCount >= REPLAY_LIMIT && state.turnIndex > 0 ? 'No replays left' : 'Play reversed clip';

  try {
    await ensureAudioContext();
  } catch (_) {}

  // Reset previous recording
  local.recordedNormalWav = null;
  local.recordedReversedWav = null;
  local.recordedDuration = 0;
  local.isRecording = true;
  resetCountdown();
  updateRecordUI();

  // Disable play reversed while recording
  ui.playReversedBtn.disabled = true;

  ui.waveformIdle.classList.add('hidden');

  try {
    const rec = await recordAudio({
      maxMs: RECORDING_LIMIT_MS,
      onTick: (remaining) => {
        setCountdown(remaining, RECORDING_LIMIT_MS);
      },
      onStream: (stream) => {
        // Attach waveform
        if (!waveform) waveform = new WaveformVisualizer(ui.waveformCanvas);
        waveform.attachToStream(stream).catch(() => {});
      },
      onController: (controller) => {
        activeRecorder = controller;
      },
    });

    activeRecorder = rec;
    updateRecordUI();

    const result = await rec.promise;
    // Recording finished
    activeRecorder = null;
    local.isRecording = false;
    if (recordTimerInterval) { clearInterval(recordTimerInterval); recordTimerInterval = null; }
    if (waveform) waveform.stop();
    ui.waveformIdle.classList.remove('hidden');
    setCountdown(0, RECORDING_LIMIT_MS);

    ui.recordStatusText.textContent = 'Processing audio...';
    ui.recordStatusDot.className = 'record-status-dot is-processing';

    // Process: decode -> downsample -> reverse -> encode WAVs
    try {
      const processed = await processRecording(result.blob);
      local.recordedNormalWav = processed.normalWav;
      local.recordedReversedWav = processed.reversedWav;
      local.recordedDuration = processed.duration;
      ui.recordStatusText.textContent = `Recorded! ${formatSeconds(processed.duration * 1000)}s — preview it or send it.`;
      ui.recordStatusDot.className = 'record-status-dot is-ready';
    } catch (err) {
      console.error('Audio processing failed', err);
      showToast(err.message || 'Could not process the recording. Try again.', 'error');
      local.recordedNormalWav = null;
      local.recordedReversedWav = null;
      ui.recordStatusText.textContent = 'Processing failed. Try recording again.';
      ui.recordStatusDot.className = 'record-status-dot is-error';
    }

    // Re-enable play reversed button if replays left
    if (state.turnIndex > 0) {
      const hasReversed = !!getPreviousReversedBuffer();
      ui.playReversedBtn.disabled = !hasReversed || local.hasListenedCount >= REPLAY_LIMIT;
      if (local.hasListenedCount >= REPLAY_LIMIT) ui.playReversedText.textContent = 'No replays left';
    }

    updateRecordUI();
    renderTurn(); // refresh button states
  } catch (err) {
    console.error('Recording failed', err);
    activeRecorder = null;
    local.isRecording = false;
    if (waveform) waveform.stop();
    ui.waveformIdle.classList.remove('hidden');
    resetCountdown();

    let msg = 'Microphone access failed.';
    if (err && err.name === 'NotAllowedError') msg = 'Microphone permission was denied. Please allow mic access and try again.';
    else if (err && err.name === 'NotFoundError') msg = 'No microphone found. Please connect one and try again.';
    else if (err && err.message) msg = err.message;
    showToast(msg, 'error', 4500);

    ui.recordStatusText.textContent = 'Could not record. Check mic permissions.';
    ui.recordStatusDot.className = 'record-status-dot is-error';
    updateRecordUI();
  }
}

function previewMyRecording() {
  if (!local.recordedNormalWav) return;
  if (isPlaying() && currentPlayback && currentPlayback._preview) {
    stopPlayback();
    ui.previewNormalBtn.innerHTML = '<span class="btn-icon" aria-hidden="true">▶</span><span class="btn-text">Preview your take</span>';
    return;
  }
  stopPlayback();
  const controller = playWavBuffer(local.recordedNormalWav, {
    onEnded: () => {
      ui.previewNormalBtn.innerHTML = '<span class="btn-icon" aria-hidden="true">▶</span><span class="btn-text">Preview your take</span>';
    },
    onError: () => {
      ui.previewNormalBtn.innerHTML = '<span class="btn-icon" aria-hidden="true">▶</span><span class="btn-text">Preview your take</span>';
    }
  });
  if (controller) controller._preview = true;
  ui.previewNormalBtn.innerHTML = '<span class="btn-icon" aria-hidden="true">■</span><span class="btn-text">Stop preview</span>';
}

function redoRecording() {
  if (local.isRecording) stopRecordingIfActive();
  stopPlayback();
  local.recordedNormalWav = null;
  local.recordedReversedWav = null;
  local.recordedDuration = 0;
  resetCountdown();
  ui.previewNormalBtn.innerHTML = '<span class="btn-icon" aria-hidden="true">▶</span><span class="btn-text">Preview your take</span>';
  ui.recordStatusText.textContent = 'Ready when you are';
  ui.recordStatusDot.className = 'record-status-dot';
  updateRecordUI();
}
/* =========================================================
   CONFETTI (simple canvas burst)
   ========================================================= */
const confetti = {
  canvas: $('confetti-canvas'),
  ctx: null,
  pieces: [],
  raf: null,
  running: false,
};

function initConfetti() {
  confetti.canvas = $('confetti-canvas');
  confetti.ctx = confetti.canvas.getContext('2d');
  resizeConfetti();
  window.addEventListener('resize', resizeConfetti);
}

function resizeConfetti() {
  if (!confetti.canvas) return;
  const dpr = window.devicePixelRatio || 1;
  confetti.canvas.width = Math.floor(window.innerWidth * dpr);
  confetti.canvas.height = Math.floor(window.innerHeight * dpr);
  confetti.canvas.style.width = window.innerWidth + 'px';
  confetti.canvas.style.height = window.innerHeight + 'px';
  if (confetti.ctx) confetti.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function startConfettiBurst() {
  if (!confetti.ctx) initConfetti();
  resizeConfetti();
  const colors = ['#ff4fd8', '#ffe14d', '#4df0ff', '#7dff7a', '#ff9a5c', '#ffffff', '#a78bfa'];
  const count = 160;
  const w = window.innerWidth;
  const h = window.innerHeight;

  for (let i = 0; i < count; i++) {
    confetti.pieces.push({
      x: w * 0.5 + (Math.random() - 0.5) * w * 0.3,
      y: h * 0.25 + (Math.random() - 0.5) * 60,
      vx: (Math.random() - 0.5) * 10,
      vy: -Math.random() * 12 - 4,
      size: Math.random() * 10 + 6,
      rot: Math.random() * Math.PI * 2,
      vr: (Math.random() - 0.5) * 0.25,
      color: colors[Math.floor(Math.random() * colors.length)],
      life: 1,
      decay: Math.random() * 0.006 + 0.003,
      shape: Math.random() > 0.5 ? 'rect' : 'circle',
    });
  }

  if (!confetti.running) {
    confetti.running = true;
    requestAnimationFrame(tickConfetti);
  }
}

function tickConfetti() {
  if (!confetti.ctx) return;
  const ctx = confetti.ctx;
  const w = window.innerWidth;
  const h = window.innerHeight;
  ctx.clearRect(0, 0, w, h);

  confetti.pieces = confetti.pieces.filter((p) => p.life > 0 && p.y < h + 40);
  for (const p of confetti.pieces) {
    p.vy += 0.22; // gravity
    p.vx *= 0.99;
    p.x += p.vx;
    p.y += p.vy;
    p.rot += p.vr;
    p.life -= p.decay;

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);
    ctx.globalAlpha = Math.max(0, p.life);
    ctx.fillStyle = p.color;
    if (p.shape === 'rect') {
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, p.size / 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  if (confetti.pieces.length > 0) {
    requestAnimationFrame(tickConfetti);
  } else {
    confetti.running = false;
    ctx.clearRect(0, 0, w, h);
  }
}

/* =========================================================
   EVENT WIRING
   ========================================================= */
function wireEvents() {
  // Lobby
  ui.createRoomBtn.addEventListener('click', onCreateRoom);
  ui.joinRoomBtn.addEventListener('click', onJoinRoom);
  ui.copyInviteBtn.addEventListener('click', onCopyInvite);
  ui.startGameBtn.addEventListener('click', onStartGame);
  ui.leaveRoomBtn.addEventListener('click', onLeaveRoom);
  ui.playAgainBtn.addEventListener('click', onPlayAgain);
  ui.backToLobbyBtn.addEventListener('click', onBackToLobby);
  ui.logoHomeBtn.addEventListener('click', onLogoHome);

  // Room code input formatting
  ui.roomCodeInput.addEventListener('input', () => {
    const pos = ui.roomCodeInput.selectionStart;
    ui.roomCodeInput.value = normalizeRoomCode(ui.roomCodeInput.value);
    try { ui.roomCodeInput.setSelectionRange(pos, pos); } catch (_) {}
  });
  ui.roomCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onJoinRoom();
    }
  });
  ui.nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      // If room code is filled, join; otherwise create
      if (normalizeRoomCode(ui.roomCodeInput.value)) onJoinRoom();
      else onCreateRoom();
    }
  });

  // Turn controls
  ui.playReversedBtn.addEventListener('click', playReversedPrompt);
  ui.recordBtn.addEventListener('click', toggleRecording);
  ui.rerecordBtn.addEventListener('click', redoRecording);
  ui.submitRecordingBtn.addEventListener('click', submitMyRecording);
  ui.previewNormalBtn.addEventListener('click', previewMyRecording);

  // Reveal controls
  ui.playChainBtn.addEventListener('click', playChainSequence);

  // Sound toggle (affects future UI sounds; currently just a visual toggle)
  ui.soundToggleBtn.classList.remove('hidden');
  ui.soundToggleBtn.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    ui.soundToggleBtn.classList.toggle('muted', !soundEnabled);
    ui.soundToggleBtn.setAttribute('aria-pressed', String(soundEnabled));
    ui.soundToggleBtn.title = soundEnabled ? 'Sound effects on' : 'Sound effects off';
  });

  // Resume audio context on first gesture (iOS Safari)
  const resume = () => { ensureAudioContext().catch(() => {}); };
  document.addEventListener('pointerdown', resume, { passive: true });
  document.addEventListener('touchstart', resume, { passive: true });
  document.addEventListener('keydown', resume, { passive: true });

  // Warn before leaving during an active game
  window.addEventListener('beforeunload', (e) => {
    if (local.joined && state.phase === 'turn') {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // Handle page visibility: no-op but keeps things sane
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && local.joined && !isHost() && actions.hello) {
      // Re-announce presence
      try { actions.hello({ name: myName }); } catch (_) {}
    }
  });
}

async function onCreateRoom() {
  const name = sanitizeName(ui.nameInput.value);
  if (!name) {
    showToast('Pick a nickname first.', 'warn');
    ui.nameInput.focus();
    return;
  }
  ui.nameInput.value = name;
  saveName(name);

  const btn = ui.createRoomBtn;
  const oldHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="btn-icon" aria-hidden="true">📡</span><span class="btn-text">Finding hotspot lobby...</span>';

  try {
    const code = await getHotspotRoomCode();
    // If a room with this code already exists on this device (another tab), joining works via BC.
    // We use "host" if nobody else is around; Trystero/BC presence will sort out actual host.
    // Everyone joins the same hotspot lobby; host is elected automatically (lowest peer ID).
    joinGameRoom(code, name, { asHost: false });
    setQueryRoom(code);
    showToast(`Joined hotspot lobby (${code}).`, 'success', 3000);
  } catch (err) {
    console.error('Hotspot lobby failed:', err);
    showToast(`Could not join hotspot lobby: ${err?.message || err}`, 'error', 5000);
  } finally {
    btn.disabled = false;
    btn.innerHTML = oldHtml;
  }
}

function onJoinRoom() {
  const name = sanitizeName(ui.nameInput.value);
  const code = normalizeRoomCode(ui.roomCodeInput.value);
  if (!name) {
    showToast('Pick a nickname first.', 'warn');
    ui.nameInput.focus();
    return;
  }
  if (code.length !== ROOM_CODE_LENGTH) {
    showToast('Enter a 4-letter room code.', 'warn');
    ui.roomCodeInput.focus();
    return;
  }
  ui.nameInput.value = name;
  saveName(name);
  try {
    joinGameRoom(code, name, { asHost: false });
    setQueryRoom(code);
    showToast(`Joining room ${code}...`, 'info');
  } catch (err) {
    console.error('Join room failed:', err);
    showToast(`Could not join room: ${err?.message || err}`, 'error', 5000);
  }
}

async function getHotspotRoomCode() {
  // Allow manual override via URL (?room=CODE)
  const fromUrl = getQueryRoom();
  if (fromUrl && fromUrl.length === ROOM_CODE_LENGTH) return fromUrl;

  // Same public IP => same lobby (works for devices sharing a hotspot/Wi-Fi)
  const endpoints = [
    'https://api.ipify.org?format=json',
    'https://api64.ipify.org?format=json',
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) continue;
      const data = await res.json();
      const ip = String(data.ip || '').trim();
      if (ip) return hashToRoomCode(ip);
    } catch (_) {
      // try next
    }
  }
  throw new Error('Could not detect hotspot network. Check your internet connection and try again.');
}

function hashToRoomCode(str) {
  // Simple deterministic hash -> 4 letters
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let out = '';
  let n = Math.abs(h >>> 0);
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    out += ROOM_CODE_CHARS[n % ROOM_CODE_CHARS.length];
    n = Math.floor(n / ROOM_CODE_CHARS.length) + (str.charCodeAt(i % str.length) || 7) * 13 + i * 17;
  }
  return out;
}

async function onCopyInvite() {
  if (!roomCode) return;
  const link = buildInviteLink(roomCode);
  try {
    await copyToClipboard(link);
    ui.copyInviteText.textContent = 'Copied!';
    ui.copyInviteBtn.dataset.copied = '1';
    showToast('Invite link copied!', 'success', 2200);
    setTimeout(() => {
      ui.copyInviteText.textContent = 'Copy invite link';
      delete ui.copyInviteBtn.dataset.copied;
    }, 1800);
  } catch (err) {
    showToast('Could not copy. Here is the link: ' + link, 'warn', 5000);
  }
}

function onStartGame() {
  ensureAudioContext().catch(() => {});
  startGameAsHost();
}

function onPlayAgain() {
  ensureAudioContext().catch(() => {});
  if (local.chainPlaying) stopChainPlayback();
  playAgainAsHost();
}

function onBackToLobby() {
  if (local.chainPlaying) stopChainPlayback();
  stopPlayback();
  if (isHost()) {
    playAgainAsHost(); // returns to lobby keeping players
  } else {
    // Guests just go back to lobby view locally; host controls phase.
    showToast('Waiting for the host to return to the lobby.', 'info');
  }
}

function onLeaveRoom() {
  if (local.chainPlaying) stopChainPlayback();
  stopPlayback();
  stopRecordingIfActive();
  try {
    if (actions.leaving) actions.leaving({ id: myPeerId });
  } catch (_) {}
  leaveRoom();
  setQueryRoom('');
  ui.lobbyCardRoom.classList.add('hidden');
  ui.roomPill.classList.add('hidden');
  setConnectionStatus('waiting', 'Not connected');
  renderAll();
  showScreen('lobby');
  showToast('You left the room.', 'info');
}

function onLogoHome() {
  // If in a room mid-game, confirm
  if (local.joined && state.phase === 'turn') {
    const ok = confirm('Leave the current game and go back to the lobby?');
    if (!ok) return;
    onLeaveRoom();
    return;
  }
  if (local.joined && state.phase === 'reveal') {
    // Just scroll to top / stay
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (local.joined) {
    onLeaveRoom();
    return;
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function maybePlayTurnChime() {
  // Optional tiny beep using Web Audio (no external asset). Only if sound enabled.
  if (!soundEnabled) return;
  try {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') return; // don't force resume here
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(990, now + 0.12);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.36);
  } catch (_) {
    // ignore
  }
}

/* =========================================================
   PERSISTENCE (name only)
   ========================================================= */
const NAME_KEY = 'rt_player_name';

function saveName(name) {
  try { localStorage.setItem(NAME_KEY, name); } catch (_) {}
}

function loadName() {
  try { return localStorage.getItem(NAME_KEY) || ''; } catch (_) { return ''; }
}

/* =========================================================
   BOOT
   ========================================================= */
function boot() {
  initConfetti();
  wireEvents();
  resetCountdown();

  // Prefill name
  const savedName = loadName();
  if (savedName) ui.nameInput.value = savedName;

  // Prefill room from URL
  const queryRoom = getQueryRoom();
  if (queryRoom) {
    ui.roomCodeInput.value = queryRoom;
    // Show a friendly hint
    showToast(`Room code ${queryRoom} detected. Enter a nickname and join!`, 'info', 3800);
  }

  // Initial render
  setConnectionStatus('waiting', 'Not connected');
  renderAll();
  showScreen('lobby');

  // Draw idle waveform baseline
  if (ui.waveformCanvas) {
    const c = ui.waveformCanvas;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#160d2d';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, c.height / 2);
    ctx.lineTo(c.width, c.height / 2);
    ctx.stroke();
  }
}

// Start when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
