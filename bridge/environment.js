window.installMac = (ui,invoke) => {
  const fail = error => ui.handleError({message:String(error)})
  const refreshFonts = () => invoke('local_fonts').then(fonts => { Editor.localFonts = fonts }).catch(fail)
  refreshFonts()
  if (window.desktopCli) return
  window.addEventListener('focus', refreshFonts)

  const graph = ui.editor.graph
  const spellEnabled = () => window.desktopSetting('desktop.spellCheck',location.hostname !== 'tauri.localhost')
  const updateSpellCheck = () => {
    if (graph.cellEditor.textarea) graph.cellEditor.textarea.spellcheck = spellEnabled()
  }
  graph.addListener(mxEvent.EDITING_STARTED, updateSpellCheck)
  window.installPreferences(ui,updateSpellCheck)
  window.loadDesktopPlugins()

  const open = graph.openLink
  graph.openLink = function(href, ...args) {
    if (!/^\s*(https?:|mailto:)/i.test(href)) return open.call(this,href,...args)
    invoke('open_external',{url:href,language:mxClient.language}).catch(fail)
    return window
  }
  document.addEventListener('click', event => {
    const link = event.target.closest?.('a[href]')
    if (!event.defaultPrevented && link && /^(https?:|mailto:)/i.test(link.href)) {
      event.preventDefault()
      graph.openLink(link.href)
    }
  })
  const job = window.launchTransform
  if (job?.layout || job?.normalize) {
    const apply = () => {
      ui.editor.removeListener(apply)
      window.transformDiagram(ui,job).catch(fail)
    }
    ui.editor.addListener('fileLoaded', apply)
  }
}

window.installDesktopViewport = ui => {
  const {container, view} = ui.editor.graph
  let last
  // WebKit can clamp scrolling before Fusion expands the canvas to match a larger window.
  container.addEventListener('scroll', () => {
    const {x,y} = view.translate
    const {scale} = view
    const {scrollLeft:left,scrollTop:top,clientWidth:width,clientHeight:height} = container
    if (last && last.scale === scale && last.page === ui.currentPage) {
      if (last.x === x && width > last.width && left < last.left && left >= container.scrollWidth-width-1) {
        last.clampedX = left
      }
      if (last.y === y && height > last.height && top < last.top && top >= container.scrollHeight-height-1) {
        last.clampedY = top
      }
      const dx = Math.round((x-last.x)*scale), dy = Math.round((y-last.y)*scale)
      if (last.clampedX != null && Math.abs(left-last.clampedX-dx) <= 1) {
        if (!dx) return
        container.scrollLeft = last.left + dx
      }
      if (last.clampedY != null && Math.abs(top-last.clampedY-dy) <= 1) {
        if (!dy) return
        container.scrollTop = last.top + dy
      }
    }
    last = {left:container.scrollLeft, top:container.scrollTop, width, height, x, y, scale, page:ui.currentPage}
  })
}
