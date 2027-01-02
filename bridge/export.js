// Failed conversions can leave a local proxy URL. The final SVG must be self-contained.
window.checkExportImages = root => {
  for (const image of root.querySelectorAll('image, img, use')) {
    const url = image.getAttribute('href') ?? image.getAttribute('xlink:href') ?? image.getAttribute('src')
    if (url && !/^\s*(?:data:|#)/i.test(url)) throw Error('Embed external images before exporting')
  }
}

// Page numbers are one-based and inclusive in both export entry points.
window.checkExportRange = (from,to,count) => {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to || to > count) {
    throw Error(window.desktopCli ? 'Page out of range: ' + from + '..' + to : mxResources.get('pages') + ': 1–' + count)
  }
}

// A requested bounding box overrides the scale without stretching the drawing.
window.exportScale = ({width,height,scale = 1},w,h) => {
  const factor = width || height ? Math.min(width ? width/w : Infinity, height ? height/h : Infinity) : scale
  if (![w,h,factor].every(n => Number.isFinite(n) && n > 0)) {
    throw Error(mxResources.get('drawingTooLarge'))
  }
  return factor
}

window.installExports = (ui,invoke) => {
  const fail = error => ui.handleError({message: error?.message || String(error)})

  // WKWebView falls back to PNG when asked for WebP.
  if (!Editor.webpSupported) {
    const saveCanvas = ui.saveCanvas.bind(ui)
    ui.saveCanvas = (canvas, xml, format, ignorePageName, dpi) => {
      if (format !== 'webp') return saveCanvas(canvas, xml, format, ignorePageName, dpi)
      const filename = ui.getBaseFilename(ignorePageName) + '.webp'
      const {width, height} = canvas
      if (width > 16383 || height > 16383) throw Error(mxResources.get('drawingTooLarge'))
      const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data
      invoke('encode_webp', pixels.buffer, {headers:{width:String(width), height:String(height)}})
        .then(data => ui.saveData(filename, 'webp', data, 'image/webp', true)).catch(fail)
    }
    Editor.webpSupported = true
  }

  async function encodePdf(sheets, xml, title, batch, jobId) {
    if (!window.PDFLib) {
      await new Promise((resolve, reject) => mxscript('pdf-lib.min.js', resolve, null, null, true,
        () => reject(new Error('pdf-lib.min.js'))))
    }
    const pdf = await PDFLib.PDFDocument.create()
    if (title != null) pdf.setTitle(title)
    if (xml) pdf.setSubject(encodeURIComponent(xml).replaceAll('(', '%28').replaceAll(')', '%29'))
    const targets = new Map()
    async function append(source, index, {labels, width, height, factor, notes, pageId, tile}) {
      // Isolate shared font maps and keep superseded streams out of the saved PDF.
      if (source.getPageCount() > 1) {
        const sheet = await PDFLib.PDFDocument.create()
        const [copy] = await sheet.copyPages(source, [index])
        sheet.addPage(copy)
        source = sheet
      }
      restoreSearchText(source, labels)
      const [page] = await pdf.copyPages(source, [0])
      // Normalize native PDF points to draw.io's 100 drawing units per inch.
      page.scale(width * factor * 0.72 / page.getWidth(), height * factor * 0.72 / page.getHeight())
      pdf.addPage(page)
      if (tile) {
        // Some PDF readers show marks outside a cropped WebKit sheet without a clipping path.
        const stream = s => pdf.context.register(pdf.context.flateStream(s))
        page.node.wrapContentStreams(stream('q 0 0 ' + page.getWidth() + ' ' + page.getHeight() + ' re W n\n'), stream('Q\n'))
      }
      if (!targets.has(pageId)) targets.set(pageId, page.ref)
      for (const note of notes) {
        const x = note.x * page.getWidth()
        const y = (1 - note.y) * page.getHeight()
        const annot = pdf.context.obj({
          Type:'Annot', Subtype:'Text', P:page.ref, Rect:[x, y, x + 12, y + 12],
          Contents:PDFLib.PDFHexString.fromText(note.text)
        })
        page.node.addAnnot(pdf.context.register(annot))
      }
    }
    // One WebView2 print request has one paper size and one background.
    const encoder = batch && new TextEncoder()
    const cliSheets = jobId != null && batch?.cliSheets
    const sheetLimit = cliSheets || batch?.sheets
    for (let i = 0; i < sheets.length;) {
      const {svg, width, height, capture, transparent, tileSvg, box} = sheets[i]
      const args = {svg, ...capture, transparent}
      if (jobId != null) args.jobId = jobId
      if (sheets[i].tile) args.tile = sheets[i].tile
      let count = 1
      // A one-pixel edge can round down to zero when WebView2 scales oversized paper.
      if (sheets[i].page) {
        // WebView2 prints the complete document. WebKit captures the top sheet each time.
        if (batch?.cliSheets) count = sheets.length
      } else if (batch && i + 1 < sheets.length && width > 1 && height > 1 && svg.length < batch.bytes) {
        const bytes = encoder.encode(svg).length
        let remaining = batch.bytes - bytes
        while (count < sheetLimit && i + count < sheets.length) {
          const next = sheets[i + count]
          if (next.width !== width || next.height !== height || next.transparent !== transparent ||
              (!tileSvg && next.svg.length > remaining)) break
          // Each Windows CLI group shares one drawing, but the limit covers all expanded sheets.
          if (tileSvg && cliSheets) {
            if (next.tileSvg !== tileSvg) break
            remaining -= bytes - box.length + next.box.length
            if (remaining < 0) break
            args.viewBoxes ??= []
            args.viewBoxes.push(next.box)
          } else {
            if (next.tileSvg && cliSheets) break
            const following = next.svg
            remaining -= encoder.encode(following).length
            if (remaining < 0) break
            args.following ??= []
            args.following.push(following)
          }
          count++
        }
      }
      const raw = await invoke('capture_pdf', args)
      if (count === 1) sheets[i].page?.remove()
      if (count > 1 && batch?.series) {
        // WebKit returns independent PDFs so a font map never belongs to two sheets.
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw
        if (!(bytes instanceof Uint8Array) || bytes.length > batch.bytes) throw Error('Invalid PDF sheet data')
        // The combined result exceeded the reply budget. Keep the original per-sheet allowance.
        if (!bytes.length) {
          batch = null
          continue
        }
        const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
        let offset = 0
        for (let index = 0; index < count; index++) {
          if (offset+4 > bytes.length) throw Error('Missing PDF sheet')
          const size = view.getUint32(offset,true)
          offset += 4
          if (!size || offset+size > bytes.length) throw Error('Invalid PDF sheet length')
          const document = await PDFLib.PDFDocument.load(bytes.subarray(offset,offset+size))
          const [page] = document.getPages()
          if (document.getPageCount() !== 1 || !Number.isFinite(width + height) ||
              page.getWidth() !== capture.width || page.getHeight() !== capture.height) throw Error('Invalid PDF sheet')
          await append(document,0,sheets[i++])
          offset += size
        }
        if (offset !== bytes.length) throw Error('Unexpected PDF sheet count')
        continue
      }
      const source = await PDFLib.PDFDocument.load(raw)
      const pages = source.getPages()
      const paper = pages[0]?.getSize()
      const uniform = paper?.width > 0 && paper.height > 0 && Number.isFinite(paper.width + paper.height) &&
        pages.every(page => page.getWidth() === paper.width && page.getHeight() === paper.height)
      if (pages.length !== count || !uniform) {
        if (count === 1 || sheets[i].page) throw Error(pages.length === 1 ? 'Invalid PDF page dimensions' : 'Unexpected PDF sheet count')
        // Retry from the first uncommitted sheet, before applying any links or labels.
        batch = null
        continue
      }
      for (let index = 0; index < count; index++) await append(source, index, sheets[i++])
    }
    // Native sheets are independent. Resolve in-range links after all page refs exist.
    pdf.getPages().forEach((page, i) => {
      for (const {target, left, top, right, bottom} of sheets[i].links) {
        if (!targets.has(target)) continue
        const {width, height} = page.getSize()
        page.node.addAnnot(pdf.context.register(pdf.context.obj({
          Type:'Annot', Subtype:'Link', Border:[0,0,0], Dest:[targets.get(target), 'Fit'],
          Rect:[left * width, (1 - bottom) * height, right * width, (1 - top) * height]
        })))
      }
    })
    if (pdf.getPageCount() > 1) sharePdfFonts(pdf)
    // Draw.io reads the encoded subject from a PDF 1.7 object stream.
    // Hidden CLI windows throttle the timers between PDF writer batches.
    return pdf.save({useObjectStreams: true, objectsPerTick: jobId == null ? undefined : Infinity})
  }

  function pdfLabels(root) {
    return Array.from(root.querySelectorAll('foreignObject, text'))
      .filter(node => !node.parentElement?.closest('foreignObject') &&
        !(node.localName === 'text' && node.parentElement?.querySelector('foreignObject')))
      .map(node => node.textContent)
  }

  // mxPrintPreview normally appends to a print window and focuses it. Give it only the hidden CLI container.
  function drawPreview(preview, sheet, target) {
    const {graph, background, count} = sheet
    const saved = [
      [graph, 'foldingEnabled', 'container', 'enabled'],
      [graph.view, 'decoratorPane', 'lastNode', 'lastHtmlNode', 'lastForegroundNode', 'lastForegroundHtmlNode',
        'canvas', 'drawPane', 'backgroundPane', 'overlayPane', 'translate', 'eventsEnabled',
        'validateCellState', 'graphBounds', 'states', 'scale'],
      [graph.cellRenderer, 'redraw', 'doRedrawShape', 'initializeOverlay'],
      [graph.selectionCellsHandler, 'updateHandler']
    ].flatMap(([target,...keys]) => keys.map(key => [target, key, Object.getOwnPropertyDescriptor(target,key)]))
    try {
      graph.foldingEnabled = false
      preview.backgroundColor = graph.getPrintBackground(background)
      preview.clipping = count > 1
      if (preview.wnd) preview.appendGraph(graph, 1, 0, 0)
      else preview.open(null, target)
    } finally {
      // A failed mxTemporaryCellStates constructor can skip the upstream restore.
      for (const [target,key,property] of saved) {
        if (property) Object.defineProperty(target,key,property)
        else delete target[key]
      }
    }
  }

  async function previewPdf(drawings, {title, jobId, pdfBatch}) {
    const {graph, width, height} = drawings[0]
    const count = drawings.reduce((n, drawing) => n + drawing.count, 0)
    if (count > (pdfBatch?.cliSheets ?? 12) || width * height * count > 16777216 ||
        !drawings.every(d => d.width === width && d.height === height)) return
    const root = document.createElement('div')
    root.id = 'desktop-pdf'
    const target = {document:{createElement:tag=>document.createElement(tag)}, focus(){}}
    const css = document.createElement('style')
    css.textContent = `
      @page { size:${width}px ${height}px; margin:0 }
      html, body { display:block!important;position:static!important;overflow:visible!important;height:auto!important;
        margin:0!important;padding:0!important;background:white!important;width:${width}px!important;-webkit-print-color-adjust:exact;print-color-adjust:exact }
      body > :not(#desktop-pdf) { display:none!important }
      #desktop-pdf { display:block!important;position:relative!important }
      #desktop-pdf > div > div { overflow:hidden;break-inside:avoid;position:relative }
      #desktop-pdf > div + div, #desktop-pdf > div > div + div { break-before:page }`
    document.body.append(root)
    try {
      const preview = new mxPrintPreview(graph, 1, new mxRectangle(0, 0, width, height))
      preview.autoOrigin = false
      // Include hairlines on either side of a page seam. The SVG viewport still clips each sheet.
      const clip = preview.getClipBounds.bind(preview)
      preview.getClipBounds = (...args) => {
        const bounds = clip(...args)
        bounds.grow(2)
        return bounds
      }
      const sheets = []
      for (const drawing of drawings) {
        const group = document.createElement('div')
        root.append(group)
        target.document.body = group
        drawPreview(preview, drawing, target)
        if (group.children.length !== drawing.count) return
        for (let i = 0; i < drawing.count; i++) {
          const page = group.children[i]
          const svg = page.querySelector(':scope > svg')
          if (!svg || page.querySelector('a, filter')) return
          svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
          svg.style.width = svg.style.height = '100%'
          if (drawing.graph.mathEnabled) {
            DrawioMathJax.typesetClear([page])
            DrawioMathJax.typeset([page])
            Editor.addMathTextLayer(page)
            if (page.querySelector('[data-mjx-error]')) return
          }
          sheets.push({...drawing, page, labels:pdfLabels(page)})
        }
      }
      document.head.append(css)
      window.checkExportImages(root)
      for (const [i,sheet] of sheets.entries()) {
        const box = sheet.page.getBoundingClientRect()
        if (box.x || box.y !== i * height || box.width !== width || box.height !== height) return
        if (count === 1) continue
        for (const image of sheet.page.querySelectorAll('image')) {
          // Repeated vector images need SVG-scoped symbols. A seam can also duplicate one image.
          const href = image.getAttribute('href') ?? image.getAttribute('xlink:href')
          if (/^\s*data:image\/svg/i.test(href)) return
          const b = image.getBoundingClientRect()
          if (b.left < box.left || b.top < box.top || b.right > box.right || b.bottom > box.bottom) return
        }
      }
      // Match draw.io's shared image definitions within each diagram, never across tabs.
      if (count > 1) {
        for (const group of root.children) {
          if (group.querySelector('image, img, use')) await new Promise(resolve => ui.editor.convertImages(group, resolve))
        }
        window.checkExportImages(root)
      }
      const images = new Set(Array.from(root.querySelectorAll('img, image'), node =>
        node.getAttribute('href') ?? node.getAttribute('xlink:href') ?? node.getAttribute('src')))
      await Promise.all(Array.from(images, url => {
        const image = new Image()
        image.src = url
        return image.decode()
      }))
      await document.fonts.ready
      return await encodePdf(sheets, null, title, pdfBatch, jobId)
    } finally {
      css.remove()
      root.remove()
      if (drawings.some(d=>d.graph.mathEnabled)) DrawioMathJax.typesetClear([root])
    }
  }

  async function render(graph, tab, options, keepOnePage, allowPreview, pages) {
    const {crop, scale = 1, border = 0, transparent = false, theme = 'light'} = options
    if (graph.hasPendingOutlines()) await new Promise(resolve => graph.waitForOutlines(resolve, 10000))
    await document.fonts.ready
    const fit = !!options.across
    const tight = crop || fit
    // Match upstream export.js on the temporary graph, even with page view off.
    // Its default view rounds stroke overhang outwards and always includes (0, 0).
    const pageWidth = graph.pageFormat.width * graph.pageScale
    const pageHeight = graph.pageFormat.height * graph.pageScale
    let cols = fit ? options.across : 1
    let rows = fit ? options.down : 1
    let layout
    if (!tight) {
      window.installExportPaper(graph)
      layout = graph.getPageLayout()
      cols = Math.max(1, layout.width)
      rows = Math.max(1, layout.height)
    }
    const background = transparent ? null : graph.background && graph.background !== 'none'
      ? graph.background : theme === 'dark' ? '#121212' : '#ffffff'
    const grid = options.extras?.grid
    // The SVG path spans a background gradient across the drawing. Printing would restart it on each sheet.
    if (allowPreview && options.jobId != null && !tight && layout.x === 0 && layout.y === 0 &&
        !graph.backgroundImage && !graph.backgroundGradient && !graph.extFonts?.length &&
        !options.width && !options.height && scale === 1 && !border &&
        !transparent && theme === 'light' && !options.grid && !options.notes && !options.extras &&
        !options.skipEmptyPages && !options.selection && !options.shadows && !graph.shadowVisible &&
        [pageWidth,pageHeight].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) {
      let linked = false
      graph.view.states.visit((_,state) => { if (graph.getLinkForCell(state.cell)) linked = true })
      if (!linked) {
        const capture = {width:pageWidth, height:pageHeight}
        return [{graph, background, count:cols * rows, svg:'', ...capture, capture, factor:1, transparent:false,
          pageId:tab.getId(), notes:[], links:[]}]
      }
    }
    // Omit SVG fallback text that the PDF renderer never paints.
    const root = graph.getSvg(background, 1, tight ? border : 0, false, null, true,
      null, null, null, options.shadows ?? graph.shadowVisible, null, theme, tight ? 'diagram' : 'page', null, false, false, options.grid && !grid, true)
    if (options.shadows && Editor.enableShadowOption) graph.addSvgShadow(root, null, null, tight && !border)
    ui.editor.addFontCss(root)
    if (graph.mathEnabled) {
      ui.editor.addMathCss(root)
      // The upstream PDF text layer measures the rendered MathJax nodes in the DOM.
      document.body.appendChild(root)
      try {
        Editor.addMathTextLayer(root)
      } finally {
        root.remove()
      }
    }
    await new Promise(resolve => ui.editor.convertImages(root, resolve))
    window.checkExportImages(root)
    const [drawingWidth,drawingHeight] = EditorUi.getSvgPixelSize(root)
    const width = crop ? drawingWidth : pageWidth
    const height = crop ? drawingHeight : pageHeight
    const units = fit ? Math.max(drawingWidth / (width * cols), drawingHeight / (height * rows)) : 1
    const tileWidth = width * units
    const tileHeight = height * units
    const factor = window.exportScale(options,width,height)
    if (cols < 1 || rows < 1 || cols * rows > 500) throw new Error(mxResources.get('drawingTooLarge'))
    const notes = [], links = []
    graph.view.states.visit((id, state) => {
      const href = graph.getLinkForCell(state.cell)
      const text = options.notes && graph.convertValueToNote(state.cell)
      // Resolve against the export snapshot, even if the editor has switched documents.
      const target = Graph.isPageLink(href) && ui.getPageByLink(href,pages)
      if (!text && !target) return
      const x = state.x / graph.view.scale - graph.view.translate.x + root.diagramOrigin.x
      const y = state.y / graph.view.scale - graph.view.translate.y + root.diagramOrigin.y
      const bottom = y + state.height / graph.view.scale
      if (text) notes.push({text, x, y:bottom})
      if (target) links.push({target:target.getId(),
        left:x, top:y, right:x + state.width / graph.view.scale, bottom})
    })
    const labels = pdfLabels(root)
    const sheets = []
    const preview = options.skipEmptyPages || grid ? new mxPrintPreview(graph, 1) : null
    const content = options.skipEmptyPages ? preview.getContentBounds() : null
    if (grid) {
      // createSvgGrid builds one node per line. Bound the work before expanding a fitted sheet.
      if (!(Math.max(tileWidth, tileHeight) / graph.gridSize <= 32768)) throw Error(mxResources.get('drawingTooLarge'))
      preview.gridSize = graph.gridSize
      preview.gridSteps = grid.steps
      preview.gridColor = grid.color
    }
    let firstBlank, tileSvg
    // Preserve the full label area before the viewBox shrinks to a single sheet.
    if (cols > 1 || rows > 1) {
      for (const label of root.querySelectorAll('foreignObject')) {
        if (label.getAttribute('width') === '100%') label.setAttribute('width', drawingWidth)
        if (label.getAttribute('height') === '100%') label.setAttribute('height', drawingHeight)
      }
    }
    // Capture consecutive rectangles of one bounded WebKit view for a single CLI drawing.
    const tiled = window.desktopCli && options.jobId != null && !options.pdfBatch && window.mxClient?.IS_MAC &&
      !options.embed && options.to === 1 && !tight && !preview && !options.grid && cols * rows > 1 &&
      cols * rows <= 12 && Number.isInteger(width) && Number.isInteger(height) &&
      width * cols <= 16384 && height * rows <= 16384 && width * cols * height * rows <= 16777216
    // Native capture needs integer pixels. Fill that viewport before scaling back to the exact paper size.
    const capture = options.printSvg ? {width, height} : {width:Math.ceil(width), height:Math.ceil(height)}
    root.setAttribute('width', tiled ? width * cols : capture.width)
    root.setAttribute('height', tiled ? height * rows : capture.height)
    if (capture.width !== width || capture.height !== height) root.setAttribute('preserveAspectRatio', 'none')
    if (tiled) root.setAttribute('viewBox', [0, 0, width * cols, height * rows].join(' '))
    // WebView2 rasterizes each SVG separately. Keep uncertain or referenced groups on every sheet.
    const parts = []
    if (window.desktopCli && options.jobId != null && options.pdfBatch?.cliSheets && options.to === 1 &&
        !options.embed && !tight && !preview && !options.grid && !graph.shadowVisible && !options.shadows &&
        cols * rows > 1 && cols * rows <= 12 && !root.querySelector('filter, mask, clipPath')) {
      const {scale, translate} = graph.view
      const groups = root.querySelectorAll('g[data-cell-id]')
      for (const node of groups) {
        const cell = graph.model.getCell(node.getAttribute('data-cell-id'))
        if (!cell?.parent || cell.parent.parent !== graph.model.getRoot() || graph.model.getChildCount(cell)) continue
        const state = graph.view.getState(cell)
        if (!state?.shape?.boundingBox || state.text && !state.text.boundingBox ||
            Number(state.style.rotation) || Number(state.style.shadow) || graph.getLinkForCell(cell) ||
            node.closest('a, g[id], [transform], [mask], [filter], [clip-path]') ||
            node.querySelector('a, [id], [mask], [filter], [clip-path], [transform*="rotate"], [style*="shadow"], [style*="filter:"], [style*="transform:"]')) continue
        const b = graph.view.getBoundingBox(state)
        if (!b || ![b.x,b.y,b.width,b.height].every(Number.isFinite) || b.width < 0 || b.height < 0) continue
        const pad = Math.max(16, 5 * (state.style.strokeWidth || 1), 2 * (state.style.fontSize || 0))
        const left = b.x / scale - translate.x + root.diagramOrigin.x
        const top = b.y / scale - translate.y + root.diagramOrigin.y
        parts.push({node,left:left-pad,top:top-pad,right:left+b.width/scale+pad,bottom:top+b.height/scale+pad})
      }
      // Keep one shared SVG if most groups cannot be safely excluded.
      if (parts.length * 2 < groups.length) parts.length = 0
    }
    function sheetXml(x,y) {
      const removed = []
      try {
        for (const {node,left,top,right,bottom} of parts) {
          if (right < x*width || left > (x+1)*width || bottom < y*height || top > (y+1)*height) {
            removed.push([node,node.parentNode,node.nextSibling])
            node.remove()
          }
        }
        return mxUtils.getXml(root)
      } finally {
        for (const [node,parent,next] of removed.reverse()) parent.insertBefore(node,next)
      }
    }
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        let lines
        if (preview) {
          const clip = new mxRectangle(x * tileWidth - root.diagramOrigin.x,
            y * tileHeight - root.diagramOrigin.y, tileWidth, tileHeight)
          if (options.skipEmptyPages && preview.isPageEmpty(clip, content)) {
            if (!keepOnePage || x || y) continue
            firstBlank = true
          }
          if (grid) {
            // Upstream draws relative to this sheet. The shared SVG uses the whole diagram's viewBox.
            lines = preview.createSvgGrid(root, clip)
            lines.setAttribute('transform', 'translate(' + x * tileWidth + ' ' + y * tileHeight + ')')
            root.insertBefore(lines, root.querySelector(':scope > g'))
          }
        }
        const box = [x * tileWidth, y * tileHeight, tileWidth, tileHeight].join(' ')
        let svg
        if (tiled) {
          svg = x || y ? '' : mxUtils.getXml(root)
        } else if (!tileSvg) {
          root.setAttribute('viewBox', box)
          svg = parts.length ? sheetXml(x,y) : mxUtils.getXml(root)
          // Only the outer viewBox changes between sheets without a per-sheet grid.
          if (!parts.length && !grid && cols * rows > 1) {
            const attr = ' viewBox="' + box + '"'
            const at = svg.indexOf(attr)
            if (at > 0 && at < svg.indexOf('>')) {
              const head = svg.slice(0, at), tail = svg.slice(at + attr.length)
              tileSvg = value => head + ' viewBox="' + value + '"' + tail
            }
          }
        }
        const pageNotes = notes.map(n => ({text:n.text, x:n.x / tileWidth - x, y:n.y / tileHeight - y}))
          .filter(n => n.x >= 0 && n.x < 1 && n.y > 0 && n.y <= 1)
        const pageLinks = links.map(link => ({
          target:link.target, left:Math.max(0, link.left / tileWidth - x), top:Math.max(0, link.top / tileHeight - y),
          right:Math.min(1, link.right / tileWidth - x), bottom:Math.min(1, link.bottom / tileHeight - y)
        })).filter(link => link.left < link.right && link.top < link.bottom)
        sheets.push({title:tab.getName(), pageId:tab.getId(), labels, tileSvg, box,
          get svg() { return this.tileSvg ? this.tileSvg(this.box) : svg },
          tile:tiled ? [sheets.length, cols, rows] : undefined,
          width, height, capture, factor, transparent, notes:pageNotes, links:pageLinks})
        lines?.remove()
      }
    }
    // mxPrintPreview keeps one sheet only if the entire print job would be empty.
    if (firstBlank && sheets.length > 1) sheets.shift()
    return sheets
  }

  // Persist only rendering settings. Never restore page ranges or input XML from metadata.
  function settings(node) {
    const number = (key, fallback, min, max) => {
      const value = Number(node?.getAttribute(key))
      return Number.isInteger(value) && value >= min && value <= max ? value : fallback
    }
    const across = number('pdfAcross', 0, 1, 20)
    return {
      crop:!across && node?.getAttribute('pdfCrop') === 'true',
      scale:number('pdfPercent', 100, 1, 1600) / 100,
      border:number('pdfBorder', 0, 0, 1000),
      transparent:node?.getAttribute('pdfTransparent') === 'true',
      grid:node?.getAttribute('pdfGrid') === 'true',
      notes:ui.getPdfFileProperties(node).notes,
      theme:node?.getAttribute('pdfTheme') === 'dark' ? 'dark' : 'light',
      across, down:across ? number('pdfDown', 1, 1, 20) : 0
    }
  }

  // Freeze XML before asynchronous rendering so editing during autosave can't mix revisions.
  async function prepare(options, allowPreview = false) {
    // The CLI owns this graph until the job finishes. Avoid serializing and rebuilding it.
    if (window.desktopCli && options.reusePage && !options.embed && !options.xml && !options.selection) {
      const graph = ui.editor.graph
      const tab = ui.currentPage
      if (tab && ui.pages?.length === 1 && ui.pages[0] === tab && tab.root === graph.model.root &&
          !graph.backgroundImage && !graph.extFonts?.length && (!graph.mathEnabled || window.DrawioMathJax?.typeset)) {
        const view = graph.view
        const pageSize = Object.getOwnPropertyDescriptor(graph, 'getPageSize')
        const bounds = Object.getOwnPropertyDescriptor(view, 'getBackgroundPageBounds')
        try {
          return {sheets:await render(graph, tab, options, true, allowPreview, [tab])}
        } finally {
          // render overrides these methods with paper dimensions specific to this job.
          if (pageSize) Object.defineProperty(graph, 'getPageSize', pageSize)
          else delete graph.getPageSize
          if (bounds) Object.defineProperty(view, 'getBackgroundPageBounds', bounds)
          else delete view.getBackgroundPageBounds
        }
      }
    }
    // Only editable PDFs need createFileData's metadata. Keep caller-supplied snapshots intact.
    const selection = !!options.selection
    let xml = options.xml || (options.embed ? ui.getFileData(true,false,false,null,!selection,selection) : null)
    // The uncompressed writer moves empty inactive pages instead of cloning them.
    const blank = !xml && !selection && ui.pages?.some(p => p !== ui.currentPage &&
      p.node.firstElementChild?.nodeName !== 'mxGraphModel' && !mxUtils.getNodeValue(p.node))
    const node = xml ? mxUtils.parseXml(xml).documentElement : ui.getXmlFileData(!selection,selection,!blank)
    if (options.restore) options = {...options, ...settings(node)}
    // DiagramPage assigns new IDs when absent. The renderer uses the original ID or the no-page key.
    const pageIds = options.extras && Array.from(node.getElementsByTagName('diagram'), page => page.getAttribute('id'))
    const tabs = ui.getPagesForNode(node)
    const linkPages = options.excludedPages?.length ? tabs.concat(options.excludedPages) : tabs
    const {from = 1, to = tabs.length} = options
    window.checkExportRange(from,to,tabs.length)
    if (from !== 1 || to !== tabs.length) {
      tabs.forEach((tab, index) => {
        if (index < from - 1 || index >= to) tab.node.remove()
      })
      node.removeAttribute('pages')
    }
    if (options.embed) {
      const attributes = {
        pdfCrop:options.crop, pdfPercent:Math.round((options.scale ?? 1) * 100),
        pdfBorder:options.border, pdfTransparent:options.transparent, pdfGrid:options.grid,
        notes:options.notes, pdfTheme:options.theme, pdfAcross:options.across, pdfDown:options.down
      }
      for (const [key, value] of Object.entries(attributes)) {
        if (value) node.setAttribute(key, value)
        else node.removeAttribute(key)
      }
      xml = mxUtils.getXml(node)
    }
    const sheets = []
    for (let i = from - 1; i < to; i++) {
      const tab = tabs[i]
      ui.updatePageRoot(tab)
      if (tab.viewState?.mathEnabled) {
        await new Promise(resolve => Editor.loadMath(resolve))
        if (!window.DrawioMathJax?.typeset) throw new Error('MathJax — ' + mxResources.get('cannotLoad'))
      }
      const graph = ui.createPageGraph(tab, i)
      try {
        if (options.extras) window.applyDesktopExportViewState(graph,options.extras,pageIds[i])
        if (options.allLayersBounds) graph.fixedGraphBounds = graph.getAllLayersBounds()
        sheets.push(...await render(graph, tab, options, i === to - 1 && !sheets.length, allowPreview, linkPages))
      } finally {
        graph.container.remove()
      }
    }
    return {sheets, xml}
  }

  ui.desktopPdfMode = embed => {
    if (embed && ui.desktopPdfSeries) return {mode:'series', batch:ui.desktopPdfSeries, preview:false}
    if (ui.desktopPdfBatch && !ui.desktopPdfBatch.series) return {mode:'batch', batch:ui.desktopPdfBatch, preview:false}
    return {mode:'single', batch:null, preview:false}
  }

  ui.desktopPdf = async (options = {}) => {
    const capture = options.capture
    if (!capture || !['series','batch','single'].includes(capture.mode)) {
      throw Error('Explicit PDF capture mode required')
    }
    const callOptions = {
      ...options,
      pdfBatch: capture.mode === 'batch' ? capture.batch : null,
      reusePage: !!(capture.reusePage ?? capture.preview)
    }
    let {sheets, xml} = await prepare(callOptions, !!capture.preview)
    if (capture.preview && sheets.some(s => s.graph)) {
      // Keep the same graph, job ID and deadline for the one SVG retry.
      const bytes = sheets.every(s => s.graph) && await previewPdf(sheets, callOptions).catch(() => null)
      if (bytes) {
        if (window.cliProfile) window.cliProfile.preview = true
        return bytes
      }
      sheets = (await prepare(callOptions)).sheets
    }
    return encodePdf(sheets, options.embed ? xml : null, options.title,
      capture.mode === 'single' ? null : capture.batch, options.jobId)
  }

  if (window.desktopCli) return

  // PrintDialog owns the controls, preview, presets and page selection in every theme.
  const showPrintDialog = ui.showPrintDialog.bind(ui)
  ui.showPrintDialog = (title, callback, button) => {
    if (title === mxResources.get('formatPdf')) {
      callback = (_, args) => output(args, true).catch(fail)
    }
    return showPrintDialog(title, callback, button)
  }
  ui.print = (_, args) => output(args, false).catch(fail)
  ui.actions.get('preview').funct = () => ui.showPrintDialog()

  async function output(args, pdf) {
    ui.editor.graph.stopEditing(false)
    if (!(args.scale > 0 && args.scale <= 16 && args.border >= 0 && args.border <= 1000) ||
        (args.fit && ![args.sheetsAcross,args.sheetsDown].every(n => n >= 1 && n <= 20))) {
      throw Error(mxResources.get('invalidInput'))
    }
    const name = ui.getBaseFilename(true)
    const options = {
      crop:args.crop, scale:args.scale, border:args.border, grid:args.grid, shadows:args.shadows,
      transparent:args.transparent, notes:args.icons, skipEmptyPages:args.skipEmptyPages,
      across:args.fit ? args.sheetsAcross : 0, down:args.fit ? args.sheetsDown : 0
    }
    if (args.selection) {
      if (ui.editor.graph.isSelectionEmpty()) throw Error(mxResources.get('invalidSel'))
      options.selection = true
    } else if (!args.allPages) {
      options.from = args.pagesFrom
      options.to = args.pagesTo
    }
    options.extras = window.desktopExportViewState(ui,args,pdf)
    if (pdf) {
      const bytes = await ui.desktopPdf({...options, embed:args.includeCopy, capture:ui.desktopPdfMode(args.includeCopy)})
      return ui.saveLocalFile(bytes, name + (args.includeCopy ? '.drawio.pdf' : '.pdf'), 'application/pdf', false)
    }
    // The editor paginates using pageScale. The printer needs the unscaled paper.
    const {width, height} = ui.editor.graph.pageFormat
    const {pageSize, landscape, printBackground, margins, scaleFactor} = window.desktopMenus.getPrintOptions(width,height)
    if (![pageSize.width,pageSize.height].every(n => Number.isFinite(n) && n > 0) ||
        margins.marginType !== 'none' || scaleFactor !== 100) throw Error(mxResources.get('invalidInput'))
    const paper = landscape ? [pageSize.height,pageSize.width] : [pageSize.width,pageSize.height]
    const {sheets} = await prepare({...options, printSvg:!mxClient.IS_MAC})
    if (!sheets.length) throw Error(mxResources.get('pageIsEmpty'))
    // WKWebView can print an empty page for the editor's hidden SVG images.
    if (mxClient.IS_MAC) {
      const bytes = await encodePdf(sheets)
      return invoke('print_preview', bytes, {headers:{paper:JSON.stringify([pageSize, landscape])}})
    }
    const print = document.createElement('div')
    print.id = 'desktop-print'
    // The editor grid puts a lone print container in a zero-width min-content column.
    const css = document.createElement('style')
    css.textContent = `
      @page { size:${paper.map(n => n / 1000 + 'mm').join(' ')};margin:0 }
      #desktop-print { display:none }
      @media print {
        html, body { display:block!important;position:static!important;height:auto!important;overflow:visible!important;margin:0!important }
        body > :not(#desktop-print) { display:none!important }
        #desktop-print { display:block;${printBackground ? '-webkit-print-color-adjust:exact;print-color-adjust:exact' : ''} }
        #desktop-print img { display:block;width:100%;height:99vh;object-fit:contain;page-break-after:always }
        #desktop-print img:last-child { page-break-after:auto }
      }`
    print.append(css)
    await Promise.all(sheets.map(({svg, title}) => {
      const image = new Image()
      image.alt = title
      image.src = Editor.createSvgDataUri(svg)
      print.append(image)
      return image.decode()
    }))
    document.getElementById(print.id)?.remove()
    document.body.append(print)
    window.addEventListener('afterprint', () => print.remove(), {once:true})
    try { await invoke('print_preview') }
    catch (error) { print.remove(); throw error }
  }
}
