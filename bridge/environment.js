window.installMac = (ui,invoke) => {
  const fail = error => ui.handleError({message:String(error?.message ?? error)})
  let fontRequest = 0
  const refreshFonts = async () => {
    const request = ++fontRequest
    try {
      const fonts = await invoke('local_fonts')
      if (request !== fontRequest) return
      Editor.localFonts = fonts
      if (window.desktopCli) return
      const list = document.querySelector('.geDialog datalist#fontdialog-localfonts')
      list?.replaceChildren(...fonts.map(name => new Option('',name)))
    } catch (error) {
      if (request === fontRequest) fail(error)
    }
  }
  refreshFonts()
  if (window.desktopCli) return
  // Fusion only builds the datalist if localFonts exists when the dialog opens.
  Editor.localFonts ??= []
  window.addEventListener('focus', refreshFonts)

  const graph = ui.editor.graph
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

  const spellEnabled = () => window.desktopSetting('desktop.spellCheck',location.hostname !== 'tauri.localhost')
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
