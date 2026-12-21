// HALOFLUX shared camera input and damping. The renderer owns the live camera and shots.
(function () {
  'use strict';
  const MIN_Z = 1, MAX_Z = 3.2, RETURN_SEC = 30;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let W, H, refX, refY, rotated = false;
  let enabled = true, mode = 'hybrid', pan = 1, smooth = 0.55;
  let manualZoom;
  let nx = 0, ny = 0, targetZ = 1, takeoverRemaining = 0, returning = false;
  const normalizeMode = value => ['manual', 'auto_only'].includes(value) ? value : 'hybrid';
  const isManualActive = () => enabled && (mode === 'manual' || takeoverRemaining > 0);
  const getState = () => ({ mode, manualActive: isManualActive(), takeoverRemaining, nx, ny, targetZ, refX, refY });

  function configure(options, cam) {
    const active = isManualActive();
    const wasManual = enabled && mode === 'manual';
    const previousZoom = manualZoom;
    if (Number.isFinite(options.manualZoom)) manualZoom = clamp(options.manualZoom, MIN_Z, MAX_Z);
    enabled = !!(options.enabled ?? enabled);
    pan = clamp(options.pan ?? pan, 0.2, 2);
    smooth = clamp(options.smooth ?? smooth, 0.2, 1);
    const next = normalizeMode(options.mode ?? mode);
    if (next !== mode || !enabled) takeoverRemaining = 0;
    mode = next;
    syncTouch?.();
    if (mode === 'auto_only') { nx = ny = 0; targetZ = 1; }
    if (!enabled) {
      nx = ny = 0; targetZ = 1; returning = false;
    } else if (active && !isManualActive()) returning = true;
    else if (mode === 'manual' && (!wasManual || manualZoom !== previousZoom)) {
      returning = false;
      targetZ = manualZoom ?? (active ? targetZ : clamp(cam?.z ?? 1, MIN_Z, MAX_Z));
    }
  }
  let refreshStageRect, stageRect, syncTouch;
  function setGeometry(g) {
    refreshStageRect?.();
    W = g.W; H = g.H; rotated = !!g.rotated;
    refX = g.cx + (g.R + g.RO) / 2; refY = g.cy;
  }
  function zoom(scale, cam) {
    if (!enabled || mode === 'auto_only' || window.__wpPaused) return;
    targetZ = clamp((isManualActive() ? targetZ : cam.z) * scale, MIN_Z, MAX_Z);
    returning = false;
    if (mode === 'hybrid') takeoverRemaining = RETURN_SEC;
  }
  function onWheel(deltaY, cam) {
    if (deltaY) zoom(Math.exp(-clamp(deltaY, -480, 480) * 0.0016), cam);
  }
  function onPinch(scale, cam) {
    if (scale > 0 && scale !== 1) zoom(scale, cam);
  }
  function onPointerMove(clientX, clientY, rect) {
    if (!enabled || mode === 'auto_only' || window.__wpPaused || !W || !rect.width || !rect.height) return;
    const u = (clientX - rect.left) / rect.width, v = (clientY - rect.top) / rect.height;
    const x = (rotated ? 1 - v : u) * W, y = (rotated ? u : v) * H;
    // MouseEvent coordinates can be rounded to integer CSS pixels.
    nx = Math.abs(x - refX) < 1 ? 0 : clamp((x - refX) / Math.max(120, x < refX ? refX : W - refX), -1, 1);
    ny = Math.abs(y - refY) < 1 ? 0 : clamp((y - refY) / Math.max(80, H / 2), -1, 1);
  }
  function onDrag(dx, dy) {
    if (!isManualActive() || window.__wpPaused || !W) return;
    nx = clamp(nx + 2 * (rotated ? -dy : dx) / W, -1, 1);
    ny = clamp(ny + 2 * (rotated ? dx : dy) / H, -1, 1);
  }
  function reset() {
    if (enabled && mode === 'hybrid') returning = true;
    nx = ny = takeoverRemaining = 0; targetZ = 1;
  }
  function step(dt, cam, elapsed = dt) {
    if (!enabled) return 'auto';
    if (window.__wpPaused) return isManualActive() ? 'manual' : 'auto';
    if (takeoverRemaining > 0) {
      takeoverRemaining -= elapsed;
      if (takeoverRemaining <= 1e-9) { takeoverRemaining = 0; returning = true; }
    }
    if (returning) { returning = false; return 'return_to_auto'; }
    if (!isManualActive()) return 'auto';
    const rate = 2 + 5 * smooth + 6 * smooth * smooth;
    const k = 1 - Math.exp(-dt * rate);
    cam.z *= Math.exp(Math.log(targetZ / cam.z) * k);
    if (Math.abs(cam.z - targetZ) < 1e-7) cam.z = targetZ;
    const travel = (1 - 1 / cam.z) * Math.min(1.15, 0.75 + 0.35 * pan) / 2;
    const maxPanX = W * Math.max(0.13 * pan, travel);
    const maxPanY = H * Math.max(0.09 * pan, travel);
    cam.x += (W / 2 + nx * maxPanX - cam.x) * k;
    cam.y += (H / 2 + ny * maxPanY - cam.y) * k;
    return 'manual';
  }

  function onNormalizedPointer(clientX, clientY) {
    if (stageRect) onPointerMove(clientX, clientY, stageRect);
  }
  function bind(stage, cam, { toggleMode, touch } = {}) {
    const excluded = '#v1RightDock,#v2ConsoleAuth,#v3LeftAperture,#colorPop,#audioPrompt,.panels,header,input,textarea,select,button,[contenteditable]';
    const blocked = e => e.target.closest?.(excluded) || document.activeElement?.closest(excluded);
    stageRect = stage.getBoundingClientRect();
    refreshStageRect = () => { stageRect = stage.getBoundingClientRect(); };
    window.addEventListener('resize', refreshStageRect);
    window.addEventListener('scroll', refreshStageRect, true);
    new ResizeObserver(refreshStageRect).observe(stage);
    window.addEventListener('mousemove', e => {
      if (blocked(e) || e.sourceCapabilities?.firesTouchEvents) return;
      if (!stageRect.width || !stageRect.height) refreshStageRect();
      onPointerMove(e.clientX, e.clientY, stageRect);
    });
    // Only the canvas can consume wheel events. Overlay and feed scrolling stays native.
    window.addEventListener('wheel', e => {
      if (blocked(e) || e.target !== stage || !enabled || mode === 'auto_only' || window.__wpPaused || !e.deltaY || e.defaultPrevented) return;
      e.preventDefault();
      onWheel(e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H : 1), cam);
    }, { passive: false });
    if (toggleMode) {
      document.addEventListener('keydown', e => {
        if (blocked(e) || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.target.isContentEditable || e.target.closest?.('input,textarea,select')) return;
        if (e.key.toLowerCase() === 'v') toggleMode();
        if (e.key.toLowerCase() === 'r') reset();
      });
      stage.addEventListener('mousedown', e => { if (!blocked(e) && e.button === 1) e.preventDefault(); });
      stage.addEventListener('auxclick', e => { if (!blocked(e) && e.button === 1) reset(); });
    }
    if (!touch) return;
    syncTouch = () => {
      stage.style.touchAction = enabled && mode !== 'auto_only' &&
        !document.activeElement?.closest(excluded) ? 'none' : 'auto';
    };
    syncTouch();
    document.addEventListener('focusin', syncTouch);
    document.addEventListener('focusout', syncTouch);
    let previous;
    const distance = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    function track(e) {
      if (blocked(e) || mode === 'auto_only') { previous = null; return; }
      const points = Array.from(e.targetTouches?.length ? e.targetTouches : e.touches)
        .filter(point => !point.target || point.target === stage);
      if (e.type === 'touchmove' && previous?.length === points.length && enabled && !window.__wpPaused) {
        if (points.length === 2 && distance(previous)) onPinch(distance(points) / distance(previous), cam);
        if (points.length === 1) onDrag(points[0].clientX - previous[0].clientX, points[0].clientY - previous[0].clientY);
        if (isManualActive() && e.cancelable) e.preventDefault();
      }
      previous = points;
    }
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) stage.addEventListener(type, track, { passive: false });
  }
  window.__haloCam = { normalizeMode, configure, setGeometry, isManualActive, getState, onWheel, onPointerMove, onNormalizedPointer, onPinch, onDrag, reset, step, bind };
})();
