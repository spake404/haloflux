// Only the scene is supersampled. The visible canvas, HUD and pointer
// coordinates stay at their normal resolution.
function createStageSampler(output) {
  const scene = document.createElement('canvas').getContext('2d')
  const padded = document.createElement('canvas').getContext('2d')
  const supportsBlur = 'filter' in scene
  let density = 1
  let margin = 0
  let radius = 0

  function resize(width, height, pixelRatio) {
    const w = Math.max(1, width)
    const h = Math.max(1, height)
    density = Math.min(2 * pixelRatio, 8192 / Math.max(w, h), Math.sqrt(18_000_000 / (w * h)))
    scene.canvas.width = Math.max(1, Math.round(w * density))
    scene.canvas.height = Math.max(1, Math.round(h * density))
    margin = 0
    padded.canvas.width = padded.canvas.height = 1
    return density
  }

  function focus(blur, light) {
    const cssPixels = Number((blur * (light ? 0.8 : 1)).toFixed(2))
    radius = cssPixels > 0.02 ? cssPixels * density : 0
    const filters = []
    if (!supportsBlur && radius) filters.push(`blur(${cssPixels}px)`)
    if (!light && blur >= 0.03) {
      const brightness = Math.max(0.88, Math.min(0.99, 0.985 - blur * 0.015))
      filters.push(`brightness(${brightness.toFixed(2)})`)
    }
    const style = output.canvas.style
    const filter = filters.join(' ') || 'none'
    if (style.filter !== filter) style.filter = filter
    if (style.transform !== 'none') style.transform = 'none'
  }

  // Extend the edge pixels before filtering. The padding grows only as
  // needed, so moving the camera never resizes a canvas on every frame.
  function blurScene() {
    const src = scene.canvas
    const w = src.width
    const h = src.height
    const required = Math.ceil(3 * radius) + 2
    if (margin < required) {
      margin = Math.max(required, 16)
      padded.canvas.width = w + 2 * margin
      padded.canvas.height = h + 2 * margin
    }
    const p = margin
    padded.clearRect(0, 0, w + 2 * p, h + 2 * p)
    padded.drawImage(src, p, p)
    for (const end of [false, true]) {
      const x = end ? w - 1 : 0
      const y = end ? h - 1 : 0
      const dx = end ? p + w : 0
      const dy = end ? p + h : 0
      padded.drawImage(src, x, 0, 1, h, dx, p, p, h)
      padded.drawImage(src, 0, y, w, 1, p, dy, w, p)
      padded.drawImage(src, x, 0, 1, 1, dx, 0, p, p)
      padded.drawImage(src, x, h - 1, 1, 1, dx, p + h, p, p)
    }
    // The full scene has been copied. Reuse its surface for the filtered
    // result instead of allocating a third large backing store.
    scene.save()
    scene.setTransform(1, 0, 0, 1, 0, 0)
    scene.globalCompositeOperation = 'source-over'
    scene.globalAlpha = 1
    scene.clearRect(0, 0, w, h)
    scene.filter = `blur(${radius}px)`
    scene.drawImage(padded.canvas, -p, -p)
    scene.restore()
  }

  function present() {
    if (supportsBlur && radius) blurScene()
    output.save()
    output.setTransform(1, 0, 0, 1, 0, 0)
    output.globalAlpha = 1
    output.globalCompositeOperation = 'copy'
    output.imageSmoothingEnabled = true
    output.imageSmoothingQuality = 'high'
    output.drawImage(scene.canvas, 0, 0, output.canvas.width, output.canvas.height)
    output.restore()
  }

  function dispose() {
    scene.canvas.width = padded.canvas.width = 0
  }

  return { scene, resize, focus, present, dispose }
}
