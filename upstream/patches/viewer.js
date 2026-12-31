// The static viewer has no importers, layout engine or custom font support.
function viewerSupports(node, preflight = false) {
  // WebKit can return a partial model. Let the full editor repair it before inspecting shapes.
  if (preflight && node.getElementsByTagName('parsererror').length) return false
  const pages = node.getElementsByTagName('diagram')
  if (pages.length > 1) return false
  // Compressed pages need the viewer's decoder. Check their actual shapes after loading.
  let model = node
  if (pages.length) {
    model = preflight ? pages[0].firstElementChild : Editor.parseDiagramNode(pages[0].cloneNode(true))
    if (preflight && !model) return true
  }
  if (model?.nodeName !== 'mxGraphModel' || model.hasAttribute('extFonts')) return false
  for (const cell of model.getElementsByTagName('mxCell')) {
    const style = cell.getAttribute('style') || ''
    for (const [,name] of style.matchAll(/(?:^|;)(?:shape|indicatorShape)=([^;]+)/g)) {
      if (preflight) {
        if (name.includes('.') && !name.startsWith('mxgraph.')) return false
      } else if (!Object.hasOwn(mxCellRenderer.defaultShapes,name) &&
          !(/^mxgraph\.[\w.]+$/.test(name) && mxStencilRegistry.getStencil(name))) return false
    }
  }
  return true
}

async function startViewer(startFullEditor) {
  const job = await window.preloadViewerJob()
  const bytes = Uint8Array.fromBase64?.(job.data) ?? Uint8Array.from(atob(job.data),c=>c.charCodeAt(0))
  const xml = new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  const root = new DOMParser().parseFromString(xml,'text/xml').documentElement
  if (!viewerSupports(root,true)) return startFullEditor()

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
  if (!viewerSupports(Editor.extractGraphModel(root,true))) return loadFullEditor()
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
