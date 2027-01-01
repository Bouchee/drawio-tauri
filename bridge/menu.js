window.installMenu = (ui,invoke) => {
  const windows = location.hostname === 'tauri.localhost'
  const graph = ui.editor.graph
  const editingText = () => {
    const el = document.activeElement
    return graph.isEditing() || (el && el !== ui.clipboardElt && el !== ui.typingShim && ui.isTextInputElement(el))
  }
  const openWindow = (command,args) => invoke(command,args).catch(error => ui.handleError({message: String(error)}))
  // Fusion falls back to undoing the diagram when the label has no text undo left.
  const undo = ui.actions.get('undo')
  const undoDiagram = undo.funct
  undo.funct = function() {
    if (graph.isEditing()) return document.execCommand('undo')
    return undoDiagram.apply(this,arguments)
  }
  // WebKit blocks window.open. Send only the document data, never the source handle.
  ui.actions.get('makeCopy').funct = () => {
    const file = ui.getCurrentFile()
    if (!file) return
    graph.stopEditing(false)
    const copy = {title:ui.getCopyFilename(file),xml:ui.getFileData(true)}
    return invoke('new_window',{copy}).catch(error => ui.handleError({message:String(error)}))
  }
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
  window.installDesktopActions.call(ui,ui,windows,() => openWindow('new_window'))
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
  // WebKit omits the desktop rotation shortcut for Safari.
  if (!windows) ui.actions.get('turn').shortcut = Editor.ctrlKey + '+R'
  const menus = ui.menus
  let settingsId
  if (!windows) {
    window.installAppMenuHelpers(ui,{
      registerMsgListener(name,listener) {
        if (name === 'appMenuItem') window.activateMenuItem = listener
      },
      sendMessage(name,data) {
        if (name === 'appMenuEdit') return document.execCommand(data)
        if (name !== 'appMenu') return
        const {getMenuLabels,readMenus,findSettings} = window.desktopMenus
        const entry = readMenus(data)
        if (!entry) return
        const settings = findSettings(entry)?.item
        settingsId = settings?.enabled ? settings.id : null
        const labels = getMenuLabels(entry.language ?? urlParams.appLang)
        invoke('update_menu',{menus:entry.menus,labels,blocked:entry.blocked,settingsEnabled:settingsId != null}).catch(error => {
          ui.lastAppMenu = null
          console.error(error)
        })
      }
    })
  }
  window.installDesktopFileMenu.call(menus,ui)
  window.desktopMenu = command => {
    if (command.includes('/')) {
      const [group,key] = command.split('/')
      return window.activateMenuItem({id:command,command:window.desktopMenus.getEditCommand(group,key)})
    }
    if (editingText() && ['undo','redo','selectAll'].includes(command)) return document.execCommand(command)
    if (ui.dialog) return
    if (command === 'settings') {
      if (!windows) return settingsId && window.activateMenuItem({id:settingsId})
      return ['simpleSettings','configuration'].map(id => ui.actions.get(id))
        .find(action => action?.isVisible() && action.isEnabled())?.funct()
    }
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
  } else {
    // The Tauri menu bar is shared by windows. Return ownership even if this tree did not change.
    window.addEventListener('focus',() => { ui.lastAppMenu = null })
    ui.installAppMenu()
    ui.addListener('languageChanged',() => ui.scheduleAppMenuUpdate())
    for (const event of ['showDialog','hideDialog']) ui.editor.addListener(event,() => ui.scheduleAppMenuUpdate())
  }

  // Use the editor's copyAsImage action and renderer. Only the final PNG write
  // needs AppKit when WKWebView has lost the keyboard gesture.
  if (!windows) {
    const write = ui.writeImageToClipboardAsync
    ui.writeImageToClipboardAsync = function(createImage,type,success,error) {
      if (type !== 'image/png') return write.apply(this,arguments)
      return new Promise(createImage).then(url =>
        invoke('copy_png',{data:url.slice(url.indexOf(',')+1)}).then(bytes => {
          success?.()
          return bytes
        }, e => error(e,url)), () => {}) // createImage reports its own errors
    }

    // WebKit supplies the text commands. Offer only the upstream image section.
    let token = 0, items
    graph.addListener(mxEvent.EDITING_STOPPED, () => { items = null })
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
      const live = () => id === token && !ui.dialog && window.desktopCanEdit(ui,file) &&
        graph.isEnabled() && graph.isEditing() && cell === graph.cellEditor.editingCell &&
        graph.cellEditor.isContentEditing() && graph.cellEditor.textarea?.contains(image) &&
        image.isConnected && image.isContentEditable && image.src === src && (image.currentSrc || src) === src
      if (event.isTrusted && !event.defaultPrevented && match && image.naturalWidth && live()) {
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
              if (live() && document.hasFocus()) await ui.saveLocalFile(blob,'download.'+ext,match[1],false)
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
      const labels = items ? items.map(item => item.label.replaceAll('&','')) : []
      invoke('image_menu',{labels,token}).catch(console.error)
    })
  }

  // Cocoa can dispatch a menu click without the Meta keydown that arms draw.io's clipboard element.
  const canvas = () => !ui.dialog && !editingText() && graph.isEnabled() && !graph.isMouseDown
  const writable = (file=ui.getCurrentFile()) => canvas() && window.desktopCanEdit(ui,file) && !graph.isCellLocked(graph.getDefaultParent())
  const canCut = cells => cells.every(cell => !graph.isCellLocked(cell) && graph.isCellDeletable(cell))
  const editTarget = () => {
    const file = ui.getCurrentFile()
    const page = ui.currentPage
    const layer = graph.getDefaultParent()
    const focused = document.hasFocus()
    return () => page === ui.currentPage && layer === graph.getDefaultParent() &&
      (!focused || document.hasFocus()) && writable(file)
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
      const {cells,xml} = window.desktopMenus.encodeSelection(graph,true)
      if (!cells.length || !canCut(cells)) return
      model.addListener(mxEvent.CHANGE,invalidate)
      await navigator.clipboard.writeText(xml)
      if (!changed && model === graph.model && live() && canCut(cells)) remember(cells,xml,true)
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
      if (!canvas() || !event.clipboardData || graph.isSelectionEmpty()) return
      event.stopImmediatePropagation()
      const cut = type === 'cut'
      if (cut && !writable()) return
      try {
        const {cells,xml} = window.desktopMenus.encodeSelection(graph,cut)
        if (!cells.length || (cut && !canCut(cells))) return
        event.clipboardData.setData('text/plain', xml)
        event.preventDefault()
        remember(cells,xml,cut)
      } catch (error) { ui.handleError(error) }
    }, true)
  }
  document.addEventListener('paste', event => {
    if (!canvas() || !event.clipboardData) return
    event.stopImmediatePropagation()
    event.preventDefault()
    if (!writable()) return
    // Prefer editable diagrams over previews, and bitmaps over Office HTML placeholders.
    const data = event.clipboardData
    const image = Array.from(data.files).find(file => /^image\/(png|jpeg)$/i.test(file.type))
    if (image || data.types.includes('text/html')) {
      let xml = data.getData('text/plain').trim()
      if (xml.startsWith('%')) {
        try { xml = decodeURIComponent(xml).trim() } catch { xml = '' }
      }
      if (ui.isCompatibleString(xml)) {
        try { ui.pasteXml(xml,true,true,event,false) }
        catch (error) { ui.handleError(error) }
        return
      }
    }
    if (image) {
      const point = graph.getInsertPoint()
      return ui.importFiles([image], point.x, point.y, ui.maxImageSize)
    }
    ui.pasteCells(event, document.createElement('div'), true, true)
  }, true)
}
