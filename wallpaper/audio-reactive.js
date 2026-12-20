/* HALOFLUX — shared audio analysis and interior rim spectrum */
(function () {
  'use strict';
  const clamp = x => Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0;
  const bands = () => new Float32Array(64);
  const profiles = {
    balanced: { cooldown: .14, impact: 1, threshold: .048 },
    punchy: { cooldown: .115, impact: 1.35, threshold: .035 },
    gentle: { cooldown: .20, impact: .55, threshold: .075 }
  };
  let profile = profiles.balanced;
  const s = {
    enabled: true, sensitivity: 1, spectrum: true, style: 'balanced',
    active: false, activity: 0, bass: 0, mid: 0, high: 0, energy: 0,
    beat: false, beatStrength: 0, beatPulse: 0, bins: bands(), binsL: bands(), binsR: bands(), source: 'none'
  };
  const raw = bands(), left = bands(), right = bands(), previous = bands();
  let wallpaperTTL = 0, peak = .05, baseline = 0, cooldown = 0;
  let bgm, capture, request = 0;
  const listeners = new Set();
  const getMode = () => capture ? capture.mode : wallpaperTTL > 0 ? 'wallpaper' : bgm && !bgm.element.paused ? 'bgm' : 'none';
  const notify = () => listeners.forEach(cb => cb(getMode()));

  function configure({ enabled, sensitivity, spectrum, style }) {
    if (enabled != null) s.enabled = !!enabled;
    if (Number.isFinite(sensitivity)) s.sensitivity = Math.max(.2, Math.min(2.5, sensitivity));
    if (spectrum != null) s.spectrum = !!spectrum;
    if (Object.prototype.hasOwnProperty.call(profiles, style)) {
      s.style = style;
      profile = profiles[style];
    }
  }

  function ingestWallpaperAudio(arr) {
    if (window.__wpPaused || !arr || arr.length < 128) return;
    for (let i = 0; i < 64; i++) {
      left[i] = clamp(arr[i]);
      right[i] = clamp(arr[i + 64]);
    }
    wallpaperTTL = .18; // Expire stale samples when callbacks cease.
  }

  function analyser(ctx, node) {
    const fft = ctx.createAnalyser();
    fft.fftSize = 1024;
    fft.smoothingTimeConstant = .55;
    fft.maxDecibels = -10;
    node.connect(fft); // Terminal analysis branch. Never monitor a capture.
    const data = new Uint8Array(fft.frequencyBinCount);
    const edges = Array.from({ length: 65 }, (_, i) =>
      Math.min(data.length - 1, Math.max(1, Math.round(35 * Math.pow(400, i / 64) * fft.fftSize / ctx.sampleRate))));
    return function read() {
      fft.getByteFrequencyData(data);
      for (let i = 0; i < 64; i++) {
        let max = data[edges[i]];
        for (let j = edges[i] + 1; j < edges[i + 1]; j++) max = Math.max(max, data[j]);
        raw[i] = (max / 255) ** 2;
      }
    };
  }

  function attachAudioElement(element, ctx, tapNode) {
    if (bgm && bgm.element === element) return true;
    if (!/^https?:$/.test(location.protocol) && !element.src.startsWith('blob:')) return false;
    if (!tapNode) {
      tapNode = ctx.createMediaElementSource(element);
      tapNode.connect(ctx.destination); // Only the built-in music is audible.
    }
    bgm = { element, read: analyser(ctx, tapNode) };
    return true;
  }

  function stopCapture() {
    request++;
    if (!capture) return;
    const { stream, ctx, node } = capture;
    capture = null;
    stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    node.disconnect();
    ctx.close().catch(() => {});
    notify();
  }

  async function start(mode) {
    stopCapture();
    const id = request;
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    let stream, ctx;
    try {
      const devices = navigator.mediaDevices;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC || !devices || !(mode === 'mic' ? devices.getUserMedia : devices.getDisplayMedia)) return 'unsupported';
      ctx = new AC();
      ctx.resume().catch(() => {});
      stream = await (mode === 'mic' ? devices.getUserMedia({ audio }) : devices.getDisplayMedia({
        audio, video: true, systemAudio: 'include', surfaceSwitching: 'include', selfBrowserSurface: 'exclude'
      }));
      if (id !== request) return 'cancelled';
      if (!stream.getAudioTracks().length) return 'missing';
      stream.getVideoTracks().forEach(t => { t.enabled = false; });
      const node = ctx.createMediaStreamSource(stream);
      capture = { mode, stream, node, ctx, read: analyser(ctx, node) };
      stream.getTracks().forEach(t => { t.onended = () => { if (id === request) stopCapture(); }; });
      notify();
      return 'ok';
    } catch (err) {
      return ['NotAllowedError', 'AbortError'].includes(err.name) ? 'cancelled' : 'failed';
    } finally {
      if (ctx && (!capture || capture.ctx !== ctx)) {
        if (stream) stream.getTracks().forEach(t => t.stop());
        ctx.close().catch(() => {});
      }
    }
  }
  window.addEventListener('pagehide', stopCapture);

  function update(dt) {
    s.beat = false;
    s.beatStrength = 0;
    if (window.__wpPaused) return s;
    const mode = getMode();
    wallpaperTTL -= dt;
    s.source = mode;
    if (!s.enabled || mode === 'none') raw.fill(0);
    else if (capture) capture.read();
    else if (mode === 'wallpaper') {
      for (let i = 0; i < 64; i++) raw[i] = (left[i] + right[i]) * .5;
    } else bgm.read();

    let loudest = 0;
    for (let i = 0; i < 64; i++) loudest = Math.max(loudest, raw[i]);
    peak = Math.max(.035, loudest, peak * Math.exp(-dt / 3.5));
    s.active = s.enabled && loudest > .015;
    s.activity = !s.enabled ? 0 : s.active ? 1 - (1 - s.activity) * Math.exp(-dt / .12) : Math.max(0, s.activity - dt / 2);
    const attack = 1 - Math.exp(-dt / .038), release = 1 - Math.exp(-dt / .19);
    const gain = 1.4 * s.sensitivity / peak;
    const stereo = s.enabled && mode === 'wallpaper';
    const level = x => Math.tanh(Math.max(0, x - .015) * gain);
    const smooth = (b, x) => b + (x - b) * (x > b ? attack : release);
    let bass = 0, mid = 0, high = 0, flux = 0;
    for (let i = 0; i < 64; i++) {
      const value = level(raw[i]);
      if (i < 16) flux += Math.max(0, value - previous[i]) ** 2;
      previous[i] = value;
      const b = s.bins[i] = smooth(s.bins[i], value);
      s.binsL[i] = smooth(s.binsL[i], stereo ? level(left[i]) : value);
      s.binsR[i] = smooth(s.binsR[i], stereo ? level(right[i]) : value);
      if (i < 16) bass += b * b;
      else if (i < 44) mid += b * b;
      else high += b * b;
    }
    s.bass = Math.sqrt(bass / 16);
    s.mid = Math.sqrt(mid / 28);
    s.high = Math.sqrt(high / 20);
    s.energy = Math.sqrt((bass + mid + high) / 64);
    flux = Math.sqrt(flux / 16);
    cooldown -= dt;
    s.beatPulse *= Math.exp(-dt / .18);
    if (s.active && cooldown <= 0 && flux > baseline * 2.2 + profile.threshold) {
      s.beat = true;
      s.beatPulse = s.beatStrength = clamp(.24 + (flux - baseline) * 2.4);
      cooldown = profile.cooldown;
    }
    baseline += (flux - baseline) * (1 - Math.exp(-dt / .45));
    return s;
  }

  function sampleRim(u, side) {
    const bins = side === 0 ? s.binsL : s.binsR;
    const pos = clamp(u) * 63, i = Math.floor(pos);
    return bins[i] + (bins[Math.min(i + 1, 63)] - bins[i]) * (pos - i);
  }

  window.__haloAudio = {
    configure, ingestWallpaperAudio, attachAudioElement, update, sampleRim,
    startSystemAudio: () => start('system'), startMic: () => start('mic'), stopCapture,
    getState: () => s, getMode, getImpact: () => s.activity * profile.impact,
    onStatusChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
  };
})();
