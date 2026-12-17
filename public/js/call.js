// One WebRTC call: an RTCPeerConnection with the microphone track, plus optional screen video
// (and tab/system audio) added later by renegotiating.
//
// Negotiation uses the "perfect negotiation" pattern
// (https://w3c.github.io/webrtc-pc/#perfect-negotiation-example): both peers may create
// offers whenever they need to (start/stop screen share, ICE restart). If both offer at the
// same moment ("glare"), the polite peer (the callee) rolls back its own offer and accepts
// the other one, while the impolite peer (the caller) ignores the incoming offer.
//
// Events (event.detail):
//   'connection'   -> { state, detail }   state: connecting | connected | reconnecting | failed
//   'route'        -> { relay, rtt, localType, remoteType, protocol }
//   'remote-video' -> MediaStreamTrack (remote screen video, or null when removed)
//   'screen-ended' -> { reason }          our own share ended (browser bar, track ended, error)
//   'screen-stats' -> { kbps, fps, width, height }
//   'fatal'        -> { reason }          the call cannot continue (media never/no longer connects)

export const SCREEN_PROFILES = {
  // Text, slides, code: keep the resolution, accept a lower frame rate.
  detail: { contentHint: 'detail', maxBitrate: 1_500_000, maxFramerate: 15, degradationPreference: 'maintain-resolution' },
  // Video, animations: keep the motion smooth and let the resolution drop if needed.
  motion: { contentHint: 'motion', maxBitrate: 2_500_000, maxFramerate: 30, degradationPreference: 'maintain-framerate' },
};

const CONNECT_TIMEOUT_MS = 30_000; // media must connect within this time after answer
const RECOVERY_TIMEOUT_MS = 30_000; // give up if a dropped connection does not recover
const STATS_INTERVAL_MS = 2_000;

export function isChromium() {
  const brands = navigator.userAgentData && navigator.userAgentData.brands;
  if (brands) return brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/.test(b.brand));
  return /Chrome\/|Edg\//.test(navigator.userAgent) && !/OPR\/|Firefox\//.test(navigator.userAgent);
}

export function isMobileDevice() {
  if (navigator.userAgentData && typeof navigator.userAgentData.mobile === 'boolean') {
    return navigator.userAgentData.mobile;
  }
  // iPadOS reports itself as a Mac; a touch screen on "Macintosh" means iPad.
  const ipad = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
  return ipad || /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(navigator.userAgent);
}

/** Checks whether this browser can share its screen. Returns { ok, audio, reason }. */
export function screenShareSupport() {
  if (!window.isSecureContext) {
    return { ok: false, audio: false, reason: 'Screen sharing needs HTTPS. Open the site over https://.' };
  }
  const md = navigator.mediaDevices;
  if (isMobileDevice() || !md || typeof md.getDisplayMedia !== 'function') {
    return {
      ok: false,
      audio: false,
      reason: isMobileDevice()
        ? 'Mobile browsers cannot share their screen. You can still see a screen the other person shares.'
        : 'This browser cannot share its screen. Use a recent Chrome, Edge, Firefox or Safari on a computer.',
    };
  }
  // Only Chromium-based browsers can capture tab or system audio with getDisplayMedia.
  return { ok: true, audio: isChromium(), reason: '' };
}

export class CallSession extends EventTarget {
  /**
   * @param {object} o
   * @param {string} o.callId
   * @param {string} o.peer          remote username
   * @param {boolean} o.polite       true for the callee
   * @param {boolean} o.isCaller
   * @param {MediaStream} o.localStream  microphone stream
   * @param {RTCIceServer[]} o.iceServers
   * @param {(msg: object) => void} o.send       sends a signaling message
   * @param {() => Promise<RTCIceServer[]>} o.refreshIceServers  fresh TURN credentials
   * @param {HTMLElement} o.audioContainer       where remote <audio> elements go
   * @param {boolean} [o.forceRelay]             only use TURN relay candidates (testing)
   */
  constructor(o) {
    super();
    Object.assign(this, {
      callId: o.callId,
      peer: o.peer,
      polite: o.polite,
      isCaller: o.isCaller,
      localStream: o.localStream,
      iceServers: o.iceServers || [],
      sendRaw: o.send,
      refreshIceServers: o.refreshIceServers,
      audioContainer: o.audioContainer,
      forceRelay: !!o.forceRelay,
    });
    this.pc = null;
    this.closed = false;

    // Perfect negotiation state.
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.inbox = Promise.resolve(); // incoming SDP/ICE are handled strictly in order

    // ICE candidates that arrive before a remote description is set. addIceCandidate()
    // fails without one, so they wait here and are applied right after setRemoteDescription.
    this.pendingCandidates = [];

    this.micSender = null;
    this.muted = false;

    this.screen = null; // { stream, videoTrack, audioTrack, profile }
    this.videoTx = null; // our screen-video transceiver, reused across shares
    this.screenAudioTx = null; // our tab/system-audio transceiver, reused across shares
    this.remoteScreenTrack = null;
    this.remoteAudio = new Map(); // stream id -> <audio>

    this.everConnected = false;
    this.connectTimer = null;
    this.recoveryTimer = null;
    this.iceRestartTimer = null;
    this.statsTimer = null;
    this.lastVideoBytes = null;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  send(type, payload) {
    if (this.closed) return;
    this.sendRaw({ type, callId: this.callId, ...payload });
  }

  // ------------------------------------------------------------------ setup

  start() {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      // 'relay' forces all media through TURN; used to test the TURN server (see README).
      iceTransportPolicy: this.forceRelay ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.send('ice', { candidate: candidate.toJSON() });
    };

    pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await pc.setLocalDescription(); // implicit createOffer()
        this.send('sdp', { description: pc.localDescription.toJSON() });
      } catch (err) {
        console.warn('[call] negotiation failed', err);
      } finally {
        this.makingOffer = false;
      }
    };

    pc.ontrack = (event) => this.onTrack(event);
    pc.oniceconnectionstatechange = () => this.onIceState();
    pc.onconnectionstatechange = () => this.onConnectionState();

    // The caller adds the microphone now and so sends the first offer. The callee adds its
    // microphone when that offer arrives, reusing the transceiver the offer created, which
    // avoids a needless glare on the very first negotiation.
    if (this.isCaller) this.attachMic();

    this.emit('connection', { state: 'connecting' });
    this.connectTimer = setTimeout(() => {
      if (!this.everConnected) this.emit('fatal', { reason: 'connect-timeout' });
    }, CONNECT_TIMEOUT_MS);
    this.statsTimer = setInterval(() => this.collectStats(), STATS_INTERVAL_MS);
  }

  attachMic() {
    if (this.micSender) return;
    const track = this.localStream.getAudioTracks()[0];
    if (!track) return;
    this.micSender = this.pc.addTrack(track, this.localStream);
  }

  // ------------------------------------------------------------------ incoming signaling

  /** Handles an 'sdp' or 'ice' message from the peer (serialised through this.inbox). */
  handleSignal(msg) {
    this.inbox = this.inbox
      .then(() => {
        if (this.closed || !this.pc) return undefined;
        if (msg.type === 'sdp') return this.onDescription(msg.description);
        if (msg.type === 'ice') return this.onCandidate(msg.candidate);
        return undefined;
      })
      .catch((err) => console.warn('[call] signaling error', err));
  }

  async onDescription(description) {
    const pc = this.pc;
    const readyForOffer =
      !this.makingOffer && (pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
    const offerCollision = description.type === 'offer' && !readyForOffer;

    this.ignoreOffer = !this.polite && offerCollision;
    if (this.ignoreOffer) return;

    this.isSettingRemoteAnswerPending = description.type === 'answer';
    // For the polite peer this rolls back its own pending offer automatically.
    await pc.setRemoteDescription(description);
    this.isSettingRemoteAnswerPending = false;

    await this.flushCandidates();

    if (description.type === 'offer') {
      if (!this.micSender) this.attachMic();
      await pc.setLocalDescription(); // implicit createAnswer()
      this.send('sdp', { description: pc.localDescription.toJSON() });
      // Bitrate limits on the screen sender can only be applied once encodings exist.
      if (this.screen) this.applyScreenParams().catch(() => {});
    } else if (this.screen) {
      this.applyScreenParams().catch(() => {});
    }
  }

  async onCandidate(candidate) {
    if (!this.pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate);
    } catch (err) {
      // Candidates that belong to an offer we ignored during glare are expected to fail.
      if (!this.ignoreOffer) console.warn('[call] addIceCandidate failed', err);
    }
  }

  async flushCandidates() {
    while (this.pendingCandidates.length && this.pc.remoteDescription) {
      const c = this.pendingCandidates.shift();
      try {
        await this.pc.addIceCandidate(c);
      } catch (err) {
        if (!this.ignoreOffer) console.warn('[call] queued candidate failed', err);
      }
    }
  }

  // ------------------------------------------------------------------ remote media

  onTrack({ track, streams, transceiver }) {
    if (track.kind === 'audio') {
      // Every remote audio stream (the microphone, and tab/system audio during a share) gets
      // its own <audio> element, so they play side by side without having to tell them apart.
      const stream = streams[0] || new MediaStream([track]);
      let el = this.remoteAudio.get(stream.id);
      if (!el) {
        el = document.createElement('audio');
        el.autoplay = true;
        this.audioContainer.appendChild(el);
        this.remoteAudio.set(stream.id, el);
      }
      if (el.srcObject !== stream) el.srcObject = stream;
      el.play().catch((err) => console.warn('[call] remote audio play blocked', err));
      return;
    }
    if (track.kind === 'video') {
      // Our own screen transceiver never receives (sendonly), so any incoming video is the
      // peer's screen.
      if (transceiver === this.videoTx) return;
      this.remoteScreenTrack = track;
      track.onended = () => {
        if (this.remoteScreenTrack === track) {
          this.remoteScreenTrack = null;
          this.emit('remote-video', null);
        }
      };
      this.emit('remote-video', track);
    }
  }

  // ------------------------------------------------------------------ connection health

  onIceState() {
    const s = this.pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') {
      clearTimeout(this.iceRestartTimer);
      this.iceRestartTimer = null;
    } else if (s === 'failed') {
      this.scheduleIceRestart(this.polite ? 1500 : 0);
    } else if (s === 'disconnected') {
      // "disconnected" often heals by itself (Wi-Fi hiccup); restart ICE if it does not.
      this.scheduleIceRestart(this.polite ? 5000 : 3000);
    }
  }

  scheduleIceRestart(delay) {
    if (this.iceRestartTimer || this.closed) return;
    this.iceRestartTimer = setTimeout(async () => {
      this.iceRestartTimer = null;
      if (this.closed) return;
      const s = this.pc.iceConnectionState;
      if (s !== 'failed' && s !== 'disconnected') return;
      await this.restartIce();
    }, delay);
  }

  async restartIce() {
    // Fetch fresh TURN credentials first: the old ones may have expired during a long call.
    try {
      const servers = await this.refreshIceServers();
      if (servers && !this.closed) {
        this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers: servers });
      }
    } catch (err) {
      console.warn('[call] could not refresh TURN credentials', err);
    }
    if (this.closed) return;
    console.info('[call] restarting ICE');
    this.pc.restartIce(); // fires negotiationneeded -> new offer with ICE restart
  }

  onConnectionState() {
    const s = this.pc.connectionState;
    if (s === 'connected') {
      this.everConnected = true;
      clearTimeout(this.connectTimer);
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
      this.emit('connection', { state: 'connected' });
      this.collectStats();
    } else if (s === 'disconnected' || s === 'failed') {
      if (this.everConnected) this.emit('connection', { state: 'reconnecting' });
      if (s === 'failed') this.scheduleIceRestart(this.polite ? 1500 : 0);
      if (this.everConnected && !this.recoveryTimer) {
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = null;
          if (!this.closed && this.pc.connectionState !== 'connected') {
            this.emit('fatal', { reason: 'network' });
          }
        }, RECOVERY_TIMEOUT_MS);
      }
    } else if (s === 'connecting' && !this.everConnected) {
      this.emit('connection', { state: 'connecting' });
    }
  }

  async collectStats() {
    if (this.closed || !this.pc) return;
    let report;
    try {
      report = await this.pc.getStats();
    } catch {
      return;
    }
    let pair = null;
    const byId = new Map();
    report.forEach((s) => byId.set(s.id, s));
    report.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId);
    });
    if (!pair) {
      // Firefox has no transport stats; it marks the active pair with "selected".
      report.forEach((s) => {
        if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.selected || s.nominated) && !pair) pair = s;
      });
    }
    if (pair) {
      const local = byId.get(pair.localCandidateId);
      const remote = byId.get(pair.remoteCandidateId);
      this.emit('route', {
        relay: (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay'),
        localType: local && local.candidateType,
        remoteType: remote && remote.candidateType,
        protocol: local && (local.relayProtocol || local.protocol),
        rtt: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
      });
    }

    if (this.screen && this.videoTx) {
      report.forEach((s) => {
        if (s.type !== 'outbound-rtp' || s.kind !== 'video') return;
        const now = s.timestamp;
        if (this.lastVideoBytes && now > this.lastVideoBytes.t) {
          const kbps = Math.round(((s.bytesSent - this.lastVideoBytes.b) * 8) / (now - this.lastVideoBytes.t));
          this.emit('screen-stats', { kbps, fps: s.framesPerSecond ? Math.round(s.framesPerSecond) : null, width: s.frameWidth, height: s.frameHeight });
        }
        this.lastVideoBytes = { b: s.bytesSent, t: now };
      });
    } else {
      this.lastVideoBytes = null;
    }
  }

  // ------------------------------------------------------------------ local controls

  setMuted(muted) {
    this.muted = muted;
    // Disabling the track sends silence; the sender stays in place so unmuting is instant
    // and needs no renegotiation.
    for (const t of this.localStream.getAudioTracks()) t.enabled = !muted;
    this.send('media-state', { muted });
  }

  /**
   * Opens the browser's screen picker. Call this directly from a click handler (before any
   * other await) because browsers require a fresh user gesture for getDisplayMedia().
   */
  static async captureScreen({ profile = 'detail', withAudio = false } = {}) {
    const p = SCREEN_PROFILES[profile] || SCREEN_PROFILES.detail;
    const constraints = {
      video: {
        frameRate: { ideal: p.maxFramerate, max: p.maxFramerate },
        width: { max: 1920 },
        height: { max: 1080 },
      },
      audio: false,
    };
    if (withAudio && isChromium()) {
      // Tab/system audio is a separate track on its own transceiver, so the microphone track
      // is never touched. Echo cancellation would damage music, so it is turned off here.
      constraints.audio = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        suppressLocalAudioPlayback: false,
      };
      constraints.systemAudio = 'include';
    }
    // Chromium hints (ignored by other browsers): don't offer this tab itself, and allow
    // switching the shared tab without stopping.
    constraints.selfBrowserSurface = 'exclude';
    constraints.surfaceSwitching = 'include';
    return navigator.mediaDevices.getDisplayMedia(constraints);
  }

  /** Adds a captured screen stream to the call and renegotiates. */
  async publishScreen(stream, profile = 'detail') {
    if (this.closed) throw new Error('call closed');
    const p = SCREEN_PROFILES[profile] || SCREEN_PROFILES.detail;
    const videoTrack = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0] || null;
    if (!videoTrack) throw new Error('no video track');

    if ('contentHint' in videoTrack) videoTrack.contentHint = p.contentHint;
    if (audioTrack && 'contentHint' in audioTrack) audioTrack.contentHint = 'music';
    this.screen = { stream, videoTrack, audioTrack, profile };

    // The browser's own "Stop sharing" bar ends the track; clean up the same way as our
    // own Stop button.
    videoTrack.addEventListener('ended', () => {
      if (this.screen && this.screen.videoTrack === videoTrack) this.stopScreen('ended');
    });

    if (!this.videoTx) {
      this.videoTx = this.pc.addTransceiver(videoTrack, {
        direction: 'sendonly',
        streams: [stream],
        sendEncodings: [{ maxBitrate: p.maxBitrate, maxFramerate: p.maxFramerate }],
      });
    } else {
      // Reuse the existing m-line: swap the track in and flip the direction back to
      // sendonly. The direction change triggers renegotiation so the peer knows it is live.
      await this.videoTx.sender.replaceTrack(videoTrack);
      this.videoTx.direction = 'sendonly';
    }

    if (audioTrack) {
      if (!this.screenAudioTx) {
        this.screenAudioTx = this.pc.addTransceiver(audioTrack, {
          direction: 'sendonly',
          streams: [stream],
          sendEncodings: [{ maxBitrate: 128_000 }],
        });
      } else {
        await this.screenAudioTx.sender.replaceTrack(audioTrack);
        this.screenAudioTx.direction = 'sendonly';
      }
    }

    await this.applyScreenParams();
  }

  /** Caps bitrate and frame rate and sets the degradation preference on the screen sender. */
  async applyScreenParams() {
    if (!this.screen || !this.videoTx) return;
    const p = SCREEN_PROFILES[this.screen.profile] || SCREEN_PROFILES.detail;
    const sender = this.videoTx.sender;
    const params = sender.getParameters();
    // Before the first negotiation some browsers report no encodings yet; onDescription()
    // calls this again once they exist.
    if (!params.encodings || params.encodings.length === 0) return;
    for (const enc of params.encodings) {
      enc.maxBitrate = p.maxBitrate;
      enc.maxFramerate = p.maxFramerate;
    }
    params.degradationPreference = p.degradationPreference;
    try {
      await sender.setParameters(params);
    } catch (err) {
      // Older browsers reject degradationPreference; retry with only the bitrate caps.
      delete params.degradationPreference;
      try {
        await sender.setParameters(params);
      } catch (err2) {
        console.warn('[call] setParameters failed', err, err2);
      }
    }
  }

  /** Stops our screen share: stops the capture, detaches the tracks and renegotiates. */
  async stopScreen(reason = 'user') {
    const s = this.screen;
    if (!s) return;
    this.screen = null;
    this.lastVideoBytes = null;
    for (const t of s.stream.getTracks()) t.stop();
    if (!this.closed && this.pc && this.pc.signalingState !== 'closed') {
      try {
        if (this.videoTx) {
          await this.videoTx.sender.replaceTrack(null);
          this.videoTx.direction = 'inactive';
        }
        if (this.screenAudioTx) {
          await this.screenAudioTx.sender.replaceTrack(null);
          this.screenAudioTx.direction = 'inactive';
        }
      } catch (err) {
        console.warn('[call] could not detach screen tracks', err);
      }
    }
    this.emit('screen-ended', { reason });
  }

  isSharing() {
    return !!this.screen;
  }

  // ------------------------------------------------------------------ teardown

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.connectTimer);
    clearTimeout(this.recoveryTimer);
    clearTimeout(this.iceRestartTimer);
    clearInterval(this.statsTimer);
    if (this.screen) {
      for (const t of this.screen.stream.getTracks()) t.stop();
      this.screen = null;
    }
    for (const t of this.localStream.getTracks()) t.stop();
    for (const el of this.remoteAudio.values()) {
      el.srcObject = null;
      el.remove();
    }
    this.remoteAudio.clear();
    this.remoteScreenTrack = null;
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.onnegotiationneeded = null;
      this.pc.ontrack = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      try { this.pc.close(); } catch { /* ignore */ }
    }
  }
}
