// External fonts and MathJax can install document-wide rules and definitions.
window.canReuseCli = ui => {
  const isolated = state => state?.mathEnabled || state?.extFonts?.length
  return !isolated(ui.editor.graph) && !ui.pages?.some(page => isolated(page.viewState))
}

const decodeCliBytes = base64 => Uint8Array.fromBase64?.(base64) ?? Uint8Array.from(atob(base64), c => c.charCodeAt(0))
window.decodeCliText = data => new TextDecoder('utf-8',{fatal:true}).decode(decodeCliBytes(data))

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

  async function readDiagram() {
    if (/\.png$/i.test(name)) return ui.extractGraphModelFromPng('data:image/png;base64,' + data)
    if (/\.pdf$/i.test(name)) return window.diagramImport.pdf('data:application/pdf;base64,' + data)
    if (window.diagramImport.foreign(name)) {
      return window.diagramImport.convert(ui,new File([decodeCliBytes(data)],name),name,job.mermaidImage)
    }
    const text = job.decodedXml ?? window.decodeCliText(data)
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
  const from = job.from ?? 1
  const all = job.allPages || (format === 'xml' && job.from == null)
  const layers = job.layers ? job.layers.split(',').map(Number) : null
  let pageCount, to
  const excludedPages = []
  function setRange(count) {
    pageCount = count
    to = job.to ?? (all ? count : from)
    if (from < 1 || from > to || to > count) throw Error('Page out of range: ' + from + '..' + to)
    if (to > from && ['png','jpg','jpeg'].includes(format)) throw Error('Select one page for raster output')
  }
  if (format === 'html') {
    const node = window.diagramImport.model(source,name)
    setRange(node.nodeName === 'mxfile' ? node.getElementsByTagName('diagram').length : 1)
    // WebKit can leave an incomplete mxfile in the DOM after XML repair fails.
    if (Editor.extractParserError(node) != null) throw Error(mxResources.get('errorLoadingFile') + ' ' + name)
    const {buildHtmlExport} = await import('./html-export.js')
    const title = name.replace(/\.[^.]+$/, '')
    // The viewer selects a page within the original document, including cross-page links.
    const options = {...job,pageIndex:job.from == null ? null : from - 1}
    const xml = /^\s*(?:<\?xml[^>]*>\s*)?<(mxGraphModel|mxfile)\b/.test(source) ? source : mxUtils.getXml(node)
    return encode(Array.from(buildHtmlExport(xml,title,options)).join(''))
  }
  // Filter before setFileData assigns page IDs. Re-encoding other pages drops unknown XML attributes.
  function select(node) {
    if (!node) throw Error(mxResources.get('errorLoadingFile') + ' ' + name)
    const pages = node.nodeName === 'mxfile' ? node.getElementsByTagName('diagram') : [node]
    setRange(pages.length)
    if (from === 1 && to === pageCount && !layers) return
    for (const [i,page] of Array.from(pages).entries()) {
      if (i < from - 1 || i >= to) {
        // Preserve exact PDF link targets so trimming cannot redirect a link to a different page.
        if (format === 'pdf') {
          const id = page.getAttribute('id')
          if (id != null) excludedPages.push({getId:()=>id})
        }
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
  }
  graph.fixedGraphBounds = null
  // A hidden page normally uses the scroll tile size. Exports use the paper size.
  if (size === 'page' && jobId === window.cliJobId) {
    window.installExportPaper(graph)
    // In a multi-page SVG, temporary graphs must crop to the same layout as the active graph.
    const create = ui.createPageGraph.bind(ui)
    ui.createPageGraph = (...args) => {
      const page = create(...args)
      window.installExportPaper(page)
      return page
    }
  }
  if (jobId !== window.cliJobId) {
    // setFileData retains the previous paper size and link target when omitted.
    ui.editor.resetGraph()
    graph.defaultExportLinkTarget = null
  }
  // Intercept only the outer model during this synchronous load, never later page decodes.
  const own = Object.hasOwn(ui.editor,'extractGraphModel')
  const extract = ui.editor.extractGraphModel
  ui.editor.extractGraphModel = function(node,allowMxFile,...rest) {
    const model = extract.call(this,node,allowMxFile,...rest)
    if (allowMxFile && pageCount == null) {
      select(model)
      trace("parsed")
    }
    return model
  }
  try { ui.setFileData(source) }
  finally {
    if (own) ui.editor.extractGraphModel = extract
    else delete ui.editor.extractGraphModel
  }
  if (pageCount == null) throw Error(mxResources.get('errorLoadingFile') + ' ' + name)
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

  if (format === 'pdf') {
    const title = window.getExportTitle(job.outputName)
    // The preview requires the complete input. Keep explicit single-page selections on the original path.
    const reusePage = /\.(drawio|dio|xml)$/i.test(name) && (job.allPages ? pageCount > 1 : pageCount === 1) && !job.embed &&
      job.from == null && job.to == null && !layers && !job.allLayersBounds &&
      !job.normalize && !job.layout && size === 'diagram'
    return ui.desktopPdf({title, reusePage, excludedPages, from:1, to:to-from+1, crop:job.crop, allLayersBounds:job.allLayersBounds, scale:job.scale ?? 1, border,
      width, height, transparent:job.transparent, theme, embed:job.embed, xml:job.embed ? diagram() : null,
      pdfBatch:job.pdfBatch, jobId})
  }

  // Fit to the smaller requested dimension without changing the aspect ratio.
  const fit = (w,h) => Math.min(width ? width/w : Infinity, height ? height/h : Infinity)
  const scale = width || height ? 1 : job.scale ?? 1
  if (format === 'svg') {
    const target = {'new-win':'blank','same-win':'self'}[job.svgLinksTarget]
    // EditorUi uses the page background when omitted. Explicit false adds a white fallback.
    // Keep per-export options across outline retries without changing the shared editor.
    const exporter = Object.create(ui)
    if (job.embed && job.uncompressed) exporter.getFileData = diagram
    if (width || height) {
      // The combined SVG is complete when exportSvg hands it to the font pass.
      exporter.embedFonts = (root,...args) => {
        const w = parseFloat(root.getAttribute('width'))
        const h = parseFloat(root.getAttribute('height'))
        const factor = fit(w,h)
        root.setAttribute('width', Math.max(1, Math.round(w*factor)) + 'px')
        root.setAttribute('height', Math.max(1, Math.round(h*factor)) + 'px')
        return ui.embedFonts(root,...args)
      }
    }
    // A synchronous alternate-content callback can finish twice. Stop upstream work after delivery.
    let delivered = false
    const svg = await new Promise((resolve, reject) => exporter.exportSvg(scale, job.transparent || undefined, true,
      graph.shadowVisible, !!job.embed, job.embedSvgImages, border, false, false, target,
      job.theme || 'auto', size, job.embedSvgFonts !== false, data => { delivered = true; resolve(data) }, job.embedSvgMetadata,
      false, false, to > from, null, job.optimizeSvg, false, reject, () => delivered))
    trace("svg")
    return svg
  }
  if (!['png','jpg','jpeg'].includes(format)) throw Error('Unsupported format: ' + format)
  const png = format === 'png'
  // exportToCanvas can fit a width itself. Avoid rounding 255/122 * 122 up to 256.
  const canvasWidth = width && !height && size !== 'page' ? width * (1 - Number.EPSILON) : null
  let editor = ui.editor, drawing = graph
  if (canvasWidth == null && (width || height)) {
    // Fit the actual SVG after outlines, cropping and shadows, before the upstream canvas limit.
    const fitted = (w,h) => fit(w,h) * (1 - Number.EPSILON)
    editor = Object.create(ui.editor)
    editor.getMaxCanvasScale = (w,h) => ui.editor.getMaxCanvasScale(w,h,fitted(w,h))
    if (size === 'page') {
      // Page strokes need the same scale before drawing. The root already includes the border.
      drawing = Object.create(graph)
      drawing.waitForOutlines = graph.waitForOutlines.bind(graph)
      drawing.getSvg = graph.getSvg.bind(graph)
      const image = graph.createSvgImageExport()
      const draw = image.drawState
      image.drawState = (state,canvas) => {
        const [w,h] = EditorUi.getSvgPixelSize(canvas.root.parentNode)
        const extra = graph.shadowVisible ? graph.addSvgShadow(null,null,true) : 0
        image.rasterScale = fitted(w + extra,h + extra)
        return draw.call(image,state,canvas)
      }
      drawing.createSvgImageExport = () => image
    }
  }
  const {canvas, root} = await new Promise((resolve, reject) => editor.exportToCanvas(
    (canvas, root) => resolve({canvas, root}), canvasWidth, {}, null, reject, false, true,
    scale, png && !!job.transparent, graph.shadowVisible,
    null, drawing, border, false, false, theme, size))
  try {
    window.checkExportImages(root)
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
