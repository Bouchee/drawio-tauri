export async function testMenu(ui, invoke) {
  const graph = ui.editor.graph
  const layer = graph.getDefaultParent()
  const label = '窗口间复制 🎨'
  const check = (ok, step) => { if (!ok) throw new Error('menu: ' + step) }
  check(ui.isOffline() && ui.getNetworkStatus() == null, 'local mode without network warning')
  check(ui.smShareBtn && !ui.smShareBtn.classList.contains('geSmWarning'), 'local share button')
  check(!isLocalStorage && ui.menus.get('language'), 'language menu enabled')
  check(ui.actions.get('scratchpad') && ui.isScratchpadEnabled(), 'scratchpad available')
  for (const id of ['autoBkp','drafts','plugins','googleFonts','desktopZoomIn','desktopZoomOut',
    'desktopResetZoom','openDevTools','exit','newLibrary','openLibrary','website','embedHtml','embedImage',
    'embedSvg','embedIframe','embedNotion','googleDocs','googleSheets','googleSlides','microsoftOffice','liveImage']) {
    check(typeof ui.actions.get(id)?.funct === 'function',id)
  }
  for (const id of ['desktopZoomIn','desktopZoomOut','desktopResetZoom']) await ui.actions.get(id).funct()
  const fullscreen = ui.actions.get('fullscreen')
  check(fullscreen.isVisible() && fullscreen.isSelected() === await invoke('editor_fullscreen',{toggle:false}), 'native fullscreen state')
  check(ui.actions.get('searchHelp').isEnabled(), 'Fusion help search')
  check(ui.getCurrentFile().isRenamable() === !ui.getCurrentFile().fileHandle, 'file-backed title')
  const unit = graph.view.unit
  graph.view.setUnit(unit === mxConstants.POINTS ? mxConstants.INCHES : mxConstants.POINTS)
  check(JSON.parse(localStorage.getItem(mxSettings.key))?.unit === graph.view.unit, 'persist units')
  graph.view.setUnit(unit)
  async function shortcut(settings) {
    for (let i=0; ; i++) {
      try { await invoke('test_menu_key',{settings}); break }
      catch (e) {
        if (String(e) !== 'Wrong focused window' || i >= 20) throw e
        await new Promise(resolve=>setTimeout(resolve,50))
      }
    }
  }
  await shortcut(true)
  for (let i=0; i<40 && !ui.dialog; i++) await new Promise(resolve=>setTimeout(resolve,25))
  check(ui.dialog, 'native Cmd+, in focused window')
  const languages = [...document.querySelectorAll('.geDialog select')].find(
    select => [...select.options].some(option => option.text === '简体中文'))
  check(languages?.options[0].text === mxResources.get('automatic'), 'Fusion language settings')
  check(document.querySelector('.geDialog').textContent.toLowerCase().includes(mxResources.get('spellCheck').toLowerCase()), 'Fusion spell checker')
  ui.hideDialog()
  const send = (type, data) => {
    const event = new Event(type, {bubbles: true, cancelable: true})
    Object.defineProperty(event, 'clipboardData', {value: data})
    return !document.activeElement.dispatchEvent(event)
  }
  async function select(cell) {
    graph.clearSelection()
    // AppKit applies a focus request on a subsequent event-loop turn.
    await shortcut(false)
    for (let i=0; i<40 && !graph.isCellSelected(cell); i++) await new Promise(resolve=>setTimeout(resolve,25))
    check(graph.getSelectionCell() === cell, 'native Cmd+A in focused window')
    await invoke('report',{message:'PASS native Cmd+A'})
  }
  const data = new DataTransfer()
  const field = document.createElement('input')
  field.value = 'editing'
  document.body.appendChild(field)
  field.focus()
  window.desktopMenu('selectAll')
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
      check(refusal?.includes('不支持此链接类型'), 'native link policy')
    } finally { ui.handleError = handleError }
    await invoke('report',{message:'PASS focus fonts and external link policy'})
    const cell = graph.insertVertex(layer, null, label, 20, 20, 140, 45)
    const spell = ui.actions.get('spellCheck')
    const previous = localStorage.getItem('desktop.spellCheck')
    try {
      for (const enabled of [false, true]) {
        if (spell.isSelected() !== enabled) spell.funct()
        graph.startEditingAtCell(cell)
        check(graph.cellEditor.textarea.spellcheck === enabled, 'label spellcheck')
        check(localStorage.getItem('desktop.spellCheck') === (enabled ? '1' : '0'), 'persist spellcheck')
        graph.stopEditing(true)
      }
    } finally {
      if (previous == null) localStorage.removeItem('desktop.spellCheck')
      else localStorage.setItem('desktop.spellCheck', previous)
    }
    await select(cell)
    const extra = Array.from({length:49},(_,i) =>
      graph.insertVertex(layer,null,'zoom'+i,190 + i%7*60,20 + Math.floor(i/7)*40,50,30))
    const cells = [cell,...extra]
    const view = graph.view
    const scale = view.scale
    const selected = graph.selectionCellsHandler
    graph.setSelectionCells(cells)
    check(selected.multiSelectionHandler != null, 'large selection shares handles')
    view.setScale(scale * 1.3)
    check(selected.multiSelectionHandler && graph.getSelectionCount() === cells.length &&
      Math.abs(view.getState(cell).width - cell.geometry.width * view.scale) < 2, 'zoom selection')
    view.setScale(scale)
    graph.moveCells(cells,5,5)
    check(cell.geometry.x === 25 && extra[0].geometry.x === 195, 'move after zoom')
    ui.actions.get('undo').funct()
    check(cell.geometry.x === 20 && extra[0].geometry.x === 190, 'undo move after zoom')
    graph.setSelectionCell(cell)
    check(!selected.multiSelectionHandler && selected.getHandler(cell).sizers.length > 0, 'restore single handles')
    graph.removeCells(extra)
    graph.setSelectionCell(cell)
    await invoke('report',{message:'PASS zoom handles, move and undo'})
    const bytes = await window.desktopMenu('copyAsImage')
    check(new Uint8Array(bytes).slice(0, 4).join(',') === '137,80,78,71', 'AppKit PNG')
    const image = new DataTransfer()
    image.setData('text/html', '<span>placeholder</span>')
    image.items.add(new File([bytes], 'clipboard.png', {type: 'image/png'}))
    check(send('paste', image), 'capture image paste')
    for (let i=0; i<100 && graph.getChildVertices(layer).length < 2; i++) {
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    const bitmap = graph.getChildVertices(layer).find(c => c !== cell)
    check(bitmap && graph.getCellStyle(bitmap).image?.startsWith('data:image/png'), 'paste PNG instead of HTML')
    graph.removeCells([bitmap])
    graph.setSelectionCell(cell)
    await invoke('report', {message: 'PASS private AppKit PNG copy and image paste'})
    check(send('copy', data), 'capture copy')
    const text = data.getData('text/plain')
    check(text.includes('mxGraphModel') && text.includes(label), 'diagram XML')
    await invoke('test_clipboard', {text})
    check(send('cut', data) && !graph.model.contains(cell), 'cut')
    window.desktopMenu('undo')
    check(graph.model.contains(cell), 'undo')
    window.desktopMenu('redo')
    check(!graph.model.contains(cell), 'redo')
    await invoke('report', {message: 'PASS menu copy'})
  } else {
    data.setData('text/plain', await invoke('test_clipboard', {text: null}))
    check(send('paste', data), 'capture paste')
    const pasted = graph.getSelectionCell()
    check(pasted?.value === label && pasted.geometry.width === 140, 'AppKit cross-window graph')
    await select(pasted)
    data.setData('text/plain', '纯文本')
    check(send('paste', data) && pasted.value === '纯文本', 'plain text label')
    graph.removeCells([pasted])
    await invoke('report', {message: 'PASS menu paste'})
  }
}
