window.installMenu = ui => {
  const windows = location.hostname === 'tauri.localhost'
  const graph = ui.editor.graph
  const invoke = window.__TAURI__.core.invoke
  const editingText = () => {
    const el = document.activeElement
    return graph.isEditing() || (el && el !== ui.clipboardElt && el !== ui.typingShim && ui.isTextInputElement(el))
  }
  const openWindow = (command,args) => invoke(command,args).catch(error => ui.handleError({message: String(error)}))
  // WebKit blocks window.open. Send only the document data, never the source handle.
  ui.actions.get('makeCopy').funct = () => {
    const file = ui.getCurrentFile()
    if (!file) return
    graph.stopEditing(false)
    const copy = {title:ui.getCopyFilename(file),xml:ui.getFileData(true)}
    return invoke('new_window',{copy}).catch(error => ui.handleError({message:String(error)}))
  }
  const newDiagram = ui.actions.get('new').funct
  ui.actions.get('new').funct = () => ui.getCurrentFile() ? openWindow('new_window') : newDiagram()
  ui.actions.get('open').funct = () => openWindow('open_window',{source:ui.getCurrentFile()?.fileHandle?.id ?? null})
  // The Windows desktop File menu closes the document, not the window.
  const confirmDiscard = () => new Promise(resolve => ui.confirm(
    mxResources.get('allChangesLost'), () => resolve('cancel'), () => resolve('discard'),
    mxResources.get('cancel'), mxResources.get('discardChanges'), null,
    () => setTimeout(() => resolve('cancel'), 0)))
  ui.openRecent = async path => {
    const entry = await invoke('open_recent',{path})
    if (!await window.desktopClose(true,confirmDiscard)) {
      await invoke('release_document',{id:entry.id})
      return
    }
    await window.desktopOpen(entry)
  }
  ui.actions.get('close').funct = () => window.desktopClose(true, windows ? confirmDiscard : null)
  ui.actions.addAction('newLibrary...', () => ui.showLibraryDialog(null,null,null,null,App.MODE_DEVICE))
  ui.actions.addAction('openLibrary...', () => ui.pickLibrary(App.MODE_DEVICE))
  ui.actions.addAction('exit', () => openWindow('quit_editors'))
  ui.actions.addAction('openDevTools', () => openWindow('developer_tools'))
  ui.actions.addAction('website...', () => graph.openLink('https://www.drawio.com'))
  const fullscreen = ui.actions.get('fullscreen')
  let active = false
  const syncFullscreen = toggle => invoke('editor_fullscreen',{toggle})
    .then(value => { active = value })
    .catch(error => ui.handleError({message:String(error)}))
  fullscreen.visible = true
  fullscreen.funct = () => syncFullscreen(true)
  fullscreen.setSelectedCallback(() => active)
  window.addEventListener('resize', () => syncFullscreen(false))
  syncFullscreen(false)
  const steps = [0.25,0.33,0.5,0.67,0.75,0.8,0.9,1,1.1,1.25,1.5,1.75,2,2.5,3,4,5]
  let zoom = window.initialInterfaceZoom ?? 1
  const scaleTo = scale => {
    zoom = scale
    return invoke('interface_zoom',{scale}).catch(error => ui.handleError({message:String(error)}))
  }
  ui.actions.put('desktopZoomIn',new Action('zoomIn',() => scaleTo(steps.find(x => x > zoom + 0.01) ?? 5)))
  ui.actions.put('desktopZoomOut',new Action('zoomOut',() => scaleTo(steps.findLast(x => x < zoom - 0.01) ?? 0.25)))
  ui.actions.put('desktopResetZoom',new Action('actualSize',() => scaleTo(1)))
  ui.actions.get('import').funct = async () => {
    let handle
    try {
      ;[handle] = await window.showOpenFilePicker({purpose:'import'})
      ui.importFiles([await handle.getFile(true)],null,null,ui.maxImageSize)
    } catch (error) {
      if (error?.name !== 'AbortError') ui.handleError({message:String(error)})
    } finally { await handle?.release() }
  }
  for (const [id,key] of Object.entries({new:'N',open:'O',turn:'R'})) {
    ui.actions.get(id).shortcut = Editor.ctrlKey + '+' + key
  }
  const menus = ui.menus
  ui.actions.get('support').funct = () => ui.openLink('https://github.com/jgraph/drawio-desktop/wiki/Getting-Support')
  ui.isSimpleHelpSearchAvailable = () => !!ui.isSimpleOmnibox?.()
  menus.put('help',new Menu((menu,parent) => {
    if (ui.isSimpleHelpSearchAvailable()) menus.addMenuItem(menu,'searchHelp',parent)
    else menu.addItem(mxResources.get('searchHelp')+'...',null,() => {
      const dialog = new FilenameDialog(ui,'',mxResources.get('search'),term => {
        if (term.trim()) ui.searchHelp(term.trim())
      },mxResources.get('searchHelp'))
      ui.showDialog(dialog.container,320,80,true,true)
      dialog.init()
    },parent)
    menus.addMenuItems(menu,['-','keyboardShortcuts','quickStart','website','support','-',
      'desktopResetZoom','desktopZoomIn','desktopZoomOut','-','openDevTools','-','about'],parent)
  }))
  menus.put('file',new Menu((menu,parent) => {
    menus.addMenuItems(menu,['new','open'],parent)
    menus.addSubmenu('openRecent',menu,parent)
    if (windows) menus.addMenuItem(menu,'recoverBackup',parent)
    menus.addMenuItems(menu,['-','synchronize','-','save','saveAs',...(windows ? [] : ['makeCopy']),'-','import'],parent)
    if (!windows || !(ui.simpleFileMenu && Editor.isSimpleModern() && ui.actions.get('simpleExport'))) {
      menus.addLastExportItem?.(menu,parent)
    }
    menus.addSubmenu('exportAs',menu,parent)
    if (windows) menu.addSeparator(parent)
    menus.addSubmenu('embed',menu,parent)
    menus.addMenuItems(menu,['presentationMode','-','newLibrary','openLibrary'],parent)
    if (!windows || (ui.getCurrentFile() && ui.fileNode)) menus.addMenuItems(menu,['-','properties'],parent)
    if (windows) menu.addSeparator(parent)
    menus.addMenuItems(menu,['pageSetup',...(windows ? [] : ['preview']),'print','-','close','-','exit'],parent)
  }))
  const exportMenu = menus.get('exportAs')
  const populateExport = exportMenu.funct
  exportMenu.funct = function(menu,parent) {
    populateExport.apply(this,arguments)
    menus.addSubmenu('embed',menu,parent)
  }
  const settings = () => ['simpleSettings','configuration'].map(id => ui.actions.get(id))
    .find(action => action?.isVisible() && action.isEnabled())
  window.desktopMenu = command => {
    if (editingText() && ['undo', 'redo', 'selectAll'].includes(command)) {
      return document.execCommand(command)
    }
    if (ui.dialog) return
    if (command === 'settings') return settings()?.funct()
    if (command === 'pdfAutosave') return ui.desktopPdfAutosave()
    if (command === 'fontBook') return openWindow('font_book')
    if (command === 'new') return openWindow('new_window')
    const action = ui.actions.get(command)
    if (action?.isEnabled()) return action.funct()
  }

  if (windows) {
    // A fresh blank editor has no pending edits. Subsequent status belongs to DrawioFile.
    const blank = ui.getCurrentFile()
    if (blank && !blank.fileHandle && ui.isCurrentPageEmpty()) {
      ui.updateStatus(() => {
        if (ui.getCurrentFile() === blank && !blank.isModified() && !blank.savingFile &&
            !blank.inConflictState && !ui.fileLoadedError) blank.addAllSavedStatus()
      })
    }
    // Reuse the editor key map so a shortcut has only one dispatch path.
    ui.keyHandler.bindAction(78, true, 'new')
    ui.keyHandler.bindAction(79, true, 'open')
  } else {
    // Keep the application-wide menu in sync with the focused editor.
    const toggles = ['grid', 'guides']
    const dynamic = ['undo', 'redo', 'duplicate', 'group', 'ungroup', 'copyAsImage', ...toggles]
    let pending = false
    function syncMenu() {
      if (pending) return
      pending = true
      queueMicrotask(() => {
        pending = false
        const text = editingText()
        const enabled = dynamic.filter(id => text
          ? id === 'undo' || id === 'redo'
          : !ui.dialog && ui.actions.get(id)?.isEnabled())
        if (!ui.dialog && settings()) enabled.push('settings')
        const checked = toggles.filter(id => ui.actions.get(id)?.isSelected())
        invoke('update_menu', {enabled, checked}).catch(console.error)
      })
    }
    for (const id of dynamic) ui.actions.get(id)?.addListener('stateChanged', syncMenu)
    ui.addListener('gridEnabledChanged', syncMenu)
    ui.addListener('guidesEnabledChanged', syncMenu)
    ui.editor.addListener('fileLoaded', syncMenu)
    ui.editor.addListener('showDialog', syncMenu)
    ui.editor.addListener('hideDialog', syncMenu)
    window.addEventListener('focus', syncMenu)
    document.addEventListener('focusin', syncMenu)
    document.addEventListener('focusout', syncMenu)
    syncMenu()
  }

  // Leave normal Cmd+C editable. Use AppKit for PNG because canvas rendering
  // can outlive the user gesture required by WKWebView's clipboard API.
  ui.copyImage = async (cells, xml, scale = 4, border = 10, transparent, theme) => {
    try {
      const canvas = await new Promise((resolve, reject) => ui.editor.exportToCanvas(
        resolve, null, null, null, reject, null, null, scale ?? 4,
        transparent ?? (graph.background == null || graph.background === mxConstants.NONE),
        null, null, null, border ?? 10, null, null, theme ?? (Editor.isDarkMode() ? 'dark' : 'light'),
        null, cells.length ? cells : null))
      const data = ui.createImageDataUri(canvas, xml, 'png').split(',')[1]
      if (windows) {
        const png = new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], {type:'image/png'})
        return await navigator.clipboard.write([new ClipboardItem({'image/png':png})])
      }
      return await invoke('copy_png', {data})
    } catch (error) {
      ui.handleError({message: error?.message || String(error)})
    }
  }
  ui.actions.get('copyAsImage').funct = () => ui.copyImage(
    mxUtils.sortCells(graph.model.getTopmostCells(graph.getSelectionCells())))

  // Cocoa can dispatch a menu click without the Meta keydown that arms draw.io's clipboard element.
  const canvas = () => !ui.dialog && !editingText() && graph.isEnabled() && !graph.isMouseDown
  for (const type of ['beforecopy', 'beforecut', 'beforepaste']) {
    document.addEventListener(type, event => {
      if (canvas() && (type === 'beforepaste' || !graph.isSelectionEmpty())) event.preventDefault()
    }, true)
  }
  for (const type of ['copy', 'cut']) {
    document.addEventListener(type, event => {
      if (!canvas() || !event.clipboardData || graph.isSelectionEmpty()) return
      event.stopImmediatePropagation()
      const cut = type === 'cut'
      let cells = graph.getSelectionCells()
      if (cut) cells = graph.getCutCells(cells)
      cells = mxUtils.sortCells(graph.getExportableCells(graph.model.getTopmostCells(cells)))
      if (!cells.length) return
      const xml = mxUtils.getXml(graph.encodeCells(cells))
      event.clipboardData.setData('text/plain', xml)
      event.preventDefault()
      mxClipboard.copy(graph, cells)
      graph.lastPasteXml = cut ? null : xml
      graph.pasteCounter = 0
      if (cut) graph.removeCells(cells, false)
    }, true)
  }
  document.addEventListener('paste', event => {
    if (!canvas() || !event.clipboardData) return
    event.stopImmediatePropagation()
    event.preventDefault()
    // Office can supply an HTML placeholder alongside a real bitmap.
    const image = Array.from(event.clipboardData.files).find(file => /^image\/(png|jpeg)$/i.test(file.type))
    if (image && !/^(<|%3C)(mxGraphModel|mxfile)/i.test(event.clipboardData.getData('text/plain'))) {
      const point = graph.getInsertPoint()
      return ui.importFiles([image], point.x, point.y, ui.maxImageSize)
    }
    ui.pasteCells(event, document.createElement('div'), true, true)
  }, true)
}
