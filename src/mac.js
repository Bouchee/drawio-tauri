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
