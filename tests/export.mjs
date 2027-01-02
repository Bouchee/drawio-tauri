export async function testExports(ui, invoke) {
  const check = (condition, label) => { if (!condition) throw new Error(label) }
  const graph = ui.editor.graph
  const originalPicker = window.showSaveFilePicker
  const originalError = ui.handleError
  const results = []
  let error
  ui.handleError = e => { error = new Error(e?.message || String(e)) }
  window.showSaveFilePicker = async ({suggestedName}) => ({
    async createWritable() {
      return {write: value => results.push(new File([value], suggestedName)), close() {}}
    }
  })
  const output = async () => {
    for (let i = 0; i < 300 && !results.length && !error; i++) {
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    if (error) throw error
    check(results.length, 'missing export')
    return results.shift()
  }
  const url = blob => new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
  try {
    check(Editor.localFonts?.length > 0, 'local font list')
    if (mxClient.IS_WIN || mxClient.IS_MAC) {
      const limits = mxClient.IS_MAC ? ui.desktopPdfSeries : ui.desktopPdfBatch
      check(!(ui.desktopPdfSeries && ui.desktopPdfBatch),'ambiguous PDF host')
      check(!!limits?.series===!!mxClient.IS_MAC,'editor PDF response format')
      check(limits?.sheets===8 && limits.bytes===8*1024*1024,'editor PDF limits')
      const page = {svg:'<svg xmlns="http://www.w3.org/2000/svg"/>',width:72,height:72,transparent:false}
      const rejected = extra => invoke('capture_pdf',{...page,...extra}).then(()=>null,e=>String(e?.message||e))
      check(await rejected({jobId:0,following:[page.svg]})==='Expired job','CLI job accepted by editor')
      check(await rejected({following:Array(limits.sheets).fill(page.svg)})==='PDF sheet group too large','oversized PDF group')
    }
    const font = Editor.localFonts.find(f => /PingFang|Hiragino/.test(f)) || Editor.localFonts[0]
    await new Promise(resolve => Editor.loadMath(resolve))
    ui.setMathEnabled(true)
    graph.insertVertex(graph.getDefaultParent(), null, '中文齿轮 (A) $$x^2$$', 40, 40, 190, 72,
      'html=1;fontFamily=' + font + ';fillColor=#e0f2fe;')
    check(graph.container.querySelector('mjx-container'), 'formula layout')
    for (const [action,pattern] of [['embedHtml',/data-mxgraph=/],['embedImage',/data:image\/png/],['embedSvg',/<svg|data:image\/svg/]]) {
      ui.actions.get(action).funct()
      await new Promise(resolve=>setTimeout(resolve,250))
      const buttons = document.querySelectorAll('.geDialog .gePrimaryBtn')
      await invoke('report',{message:action+' buttons '+buttons.length})
      buttons[buttons.length - 1].click()
      const file = await output()
      check(file.name === 'embed.html' && pattern.test(await file.text()),action)
      await invoke('report',{message:'PASS '+action+' '+file.size})
    }
    const linked = graph.insertVertex(graph.getDefaultParent(), null, '', 240, 40, 80, 60,
      'shape=image;image=https://example.invalid/plot.png;')
    ui.exportImage(1, false, true, false, false, 0, false, true, 'png')
    const blocked = await output().then(() => false, e => /Embed external images/.test(e.message))
    check(blocked && !results.length, 'unresolved image reached the PNG writer')
    error = null
    graph.removeCells([linked])
    ui.exportImage(2, true, true, false, true, 10, false, false, 'png', false, 300, 'light', 'diagram')
    const png = await output()
    const data = await url(png)
    const pngXml = ui.extractGraphModelFromPng(data)
    check(pngXml, 'PNG XML')
    const binary = atob(data.split(',')[1])
    const offset = binary.indexOf('pHYs') + 4
    const view = new DataView(await png.arrayBuffer())
    check(offset > 3 && view.getUint32(offset) === 11811 && view.getUint32(offset+4) === 11811, '300 DPI')
    const image = new Image()
    image.src = data
    await image.decode()
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.drawImage(image, 0, 0)
    check(ctx.getImageData(0, 0, 1, 1).data[3] === 0 && ctx.getImageData(50, 50, 1, 1).data[3] === 255, 'PNG alpha')
    check(Editor.webpSupported && ui.actions.get('exportWebp'), 'WebP action')
    ui.exportImage(2, false, true, false, false, 10, false, false, 'webp', false, null, 'light', 'diagram')
    const webp = await output()
    const header = await webp.slice(0, 12).text()
    check(webp.name.endsWith('.webp') && header.startsWith('RIFF') && header.endsWith('WEBP'), 'WebP signature')
    const decoded = new Image()
    decoded.src = await url(webp)
    await decoded.decode()
    check(decoded.width === image.width && decoded.height === image.height, 'WebP dimensions')
    await invoke('report', {message:'PASS WebP decode and dimensions'})
    ui.exportSvg(1, true, true, false, true, true, 10, false, false, 'blank', 'light', 'diagram', false)
    const svg = mxUtils.parseXml(await (await output()).text()).documentElement
    check(svg.nodeName === 'svg' && svg.getAttribute('content')?.includes('mx'), 'SVG XML')
    check(svg.textContent.includes('中文') && svg.querySelector('mjx-container, [data-mml-node]'), 'SVG math and text')
    await invoke('report', {message:'PASS PNG 300 DPI alpha, SVG math, font '+font})
    ui.insertPage()
    const second = graph.insertVertex(graph.getDefaultParent(), null, '第二页 Second', 50, 50, 150, 60)
    graph.setNoteForCell(second, '中文便签')
    graph.setSelectionCell(second)
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
    const open = async action => {
      for (let i=0; i<100 && document.querySelector('.geDialog'); i++) await pause(20)
      ui.actions.get(action).funct()
      await pause(400)
      if (error) throw error
      const dialog = document.querySelector('.geDialog')
      check(dialog?.querySelector('#gePrintDlgAllPages'), 'upstream '+action+' dialog')
      return dialog
    }
    const click = (dialog,key) => {
      const button = [...dialog.querySelectorAll('button')].find(b => b.textContent === mxResources.get(key))
      check(button, 'missing '+key)
      button.click()
    }
    const submit = dialog => dialog.querySelector('.gePrimaryBtn').click()
    const layer = new mxCell()
    graph.model.add(graph.model.root, layer)
    graph.insertVertex(layer, null, 'HiddenLayer', 50, 210, 100, 40)
    const hidden = graph.insertVertex(second.parent, null, 'HiddenCell', 50, 120, 100, 40)
    const tagged = graph.insertVertex(second.parent, null, 'HiddenTag', 50, 165, 100, 40)
    graph.addTagsForCells([tagged], ['private'])
    graph.setHiddenTags(['private'])
    graph.refreshHiddenTags()
    graph.setCellsVisibleInView([layer, hidden], false)
    graph.setCellStylesInView('fillColor', '#ac2468', [second])
    const oldGrid = graph.view.defaultGridColor
    ui.setGridColor('#d90368', false)
    const print = await open('print')
    if (!print.querySelector('#gePrintDlgGrid').checked) click(print,'grid')
    check(print.querySelector('#gePrintDlgSkipEmpty'), 'skip empty pages')
    if (Editor.enableShadowOption) click(print,'shadows')
    submit(print)
    for (let i=0; i<300 && !window.printRequested && !error; i++) await pause(20)
    if (error) throw error
    const images = document.querySelectorAll('#desktop-print img')
    check(window.printRequested && images.length === 2 && images[0].src !== images[1].src, 'print preview pages')
    if (mxClient.IS_MAC) check(window.printPages === 2, 'native PDF sheets')
    const {pageSize, landscape} = window.printRequested
    const {width,height} = graph.pageFormat
    check(pageSize.width === Math.min(width,height)*254 && pageSize.height === Math.max(width,height)*254 &&
      landscape === (width > height), 'native print dimensions in microns')
    const css = document.querySelector('#desktop-print style').textContent
    check(css.includes('size:'+width*254/1000+'mm '+height*254/1000+'mm;margin:0') &&
      css.includes('print-color-adjust:exact'),'print paper, margins and background')
    const style = document.querySelector('#desktop-print style')
    // Apply the print rules for one synchronous layout read without opening a printer.
    style.textContent = css.replace('@media print', '@media all')
    try {
      check(images[0].offsetWidth > 0 && images[0].offsetHeight > 0, 'print sheet collapsed')
    } finally {
      style.textContent = css
    }
    const shown = atob(images[1].src.split(',')[1])
    check(shown.includes('#d90368'), 'custom grid color missing from print')
    ui.setGridColor(oldGrid, false)
    await invoke('report', {message:'PASS custom grid color in print'})
    const state = ['HiddenLayer','HiddenCell','HiddenTag','#ac2468','Second'].map(text => shown.toLowerCase().includes(text.toLowerCase()))
    await invoke('report', {message:'print window state '+state})
    check(state.join() === 'false,false,false,true,true', 'print window state')
    graph.resetCellViewStyles()
    graph.resetCellViewVisibility()
    graph.setHiddenTags([])
    graph.refreshHiddenTags()
    graph.removeCells([hidden, tagged, layer])
    const formulaSvg = atob(images[0].src.split(',')[1])
    if (Editor.enableShadowOption) check(formulaSvg.includes('drop-shadow('), 'print shadow filter')
    check(formulaSvg.includes('data-mml-node') && formulaSvg.includes('<path'), 'PDF formula SVG')
    window.dispatchEvent(new Event('afterprint'))
    check(!document.querySelector('#desktop-print'), 'print cleanup')
    const far = graph.insertVertex(graph.getDefaultParent(), null, 'Third sheet',
      2 * graph.pageFormat.width * graph.pageScale + 60, 50, 100, 50)
    const sparse = await open('print')
    click(sparse,'currentPage')
    if (!sparse.querySelector('#gePrintDlgGrid').checked) click(sparse,'grid')
    click(sparse,'skipEmptyPages')
    window.printRequested = false
    submit(sparse)
    for (let i=0; i<300 && !window.printRequested && !error; i++) await pause(20)
    if (error) throw error
    const printed = document.querySelectorAll('#desktop-print img')
    check(window.printRequested && printed.length === 2, 'sparse sheet count '+printed.length)
    const third = mxUtils.parseXml(atob(printed[1].src.split(',')[1])).documentElement
    const sheetOffset = 2 * graph.pageFormat.width * graph.pageScale
    check(third.getAttribute('viewBox').startsWith(sheetOffset+' '), 'third sheet missing')
    const gridLines = Array.from(third.querySelectorAll('g > line'))
    check(gridLines.length && gridLines.every(line => line.parentNode.getAttribute('transform') ===
      'translate('+sheetOffset+' 0)'), 'grid shifted or repeated across sheets')
    await invoke('report',{message:'PASS page grid after skipped sheet'})
    window.dispatchEvent(new Event('afterprint'))
    graph.removeCells([far])
    graph.setSelectionCell(second)
    await invoke('report', {message:'PASS skip empty middle sheet'})
    click(await open('preview'), 'cancel')
    const fit = await open('exportPdf')
    click(fit,'allPages')
    // Chromium rasterizes filtered groups. Restore the normal vector export after testing shadows.
    if (Editor.enableShadowOption && fit.querySelector('#gePrintDlgShadows').checked) click(fit,'shadows')
    const copy = fit.querySelector('#gePrintDlgInclude')
    check(copy.checked === Editor.defaultIncludeDiagram, 'upstream PDF embed preference')
    if (copy.checked) click(fit, 'includeCopyOfMyDiagram')
    click(fit,'fitToSheets')
    const inputs = fit.querySelectorAll('input[type=number]:not([id])')
    for (const [field, value] of [[inputs[2],2],[inputs[3],1]]) {
      field.value = value
      field.dispatchEvent(new Event('change',{bubbles:true}))
    }
    if (fit.querySelector('#gePrintDlgGrid').checked) click(fit,'grid')
    const getXml = mxUtils.getXml
    let plain, drawings = 0
    try {
      mxUtils.getXml = function(node,...rest) {
        if (node?.diagramOrigin && node.localName === 'svg') drawings++
        return getXml.call(this,node,...rest)
      }
      submit(fit)
      plain = await output()
    } finally {
      mxUtils.getXml = getXml
    }
    check(drawings === 2, 'expected one SVG per diagram, got '+drawings)
    const fitted = await PDFLib.PDFDocument.load(await plain.arrayBuffer())
    check(fitted.getPageCount() === 4, 'fit across two sheets')
    check(!fitted.getSubject() && !Editor.extractGraphModelFromPdf(await url(plain)), 'plain PDF embeds XML')
    const selected = await open('exportPdf')
    click(selected,'selection')
    click(selected,'zoom')
    click(selected,'cropToDiagram')
    submit(selected)
    const selection = await PDFLib.PDFDocument.load(await (await output()).arrayBuffer())
    check(selection.getPageCount() === 1 && selection.getPage(0).getWidth() < 150, 'cropped selection')
    const copyBytes = await ui.desktopPdf({selection:true,embed:true,crop:true,capture:ui.desktopPdfMode(true)})
    const copyXml = Editor.extractGraphModelFromPdf(await url(new Blob([copyBytes])))
    const copyPages = ui.getPagesForNode(mxUtils.parseXml(copyXml).documentElement)
    check(copyPages.length === 1 && copyPages[0].root.getChildAt(0).getChildCount() === 1 &&
      graph.getLabel(copyPages[0].root.getChildAt(0).getChildAt(0)) === '第二页 Second', 'editable PDF selection privacy')
    const dialog = await open('exportPdf')
    click(dialog,'allPages')
    if (!dialog.querySelector('#gePrintDlgCrop').checked) click(dialog,'cropToDiagram')
    dialog.querySelector('#gePrintDlgZoom').value = '125%'
    dialog.querySelector('#gePrintDlgBorder').value = 12
    if (!dialog.querySelector('#gePrintDlgGrid').checked) click(dialog,'grid')
    click(dialog,'notes')
    if (!dialog.querySelector('#gePrintDlgInclude').checked) click(dialog,'includeCopyOfMyDiagram')
    submit(dialog)
    const pdf = await output()
    const doc = await PDFLib.PDFDocument.load(await pdf.arrayBuffer())
    check(doc.getPageCount() === 2, 'PDF pagination')
    check(doc.getPage(1).node.Annots()?.size() > 0, 'missing note annotation')
    const fonts = doc.context.enumerateIndirectObjects().filter(([, obj]) =>
      obj instanceof PDFLib.PDFDict && obj.get(PDFLib.PDFName.of('Type'))?.toString() === '/Font')
    check(fonts.length, 'PDF has no text fonts')
    let rejected = false
    try { await ui.desktopPdf({from:2, to:1, capture:ui.desktopPdfMode(false)}) } catch { rejected = true }
    check(rejected, 'invalid PDF range accepted')
    const partial = await ui.desktopPdf({from:2, to:2, crop:true, embed:true, capture:ui.desktopPdfMode(true)})
    const partDoc = await PDFLib.PDFDocument.load(partial)
    check(partDoc.getPageCount() === 1 && partDoc.getPage(0).getWidth() < 150, 'PDF range and crop')
    const partXml = Editor.extractGraphModelFromPdf(await url(new Blob([partial])))
    check(mxUtils.parseXml(partXml).getElementsByTagName('diagram').length === 1, 'range XML privacy')
    await invoke('report', {message:'PASS vector PDF fonts '+fonts.length+', page range and crop'})
    const xml = Editor.extractGraphModelFromPdf(await url(pdf))
    check(xml && mxUtils.parseXml(xml).getElementsByTagName('diagram').length === 2, 'PDF XML')
    for (const source of [pngXml, svg.getAttribute('content')]) {
      ui.setFileData(source)
      const [cell] = graph.getChildVertices(graph.getDefaultParent())
      check(cell?.value.includes('中文齿轮 (A) $$x^2$$') && cell.style.includes(font), 'editable image readback')
    }
    const direct = await PDFLib.PDFDocument.create()
    direct.addPage()
    direct.setSubject(encodeURIComponent(xml))
    const directPdf = new Blob([await direct.save({useObjectStreams:false})],{type:'application/pdf'})
    for (const permission of ['denied','granted']) {
      const reopened = await window.readDesktopFile({
        name:'direct.pdf',
        getFile:async () => new File([directPdf],'direct.pdf',{type:directPdf.type}),
        queryPermission:async ({mode}) => mode === 'readwrite' ? permission : 'granted'
      })
      check(reopened.getData() === xml, 'top-level PDF subject')
      check(reopened.isEditable() === (permission === 'granted'), 'PDF permission '+permission)
    }
    await invoke('report', {message:'PASS top-level PDF subject'})
    ui.setFileData(xml)
    const saved = ui.getFileData(true)
    const metadata = mxUtils.parseXml(saved).documentElement
    check(metadata.getAttribute('pdfPercent') === '125' && metadata.getAttribute('pdfBorder') === '12'
      && metadata.getAttribute('pdfGrid') === 'true' && metadata.getAttribute('notes') === 'true', 'PDF options')
    const restored = await PDFLib.PDFDocument.load(await ui.desktopPdf({embed:true, xml:saved, restore:true, capture:ui.desktopPdfMode(true)}))
    check(restored.getPage(1).getWidth() === doc.getPage(1).getWidth() &&
      restored.getPage(1).node.Annots()?.size() > 0, 'PDF options on save')
    await invoke('report', {message:'PASS PDF fit, selection, scale, grid, border, notes and resave'})
    const contents = ui.getDiagramTextContent()
    check(contents.includes('中文') && contents.includes('Second'), 'PDF readback')
    ui.insertPage()
    const blank = await open('print')
    click(blank,'currentPage')
    if (!blank.querySelector('#gePrintDlgSkipEmpty').checked) click(blank,'skipEmptyPages')
    window.printRequested = false
    submit(blank)
    for (let i=0; i<300 && !window.printRequested && !error; i++) await pause(20)
    if (error) throw error
    check(window.printRequested && document.querySelectorAll('#desktop-print img').length === 1, 'keep one blank sheet')
    window.dispatchEvent(new Event('afterprint'))
    await invoke('report', {message:'PASS keep one blank sheet'})
    await invoke('report', {message:'PASS two-page print preview and editable PDF '+pdf.size})
  } finally {
    window.showSaveFilePicker = originalPicker
    ui.handleError = originalError
  }
}
