window.installExports = ui => {
  const invoke = window.__TAURI__.core.invoke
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

  // Both PDF engines can map a shared glyph to a Kangxi radical instead of the
  // source character (e.g. 文 → ⽂). Correct only unambiguous single-code mappings.
  function restoreSearchText(pdf, svg) {
    const key = PDFLib.PDFName.of('ToUnicode')
    for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFLib.PDFDict) || !obj.has(key)) continue
      const stream = obj.lookup(key)
      if (!(stream instanceof PDFLib.PDFRawStream)) continue
      const data = PDFLib.decodePDFRawStream(stream).decode()
      const cmap = new TextDecoder().decode(data)
      const fixed = cmap.replace(/^(<([\da-f]+)>[ \t]*(?:<\2>[ \t]*)?)<(2f[\da-f]{2}|2eda)>$/gim, (mapping, prefix, code, hex) => {
        const radical = String.fromCharCode(parseInt(hex, 16))
        const text = radical === '⻚' ? '页' : radical.normalize('NFKC')
        return text !== radical && !svg.includes(radical) && svg.includes(text)
          ? prefix + '<' + text.charCodeAt(0).toString(16) + '>' : mapping
      })
      if (fixed !== cmap) obj.set(key, pdf.context.register(pdf.context.flateStream(fixed)))
    }
  }

  async function encodePdf(sheets, xml) {
    if (!window.PDFLib) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script')
        script.onload = resolve
        script.onerror = () => reject(new Error('pdf-lib.min.js'))
        script.src = 'pdf-lib.min.js'
        document.head.appendChild(script)
      })
    }
    const pdf = await PDFLib.PDFDocument.create()
    if (xml) pdf.setSubject(encodeURIComponent(xml).replaceAll('(', '%28').replaceAll(')', '%29'))
    const targets = new Map()
    for (const {svg, width, height, transparent, factor, notes, pageId} of sheets) {
      const bytes = await invoke('capture_pdf', {svg, width, height, transparent})
      const source = await PDFLib.PDFDocument.load(bytes)
      if (source.getPageCount() !== 1) throw Error('Unexpected PDF sheet count')
      restoreSearchText(source, svg)
      const [page] = await pdf.copyPages(source, [0])
      // Normalize native PDF points to draw.io's 100 drawing units per inch.
      page.scale(width * factor * 0.72 / page.getWidth(), height * factor * 0.72 / page.getHeight())
      pdf.addPage(page)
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
    // Draw.io reads the encoded subject from a PDF 1.7 object stream.
    return pdf.save({useObjectStreams: true})
  }

  async function render(graph, tab, options) {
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
    if (!tight) {
      graph.getPageSize = () => new mxRectangle(0, 0, pageWidth, pageHeight)
      const layout = graph.getPageLayout()
      cols = Math.max(1, layout.width)
      rows = Math.max(1, layout.height)
      const {scale, translate} = graph.view
      graph.view.getBackgroundPageBounds = () => new mxRectangle(
        scale * (translate.x + layout.x * pageWidth), scale * (translate.y + layout.y * pageHeight),
        scale * cols * pageWidth, scale * rows * pageHeight)
    }
    const background = transparent ? null : graph.background && graph.background !== 'none'
      ? graph.background : theme === 'dark' ? '#121212' : '#ffffff'
    const root = graph.getSvg(background, 1, tight ? border : 0, false, null, true,
      null, null, null, graph.shadowVisible, null, theme, tight ? 'diagram' : 'page', null, false, false, options.grid)
    ui.editor.addFontCss(root)
    if (graph.mathEnabled) ui.editor.addMathCss(root)
    await new Promise(resolve => ui.editor.convertImages(root, resolve))
    const drawingWidth = parseInt(root.getAttribute('width'))
    const drawingHeight = parseInt(root.getAttribute('height'))
    const width = crop ? drawingWidth : pageWidth
    const height = crop ? drawingHeight : pageHeight
    const units = fit ? Math.max(drawingWidth / (width * cols), drawingHeight / (height * rows)) : 1
    const tileWidth = width * units
    const tileHeight = height * units
    const factor = options.width || options.height
      ? Math.min(options.width ? options.width / width : Infinity, options.height ? options.height / height : Infinity)
      : scale
    if (!Number.isFinite(factor) || factor <= 0 || !(width > 0 && height > 0) ||
        cols < 1 || rows < 1 || cols * rows > 500) throw new Error(mxResources.get('drawingTooLarge'))
    const notes = [], links = []
    graph.view.states.visit((id, state) => {
      const href = graph.getLinkForCell(state.cell)
      const text = options.notes && graph.convertValueToNote(state.cell)
      if (!text && !href?.startsWith('data:page/id,')) return
      const x = state.x / graph.view.scale - graph.view.translate.x + root.diagramOrigin.x
      const y = state.y / graph.view.scale - graph.view.translate.y + root.diagramOrigin.y
      const bottom = y + state.height / graph.view.scale
      if (text) notes.push({text, x, y:bottom})
      if (href?.startsWith('data:page/id,')) links.push({target:href.slice('data:page/id,'.length),
        left:x, top:y, right:x + state.width / graph.view.scale, bottom})
    })
    const sheets = []
    root.setAttribute('width', width)
    root.setAttribute('height', height)
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        root.setAttribute('viewBox', [x * tileWidth, y * tileHeight, tileWidth, tileHeight].join(' '))
        const pageNotes = notes.map(n => ({text:n.text, x:n.x / tileWidth - x, y:n.y / tileHeight - y}))
          .filter(n => n.x >= 0 && n.x < 1 && n.y > 0 && n.y <= 1)
        const pageLinks = links.map(link => ({
          target:link.target, left:Math.max(0, link.left / tileWidth - x), top:Math.max(0, link.top / tileHeight - y),
          right:Math.min(1, link.right / tileWidth - x), bottom:Math.min(1, link.bottom / tileHeight - y)
        })).filter(link => link.left < link.right && link.top < link.bottom)
        sheets.push({title:tab.getName(), pageId:tab.getId(), svg:mxUtils.getXml(root),
          width, height, factor, transparent, notes:pageNotes, links:pageLinks})
      }
    }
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
      scale:number('pdfPercent', 100, 1, 1000) / 100,
      border:number('pdfBorder', 0, 0, 1000),
      transparent:node?.getAttribute('pdfTransparent') === 'true',
      grid:node?.getAttribute('pdfGrid') === 'true',
      notes:node?.getAttribute('notes') === 'true',
      theme:node?.getAttribute('pdfTheme') === 'dark' ? 'dark' : 'light',
      across, down:across ? number('pdfDown', 1, 1, 20) : 0
    }
  }

  // Freeze XML before asynchronous rendering so editing during autosave can't mix revisions.
  async function prepare(options) {
    let xml = options.xml || ui.getFileData(true)
    const node = mxUtils.parseXml(xml).documentElement
    if (options.restore) options = {...options, ...settings(node)}
    const tabs = ui.getPagesForNode(node)
    const {from = 1, to = tabs.length} = options
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to || to > tabs.length) {
      throw new Error(mxResources.get('pages') + ': 1–' + tabs.length)
    }
    if (from !== 1 || to !== tabs.length) {
      tabs.forEach((tab, index) => {
        if (index < from - 1 || index >= to) tab.node.remove()
      })
      node.removeAttribute('pages')
    }
    if (options.embed || options.preview) {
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
        if (!window.DrawioMathJax?.typeset) throw new Error('公式渲染组件未能加载，请重试')
      }
      const graph = ui.createPageGraph(tab, i)
      try {
        if (options.allLayersBounds) graph.fixedGraphBounds = graph.getAllLayersBounds()
        sheets.push(...await render(graph, tab, options))
      } finally {
        graph.container.remove()
      }
    }
    return {sheets, xml}
  }

  ui.desktopPdf = async (options = {}) => {
    const {sheets, xml} = await prepare(options)
    return encodePdf(sheets, options.embed ? xml : null)
  }

  async function preview(pdf) {
    ui.editor.graph.stopEditing(false)
    const xml = ui.getFileData(true)
    const defaults = settings(ui.fileNode)
    let selected
    if (!ui.editor.graph.isSelectionEmpty()) {
      const node = ui.getXmlFileData(false, true)
      selected = node.nodeName === 'mxGraphModel'
        ? '<mxfile><diagram>' + mxUtils.getXml(node) + '</diagram></mxfile>' : mxUtils.getXml(node)
    }
    const name = ui.getBaseFilename(true)
    const panel = document.createElement('div')
    panel.className = 'desktop-preview'
    const pages = document.createElement('div')
    pages.style.cssText = 'height:50vh;overflow:auto;background:#80808022;text-align:center'
    const print = document.createElement('div')
    print.id = 'desktop-print'
    const css = document.createElement('style')
    css.textContent = `
      #desktop-print { display:none }
      .desktop-preview figure { margin:12px }
      .desktop-preview img { max-width:100%;max-height:43vh;box-shadow:0 1px 6px #0003 }
      .desktop-preview figcaption { margin:6px }
      .desktop-preview input[type=number] { width:60px;margin:0 8px }
      @media print {
        html, body { height:auto!important;overflow:visible!important;margin:0!important }
        body > :not(#desktop-print) { display:none!important }
        #desktop-print { display:block }
        #desktop-print img { display:block;width:100%;height:99vh;object-fit:contain;page-break-after:always }
        #desktop-print img:last-child { page-break-after:auto }
      }`
    const label = document.createElement('label')
    const copy = document.createElement('input')
    copy.type = 'checkbox'
    label.append(copy, mxResources.get('includeCopyOfMyDiagram'))
    const buttons = document.createElement('div')
    buttons.style.cssText = 'text-align:right;margin-top:12px'
    const cancel = mxUtils.button(mxResources.get('cancel'), () => ui.hideDialog())
    cancel.className = 'geBtn'
    const controls = document.createElement('div')
    controls.style.marginBottom = '12px'
    const count = ui.pages?.length || 1
    function pageNumber(value, title, min = 1, max = count) {
      const field = document.createElement('input')
      field.type = 'number'
      field.required = true
      field.min = min
      field.max = max
      field.value = value
      field.setAttribute('aria-label', title)
      return field
    }
    const from = pageNumber(1, mxResources.get('pages'))
    const to = pageNumber(count, mxResources.get('to'))
    controls.append(mxResources.get('pages'), from, '–', to)
    function checkbox(text, checked) {
      const field = document.createElement('input')
      field.type = 'checkbox'
      field.checked = checked
      const label = document.createElement('label')
      label.append(field, text)
      controls.append(label)
      return field
    }
    const crop = checkbox('裁剪', defaults.crop)
    const grid = checkbox('网格', defaults.grid)
    const transparent = checkbox('透明背景', defaults.transparent)
    const dark = checkbox('深色', defaults.theme === 'dark')
    const notes = pdf && checkbox('便签', defaults.notes)
    const selection = selected && checkbox('仅选中对象', false)
    controls.append(document.createElement('br'))
    const scale = pageNumber(Math.round(defaults.scale * 100), '缩放比例', 1, 1000)
    const border = pageNumber(defaults.border, '边距', 0, 1000)
    if (pdf) controls.append('缩放', scale, '% ')
    controls.append('边距', border)
    const fit = checkbox('适配纸张', !!defaults.across)
    const across = pageNumber(defaults.across || 1, '横向张数', 1, 20)
    const down = pageNumber(defaults.down || 1, '纵向张数', 1, 20)
    controls.append(across, '×', down)
    const fields = [...controls.querySelectorAll('input'), copy]
    function enableFields() {
      for (const field of fields) field.disabled = false
      across.disabled = down.disabled = !fit.checked
      border.disabled = !crop.checked && !fit.checked
      from.disabled = to.disabled = !!selection?.checked
    }
    let output, revision = 0
    const submit = mxUtils.button(pdf ? mxResources.get('export') + ' PDF' : mxResources.get('print'), async () => {
      if (submit.disabled || !output) return
      submit.disabled = true
      for (const field of fields) field.disabled = true
      try {
        if (pdf) {
          const bytes = await encodePdf(output.sheets, copy.checked ? output.xml : null)
          if (!panel.isConnected) return
          const saved = await ui.saveLocalFile(bytes, name + (copy.checked ? '.drawio.pdf' : '.pdf'), 'application/pdf', false)
          if (saved && panel.isConnected) ui.hideDialog()
        } else {
          await invoke('print_preview')
        }
      } catch (e) { fail(e) }
      finally {
        submit.disabled = false
        enableFields()
      }
    })
    submit.className = 'geBtn gePrimaryBtn'
    if (pdf) buttons.append(label)
    buttons.append(cancel, submit)
    panel.append(css, controls, pages, buttons)
    ui.showDialog(panel, Math.min(680, innerWidth - 80), Math.round(innerHeight * 0.5) + 166,
      true, true, () => print.remove())
    document.body.append(print)
    async function refresh(event) {
      if (event?.target === fit && fit.checked) crop.checked = false
      if (event?.target === crop && crop.checked) fit.checked = false
      enableFields()
      const current = ++revision
      submit.disabled = true
      output = null
      pages.textContent = mxResources.get('exporting')
      print.replaceChildren()
      try {
        if (fields.some(field => !field.checkValidity())) throw new Error('请检查页码、缩放、边距和张数')
        const only = selection?.checked
        const result = await prepare({
          preview:pdf, xml:only ? selected : xml, from:only ? 1 : from.valueAsNumber, to:only ? 1 : to.valueAsNumber,
          crop:crop.checked, scale:pdf ? scale.valueAsNumber / 100 : 1, border:border.disabled ? 0 : border.valueAsNumber,
          transparent:transparent.checked, grid:grid.checked, notes:notes?.checked, theme:dark.checked ? 'dark' : 'light',
          across:fit.checked ? across.valueAsNumber : 0, down:fit.checked ? down.valueAsNumber : 0
        })
        if (current !== revision || !panel.isConnected) return
        pages.textContent = ''
        const images = result.sheets.map(({svg, title}, index) => {
          const image = new Image()
          image.alt = title
          image.src = Editor.createSvgDataUri(svg)
          const figure = document.createElement('figure')
          const caption = document.createElement('figcaption')
          caption.textContent = title + ' · ' + (index + 1) + ' / ' + result.sheets.length
          figure.append(image, caption)
          pages.append(figure)
          const printable = image.cloneNode()
          print.append(printable)
          return printable.decode()
        })
        await Promise.all(images)
        if (current !== revision || !panel.isConnected) return
        output = result
        submit.disabled = false
      } catch (e) {
        if (current === revision) pages.textContent = e.message || String(e)
      }
    }
    controls.oninput = refresh
    await refresh()
  }

  ui.actions.get('exportPdf').funct = () => preview(true).catch(fail)
  for (const id of ['print','preview']) ui.actions.get(id).funct = () => preview(false).catch(fail)
}
