// Offscreen WebGL2 line batches, composited into the existing Canvas 2D scene.
(function () {
  'use strict';
  window.__haloLines = null;
  const canvas = document.createElement('canvas');
  let gl;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false,
      depth: false, stencil: false, preserveDrawingBuffer: false
    });
  } catch {
    return;
  }
  if (!gl) return;

  const vertex = `#version 300 es
    layout(location=0) in vec4 ends;
    layout(location=1) in vec4 paint; // world width, alpha, style, outer radius
    uniform vec4 uCam;
    uniform vec2 uView;
    uniform vec2 uSize;
    uniform bool uRotate;
    out vec2 vWorld;
    out float vDist;
    flat out vec4 vPaint;
    void main() {
      vec2 p0 = ends.xy, p1 = ends.zw;
      float scale = uCam.z * uCam.w;
      vec2 dir = (p1 - p0) * scale;
      float len = length(dir);
      if (len < 0.05) {
        gl_Position = vec4(2., 2., 0., 1.);
        return;
      }
      float along = float(gl_VertexID >> 1);
      float side = float((gl_VertexID & 1) * 2 - 1);
      float width = paint.x * scale;
      float coreHalf = max(width, 1.) * 0.5;
      vDist = side * (coreHalf + 0.5);
      vWorld = mix(p0, p1, along);
      vPaint = vec4(coreHalf, clamp(paint.y, 0., 1.) * min(width, 1.), paint.zw);
      vec2 pos = (vWorld - uCam.xy) * scale + uView * (0.5 * uCam.w);
      pos += vec2(-dir.y, dir.x) * (vDist / len);
      if (uRotate) pos = vec2(pos.y, uSize.y - pos.x);
      gl_Position = vec4(pos / uSize * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
    }`;
  const fragment = `#version 300 es
    precision highp float;
    precision highp int;
    uniform sampler2D uGradTex;
    uniform vec2 uCenter;
    uniform float uRO;
    in vec2 vWorld;
    in float vDist;
    flat in vec4 vPaint;
    out vec4 fragColor;
    void main() {
      float edgeCov = clamp(vPaint.x + 0.5 - abs(vDist), 0., 1.);
      vec4 col;
      if (vPaint.z >= 0.) {
        float t = clamp((length(vWorld - uCenter) - uRO) / max(1., vPaint.w - uRO), 0., 1.);
        col = texture(uGradTex, vec2(t, (vPaint.z + 0.5) / 8.));
      } else {
        int rgb = int(-vPaint.z) - 1;
        col = vec4(vec3(rgb >> 16, (rgb >> 8) & 255, rgb & 255) / 255., 1.);
      }
      float a = col.a * vPaint.y * edgeCov;
      fragColor = vec4(col.rgb * a, a);
    }`;

  const ramp = document.createElement('canvas');
  ramp.width = 64; ramp.height = 8;
  const brush = ramp.getContext('2d');
  if (!brush) return;
  let count = 0, ready = false, fits = false;
  let buf = new Float32Array(24576 * 8);
  let uCam, uView, uSize, uRotate, uCenter, uRO;

  function uploadRamp() {
    // Straight RGBA. The fragment shader premultiplies exactly once.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ramp);
  }
  function setGradients(rows) {
    brush.clearRect(0, 0, 64, 8);
    rows.forEach((stops, row) => {
      const gradient = brush.createLinearGradient(0, 0, 64, 0);
      for (const [offset, color] of stops) gradient.addColorStop(offset, color);
      brush.fillStyle = gradient;
      brush.fillRect(0, row, 64, 1);
    });
    if (ready) uploadRamp();
  }
  function resize(w, h) {
    count = 0;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    fits = w > 0 && h > 0 && gl.drawingBufferWidth === w && gl.drawingBufferHeight === h;
  }
  function init() {
    const program = gl.createProgram();
    if (!program) return;
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      if (!shader) return;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('HALOFLUX line shader unavailable', gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return;
    }
    gl.useProgram(program);
    const uniform = name => gl.getUniformLocation(program, name);
    uCam = uniform('uCam'); uView = uniform('uView'); uSize = uniform('uSize');
    uRotate = uniform('uRotate'); uCenter = uniform('uCenter'); uRO = uniform('uRO');
    gl.uniform1i(uniform('uGradTex'), 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    uploadRamp();
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, buf.byteLength, gl.STREAM_DRAW);
    for (let i = 0; i < 2; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.clearColor(0, 0, 0, 0);
    ready = gl.getError() === gl.NO_ERROR;
    resize(canvas.width, canvas.height);
  }
  // Nonnegative codes index the gradient ramp. Negative codes store
  // -(RGB24 + 1), including black, exactly representable in a float.
  function add(x0, y0, x1, y1, width, alpha, styleCode, r1) {
    const i = count * 8;
    if (i === buf.length) grow();
    count++;
    buf[i] = x0; buf[i + 1] = y0; buf[i + 2] = x1; buf[i + 3] = y1;
    buf[i + 4] = width; buf[i + 5] = alpha; buf[i + 6] = styleCode; buf[i + 7] = r1;
  }
  // Retain capacity across frames if unusually dense custom presets exceed it.
  function grow() {
    const bigger = new Float32Array(buf.length * 2);
    bigger.set(buf);
    buf = bigger;
    gl.bufferData(gl.ARRAY_BUFFER, buf.byteLength, gl.STREAM_DRAW);
  }
  function flushTo(ctx, destW, destH, cam, dpr, w, h, cx, cy, ro, compositeAlpha = 1, rotate = false, worldBuffer = false, tinted = false, lightMode = false) {
    if (!count) return;
    const n = count;
    count = 0;
    if (!ready || !fits) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform4f(uCam, cam.x, cam.y, cam.z, dpr);
    gl.uniform2f(uView, w, h);
    gl.uniform2f(uSize, canvas.width, canvas.height);
    gl.uniform1i(uRotate, rotate);
    gl.uniform2f(uCenter, cx, cy);
    gl.uniform1f(uRO, ro);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf, 0, n * 8);
    // Bound overlapping colored rays by their hue before adding the layer to the scene.
    gl.blendFunc(gl.ONE, lightMode || tinted ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = lightMode ? 'source-over' : 'lighter';
    ctx.globalAlpha = compositeAlpha;
    if (rotate && worldBuffer) {
      // Portrait mode rotates the stage only. Undo that rotation for farC,
      // which is in landscape coordinates until the blurred composite.
      ctx.setTransform(0, 1, -1, 0, destW, 0);
      ctx.drawImage(canvas, 0, 0, destH, destW);
    } else {
      ctx.drawImage(canvas, 0, 0, destW, destH);
    }
    ctx.restore();
  }
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    ready = false;
    count = 0;
  });
  canvas.addEventListener('webglcontextrestored', init);
  init();
  window.__haloLines = { get supported() { return ready && fits; }, resize, setGradients, add, flushTo };
})();
