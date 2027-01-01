// Each window owns its revision. A token from another page or an older edit cannot write.
window.installLive = (ui, ready, busy) => {
  const {graph, undoManager} = ui.editor
  const model = graph.model
  const top = () => undoManager.history[undoManager.indexOfNextAdd - 1]
  let revision, owner, tab, lastEdit
  const invalidate = () => {
    revision = null
    lastEdit = null
  }
  model.addListener(mxEvent.CHANGE, invalidate)

  function vertex(id) {
    const cell = typeof id === 'string' && model.getCell(id)
    if (!cell?.vertex || !model.contains(cell) || graph.isCellLocked(cell)) throw Error('Unknown or locked vertex')
    return cell
  }
  function text(label) {
    if (typeof label !== 'string' || label.length > 4096 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(label)) throw Error('Invalid label')
    return label
  }
  function keys(value, allowed) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(k => !allowed.includes(k))) throw Error('Unexpected edit fields')
  }
  function plan(name, args) {
    const parent = graph.getDefaultParent()
    if (name === 'connect_cells') {
      keys(args,['revision','source','target','label'])
      const a = vertex(args.source), b = vertex(args.target)
      const label = args.label === undefined ? '' : text(args.label)
      if (a === b || graph.isCellLocked(parent) || !graph.isValidConnection(a,b)) throw Error('Invalid connection')
      return [() => graph.insertEdge(parent,null,label,a,b,'edgeStyle=orthogonalEdgeStyle;endArrow=block;html=0;')]
    }
    const insert = name === 'insert_cells'
    if (!insert && name !== 'update_cells') throw Error('Unknown operation')
    keys(args,['revision','cells'])
    if (!Array.isArray(args.cells) || !args.cells.length || args.cells.length > 100) throw Error('Expected 1–100 cells')
    const seen = new Set()
    return args.cells.map(spec => {
      keys(spec,['label','x','y','width','height','fill','stroke',...(insert ? [] : ['id'])])
      const cell = insert ? null : vertex(spec.id)
      if (insert && (graph.isCellLocked(parent) || spec.x === undefined || spec.y === undefined)) throw Error('Expected x and y on an unlocked layer')
      if (cell && (seen.has(cell) || Object.keys(spec).length < 2)) throw Error('Empty or duplicate update')
      seen.add(cell)
      const label = insert || spec.label !== undefined ? text(spec.label) : undefined
      const geo = insert ? new mxGeometry(0,0,120,50) : model.getGeometry(cell)?.clone()
      let moved = false
      for (const key of ['x','y','width','height']) {
        const n = spec[key]
        if (n === undefined) continue
        const size = key === 'width' || key === 'height'
        if (!geo || !Number.isFinite(n) || Math.abs(n)>100000 || (size && n<1) || geo.relative ||
            (cell && !(size ? graph.isCellResizable(cell) : graph.isCellMovable(cell)))) throw Error('Invalid or protected geometry')
        geo[key] = n
        moved = true
      }
      for (const color of [spec.fill,spec.stroke]) {
        if (color !== undefined && (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))) throw Error('Expected #RRGGBB')
      }
      if (cell && label !== undefined && !graph.isCellEditable(cell)) throw Error('Label is locked')
      return () => {
        const target = cell || graph.insertVertex(parent,null,label,geo.x,geo.y,geo.width,geo.height,'rounded=1;html=0;whiteSpace=wrap;')
        if (cell && moved) model.setGeometry(cell,geo)
        if (cell && label !== undefined) graph.cellLabelChanged(cell,graph.isHtmlLabelShown(cell) ? mxUtils.htmlEntities(label, false).replace(/\r\n?|\n/g,'<br>') : label,false)
        if (spec.fill) graph.setCellStyles('fillColor',spec.fill,[target])
        if (spec.stroke) graph.setCellStyles('strokeColor',spec.stroke,[target])
        return target
      }
    })
  }

  window.desktopLive = (name,args,expires) => {
    try {
      if (!ready()) throw Error('Editor is loading the document')
      const file = ui.getCurrentFile(), page = ui.currentPage
      if (!file || ui.fileLoadedError) throw Error('No active diagram')
      if (owner !== file || tab !== page) {
        owner = file
        tab = page
        invalidate()
      }
      const editing = graph.isEditing()
      const result = {}
      if (name === 'get_current_page') result.xml = mxUtils.getXml(ui.editor.getGraphXml())
      else if (name === 'get_selection') {
        result.selection = graph.getSelectionCells().map(cell => ({
          id:cell.id, label:graph.convertValueToString(cell), parent:cell.parent?.id ?? null,
          type:cell.edge ? 'edge' : cell.children?.length ? 'group' : 'vertex',
          source:cell.source?.id ?? null, target:cell.target?.id ?? null
        }))
      } else if (name !== 'get_active_document') {
        if (!revision || args.revision !== revision) throw Error('Canvas changed. Read the target again.')
        if (Date.now()>expires || busy() || editing || graph.isMouseDown || !graph.isEnabled() ||
            !window.desktopCanEdit(ui,file) || ui.dialogs?.length ||
            file.savingFile || file.inConflictState || model.updateLevel) throw Error('Editor busy or read-only')
        if (name === 'undo') {
          keys(args,['revision'])
          if (!lastEdit || top() !== lastEdit || !undoManager.canUndo()) throw Error('No current MCP edit to undo')
          undoManager.undo()
          lastEdit = null
        } else {
          // Resolve and validate the whole batch before beginning a single undo step.
          const operations = plan(name,args)
          const previous = top()
          model.beginUpdate()
          try { result.ids = operations.map(apply => apply().id) }
          finally { model.endUpdate() }
          if (previous !== top()) lastEdit = top()
        }
      }
      revision ??= Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
      return {...result,revision,title:file.getTitle(),path:file.fileHandle?.path ?? null,
        unsavedChanges:!!file.isModified(),editing,
        page:{id:page?.getId() ?? null,name:page?.getName() ?? null,index:page ? ui.pages.indexOf(page) : 0}}
    } catch (error) { return {error:String(error.message || error)} }
  }
}
