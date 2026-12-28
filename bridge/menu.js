function installTauriActions(ui,windows,openWindow) {
  // The Windows desktop File menu closes the document, not the window.
  const confirmDiscard = () => new Promise(resolve => ui.confirm(
    mxResources.get('allChangesLost'), () => resolve('cancel'), () => resolve('discard'),
    mxResources.get('cancel'), mxResources.get('discardChanges'), null,
    () => setTimeout(() => resolve('cancel'), 0)))
  ui.pickFile = () => window.desktopClose(true,confirmDiscard,{})
  ui.actions.get('open').funct = ui.pickFile
  ui.openRecent = path => window.desktopClose(true,confirmDiscard,{path})
  ui.actions.get('close').funct = () => window.desktopClose(true, windows ? confirmDiscard : null)
  ui.actions.addAction('exit', () => openWindow('quit_editors'))
  ui.openDevTools = () => openWindow('developer_tools')
  window.installDesktopActions.call(ui,ui,() => openWindow('new_window'))
  ui.actions.get('import').funct = async () => {
    const current = ui.getCurrentFile()
    if (!current) return
    const checkFile = () => {
      if (ui.getCurrentFile() !== current) throw Error(mxResources.get('fileChanged'))
    }
    let handle
    try {
      ;[handle] = await window.showOpenFilePicker({purpose:'import'})
      checkFile()
      const file = await handle.getFile(true)
      checkFile()
      if (!/\.svg$/i.test(file.name)) return await ui.importFiles([file],null,null,ui.maxImageSize)
      const data = await file.text()
      checkFile()
      if (ui.spinner.spin(document.body,mxResources.get('loading'))) {
        try { window.importDesktopSvg(ui,current,file.name,data) }
        catch (e) { ui.spinner.stop(); throw e }
      }
    } catch (error) {
      if (error?.name !== 'AbortError') ui.handleError({message:String(error)})
    } finally { await handle?.release() }
  }
}

window.installMenu = (ui,busy) => {
  const native = window.nativePreview === true
  const windows = location.hostname === 'tauri.localhost'
  const graph = ui.editor.graph
  const invoke = window.desktop.invoke
  const editingText = () => {
    const el = document.activeElement
    return graph.isEditing() || (el && el !== ui.clipboardElt && el !== ui.typingShim && ui.isTextInputElement(el))
  }
  const openWindow = (command,args) => invoke(command,args).catch(error => ui.handleError({message: String(error)}))
  if (!native) installTauriActions(ui,windows,openWindow)
  if (windows) window.installDesktopFileKeys(ui)
  // Fusion falls back to undoing the diagram when the label has no text undo left.
  const undo = ui.actions.get('undo')
  const undoDiagram = undo.funct
  undo.funct = function() {
    if (graph.isEditing()) return document.execCommand('undo')
    return undoDiagram.apply(this,arguments)
  }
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
  let zoom = window.initialInterfaceZoom ?? 1
  const scaleTo = direction => {
    const scale = window.desktopMenus.getZoomFactor(zoom,direction)
    zoom = scale
    return invoke('interface_zoom',{scale}).catch(error => ui.handleError({message:String(error)}))
  }
  ui.desktopZoomIn = () => scaleTo(1)
  ui.desktopZoomOut = () => scaleTo(-1)
  ui.desktopResetZoom = () => scaleTo(0)
  // WebKit omits the desktop rotation shortcut for Safari.
  if (!windows) ui.actions.get('turn').shortcut = Editor.ctrlKey + '+R'
  const menus = ui.menus
  if (!windows) {
    window.installAppMenuHelpers(ui,{
      registerMsgListener(name,listener) {
        if (name === 'appMenuItem') window.activateMenuItem = listener
      },
      sendMessage(name,data) {
        if (name === 'appMenuEdit') return document.execCommand(data)
        if (name !== 'appMenu') return
        const {getMenuLabels,readMenus} = window.desktopMenus
        const entry = readMenus(data)
        if (!entry) return
        const labels = getMenuLabels(entry.language ?? urlParams.appLang)
        invoke('update_menu',{menus:entry.menus,labels,blocked:entry.blocked}).catch(error => {
          ui.lastAppMenu = null
          console.error(error)
        })
      }
    })
    if (busy) {
      const blocked = ui.isAppMenuBlocked.bind(ui)
      ui.isAppMenuBlocked = () => busy() || blocked()
    }
  }
  window.installDesktopFileMenu.call(menus,ui)
  const settings = () => ['simpleSettings','configuration'].map(id => ui.actions.get(id))
    .find(action => action?.isVisible() && action.isEnabled())
  window.desktopMenu = command => {
    if (typeof command !== 'string') return
    if (command.includes('/')) {
      if (windows) return
      const [group,key] = command.split('/')
      return window.activateMenuItem({id:command,command:window.desktopMenus.getEditCommand(group,key)})
    }
    if (editingText() && ['undo','redo','selectAll'].includes(command)) return document.execCommand(command)
    if (ui.dialog || busy?.()) return
    if (command === 'settings') return settings()?.funct()
    if (!native && command === 'new') return openWindow('new_window')
    const action = ui.actions.get(command)
    if (native && (!action?.isVisible?.() || menus.hiddenMenuItems?.[command])) return
    if (action?.isEnabled?.()) return action.funct()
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
  } else {
    // The Mac menu bar is shared by windows. Return ownership even if this tree did not change.
    window.addEventListener('focus',() => { ui.lastAppMenu = null })
    ui.installAppMenu()
    ui.addListener('languageChanged',() => ui.scheduleAppMenuUpdate())
    for (const event of ['showDialog','hideDialog']) ui.editor.addListener(event,() => ui.scheduleAppMenuUpdate())
  }

  // Use the editor's copyAsImage action and renderer. Only the final PNG write
  // needs AppKit when WKWebView has lost the keyboard gesture.
  if (native || !windows) {
    const write = ui.writeImageToClipboardAsync
    ui.writeImageToClipboardAsync = function(createImage,type,success,error,plain) {
      // Fusion's fallback opens an export picker that the native editor does not provide.
      const fail = native ? e => ui.handleError(e) : error
      if (windows || type !== 'image/png') return write.call(this,createImage,type,success,fail,plain)
      return new Promise(createImage).then(url =>
        invoke('copy_png',{data:url.slice(url.indexOf(',')+1)}).then(bytes => {
          success?.()
          return bytes
        }, e => fail(e,url)), () => {}) // createImage reports its own errors
    }
  }

  if (native || !windows) {
    // WebKit supplies the text commands. Offer only the upstream image section.
    let token = 0, items
    graph.addListener(mxEvent.EDITING_STOPPED, () => { items = null; token = (token + 1) >>> 0 })
    window.desktopImageMenu = (id,index) => {
      if (id !== token || !items || (index !== 0 && index !== 1)) return
      const action = items[index]
      items = null
      action.click()
    }
    window.addEventListener('contextmenu', event => {
      const image = event.target
      if (!items && !(image instanceof HTMLImageElement)) return
      token = (token + 1) >>> 0 || 1
      items = null
      const src = image instanceof HTMLImageElement && image.src
      const match = src && /^data:(image\/(png|jpeg|gif|webp|svg\+xml))(?:;charset=utf-8)?(?:;base64)?,/i.exec(src)
      const file = ui.getCurrentFile()
      const cell = graph.cellEditor.editingCell
      const id = token
      const live = () => id === token && !ui.dialog && !busy?.() && file && file === ui.getCurrentFile() && file.isEditable() &&
        graph.isEnabled() && graph.isEditing() && cell === graph.cellEditor.editingCell &&
        graph.cellEditor.isContentEditing() && graph.cellEditor.textarea?.contains(image) &&
        image.isConnected && image.isContentEditable && image.src === src && (image.currentSrc || src) === src
      if (event.isTrusted && !event.defaultPrevented && match && image.naturalWidth && live() &&
          (!native || !window.getSelection()?.toString())) {
        const fail = error => ui.handleError({message:String(error || mxResources.get('invalidOrMissingFile'))})
        const template = window.desktopMenus.getContextMenuTemplate({mediaType:'image',selectionText:'',srcURL:src}, {
          isDestroyed: () => !live(),
          async downloadURL(url) {
            const type = match[2].toLowerCase()
            const ext = type === 'svg+xml' ? 'svg' : type === 'jpeg' ? 'jpg' : type
            try {
              // Only the embedded data URL above is accepted. Preserve binary percent escapes.
              if (url !== src) return
              const blob = await (await fetch(src)).blob()
              if (!live() || !document.hasFocus()) return
              if (native) await ui.saveEmbeddedImage(blob,'download.'+ext,live)
              else await ui.saveLocalFile(blob,'download.'+ext,match[1],false)
            } catch (error) { fail(error) }
          },
          copyImageAt() {
            ui.editor.convertImageToDataUri(src, png => {
              if (!live()) return
              if (!png.startsWith('data:image/png;base64,')) return fail()
              ui.writeImageToClipboardAsync(resolve => resolve(png),'image/png',null,fail)
            },fail,1,true)
          }
        },false)
        items = template.slice(-2)
      }
      const labels = items && !windows ? items.map(item => item.label.replaceAll('&','')) : []
      invoke('image_menu',windows ? {token:items ? token : null} : {labels,token}).catch(console.error)
    })
  }

  // Cocoa can dispatch a menu click without the Meta keydown that arms draw.io's clipboard element.
  const canvas = () => !ui.dialog && !busy?.() && !editingText() && graph.isEnabled() && !graph.isMouseDown
  const writable = () => canvas() && ui.getCurrentFile()?.isEditable() && !graph.isCellLocked(graph.getDefaultParent())
  const editTarget = () => {
    const file = ui.getCurrentFile()
    const page = ui.currentPage
    const layer = graph.getDefaultParent()
    const focused = document.hasFocus()
    return () => file === ui.getCurrentFile() && page === ui.currentPage && layer === graph.getDefaultParent() &&
      (!focused || document.hasFocus()) && writable()
  }
  const selection = cut => {
    let cells = graph.getSelectionCells()
    if (cut) cells = graph.getCutCells(cells)
    return mxUtils.sortCells(graph.getExportableCells(graph.model.getTopmostCells(cells)))
  }
  const remember = (cells,xml,cut) => {
    mxClipboard.copy(graph,cells)
    graph.lastPasteXml = cut ? null : xml
    graph.pasteCounter = 0
    if (cut) graph.removeCells(cells,false)
  }
  // The menu action does not get a ClipboardEvent. Wait for the write before deleting.
  ui.actions.get('cut').funct = async () => {
    if (editingText()) return document.execCommand('cut')
    if (!writable() || graph.isSelectionEmpty()) return
    const live = editTarget()
    const model = graph.model
    let changed = false
    const invalidate = () => { changed = true }
    try {
      const cells = selection(true)
      if (!cells.length) return
      const xml = mxUtils.getXml(graph.encodeCells(cells))
      model.addListener(mxEvent.CHANGE,invalidate)
      await navigator.clipboard.writeText(xml)
      if (!changed && model === graph.model && live()) remember(cells,xml,true)
    } catch (error) { ui.handleError(error) }
    finally { model.removeListener(invalidate) }
  }

  for (const type of ['beforecopy', 'beforecut', 'beforepaste']) {
    document.addEventListener(type, event => {
      if (canvas() && (type === 'beforepaste' || !graph.isSelectionEmpty())) event.preventDefault()
    }, true)
  }
  for (const type of ['copy', 'cut']) {
    document.addEventListener(type, event => {
      if (!canvas() || graph.isSelectionEmpty()) return
      event.stopImmediatePropagation()
      const cut = type === 'cut'
      if (!event.clipboardData || (cut && !writable())) return
      try {
        const cells = selection(cut)
        if (!cells.length) return
        const xml = mxUtils.getXml(graph.encodeCells(cells))
        event.clipboardData.setData('text/plain', xml)
        event.preventDefault()
        remember(cells,xml,cut)
      } catch (error) { ui.handleError(error) }
    }, true)
  }
  // The Fusion Paste action reads asynchronously instead of firing a paste event.
  const read = ui.readGraphModelFromClipboard
  ui.readGraphModelFromClipboard = function(done) {
    const live = editTarget()
    return read.call(this,(...args) => { if (live()) done(...args) })
  }
  // Fusion sends one positioned bitmap from either the menu or the paste event.
  const bitmap = file => /^image\/(png|jpeg)$/i.test(file.type)
  const importFiles = ui.importFiles
  ui.importFiles = function(files,x,y,maxSize) {
    if (arguments.length !== 4 || x == null || y == null || files?.length !== 1 || !bitmap(files[0])) {
      return importFiles.apply(this,arguments)
    }
    const live = editTarget()
    // Only commit the queued import if decoding finished in the same editing context.
    return importFiles.call(this,files,x,y,maxSize, null, () => {}, null, ([insert]) => {
      if (!live()) return
      let cells
      graph.model.beginUpdate()
      try { cells = insert() } finally { graph.model.endUpdate() }
      if (cells?.length) graph.setSelectionCells(cells)
    })
  }
  document.addEventListener('paste', event => {
    if (!canvas() || !event.clipboardData) return
    event.stopImmediatePropagation()
    event.preventDefault()
    if (!writable()) return
    // Prefer editable diagrams over previews, and bitmaps over Office HTML placeholders.
    const diagram = /^(<|%3C)(mxGraphModel|mxfile)/i.test(event.clipboardData.getData('text/plain'))
    const image = Array.from(event.clipboardData.files).find(bitmap)
    if (image && !diagram) {
      const point = graph.getInsertPoint()
      return ui.importFiles([image], point.x, point.y, ui.maxImageSize)
    }
    ui.pasteCells(event, document.createElement('div'), true, true, diagram)
  }, true)
}
