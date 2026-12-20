/* HALOFLUX — shared audio analysis and outer-rim spectrum */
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
    beat: false, beatStrength: 0, beatPulse: 0, bins: bands(), peaks: bands(), source: 'none'
  };
  const raw = bands(), stereo = bands(), previous = bands(), hold = bands(), velocity = bands();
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
    for (let i = 0; i < 64; i++) stereo[i] = (clamp(arr[i]) + clamp(arr[i + 64])) * .5;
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
    else if (mode === 'wallpaper') raw.set(stereo);
    else bgm.read();

    let loudest = 0;
    for (let i = 0; i < 64; i++) loudest = Math.max(loudest, raw[i]);
    peak = Math.max(.035, loudest, peak * Math.exp(-dt / 3.5));
    s.active = s.enabled && loudest > .015;
    s.activity = !s.enabled ? 0 : s.active ? 1 - (1 - s.activity) * Math.exp(-dt / .12) : Math.max(0, s.activity - dt / 2);
    const attack = 1 - Math.exp(-dt / .038), release = 1 - Math.exp(-dt / .19);
    const gain = 1.4 * s.sensitivity / peak;
    let bass = 0, mid = 0, high = 0, flux = 0;
    for (let i = 0; i < 64; i++) {
      const value = Math.tanh(Math.max(0, raw[i] - .015) * gain);
      if (i < 16) flux += Math.max(0, value - previous[i]) ** 2;
      previous[i] = value;
      const b = s.bins[i] += (value - s.bins[i]) * (value > s.bins[i] ? attack : release);
      if (i < 16) bass += b * b;
      else if (i < 44) mid += b * b;
      else high += b * b;
      if (b >= s.peaks[i]) {
        s.peaks[i] = b;
        hold[i] = .11;
        velocity[i] = 0;
      } else if ((hold[i] -= dt) <= 0) {
        velocity[i] += dt * 5;
        s.peaks[i] = Math.max(b, s.peaks[i] - velocity[i] * dt);
      }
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

  // Pair adjacent bins for each half of the mirrored 64-tooth arc.
  function drawSpectrum(S, G, radius, angle, rim, accent) {
    const core = new Path2D(), tips = new Path2D();
    const scale = Math.min(52, radius * .06) * profile.impact;
    const start = radius + 12;
    for (let i = 0; i < 64; i++) {
      const a = (2 * i / 63 - 1) * angle * .92;
      const x = Math.cos(a), y = Math.sin(a), k = Math.abs(i * 2 - 63) - 1;
      const end = start + 2 + scale * Math.max(s.bins[k], s.bins[k + 1]);
      const tip = start + 5 + scale * Math.max(s.peaks[k], s.peaks[k + 1]);
      core.moveTo(start * x, start * y); core.lineTo(end * x, end * y);
      tips.moveTo(tip * x, tip * y); tips.lineTo((tip + 2) * x, (tip + 2) * y);
    }
    G.globalAlpha = s.activity * .36; G.strokeStyle = accent; G.lineWidth = 5; G.stroke(core);
    S.globalAlpha = s.activity * .85; S.strokeStyle = rim; S.lineWidth = 1.35; S.stroke(core);
    S.strokeStyle = accent; S.lineWidth = 2; S.stroke(tips);
  }

  window.__haloAudio = {
    configure, ingestWallpaperAudio, attachAudioElement, update, drawSpectrum,
    startSystemAudio: () => start('system'), startMic: () => start('mic'), stopCapture,
    getState: () => s, getMode, getImpact: () => s.activity * profile.impact,
    onStatusChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
  };
})();
