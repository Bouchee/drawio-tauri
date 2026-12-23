window.installSync = (ui, handle) => {
  const invoke = window.__TAURI__.core.invoke
  const graph = ui.editor.graph
  const fail = error => ui.handleError({message: String(error?.message || error)})
  const active = file => ui.getCurrentFile() === file && !file.savingFile && !ui.dialog && !graph.isEditing() && !graph.isMouseDown
  let busy = false
  let warned

  let paths = []
  const refresh = () => invoke('recent_files').then(list => { paths = list }).catch(fail)
  ui.editor.addListener('fileLoaded',refresh)
  window.addEventListener('focus',refresh)
  refresh()
  ui.menus.put('openRecent',new Menu((menu,parent) => {
    for (const path of paths) {
      menu.addItem(path,null,() => ui.openRecent(path).catch(fail),parent)
    }
    menu.addSeparator(parent)
    menu.addItem(mxResources.get('reset'),null,() => invoke('clear_recent').then(refresh).catch(fail),parent)
  }))
  async function recent() {
    const paths = await invoke('recent_files')
    const panel = document.createElement('div')
    const heading = document.createElement('h3')
    heading.textContent = paths.length ? '最近打开的图纸' : '暂无最近打开的图纸'
    panel.append(heading)
    const list = document.createElement('div')
    list.style.cssText = 'max-height:260px;overflow:auto;margin-bottom:10px'
    for (const path of paths) {
      const button = mxUtils.button(path, () => {
        ui.hideDialog()
        ui.openRecent(path).catch(fail)
      })
      button.className = 'geBtn'
      button.style.cssText = 'display:block;max-width:98%;overflow:hidden;text-overflow:ellipsis;text-align:left;direction:rtl'
      button.title = path
      list.append(button)
    }
    panel.append(list)
    if (paths.length) panel.append(mxUtils.button('清空列表', () => {
      ui.hideDialog()
      invoke('clear_recent').then(refresh).catch(fail)
    }))
    panel.append(mxUtils.button('关闭', () => ui.hideDialog()))
    ui.showDialog(panel, 500, 360, true, true)
  }

  async function read(source) {
    const result = /\.pdf$/i.test(source.name)
      ? await window.readDesktopFile(source)
      : await new Promise((resolve, reject) => ui.loadFileSystemEntry(source, resolve, reject))
    const pages = result.getShadowPages()
    if (!pages?.length || pages.some(page => !page)) throw new Error('无法解析图纸')
    return result
  }

  // Never let a last-writer-wins merge silently choose one of two changes to the same cell.
  function canMerge(file, incoming) {
    const base = file.getShadowPages()
    const local = ui.diffPages(base, ui.pages)
    const remote = ui.diffPages(base, incoming.getShadowPages())
    if (local.i || local.r || remote.i || remote.r) return false
    const ids = cells => [
      ...Object.keys(cells?.u || {}), ...(cells?.r || []), ...(cells?.i || []).map(c => c.id)
    ]
    for (const [id, patch] of Object.entries(remote.u || {})) {
      const other = local.u?.[id]
      if (!other) continue
      if (Object.keys(patch).some(key => key !== 'cells' && key in other)) return false
      const edited = new Set(ids(other.cells))
      if (ids(patch.cells).some(cell => edited.has(cell))) return false
    }
    return true
  }

  async function sync(manual = false, merge = false, backup = false) {
    const file = ui.getCurrentFile()
    const id = file?.fileHandle?.id
    if (id == null) {
      if (manual) ui.showError('请先打开本地图纸', '未绑定磁盘文件。', '知道了')
      return
    }
    if (manual) graph.stopEditing(false)
    if (busy || !active(file) || (!manual && warned === id)) return
    busy = true
    const previous = file.fileHandle
    let entry
    try {
      if (!backup && !await invoke('changed', {id})) {
        if (manual) ui.editor.setStatus('磁盘文件没有变化')
        warned = undefined
        return
      }
      if (!active(file) || file.fileHandle?.id !== id) return
      if (backup && file.isModified()) throw new Error('请先保存当前修改，再恢复上一版。')
      if (file.isModified() && !merge) {
        file.clearAutosave()
        warned = id
        ui.showError('磁盘和当前窗口都有修改', '合并会保留不同图形上的更改。无法合并时，请另存为副本。', '取消',
          null, null, '合并更改', () => sync(true, true), '另存为…', () => {
            ui.hideDialog()
            if (ui.getCurrentFile() === file) ui.saveFile(true)
          }, 440)
        return
      }
      entry = handle(await invoke(backup ? 'backup_document' : 'refresh_document', {id}))
      const incoming = await read(entry)
      if (!active(file) || file.fileHandle?.id !== id || (file.isModified() && !merge)) return
      if (backup) {
        const restored = new LocalFile(ui, incoming.getData(), '恢复 - ' + file.getTitle(), true)
        ui.fileLoaded(restored)
        if (ui.getCurrentFile() !== restored) throw new Error('无法打开备份')
        restored.setModified(true)
        restored.addUnsavedStatus()
      } else if (file.isModified()) {
        if (!canMerge(file, incoming)) throw new Error('双方修改了相同图形或页面结构。请另存为副本后手动合并。')
        file.clearAutosave()
        await new Promise((resolve, reject) => file.synchronizeFile(resolve, reject, incoming))
        file.fileHandle = incoming.fileHandle
        file.desc = incoming.desc
        file.setModified(true)
        file.addUnsavedStatus()
        entry = null
      } else {
        ui.fileLoaded(incoming)
        if (ui.getCurrentFile() !== incoming) throw new Error('无法打开磁盘版本')
        ui.editor.setStatus('已同步磁盘更改')
        entry = null
      }
      warned = undefined
      await previous.release()
    } catch (error) {
      if (!backup) warned = id
      if (ui.getCurrentFile() === file) {
        const detail = mxUtils.htmlEntities(String(error?.message || error))
        ui.showError(backup ? '无法恢复上一版' : '磁盘文件已更改或不可用', detail,
          '知道了', null, null, '另存为…', () => ui.saveFile(true))
      }
    } finally {
      try { if (entry) await entry.release() }
      finally { busy = false }
    }
  }

  ui.synchronizeCurrentFile = () => sync(true)
  ui.actions.get('synchronize').funct = ui.synchronizeCurrentFile
  ui.actions.addAction('recentFiles', () => recent().catch(fail))
  ui.actions.addAction('recoverBackup', () => sync(true, false, true)).label = mxResources.get('restoreBackupCopy') || '恢复上一版…'
  // Each webview owns its timer. Resolve the current handle again after Save As.
  let timer
  const watch = () => {
    timer ??= setInterval(() => sync(), 1500)
  }
  window.addEventListener('pagehide', () => {
    clearInterval(timer)
    timer = undefined
  })
  window.addEventListener('pageshow', watch)
  watch()
  return () => busy
}
