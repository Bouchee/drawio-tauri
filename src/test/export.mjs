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
    const font = Editor.localFonts.find(f => /PingFang|Hiragino/.test(f)) || Editor.localFonts[0]
    await new Promise(resolve => Editor.loadMath(resolve))
    ui.setMathEnabled(true)
    graph.insertVertex(graph.getDefaultParent(), null, '中文 (A) $$x^2$$', 40, 40, 190, 72,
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
    ui.exportImage(2, false, true, false, false, 10, false, false, 'webp', false, 96, 'light', 'diagram')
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
    await ui.actions.get('print').funct()
    check(document.querySelectorAll('#desktop-print img').length === 2, 'print pages')
    ui.hideDialog()
    for (let i=0; i<100 && document.querySelector('.desktop-preview'); i++) await new Promise(resolve=>setTimeout(resolve,20))
    await ui.actions.get('preview').funct()
    if (error) throw error
    const images = document.querySelectorAll('#desktop-print img')
    check(images.length === 2 && images[0].src !== images[1].src, 'print preview pages')
    ui.hideDialog()
    // Fusion keeps the previous controls in the DOM until its exit animation finishes.
    for (let i=0; i<100 && document.querySelector('.desktop-preview'); i++) await new Promise(resolve=>setTimeout(resolve,20))
    check(!document.querySelector('.desktop-preview'), 'print dialog closed')
    await ui.actions.get('exportPdf').funct()
    if (error) throw error
    const [crop, grid, , , notes, selection, fit, copy] = document.querySelectorAll('.desktop-preview input[type=checkbox]')
    check(!copy.checked, 'PDF must not embed XML by default')
    const [from, to, scale, border, across] = document.querySelectorAll('.desktop-preview input[type=number]')
    // Exercise the same bubbling event as a user edit.
    async function refresh(field) {
      const submit = document.querySelector('.desktop-preview .gePrimaryBtn')
      field.dispatchEvent(new Event('input',{bubbles:true}))
      check(submit?.disabled, 'preview refresh started')
      for (let i=0; i<300 && submit.disabled; i++) await new Promise(resolve=>setTimeout(resolve,20))
      check(!submit.disabled, 'preview refresh finished')
    }
    fit.checked = true
    across.value = 2
    await refresh(across)
    check(document.querySelectorAll('#desktop-print img').length === 4, 'fit across two sheets')
    fit.checked = false
    selection.checked = true
    await refresh(selection)
    check(from.disabled && document.querySelectorAll('#desktop-print img').length === 1, 'selection preview')
    selection.checked = false
    from.value = 2
    crop.checked = true
    await refresh(crop)
    const [cropped] = document.querySelectorAll('#desktop-print img')
    check(cropped?.naturalWidth < 200 && cropped.naturalHeight < 100, 'cropped preview')
    from.value = 1
    to.value = 2
    scale.value = 125
    border.value = 12
    grid.checked = true
    notes.checked = true
    await refresh(to)
    const formulaSvg = atob(document.querySelector('#desktop-print img').src.split(',')[1])
    check(formulaSvg.includes('data-mml-node') && formulaSvg.includes('<path'), 'PDF formula SVG')
    copy.checked = true
    document.querySelector('.desktop-preview .gePrimaryBtn').click()
    const pdf = await output()
    const doc = await PDFLib.PDFDocument.load(await pdf.arrayBuffer())
    check(doc.getPageCount() === 2, 'PDF pagination')
    check(doc.getPage(1).node.Annots()?.size() > 0, 'missing note annotation')
    const fonts = doc.context.enumerateIndirectObjects().filter(([, obj]) =>
      obj instanceof PDFLib.PDFDict && obj.get(PDFLib.PDFName.of('Type'))?.toString() === '/Font')
    check(fonts.length, 'PDF has no text fonts')
    for (const [, font] of fonts) {
      const cmap = font.lookup(PDFLib.PDFName.of('ToUnicode'))
      if (!cmap) continue
      const text = new TextDecoder().decode(PDFLib.decodePDFRawStream(cmap).decode())
      check(!/<(?:2f42|2eda)>/i.test(text), 'Chinese search maps 文 or 页 to a radical')
    }
    let rejected = false
    try { await ui.desktopPdf({from:2, to:1}) } catch { rejected = true }
    check(rejected, 'invalid PDF range accepted')
    const partial = await ui.desktopPdf({from:2, to:2, crop:true, embed:true})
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
      check(cell?.value.includes('中文 (A) $$x^2$$') && cell.style.includes(font), 'editable image readback')
    }
    ui.setFileData(xml)
    const saved = ui.getFileData(true)
    const metadata = mxUtils.parseXml(saved).documentElement
    check(metadata.getAttribute('pdfPercent') === '125' && metadata.getAttribute('pdfBorder') === '12'
      && metadata.getAttribute('pdfGrid') === 'true' && metadata.getAttribute('notes') === 'true', 'PDF options')
    const restored = await PDFLib.PDFDocument.load(await ui.desktopPdf({embed:true, xml:saved, restore:true}))
    check(restored.getPage(1).getWidth() === doc.getPage(1).getWidth() &&
      restored.getPage(1).node.Annots()?.size() > 0, 'PDF options on save')
    await invoke('report', {message:'PASS PDF fit, selection, scale, grid, border, notes and resave'})
    const contents = ui.getDiagramTextContent()
    check(contents.includes('中文') && contents.includes('Second'), 'PDF readback')
    await invoke('report', {message:'PASS two-page print preview and editable PDF '+pdf.size})
  } finally {
    window.showSaveFilePicker = originalPicker
    ui.handleError = originalError
  }
}
