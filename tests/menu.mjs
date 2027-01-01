export async function testMenu(ui, invoke) {
  const graph = ui.editor.graph
  const layer = graph.getDefaultParent()
  const label = '窗口间复制 🎨'
  const check = (ok, step) => { if (!ok) throw new Error('menu: ' + step) }
  check(!ui.isExternalDataComms() && !ui.getAiModels().length && ui.getAppVersion() === EditorUi.VERSION, 'official desktop defaults')
  check(Editor.getFeaturePlatform() === 'desktop','desktop feature defaults')
  check(ui.isOffline() && ui.getNetworkStatus() == null, 'local mode without network warning')
  check(ui.smShareBtn && !ui.smShareBtn.classList.contains('geSmWarning'), 'local share button')
  check(!isLocalStorage && ui.menus.get('language'), 'language menu enabled')
  check(ui.actions.get('scratchpad') && ui.isScratchpadEnabled(), 'scratchpad available')
  if (mxClient.IS_WIN && Editor.isSimpleModern()) {
    const hint = document.createElement('div')
    hint.className = 'geHint'
    graph.container.appendChild(hint)
    try {
      graph.setHintValues(hint,'position',{x:12,y:34})
      check(hint.textContent.includes('12') && hint.textContent.includes('34') &&
        getComputedStyle(hint).backdropFilter === 'none','solid Fusion drag coordinates')
    } finally { hint.remove() }
  }
  const menuLabels = id => {
    const popup = new mxPopupMenu(() => {})
    popup.showDisabled = true
    try {
      ui.menus.get(id).funct(popup,null)
      return Array.from(popup.tbody.rows,row => row.cells[1]?.textContent)
    } finally { popup.destroy() }
  }
  const help = menuLabels('help')
  for (const id of ['autoBkp','drafts','plugins','googleFonts','desktopZoomIn','desktopZoomOut',
    'desktopResetZoom','openDevTools','exit','newLibrary','openLibrary','website','embedHtml','embedImage',
    'embedSvg','embedIframe','embedNotion','googleDocs','googleSheets','googleSlides','microsoftOffice','liveImage']) {
    check(typeof ui.actions.get(id)?.funct === 'function',id)
  }
  for (const id of ['openFrom','importFrom','openLibraryFrom']) {
    check(!ui.actions.get(id+'Url') && menuLabels(id).filter(label => label === mxResources.get('url')+'...').length === 1,id)
  }
  check(!ui.actions.get('dataSources') && !ui.actions.get('refreshDataSources'),'desktop data source policy')
  check(!menuLabels('currentPage').includes(mxResources.get('openInNewWindow')),'desktop page menu')
  for (const id of ['extras','simpleSettings','allSettings']) {
    const labels = menuLabels(id)
    const order = ['googleFonts','spellCheck','autoBkp','drafts','plugins','configuration']
    let last = -1
    for (const key of order) {
      const label = ui.actions.get(key).getTitle()
      const pos = labels.indexOf(label)
      check(pos > last && labels.lastIndexOf(label) === pos,id+' '+key)
      last = pos
    }
  }
  if (mxClient.IS_MAC) {
    const rows = Object.create(null)
    const tree = ui.menus.createAppMenus(rows)
    const entry = window.desktopMenus.readMenus({menus:tree,layout:'mac'})
    check(entry.menus.map(m => m.key).join(' ') === 'file edit view arrange help','upstream Fusion menu order')
    check(entry.settings?.key === 'simpleSettings' && rows['edit/selectAll']?.activate,'native settings and selection')
    const file = entry.menus[0].items
    check(file.find(item => item.key === 'synchronize').enabled === !!ui.getCurrentFile()?.fileHandle,'sync follows file binding')
    check(file.find(item => item.key === 'exportAs').items.some(item => item.key === 'embed'),'nested Embed')
    check(!entry.menus[0].items.some(item => item.key === 'exit'),'no duplicate Quit')
    await invoke('report',{message:'PASS upstream Fusion menu structure'})
  }
  const canvasScale = graph.view.scale
  for (const id of ['desktopZoomIn','desktopZoomOut','desktopResetZoom']) {
    const handler = ui[id]
    let pending
    ui[id] = () => pending = handler()
    try { window.desktopMenu(id) } finally { ui[id] = handler }
    check(pending instanceof Promise, id + ' dispatched to WebView')
    await pending
    check(graph.view.scale === canvasScale, id + ' preserves canvas zoom')
  }
  const fullscreen = ui.actions.get('fullscreen')
  check(fullscreen.isVisible() && fullscreen.isSelected() === await invoke('editor_fullscreen',{toggle:false}), 'native fullscreen state')
  check(!EmbedDialog.showPreviewOption && !EditDiagramDialog.showNewWindowOption &&
    !PrintDialog.previewEnabled, 'upstream desktop dialogs')
  check(ui.editor.diagramFileTypes.filter(t => t.extension === 'pdf').length === 1, 'PDF file type')
  check(ui.createFileSystemFilters('pdf')[0].extensions[0] === 'pdf', 'prefer current file type')
  check(ui.createLibraryFileSystemFilters()[0].extensions.join(',') === 'drawiolib,xml','library filters')
  check(ui.normalizeFilename('v1.2') === 'v1.2.drawio' && ui.normalizeFilename('图纸.pdf') === '图纸.pdf', 'desktop extensions')
  check(ui.getBaseFilename.call({getCurrentFile:()=>({getTitle:()=>'工作.drawio.PDF'})},true) === '工作','PDF export basename')
  check(window.desktopIsUnsaved({isModified:()=>false,pdfSaves:[{modified:true}]}), 'pending PDF saves')
  const searchHelp = ui.actions.get('searchHelp')
  check(searchHelp.isEnabled() && help[0] === searchHelp.getTitle(), 'Fusion help search')
  check(!ui.getCurrentFile().isRenamable(), 'desktop title')
  const unit = graph.view.unit
  graph.view.setUnit(unit === mxConstants.POINTS ? mxConstants.INCHES : mxConstants.POINTS)
  check(JSON.parse(localStorage.getItem(mxSettings.key))?.unit === graph.view.unit, 'persist units')
  graph.view.setUnit(unit)
  async function shortcut(settings,enabled = true) {
    if (mxClient.IS_WIN) {
      if (!settings) return window.desktopMenu('selectAll')
      const action = ui.actions.get('simpleSettings')
      check(menuLabels('simpleMore').includes(action.getTitle()) && action.isEnabled(), 'Fusion settings entry')
      return action.funct()
    }
    for (let i=0; ; i++) {
      try {
        check(await invoke('test_menu_key',{settings}) === enabled,'native menu enabled state')
        break
      }
      catch (e) {
        if (String(e) !== 'Wrong focused window' || i >= 20) throw e
        await new Promise(resolve=>setTimeout(resolve,50))
      }
    }
  }
  async function openSettings() {
    await shortcut(true)
    for (let i=0; i<40 && !ui.dialog; i++) await new Promise(resolve=>setTimeout(resolve,25))
    check(ui.dialogs?.length === 1, 'one settings dialog in focused window')
  }
  async function waitForCanvas() {
    // Fusion keeps the modal overlay during its closing animation.
    const blocked = () => mxClient.IS_MAC ? ui.isAppMenuBlocked() : ui.dialog || ui.spinner.active || ui.isBehindModal(graph.container)
    for (let i=0; i<40 && blocked(); i++) await new Promise(resolve=>setTimeout(resolve,25))
    check(!blocked(), 'dialog released canvas keyboard focus')
  }
  // The Windows editor uses Fusion's More menu. Only macOS has a native Settings shortcut.
  if (mxClient.IS_WIN) {
    const hidden = Menus.prototype.hiddenMenuItems
    try {
      Menus.prototype.hiddenMenuItems = {...hidden,simpleSettings:true}
      check(!menuLabels('simpleMore').includes(ui.actions.get('simpleSettings').getTitle()), 'hidden Fusion settings')
    } finally { Menus.prototype.hiddenMenuItems = hidden }
  }
  await openSettings()
  const languages = [...document.querySelectorAll('.geDialog select')].find(
    select => [...select.options].some(option => option.text === '简体中文'))
  check(languages?.options[0].text === mxResources.get('automatic'), 'Fusion language settings')
  check(document.querySelector('.geDialog').textContent.toLowerCase().includes(mxResources.get('spellCheck').toLowerCase()), 'Fusion spell checker')
  ui.hideDialog()
  if (mxClient.IS_MAC) {
    const hidden = Menus.prototype.hiddenMenuItems
    try {
      await waitForCanvas()
      Menus.prototype.hiddenMenuItems = {...hidden,simpleSettings:true}
      ui.updateAppMenu()
      await openSettings()
      check([...ui.dialog.container.querySelectorAll('[role=tab]')].some(tab => tab.textContent === mxResources.get('formatJson')),
        'hidden theme settings open Configuration')
      ui.hideDialog()
      await waitForCanvas()
      Menus.prototype.hiddenMenuItems.configuration = true
      ui.updateAppMenu()
      await shortcut(true,false)
      check(!ui.dialog, 'hidden settings stay closed')
      await invoke('report',{message:'PASS native Cmd+, settings, configuration and disabled'})
    } finally {
      Menus.prototype.hiddenMenuItems = hidden
      ui.updateAppMenu()
    }
  }
  const send = (type, data) => {
    const event = new Event(type, {bubbles: true, cancelable: true})
    Object.defineProperty(event, 'clipboardData', {value: data})
    return !document.activeElement.dispatchEvent(event)
  }
  async function select(cell) {
    graph.clearSelection()
    await waitForCanvas()
    // AppKit applies a focus request on a subsequent event-loop turn.
    await shortcut(false)
    for (let i=0; i<40 && !graph.isCellSelected(cell); i++) await new Promise(resolve=>setTimeout(resolve,25))
    check(graph.getSelectionCell() === cell, 'select all in focused window')
    await invoke('report',{message:mxClient.IS_MAC ? 'PASS native Cmd+A' : 'PASS Fusion select all'})
  }
  const data = new DataTransfer()
  const field = document.createElement('input')
  field.value = 'editing'
  document.body.appendChild(field)
  field.focus()
  window.desktopMenu(mxClient.IS_MAC ? 'edit/selectAll' : 'selectAll')
  check(field.selectionStart === 0 && field.selectionEnd === field.value.length, 'text selection')
  check(!send('copy', data), 'leave native text editing alone')
  check(!send('paste', data), 'leave paste in focused input alone')
  field.remove()
  graph.container.focus()
  check(graph.getChildVertices(layer).length === 0, 'expected a blank test diagram')
  if (window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label === 'main') {
    const before = Editor.localFonts
    window.dispatchEvent(new Event('focus'))
    for (let i=0; i<80 && Editor.localFonts === before; i++) await new Promise(resolve=>setTimeout(resolve,25))
    check(Editor.localFonts !== before && Editor.localFonts?.length, 'refresh fonts on focus')
    const handleError = ui.handleError
    let refusal
    try {
      ui.handleError = e => { refusal = e.message }
      // The native policy rejects URLs with a username before showing a dialog.
      check(graph.openLink('https://user@example.org') === window, 'route external links')
      for (let i=0; i<80 && !refusal; i++) await new Promise(resolve=>setTimeout(resolve,25))
      check(!!refusal && refusal === mxResources.get('invalidPublicUrl'), 'native link policy')
    } finally { ui.handleError = handleError }
    await invoke('report',{message:'PASS focus fonts and external link policy'})
    const picker = window.showOpenFilePicker
    try {
      const model = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="embedded" vertex="1" parent="1"><mxGeometry width="35" height="15" as="geometry"/></mxCell></root></mxGraphModel>'
      for (const embedded of [false,true]) {
        const content = embedded ? ' content="'+encodeURIComponent(model)+'"' : ''
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30"'+content+'><rect width="30" height="20"/></svg>'
        let releases = 0
        window.showOpenFilePicker = async () => [{
          getFile:async () => new File([svg],'shape.SVG',{type:'image/svg+xml'}),release:() => releases++
        }]
        await ui.actions.get('import').funct()
        for (let i=0; i<100 && !graph.getSelectionCell(); i++) await new Promise(resolve=>setTimeout(resolve,25))
        const imported = graph.getSelectionCell()
        check(releases === 1 && imported && (embedded ? imported.value === 'embedded' :
          graph.getCellStyle(imported).shape === 'image' && imported.geometry.width === 60 && imported.geometry.height === 30),
          'SVG import preserves '+(embedded ? 'embedded diagram' : 'viewport'))
        graph.removeCells([imported])
        graph.clearSelection()
      }
    } finally { window.showOpenFilePicker = picker }
    const cell = graph.insertVertex(layer, null, label, 20, 20, 140, 45)
    const spell = ui.actions.get('spellCheck')
    const previous = localStorage.getItem('desktop.spellCheck')
    const alert = ui.alert
    let notice
    ui.alert = message => { notice = message }
    try {
      const initial = spell.isSelected()
      for (const enabled of [!initial, initial]) {
        notice = null
        spell.funct()
        check(notice === mxResources.get('restartForChangeRequired'), 'desktop spell check notice')
        graph.startEditingAtCell(cell)
        check(graph.cellEditor.textarea.spellcheck === enabled, 'label spellcheck')
        check(localStorage.getItem('desktop.spellCheck') === (enabled ? '1' : '0'), 'persist spellcheck')
        graph.stopEditing(true)
      }
    } finally {
      ui.alert = alert
      if (previous == null) localStorage.removeItem('desktop.spellCheck')
      else localStorage.setItem('desktop.spellCheck', previous)
    }
    graph.startEditingAtCell(cell)
    ui.actions.get('undo').funct()
    check(graph.isEditing() && graph.model.contains(cell) && cell.value === label, 'empty label undo stays in text')
    graph.stopEditing(true)
    await select(cell)
    const writeImage = ui.writeImageToClipboardAsync
    let pendingImage
    ui.writeImageToClipboardAsync = function(...args) {
      // Keep the PNG in memory on Windows. AppKit uses a private test pasteboard.
      pendingImage = mxClient.IS_WIN
        ? new Promise(args[0]).then(url => fetch(url)).then(response => response.arrayBuffer())
        : writeImage.apply(this,args)
      return pendingImage
    }
    try { window.desktopMenu('copyAsImage') }
    finally { ui.writeImageToClipboardAsync = writeImage }
    check(pendingImage, 'upstream copyAsImage action dispatched')
    const bytes = await pendingImage
    check(new Uint8Array(bytes).slice(0, 4).join(',') === '137,80,78,71', 'PNG signature')
    const xml = mxUtils.getXml(graph.encodeCells([cell]))
    const declared = '  <?xml version="1.0"?>\n'+xml
    for (const text of [xml, '  '+xml, declared, encodeURIComponent(declared)]) {
      const mixed = new DataTransfer()
      mixed.setData('text/html', '<b>placeholder</b>')
      mixed.setData('text/plain', text)
      mixed.items.add(new File([bytes], 'preview.png', {type: 'image/png'}))
      check(send('paste', mixed), 'capture mixed clipboard')
      const copy = graph.getChildVertices(layer).find(c => c !== cell)
      check(copy?.value === label && copy.geometry.width === cell.geometry.width, 'prefer graph over preview')
      graph.removeCells([copy])
      graph.setSelectionCell(cell)
    }
    const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const handle = ui.handleError
    let refused = false
    try {
      Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
        writeText: async () => { throw Error('test refusal') }
      }})
      ui.handleError = error => { refused = error.message === 'test refusal' }
      const file = ui.getCurrentFile()
      const editable = file.editable
      const style = graph.model.getStyle(cell)
      try {
        // Permission can change before the descriptor event disables the graph.
        file.editable = false
        check(graph.isEnabled() && !file.isEditable(), 'stale enabled canvas')
        await window.checkLiveBusy('read-only file')
        await ui.actions.get('cut').funct()
        const copy = new DataTransfer()
        check(send('copy',copy) && copy.getData('text/plain').includes(label), 'read-only copy')
        send('paste',copy)
        check(!refused && graph.getChildVertices(layer).length === 1, 'read-only clipboard')
        file.editable = editable
        graph.setCellStyles('deletable','0',[cell])
        await ui.actions.get('cut').funct()
        check(!refused && graph.model.contains(cell), 'non-deletable cut')
      } finally {
        file.editable = editable
        graph.model.setStyle(cell,style)
      }
      await ui.actions.get('cut').funct()
      check(refused && graph.model.contains(cell), 'refused cut keeps the selection')
      let finish
      navigator.clipboard.writeText = xml => new Promise(resolve => {
        check(xml === mxUtils.getXml(graph.encodeCells([cell])), 'cut XML')
        finish = resolve
      })
      const pending = ui.actions.get('cut').funct()
      check(finish && graph.model.contains(cell), 'cut waits for clipboard')
      graph.model.setValue(cell,label+'!')
      finish()
      await pending
      check(graph.model.contains(cell), 'edit during cut preserves cell')
      graph.model.setValue(cell,label)
    } finally {
      ui.handleError = handle
      if (old) Object.defineProperty(navigator, 'clipboard', old)
      else delete navigator.clipboard
    }
    const image = new DataTransfer()
    image.setData('text/html', '<span>placeholder</span>')
    image.setData('text/plain', '<mxGraphModel')
    image.items.add(new File([bytes], 'clipboard.png', {type: 'image/png'}))
    check(send('paste', image), 'capture image paste')
    for (let i=0; i<100 && graph.getChildVertices(layer).length < 2; i++) {
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    const bitmap = graph.getChildVertices(layer).find(c => c !== cell)
    check(bitmap && graph.getCellStyle(bitmap).image?.startsWith('data:image/png'), 'paste PNG instead of HTML')
    graph.removeCells([bitmap])
    graph.setSelectionCell(cell)
    await invoke('report', {message: 'PASS PNG copy and image paste'})
    check(send('copy', data), 'capture copy')
    const text = data.getData('text/plain')
    check(text.includes('mxGraphModel') && text.includes(label), 'diagram XML')
    if (mxClient.IS_MAC) await invoke('test_clipboard', {text})
    else localStorage.setItem('smoke.clipboard',text)
    check(send('cut', data) && !graph.model.contains(cell), 'cut')
    window.desktopMenu('undo')
    check(graph.model.contains(cell), 'undo')
    window.desktopMenu('redo')
    check(!graph.model.contains(cell), 'redo')
    await invoke('report', {message: 'PASS menu copy'})
  } else {
    data.setData('text/plain', mxClient.IS_MAC ? await invoke('test_clipboard', {text: null}) : localStorage.getItem('smoke.clipboard'))
    if (mxClient.IS_WIN) localStorage.removeItem('smoke.clipboard')
    check(send('paste', data), 'capture paste')
    const pasted = graph.getSelectionCell()
    check(pasted?.value === label && pasted.geometry.width === 140, 'cross-window graph')
    await select(pasted)
    data.setData('text/plain', '纯文本')
    check(send('paste', data) && pasted.value === '纯文本', 'plain text label')
    graph.removeCells([pasted])
    await invoke('report', {message: 'PASS menu paste'})
  }
}
