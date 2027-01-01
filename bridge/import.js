window.transformDiagram = async (ui, job) => {
  if (job.normalize) ui.editor.graph.normalizeModel()
  if (job.layout) {
    // The editor reports layout errors through handleError instead of the callback.
    const original = ui.handleError
    try {
      await new Promise((resolve,reject) => {
        ui.handleError = reject
        ui.executeLayoutSpec(job.layout,resolve)
      })
    } finally { ui.handleError = original }
  }
}

window.diagramImport = {
  foreign: name => EditorUi.isVisioFilename(name) || /\.(mmd|mermaid)$/i.test(name),

  pdf(url) {
    const xml = Editor.extractGraphModelFromPdf(url)
    if (!xml) throw Error(mxResources.get('notADiagramFile'))
    return xml
  },

  async convert(ui, file, name, mermaidImage = false) {
    if (/\.(vdx|vsx)$/i.test(name)) throw Error(mxResources.get('unsupportedFormat') + ' (Visio 2003 XML → VSDX)')
    if (EditorUi.isVisioFilename(name)) {
      return new Promise((resolve,reject) => ui.importVisio(file,resolve,reject,name))
    }
    const text = new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
    const model = await new Promise((resolve,reject) => {
      if (mermaidImage) ui.parseMermaidImage(text,resolve,reject)
      else ui.parseMermaidDiagram(text,null,resolve,reject)
    })
    return ui.createMermaidPageXml(model)
  },

  model(xml, name) {
    const node = xml && Editor.extractGraphModel(mxUtils.parseXml(xml).documentElement,true)
    if (!node) throw Error(mxResources.get('errorLoadingFile') + ' ' + name)
    return node
  }
}

window.installUrlImport = (ui,asUrl,invoke) => {
  ui.desktopUrlImport = async (mode,input) => {
    if (!input) return
    const current = ui.getCurrentFile()
    const checkCurrent = () => {
      if (ui.getCurrentFile() !== current) throw Error(mxResources.get('fileChanged'))
    }
    try {
      const url = new URL(input)
      const bytes = await invoke('download_diagram',{url:url.href,language:mxClient.language})
      checkCurrent()
      const name = decodeURIComponent(url.pathname.split('/').pop() || 'Diagram.drawio')
      const type = /\.png$/i.test(name) ? 'image/png' : /\.svg$/i.test(name) ? 'image/svg+xml' : 'text/xml'
      const file = new File([bytes],name,{type})
      if (mode === 'importFrom') return ui.importFiles([file],null,null,ui.maxImageSize)
      if (mode === 'openLibraryFrom') {
        const xml = await file.text()
        checkCurrent()
        // Let loadLibrary decode and normalize icon titles before accepting the images.
        const loader = Object.create(ui)
        loader.libraryLoaded = (file,images,...metadata) => {
          if (!Array.isArray(images)) throw Error(mxResources.get('notALibraryFile'))
          ui.libraryLoaded(file,images,...metadata)
        }
        loader.loadLibrary(new UrlLibrary(ui,xml,url.href))
        ui.showSidebar()
        return
      }
      if (window.diagramImport.foreign(name)) return ui.openFileHandle(null,name,file,true)
      let xml
      if (type === 'image/png' || /\.pdf$/i.test(name)) {
        const data = await asUrl(new Blob([bytes],{type:type === 'image/png' ? type : 'application/pdf'}))
        xml = type === 'image/png' ? ui.extractGraphModelFromPng(data) : window.diagramImport.pdf(data)
      } else xml = await file.text()
      checkCurrent()
      const model = window.diagramImport.model(xml,name)
      ui.openLocalFile(mxUtils.getXml(model),name,true)
    } catch (error) {
      if (error !== 'AbortError') ui.handleError({message:String(error?.message || error)})
    }
  }
}
