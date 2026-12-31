window.transformDiagram = async (ui, job) => {
  if (job.normalize) ui.editor.graph.normalizeModel()
  if (job.layout) {
    // The editor reports layout errors through handleError instead of the callback.
    const original = ui.handleError
    try {
      await new Promise((resolve,reject) => {
        ui.handleError = reject
        ui.executeLayoutSpec(job.layout,resolve)
      })
    } finally { ui.handleError = original }
  }
}

// External fonts and MathJax can install document-wide rules and definitions.
window.canReuseCli = ui => {
  const isolated = state => state?.mathEnabled || state?.extFonts?.length
  return !isolated(ui.editor.graph) && !ui.pages?.some(page => isolated(page.viewState))
}

window.renderCli = async (ui, job, jobId) => {
  const trace = key => { if (window.cliProfile) window.cliProfile[key]=Date.now() }
  trace("received")
  const {name, data, format, width, height, size = 'diagram', border = 0} = job
  const graph = ui.editor.graph
  // Read the saved editor settings, not the lightbox's hidden page, grid and folding controls.
  graph.lightbox = false
  ui.editor.chromeless = false
  Editor.preserveViewState = true
  // Never fit a diagram to the empty viewport of a headless editor.
  Editor.fitDiagramOnPage = false
  const encode = text => new TextEncoder().encode(text)
  const decode = base64 => Uint8Array.fromBase64?.(base64) ?? Uint8Array.from(atob(base64), c => c.charCodeAt(0))

  async function readDiagram() {
    if (/\.png$/i.test(name)) return ui.extractGraphModelFromPng('data:image/png;base64,' + data)
    if (/\.pdf$/i.test(name)) return window.diagramImport.pdf('data:application/pdf;base64,' + data)
    if (window.diagramImport.foreign(name)) {
      return window.diagramImport.convert(ui,new File([decode(data)],name),name,job.mermaidImage)
    }
    const text = new TextDecoder('utf-8', {fatal:true}).decode(decode(data))
    if (/\.csv$/i.test(name)) {
      // CSV inserts into the open graph, so clear the previous batch item first.
      ui.setFileData(ui.emptyDiagramXml)
      await new Promise((resolve, reject) => ui.importCsv(text, resolve, graph, true, {error:reject}))
      if (!graph.getChildVertices(graph.getDefaultParent()).length) throw Error('Empty CSV diagram')
      return mxUtils.getXml(ui.editor.getGraphXml())
    }
    return text
  }

  const source = await readDiagram()
  const node = window.diagramImport.model(source,name)
  const pages = node.nodeName === 'mxfile' ? Array.from(node.getElementsByTagName('diagram')) : [node]
  const from = job.from ?? 1
  const to = job.to ?? (job.allPages || (format === 'xml' && job.from == null) ? pages.length : from)
  if (from < 1 || from > to || to > pages.length) throw Error('Page out of range: ' + from + '..' + to)
  if (to > from && ['png','jpg','jpeg'].includes(format)) throw Error('Select one page for raster output')
  if (format === 'html') {
    // WebKit can leave an incomplete mxfile in the DOM after XML repair fails.
    if (Editor.extractParserError(node) != null) throw Error(mxResources.get('errorLoadingFile') + ' ' + name)
    const {buildHtmlExport} = await import('./html-export.js')
    const title = name.replace(/\.[^.]+$/, '')
    // The viewer selects a page within the original document, including cross-page links.
    const options = {...job,pageIndex:job.from == null ? null : from - 1}
    const xml = /^\s*(?:<\?xml[^>]*>\s*)?<(mxGraphModel|mxfile)\b/.test(source) ? source : mxUtils.getXml(node)
    return encode(Array.from(buildHtmlExport(xml,title,options)).join(''))
  }
  const layers = job.layers ? job.layers.split(',').map(Number) : null
  for (const [i,page] of pages.entries()) {
    if (i < from - 1 || i >= to) {
      page.remove()
      node.removeAttribute('pages')
    } else if (layers) {
      const model = page === node ? page : Editor.parseDiagramNode(page)
      const root = model.querySelector('root')
      const cells = Array.from(root.children, c => c.nodeName === 'mxCell' ? c : c.querySelector('mxCell'))
      const rows = cells.filter(c => c?.getAttribute('parent') === cells[0].getAttribute('id'))
      if (layers.some(n => !Number.isInteger(n) || n < 0 || n >= rows.length)) {
        throw Error('Layer out of range on page ' + (i+1))
      }
      rows.forEach((row,n) => row.setAttribute('visible', layers.includes(n) ? '1' : '0'))
      if (page !== node) page.replaceChildren(model)
    }
  }
  trace("parsed")
  graph.fixedGraphBounds = null
  // A hidden page normally uses the scroll tile size. Exports use the paper size.
  if (size === 'page' && jobId === window.cliJobId) {
    graph.getPageSize = function() {
      return new mxRectangle(0, 0, this.pageFormat.width * this.pageScale, this.pageFormat.height * this.pageScale)
    }
    // In a multi-page SVG, temporary graphs must crop to the same layout as the active graph.
    const create = ui.createPageGraph.bind(ui)
    ui.createPageGraph = (...args) => {
      const page = create(...args)
      page.getPageSize = graph.getPageSize
      page.view.getBackgroundPageBounds = graph.view.getBackgroundPageBounds
      return page
    }
  }
  if (jobId !== window.cliJobId) {
    // setFileData retains the previous paper size and link target when omitted.
    ui.editor.resetGraph()
    graph.defaultExportLinkTarget = null
  }
  ui.setFileData(mxUtils.getXml(node))
  ui.editor.undoManager?.clear()
  await window.transformDiagram(ui,job)
  if (job.allLayersBounds) graph.fixedGraphBounds = graph.getAllLayersBounds()
  trace("model")
  const diagram = () => ui.getFileData(true, null, null, null, true, false, null, null, null, !!job.uncompressed)
  if (format === 'xml') return encode(diagram())
  if (format === 'json') return encode(JSON.stringify(ui.createJsonForExport(true, !!job.embed, false, false), null, 2))
  if (graph.mathEnabled) await new Promise(resolve => Editor.loadMath(resolve))
  if (to > from) await new Promise(resolve => ui.prepareOtherPages(resolve))
  trace("fontsStart")
  await document.fonts.ready
  trace("fontsDone")
  const theme = job.theme === 'dark' ? 'dark' : 'light'
  // Failed conversions can leave a local proxy URL. The final SVG must be self-contained.
  function checkImages(root) {
    for (const image of root.querySelectorAll('image, img, use')) {
      const url = image.getAttribute('href') ?? image.getAttribute('xlink:href') ?? image.getAttribute('src')
      if (url && !/^\s*(?:data:|#)/i.test(url)) throw Error('Embed external images before exporting to PNG, JPEG or PDF')
    }
  }

  if (format === 'pdf') {
    const title = window.desktopMenus.getExportTitle(job.outputName)
    // Check the original page count before relying on the filtered document.
    const reusePage = /\.(drawio|dio|xml)$/i.test(name) && pages.length === 1 && !job.embed &&
      job.from == null && job.to == null && !job.allPages && !layers && !job.allLayersBounds &&
      !job.normalize && !job.layout && size === 'diagram'
    return ui.desktopPdf({title, reusePage, from:1, to:to-from+1, crop:job.crop, allLayersBounds:job.allLayersBounds, scale:job.scale ?? 1, border,
      width, height, transparent:job.transparent, theme, embed:job.embed, xml:job.embed ? diagram() : null,
      pdfBatch:job.pdfBatch, jobId, checkImages})
  }

  // Fit to the smaller requested dimension without changing the aspect ratio.
  const fit = (w,h) => Math.min(width ? width/w : Infinity, height ? height/h : Infinity)
  const scale = width || height ? 1 : job.scale ?? 1
  if (format === 'svg') {
    const target = {'new-win':'blank','same-win':'self'}[job.svgLinksTarget]
    // EditorUi uses the page background when omitted. Explicit false adds a white fallback.
    const svg = await new Promise((resolve, reject) => ui.exportSvg(scale, job.transparent || undefined, true,
      graph.shadowVisible, !!job.embed, job.embedSvgImages, border, false, false, target,
      job.theme || 'auto', size, job.embedSvgFonts !== false, resolve, job.embedSvgMetadata,
      false, false, to > from, null, job.optimizeSvg, false, null, reject))
    trace("svg")
    if (!width && !height && !(job.embed && job.uncompressed)) return svg
    const doc = mxUtils.parseXml(svg)
    const root = doc.documentElement
    if (root.nodeName !== 'svg') throw Error('Invalid SVG output')
    if (width || height) {
      const w = parseFloat(root.getAttribute('width'))
      const h = parseFloat(root.getAttribute('height'))
      const factor = fit(w,h)
      root.setAttribute('width', Math.max(1, Math.round(w*factor)) + 'px')
      root.setAttribute('height', Math.max(1, Math.round(h*factor)) + 'px')
    }
    if (job.embed && job.uncompressed) root.setAttribute('content', diagram())
    return mxUtils.getXml(doc)
  }
  if (!['png','jpg','jpeg'].includes(format)) throw Error('Unsupported format: ' + format)
  const png = format === 'png'
  // exportToCanvas can fit a width itself. Page strokes need the scale before the SVG exists.
  const canvasWidth = width && !height && size !== 'page' ? width * (1 - Number.EPSILON) : null
  let rasterScale = scale
  if (canvasWidth == null && (width || height)) {
    // Match exportToCanvas: tracing a transparent image can move connected edges and labels.
    if (graph.hasPendingOutlines()) await new Promise(resolve => graph.waitForOutlines(resolve, 10000))
    const svg = graph.getSvg(null, null, border, false, null, true, null, null,
      null, graph.shadowVisible, null, theme, size)
    if (graph.shadowVisible) graph.addSvgShadow(svg)
    // exportToCanvas rounds up. Avoid a spurious pixel when 255/122 * 122 exceeds 255.
    rasterScale = fit(parseInt(svg.getAttribute('width')), parseInt(svg.getAttribute('height'))) * (1 - Number.EPSILON)
  }
  const {canvas, root} = await new Promise((resolve, reject) => ui.editor.exportToCanvas(
    (canvas, root) => resolve({canvas, root}), canvasWidth, {}, null, reject, false, true,
    rasterScale, png && !!job.transparent, graph.shadowVisible,
    null, graph, border, false, false, theme, size))
  try {
    checkImages(root)
    if ((width && canvas.width > width) || (height && canvas.height > height) ||
        ((width || height) && canvas.width !== width && canvas.height !== height)) {
      throw Error('Requested image dimensions exceed the canvas limit')
    }
    const url = png ? ui.createImageDataUri(canvas, job.embed ? diagram() : null, 'png')
      : canvas.toDataURL('image/jpeg', (job.quality ?? 90) / 100)
    const prefix = png ? 'data:image/png;base64,' : 'data:image/jpeg;base64,'
    if (!url.startsWith(prefix) || url.length === prefix.length) throw Error('Invalid image output')
    // Both CLI hosts decode and validate this Base64 payload before writing.
    return url.slice(prefix.length)
  } finally {
    canvas.width = 0
  }
}
