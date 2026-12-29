;(() => {
  const ready = window.desktopReady
  window.desktopReady = ui => {
    ready(ui)
    const timer = setInterval(() => {
      const file = ui.getCurrentFile()
      const graph = ui.editor.graph
      if (!file || !graph.model.getCell('a')) return
      clearInterval(timer)
      // A non-finite field must become JSON null before WebKit bridges the reply.
      const live = window.desktopLive
      // Exercise the actual edit guards while holding a simulated mouse drag.
      let dragging = true
      window.desktopLive = (name,...args) => {
        const previous = graph.isMouseDown
        if (dragging) graph.isMouseDown = true
        try { return {...live(name,...args), nonFinite: NaN} }
        finally {
          graph.isMouseDown = previous
          if (name === 'undo') dragging = false
        }
      }
      ui.editor.autosave = false
      file.isAutosave = () => false
      graph.insertVertex(graph.getDefaultParent(),'html','HTML',50,200,150,60,'html=1;whiteSpace=wrap;')
      const noGeo = graph.insertVertex(graph.getDefaultParent(),'no-geo','no geometry',0,0,50,50)
      graph.model.setGeometry(noGeo,null)
      const cell = graph.model.getCell('a')
      graph.model.setValue(cell, '未保存的节点')
      graph.setSelectionCells([cell, graph.model.getCell('e')])
    }, 100)
  }
})()
