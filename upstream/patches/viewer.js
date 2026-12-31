// The static viewer has no importers, layout engine or custom font support.
function viewerSupports(node) {
  const pages = node.getElementsByTagName('diagram')
  if (pages.length > 1) return false
  const model = pages.length ? Editor.parseDiagramNode(pages[0].cloneNode(true)) : node
  if (model?.nodeName !== 'mxGraphModel' || model.hasAttribute('extFonts')) return false
  for (const cell of model.getElementsByTagName('mxCell')) {
    const style = cell.getAttribute('style') || ''
    for (const [,name] of style.matchAll(/(?:^|;)(?:shape|indicatorShape)=([^;]+)/g)) {
      if (!Object.hasOwn(mxCellRenderer.defaultShapes,name) &&
          !(/^mxgraph\.[\w.]+$/.test(name) && mxStencilRegistry.getStencil(name))) return false
    }
  }
  return true
}

async function startViewer() {
  const load = src => new Promise((resolve,reject) => mxscript(src,resolve,null,null,null,reject))
  await load('js/PreConfig.js')
  Object.assign(window,{
    onDrawioViewerLoad:()=>{}, PROXY_URL:'proxy', STYLE_PATH:'styles', SHAPES_PATH:'shapes',
    STENCIL_PATH:'stencils', DRAW_MATH_URL:'math4/es5', GRAPH_IMAGE_PATH:'img',
    mxImageBasePath:'mxgraph/images', mxBasePath:'mxgraph/', mxLoadResources:false,
    mxLanguage:'en', IMAGE_PATH:'images', DRAWIO_BASE_URL:location.origin
  })
  await load('js/viewer-static.min.js')
  await load('js/stencils.min.js')
  await load('js/PostConfig.js')
  if (!document.body) await new Promise(resolve => document.addEventListener('DOMContentLoaded',resolve,{once:true}))
  const resources = await fetch('resources/dia.txt')
  if (!resources.ok) throw Error('Missing diagram resources')
  mxResources.parse(await resources.text())
  // getPagesForNode
  const render = window.renderCli
  window.renderCli = async (ui,job,id) => {
    try {
      const bytes = Uint8Array.fromBase64?.(job.data) ?? Uint8Array.from(atob(job.data),c=>c.charCodeAt(0))
      const xml = new TextDecoder('utf-8',{fatal:true}).decode(bytes)
      if (viewerSupports(window.diagramImport.model(xml,job.name))) return render(ui,job,id)
    } catch {
      // Let the full editor handle imports and report conversion errors.
    }
    return loadFullEditor()
  }
  window.canReuseCli = () => false
  window.desktopReady(new HeadlessEditorUi())
}

// Keep the original window, job id and deadline. A new document clears viewer globals.
function loadFullEditor() {
  const url = new URL(location.href)
  url.searchParams.set('full','1')
  location.replace(url.href)
  return new Promise(()=>{})
}
