window.desktopSetting = (key, fallback) => {
  const policy = window.desktopPolicy?.[key]
  const stored = localStorage.getItem(key)
  return policy?.locked || stored == null ? policy?.value ?? fallback : stored === '1'
}

// Restrict remote font access before the editor starts or loads a document.
window.desktopGoogleFonts = !window.desktopCli && window.desktopSetting('desktop.googleFonts',false)
if (!window.desktopGoogleFonts) {
  const policy = document.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost data: blob:"
  document.head.appendChild(policy)
}

window.loadDesktopPlugins = () => {
  App.initPluginCallback()
  const stored = mxSettings.getPlugins() || []
  const ids = App.publicPlugin.filter(id => stored.includes(App.pluginRegistry[id]) ||
    stored.includes('/' + App.pluginRegistry[id]))
  App.loadPlugins(ids)
}

window.installPreferences = ui => {
  const toggle = (name, key, initial, restart) => {
    const selected = () => window.desktopSetting(key, initial)
    const action = ui.actions.addAction(name, () => {
      localStorage.setItem(key,selected() ? '0' : '1')
      if (restart) ui.alert(mxResources.get('restartForChangeRequired'))
    })
    action.setEnabled(!window.desktopPolicy?.[key]?.locked)
    action.setToggleAction(true)
    action.setSelectedCallback(selected)
  }
  toggle('googleFonts','desktop.googleFonts',false,true)
  toggle('autoBkp','desktop.backup',true)
  ui.actions.addAction('drafts...', () => {
    const dialog = new FilenameDialog(ui,String(EditorUi.draftSaveDelay / 1000),mxResources.get('apply'),value => {
      const seconds = Number(value)
      if (!/^\d+$/.test(value) || seconds > 2147483) return ui.alert(mxResources.get('invalidInput'))
      mxSettings.setDraftSaveDelay(seconds)
      mxSettings.save()
      ui.scheduleDrafts()
    },mxResources.get('draftSaveInt'))
    ui.showDialog(dialog.container,320,80,true,true)
    dialog.init()
  })
  ui.actions.addAction('plugins...', () => {
    const active = new Set(mxSettings.getPlugins().map(path => path.replace(/^\//,'')))
    const add = callback => {
      const label = document.createElement('label')
      mxUtils.write(label,mxResources.get('builtinPlugins') + ': ')
      const select = document.createElement('select')
      for (const id of App.publicPlugin) {
        const path = App.pluginRegistry[id]
        if (!active.has(path)) select.add(new Option(id,path))
      }
      label.appendChild(select)
      const dialog = new CustomDialog(ui,label,() => {
        if (select.value) {
          active.add(select.value)
          callback(select.value)
        }
      })
      ui.showDialog(dialog.container,300,125,true,true)
    }
    const dialog = new PluginsDialog(ui,add,path => active.delete(path.replace(/^\//,'')),true)
    ui.showDialog(dialog.container,380,null,true,false)
  })
  const extras = ui.menus.get('extras')
  const populate = extras.funct
  extras.funct = function(menu,parent) {
    populate.apply(this,arguments)
    ui.menus.addMenuItems(menu,['googleFonts','spellCheck','autoBkp','drafts','plugins'],parent)
  }
}
