(() => {
  const invoke = window.__TAURI__.core.invoke
  const report = error => invoke('report', {message: String(error)})
  window.addEventListener('error', e => report(e.message))
  window.addEventListener('unhandledrejection', e => report(e.reason))
  const pdfName = name => /\.pdf$/i.test(name)
  const asUrl = blob => new Promise((resolve,reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
  let editorUi
  function handle(entry) {
    if (!entry) throw new DOMException('Cancelled', 'AbortError')
    const {id, name} = entry
    // A handle has one immutable baseline. Synchronization registers a new handle.
    let descriptor, released = false, committed = false
    const describe = (bytes, modified) => new File([bytes], name,
      {lastModified: modified, type: /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.gif$/i.test(name) ? 'image/gif' : /\.png$/i.test(name) ? 'image/png' : /\.svg$/i.test(name) ? 'image/svg+xml' : pdfName(name) ? 'application/pdf' : ''})
    return {
      kind: 'file', name, id, path:entry.path,
      get committed() { return committed },
      async release() {
        if (released) return
        released = true
        descriptor = undefined
        await invoke('release_document',{id}).catch(report)
      },
      async queryPermission({mode} = {}) {
        return mode !== 'readwrite' || await invoke('writable',{id}) ? 'granted' : 'denied'
      },
      async isSameEntry(other) { return other.id === id },
      async getFile(library = false) {
        if (released) throw Error('Unknown document')
        if (!descriptor) {
          const {data, modified} = await invoke('read_document', {id,library:library === true})
          if (released) throw Error('Unknown document')
          descriptor ??= describe(Uint8Array.from(atob(data), c => c.charCodeAt(0)), modified)
        }
        return descriptor
      },
      async createWritable() {
        let payload, content
        return {
          async write(value) {
            if (pdfName(name) && typeof value === 'string') {
              if (editorUi.getCurrentFile()?.fileHandle?.id !== id || !/^\s*<(mxfile|mxGraphModel)\b/.test(value)) {
                throw new Error('请从 PDF 导出窗口保存图纸')
              }
              value = await editorUi.desktopPdf({embed:true,xml:value,restore:true})
            }
            content = value
            payload = typeof value === 'string' ? {text:value}
              : {data:(await asUrl(new Blob([value]))).split(',')[1]}
          },
          async close() {
            const modified = await invoke('write_document', {id, ...payload, backup:window.desktopSetting('desktop.backup',true)})
            committed = true
            // Keep first reads on the native path for recent-file registration.
            if (descriptor) descriptor = describe(content, modified)
          },
          async abort() { payload = content = undefined }
        }
      }
    }
  }
  const source = () => editorUi?.getCurrentFile()?.fileHandle?.id ?? null
  window.showOpenFilePicker = async ({purpose='open'} = {}) => [handle(await invoke('pick',{name:null,purpose}))]
  window.showSaveFilePicker = async ({suggestedName,purpose='save'} = {}) =>
    handle(await invoke('pick',{purpose,source:source(),name:suggestedName || 'Diagram.drawio'}))
  window.desktopReady = ui => {
    if (!window.desktopCli || !window.cliSvg) window.installMac(ui)
    if (window.desktopCli) {
      let jobId = window.cliJobId
      const run = async () => {
        if (!window.cliSvg) window.installExports(ui)
        do {
          const profile = window.cliProfile
          if (profile) profile.ready = Date.now()
          const result = await window.renderCli(ui, await invoke('cli_job',{jobId}))
          const data = typeof result === 'string' ? result : (await asUrl(new Blob([result]))).split(',')[1]
          if (profile) profile.encoded = Date.now()
          jobId = await invoke('cli_done',{jobId,data,profile})
          if (jobId != null && profile) window.cliProfile = {reused:true}
        } while (jobId != null)
      }
      run().catch(e=>invoke('cli_done',{jobId,error:String(e?.message || e)}))
      return
    }
    editorUi = ui
    // WebView2 can anchor the initial Fusion layout below the search field.
    if (mxClient.IS_WIN && Editor.isSimpleModern() && ui.sidebar?.wrapper) {
      requestAnimationFrame(() => {
        const panel = ui.sidebar.wrapper
        const input = panel.querySelector('#geOmniSearch')
        if (mxSettings.settings.search && panel.scrollTop > 0 && input?.offsetWidth &&
            input.getBoundingClientRect().top < panel.getBoundingClientRect().top) {
          panel.scrollTop = 0
        }
      })
    }
    let liveReady = false
    report('ready ' + EditorUi.VERSION + ' native=' + EditorUi.nativeFileSupport)
    const syncTitle = () => invoke('set_title',{title: document.title})
    new MutationObserver(syncTitle).observe(document.querySelector('title'), {childList:true, subtree:true})
    syncTitle()
    const drafts = window.createDrafts(ui, payload => invoke('snapshot',payload))
    let closing = false
    let draftTimer
    // WebKit can suspend timers when another editor covers this window.
    const tick = () => {
      if (!closing && EditorUi.draftSaveDelay > 0) drafts.tick()
    }
    window.addEventListener('blur',tick)
    document.addEventListener('visibilitychange',() => { if (document.hidden) tick() })
    ui.scheduleDrafts = () => {
      clearInterval(draftTimer)
      const seconds = mxSettings.getDraftSaveDelay() ?? 5
      EditorUi.draftSaveDelay = seconds * 1000
      if (seconds > 0) draftTimer = setInterval(tick, EditorUi.draftSaveDelay)
    }
    ui.scheduleDrafts()
    window.addEventListener('storage', event => {
      if (event.key === mxSettings.key && event.newValue) {
        const seconds = JSON.parse(event.newValue).draftSaveDelay ?? 5
        if (seconds * 1000 === EditorUi.draftSaveDelay) return
        mxSettings.setDraftSaveDelay(seconds)
        ui.scheduleDrafts()
      }
    })
    const savePending = window.installDocumentSave(ui,drafts)
    ui.saveLocalFile = async (data, filename, mime, encoded) => {
      let file
      try {
        file = await window.showSaveFilePicker({suggestedName:filename,purpose:'export'})
        const writer = await file.createWritable()
        await writer.write(encoded ? ui.base64ToBlob(data,mime) : data)
        await writer.close()
        return true
      } catch (e) {
        if (e.name !== 'AbortError') ui.handleError({message:String(e)})
        return false
      } finally {
        await file?.release?.()
      }
    }
    window.readDesktopFile = async fileHandle => {
      const desc = await fileHandle.getFile()
      const xml = window.diagramImport.pdf(await asUrl(desc))
      return new LocalFile(ui,xml,desc.name,false,fileHandle,desc,true)
    }
    const {foreign} = window.diagramImport
    const openFileHandle = ui.openFileHandle.bind(ui)
    ui.openFileHandle = async (data,name,file,temp,source,editable,done,error,cancel) => {
      if (source?.id != null && /^\s*(?:<\?xml[^>]*>\s*)?<mxlibrary\b/.test(data)) {
        ui.spinner.stop()
        try {
          await ui.openDesktopLibrary(source,data)
          cancel?.()
        } catch (e) {
          if (error) error(e)
          else ui.handleError({message:String(e?.message || e)})
        } finally {
          liveReady = true
        }
        return
      }
      if (!foreign(name)) {
        if (!source?.release) return openFileHandle(data,name,file,temp,source,editable,done,error,cancel)
        // Opening can wait for a discard prompt or an asynchronous importer.
        const finish = callback => (...args) => {
          liveReady = true
          if (ui.fileLoadedError || ui.getCurrentFile()?.fileHandle !== source) source.release()
          callback?.(...args)
        }
        const fail = finish(error || ((e,title) => ui.handleError(e,title)))
        try {
          return await openFileHandle(data,name,file,temp,source,editable,finish(done),fail,finish(cancel))
        } catch (e) { fail(e) }
        return
      }
      try {
        const xml = await window.diagramImport.convert(ui,file,name,window.launchTransform?.mermaidImage)
        window.diagramImport.model(xml,name)
        ui.spinner.stop()
        // Converted XML must never autosave over a source file.
        ui.openLocalFile(xml,name.replace(/\.[^.]+$/,'.drawio'),true,null,null,null,done,cancel)
      } catch (e) {
        ui.spinner.stop()
        if (error) error(e)
        else ui.handleError({message:String(e?.message || e)})
      } finally {
        await source?.release?.()
      }
    }
    async function recover(source) {
      const list = await invoke('file_drafts',{id:source.id})
      if (!list.length) return false
      const {index,restore} = await new Promise(resolve => {
        const choose = restore => i => {
          ui.hideDialog()
          resolve({index:Number(i || 0),restore})
        }
        const dlg = new DraftDialog(ui,mxResources.get('unsavedChanges'),
          list.length === 1 ? list[0].data : null,choose(true),choose(false),null,null,null,
          list.length > 1 ? list : null)
        const size = ui.getDraftLayoutSize?.(dlg,640,480) || {width:640,height:480}
        ui.showDialog(dlg.container,size.width,size.height,true,false)
        dlg.init()
      })
      if (restore) {
        const xml = list[index].data
        window.diagramImport.model(xml,source.name)
        const desc = await source.getFile()
        const file = new LocalFile(ui,xml,source.name,false,source,desc,
          await source.queryPermission({mode:'readwrite'}) === 'granted')
        ui.fileLoaded(file)
        if (ui.fileLoadedError || ui.getCurrentFile() !== file) throw Error('无法恢复草稿')
        ui.setMode(App.MODE_DEVICE)
        file.setModified(true)
        file.addUnsavedStatus()
        liveReady = true
      }
      await invoke('choose_draft',{index,restore})
      return restore
    }
    window.desktopOpen = async entry => {
      const source = handle(entry)
      if (!foreign(entry.name)) {
        try { if (await recover(source)) return }
        catch (error) {
          await invoke('choose_draft',{index:null,restore:false}).catch(report)
          ui.handleError({message:String(error)})
          if (ui.getCurrentFile()?.fileHandle === source) return
        }
      }
      if (!pdfName(entry.name) && !foreign(entry.name)) {
        return ui.loadFileSystemEntry(source,null,(e,title) => {
          liveReady = true
          source.release()
          ui.handleError(e,title)
        })
      }
      try {
        if (foreign(entry.name)) return await ui.openFileHandle(null,entry.name,await source.getFile(),true,source)
        const file = await window.readDesktopFile(source)
        ui.fileLoaded(file)
        ui.setMode(App.MODE_DEVICE)
      } catch (e) {
        ui.handleError({message:String(e)})
      } finally {
        if (ui.getCurrentFile()?.fileHandle !== source) await source.release()
      }
    }
    // A browser-only title change leaves an open document bound to its old disk path.
    LocalFile.prototype.isRenamable = function() { return !this.fileHandle }
    const autosave = LocalFile.prototype.isAutosave
    LocalFile.prototype.isAutosave = function() {
      if (!pdfName(this.fileHandle?.name)) return autosave.call(this)
      return !this.invalidFileHandle && !this.inConflictState && localStorage.getItem('desktop.pdfAutosave') === '1'
    }
    const optional = LocalFile.prototype.isAutosaveOptional
    LocalFile.prototype.isAutosaveOptional = function() {
      return !pdfName(this.fileHandle?.name) && optional.call(this)
    }
    ui.desktopPdfAutosave = () => {
      const enabled = localStorage.getItem('desktop.pdfAutosave') === '1'
      ui.confirm(enabled ? '关闭 PDF 自动保存？' : '开启 PDF 自动保存？每次保存都会重新生成整份 PDF。', () => {
        localStorage.setItem('desktop.pdfAutosave',enabled ? '0' : '1')
        const file = ui.getCurrentFile()
        if (enabled && pdfName(file?.fileHandle?.name)) file.clearAutosave()
      })
    }
    window.desktopClose = async (keepWindow = false, confirmDiscard = null) => {
      if (closing || savePending()) return
      closing = true
      let paused
      try {
        ui.editor.graph.stopEditing(false)
        const file = ui.getCurrentFile()
        if (file?.savingFile) return
        // DrawioFile replaces lastChanged on every edit, even when already dirty.
        const revision = file?.lastChanged
        const finish = async (discard = false) => {
          if (file !== ui.getCurrentFile()) return
          if (file?.savingFile || ui.editor.graph.isEditing() ||
              file?.lastChanged !== revision || (!discard && file?.isModified())) {
            if (EditorUi.draftSaveDelay > 0) await drafts.tick()
            return
          }
          if (!keepWindow) {
            await invoke('close_editor')
            paused = null
            return
          }
          const blank = new LocalFile(ui,ui.emptyDiagramXml,null,true)
          // DrawioFile.close autosaves a modified file when fileLoaded replaces it.
          if (discard) file.setModified(false)
          ui.fileLoaded(blank)
          if (!ui.fileLoadedError && ui.getCurrentFile() === blank) {
            await file?.fileHandle?.release?.()
            return true
          }
        }
        const modified = file?.isModified()
        if (modified) {
          // An outstanding autosave must not commit changes while the user considers Discard.
          if (file.autosaveThread != null) paused = file
          file.clearAutosave()
          const title = file.getTitle() || 'Diagram.drawio'
          if (EditorUi.draftSaveDelay > 0) await drafts.checkpoint(file)
          const choice = confirmDiscard ? await confirmDiscard() : await invoke('close_choice',{title})
          if (file !== ui.getCurrentFile()) return
          if (choice === 'save') {
            if (!await ui.saveFile(false)) return
            return await finish()
          }
          if (choice !== 'discard') return
        }
        await drafts.clear()
        return await finish(modified)
      } catch (e) { ui.handleError({message:String(e)}) }
      finally {
        closing = false
        if (paused && paused === ui.getCurrentFile() && paused.isModified() &&
            !paused.savingFile && paused.autosaveThread == null && paused.isAutosave()) {
          paused.fileChanged(false)
        }
      }
    }
    window.installExports(ui)
    window.installMenu(ui)
    window.installUrlImport(ui,asUrl)
    const syncBusy = window.installSync(ui,handle)
    window.installLive(ui, () => liveReady, () => closing || savePending() || syncBusy())
    window.installLibraries(ui,handle)
    invoke('ready').then(async ({entry, draft, copy}) => {
      if (copy) {
        const file = new LocalFile(ui,copy.xml,copy.title,true)
        ui.fileLoaded(file)
        if (ui.fileLoadedError || ui.getCurrentFile() !== file) throw Error('无法打开图纸副本')
        file.setModified(true)
        file.addUnsavedStatus()
      }
      if (entry) await window.desktopOpen(entry)
      if (draft) await drafts.restore(draft)
      // Normal files finish in openFileHandle after the asynchronous FileReader.
      if (!entry || pdfName(entry.name) || foreign(entry.name)) liveReady = true
      setTimeout(() => {
        const graph = ui.editor.graph
        const cells = graph.getChildVertices(graph.getDefaultParent())
        report(JSON.stringify({
          version: EditorUi.VERSION,
          fusion: Editor.isSimpleModern() && !!document.querySelector('.geSimpleModern') &&
            !!document.querySelector('link[rel="stylesheet"][href*="fusion.min.css"]'),
          canvas: [graph.container.clientWidth,graph.container.clientHeight],
          vertices: cells.length,
          rendered: cells.filter(c => graph.view.getState(c)?.shape?.node?.isConnected).length,
          local: !!ui.getCurrentFile()?.fileHandle
        }))
      }, 2000)
    }).catch(error => ui.showError('无法载入图纸，原文件已保留', String(error), '知道了'))
  }
})()
