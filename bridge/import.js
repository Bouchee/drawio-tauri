window.decodeDiagramBase64 = data => Uint8Array.fromBase64(data)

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

  decodeLibrary(ui, file) {
    // Let callers publish only after their own checks, using the upstream decoder.
    const loader = Object.create(ui)
    let content
    loader.libraryLoaded = (_, ...args) => { content = args }
    loader.loadLibrary(file)
    if (!Array.isArray(content?.[0])) throw Error(mxResources.get('notALibraryFile'))
    return content
  },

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

  isLibrary(data) {
    return /^\s*(?:<\?xml[^>]*>\s*)?<mxlibrary\b/.test(data)
  },

  diagramFilename(name) {
    return name.replace(/(?:\.[^.]*)?$/, '.drawio')
  },

  async graphML(ui,root,xml,name) {
    if (Editor.extractParserError(root) != null) throw Error(mxResources.get('notADiagramFile'))
    // The bundled codec reuses its page counter for edges, skipping or repeating later graphs.
    const graphs = Array.from(root.children).filter(child => child.nodeName === 'graph')
    if (!graphs.length) throw Error(mxResources.get('notADiagramFile'))
    if (graphs.length > 1) throw Error(mxResources.get('unsupportedFormat') + ' (GraphML: '+graphs.length+' graphs)')
    const data = await new Promise((resolve,reject) => ui.importGraphML(xml,resolve,reject))
    const model = window.diagramImport.model(data,name)
    if (Editor.extractParserError(model) != null || model.getElementsByTagName('diagram').length !== 1) {
      throw Error(mxResources.get('notADiagramFile'))
    }
    return {data,model,title:window.diagramImport.diagramFilename(name)}
  },

  model(xml, name, root = xml && mxUtils.parseXml(xml).documentElement) {
    const node = root && Editor.extractGraphModel(root,true)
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
        const library = new UrlLibrary(ui,xml,url.href)
        ui.libraryLoaded(library,...window.diagramImport.decodeLibrary(ui,library))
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
      const root = xml && mxUtils.parseXml(xml).documentElement
      if (root?.nodeName === 'graphml') {
        const result = await window.diagramImport.graphML(ui,root,xml,name)
        checkCurrent()
        return ui.openLocalFile(result.data,result.title,true)
      }
      const model = window.diagramImport.model(xml,name,root)
      if (Editor.extractParserError(model) != null) throw Error(mxResources.get('notADiagramFile'))
      ui.openLocalFile(model === root ? xml : mxUtils.getXml(model),name,true)
    } catch (error) {
      if (error !== 'AbortError') ui.handleError({message:String(error?.message || error)})
    }
  }
}
