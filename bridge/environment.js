window.desktopConfirm = (ui, message, yes, no, okLabel, cancelLabel, fallback = no) =>
  new Promise(resolve => ui.confirm(message, () => resolve(yes), () => resolve(no),
    okLabel, cancelLabel, null, () => setTimeout(() => resolve(fallback), 0)))

window.installEnvironment = (ui,invoke) => {
  window.installDesktopMath(ui)
  const fail = error => ui.handleError({message:String(error?.message ?? error)})
  let fontRequest = 0
  const refreshFonts = async () => {
    const request = ++fontRequest
    try {
      const fonts = await invoke('local_fonts')
      if (request !== fontRequest) return
      Editor.localFonts = fonts
      const list = document.querySelector('.geDialog datalist#fontdialog-localfonts')
      list?.replaceChildren(...fonts.map(name => new Option('',name)))
    } catch (error) {
      if (request === fontRequest) fail(error)
    }
  }
  refreshFonts()
  // Fusion only builds the datalist if localFonts exists when the dialog opens.
  Editor.localFonts ??= []
  window.addEventListener('focus', refreshFonts)

  const graph = ui.editor.graph
  // Arrange already updates its coordinate fields from the model change.
  graph.desktopKeepFormat = event => {
    const changes = event?.getProperty('changes')
    if (changes?.length !== 1 || !(changes[0] instanceof mxGeometryChange)) return false
    const {cell, previous, geometry} = changes[0]
    if (!cell?.vertex || graph.graphHandler?.cell !== cell || graph.getSelectionCount() !== 1 ||
        graph.getSelectionCell() !== cell || cell.children?.length || cell.parent !== graph.getDefaultParent() ||
        !Editor.isSimpleModern() || graph.isEditing() || graph.isContainer(cell) ||
        !previous || !geometry || previous.relative || geometry.relative ||
        previous.x === geometry.x && previous.y === geometry.y) return false
    const moved = previous.clone()
    moved.x = geometry.x
    moved.y = geometry.y
    return moved.equals(geometry)
  }

  const open = graph.openLink
  // Fusion can resolve anchors and relative paths against WebView2's HTTP origin.
  const externalUrl = href => {
    if (!href) return
    const scheme = Graph.getUrlScheme(href)
    if (scheme === 'data' || scheme === 'blob') return
    if (!scheme && !/^\s*\/\/[^/\\]/.test(href)) return
    try {
      const url = new URL(href,location.href)
      if (url.protocol === location.protocol && url.host === location.host && !url.username && !url.password) return
      // Network-path links should not inherit the desktop WebView's scheme.
      return scheme ? href : 'https:' + href.trimStart()
    } catch {
      return href // Let the host reject malformed URLs.
    }
  }
  let opening = false
  const openExternal = async url => {
    if (opening) return
    opening = true
    try { await invoke('open_external',{url,language:mxClient.language}) }
    catch (error) { fail(error) }
    finally { opening = false }
  }
  graph.openLink = function(href, ...args) {
    const url = externalUrl(href)
    if (!url) return open.call(this,href,...args)
    openExternal(url)
    return window
  }
  document.addEventListener('click', event => {
    if (event.defaultPrevented) return
    const url = externalUrl(event.target.closest?.('a[href]')?.getAttribute('href'))
    if (url) {
      event.preventDefault()
      openExternal(url)
    }
  })

  const spellEnabled = () => window.desktopSetting('desktop.spellCheck')
  const updateSpellCheck = () => {
    if (graph.cellEditor.textarea) graph.cellEditor.textarea.spellcheck = spellEnabled()
  }
  graph.addListener(mxEvent.EDITING_STARTED, updateSpellCheck)
  window.installPreferences(ui,updateSpellCheck)
  window.loadDesktopPlugins()

  const job = window.launchTransform
  if (job?.layout || job?.normalize) {
    const apply = () => {
      ui.editor.removeListener(apply)
      window.transformDiagram(ui,job).catch(fail)
    }
    ui.editor.addListener('fileLoaded', apply)
  }
}

// Only reuse typesetting in the main editor. Refreshes and exports keep the upstream path.
window.installDesktopMath = ui => {
  const graph = ui.editor.graph
  let last, skipping = false
  function snapshot() {
    const labels = new Map()
    graph.view.states.visit((_, state) => {
      if (!state?.text) return
      const label = graph.cellRenderer.getLabelValue(state)
      if (typeof label !== 'string' || !Editor.containsMath(label)) return
      const b = state.text.boundingBox
      labels.set(state.cell, [state.text, label, state.cell.style, b?.x, b?.y, b?.width, b?.height,
        ...(state.text.node?.querySelectorAll('mjx-container svg') || [])])
    })
    return {page:ui.currentPage, root:graph.model.getRoot(), scale:graph.view.scale, labels}
  }
  graph.addListener('mathRefreshed', () => {
    if (!skipping) last = graph.mathEnabled ? snapshot() : null
  })
  const forget = () => { last = null }
  const discardPrevious = () => {
    if (!graph.mathEnabled || last?.root !== graph.model.getRoot() || last?.page !== ui.currentPage) forget()
  }
  graph.addListener(mxEvent.ROOT, forget)
  ui.editor.addListener('pageSelected', discardPrevious)
  ui.editor.addListener('fileLoaded', discardPrevious)
  for (const event of ['loading','loadingdone','loadingerror']) document.fonts.addEventListener(event, forget)
  graph.desktopMathCurrent = (source, event) => {
    const changes = event?.getProperty('edit')?.changes
    if (source !== graph.model || !last || !changes?.length || graph.isEditing() ||
        !Editor.mathOutputSize || !window.DrawioMathJax?.typeset || !changes.every(c =>
          c instanceof mxValueChange || c instanceof mxGeometryChange ||
          c instanceof mxChildChange || c instanceof mxTerminalChange)) return false
    const next = snapshot()
    if (next.page !== last.page || next.root !== last.root || next.scale !== last.scale ||
        !next.labels.size || next.labels.size !== last.labels.size) return false
    for (const [cell, fields] of next.labels) {
      const prev = last.labels.get(cell)
      if (fields.length < 8 || !fields.slice(3,7).every(Number.isFinite) || fields.length !== prev?.length ||
          fields.some((v,i) => v !== prev[i] || (i >= 7 && !v.isConnected))) return false
    }
    skipping = true
    try { graph.fireEvent(new mxEventObject('mathRefreshed')) }
    finally { skipping = false }
    return true
  }
}
