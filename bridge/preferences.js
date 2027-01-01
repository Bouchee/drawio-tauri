const desktopPreferences = {
  'desktop.spellCheck': {name:'enableSpellCheck',method:'toggleSpellCheck',action:'spellCheck',fallback:location.hostname !== 'tauri.localhost'},
  'desktop.backup': {name:'enableStoreBkp',method:'toggleStoreBkp',action:'autoBkp',fallback:true},
  'desktop.googleFonts': {name:'isGoogleFontsEnabled',method:'toggleGoogleFonts',action:'googleFonts',fallback:false}
}

window.desktopSetting = key => {
  const policy = window.desktopPolicy?.[key]
  const stored = localStorage.getItem(key)
  return policy?.locked || stored == null ? policy?.value ?? desktopPreferences[key].fallback : stored === '1'
}

// Restrict remote font access before the editor starts or loads a document.
window.desktopGoogleFonts = !window.desktopCli && window.desktopSetting('desktop.googleFonts')
if (!window.desktopGoogleFonts) {
  const policy = document.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost data: blob:"
  document.head.appendChild(policy)
}

// WebView2 can fetch both local scripts while the bridge loads. Keep execution with the upstream loader.
if (location.hostname === 'tauri.localhost') {
  for (const script of ['app','extensions']) {
    const preload = document.createElement('link')
    preload.rel = 'preload'
    preload.as = 'script'
    preload.href = 'js/'+script+'.min.js'
    document.head.appendChild(preload)
  }
}

window.desktopPluginPath = path => typeof path === 'string' ? path.replace(/^\.?\/(?=plugins\/)/,'') : ''

window.desktopPluginPaths = () => {
  const plugins = mxSettings.settings != null && mxSettings.getPlugins()
  return Array.isArray(plugins) ? plugins.map(window.desktopPluginPath) : []
}

window.loadDesktopPlugins = () => {
  const stored = window.desktopPluginPaths()
  const ids = App.publicPlugin.filter(id => stored.includes(App.pluginRegistry[id]))
  App.loadPlugins(ids)
}

window.installPreferences = (ui,updateSpellCheck) => {
  const flags = {disableUpdate:'1'}, enforced = {}, selections = {}
  for (const [key,{name,method,action}] of Object.entries(desktopPreferences)) {
    const selected = () => window.desktopSetting(key)
    selections[action] = selected
    flags[name] = selected() ? '1' : '0'
    if (window.desktopPolicy?.[key]?.locked) enforced[name] = selected()
    ui[method] = () => {
      if (Object.hasOwn(enforced,name)) return
      localStorage.setItem(key,selected() ? '0' : '1')
      if (key === 'desktop.spellCheck') updateSpellCheck()
    }
  }
  ui.menus.desktopItems = window.installDesktopPreferences(ui,flags,enforced,value => {
    const seconds = Number(value)
    if (/^\d+$/.test(value) && seconds <= 2147483) return seconds
    ui.alert(mxResources.get('invalidInput'))
    return -1
  })
  for (const [action,selected] of Object.entries(selections)) {
    ui.actions.get(action).setSelectedCallback(selected)
  }
  window.addEventListener('storage', event => {
    if (event.key == null || event.key.startsWith('desktop.')) {
      updateSpellCheck()
      ui.scheduleAppMenuUpdate?.()
    }
  })
}
