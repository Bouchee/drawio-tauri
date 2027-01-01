// Each window owns its revision. A token from another page or an older edit cannot write.
window.installLive = (ui, ready, busy) => {
  const {graph, undoManager} = ui.editor
  const {fields,cell:cellFields,operations} = /* live edits */ {}
  const update = {...cellFields,...operations.update_cells.cellExtra}
  const geometry = Object.keys(cellFields).filter(key=>fields[cellFields[key]].type === 'number')
  const labelPattern = new RegExp(fields.label.pattern)
  const colorPattern = new RegExp(fields.color.pattern)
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
    if (typeof label !== 'string' || label.length > fields.label.maxLength || !labelPattern.test(label)) throw Error('Invalid label')
    return label
  }
  function keys(value, allowed, required) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(k => !Object.hasOwn(allowed,k)) || required.some(k => !Object.hasOwn(value,k))) throw Error('Unexpected edit fields')
  }
  function plan(name, args, op) {
    const parent = graph.getDefaultParent()
    if (name === 'connect_cells') {
      const a = vertex(args.source), b = vertex(args.target)
      const label = args.label === undefined ? '' : text(args.label)
      if (a === b || graph.isCellLocked(parent) || !graph.isValidConnection(a,b)) throw Error('Invalid connection')
      return [() => graph.insertEdge(parent,null,label,a,b,'edgeStyle=orthogonalEdgeStyle;endArrow=block;html=0;')]
    }
    const insert = name === 'insert_cells'
    if (!insert && name !== 'update_cells') throw Error('Unknown operation')
    if (!Array.isArray(args.cells) || args.cells.length < fields.cells.minItems || args.cells.length > fields.cells.maxItems) throw Error('Invalid cell count')
    const seen = new Set()
    return args.cells.map(spec => {
      keys(spec,insert ? cellFields : update,op.cellRequired)
      const cell = insert ? null : vertex(spec.id)
      if (insert && graph.isCellLocked(parent)) throw Error('Layer is locked')
      if (cell && (seen.has(cell) || Object.keys(spec).length < op.minProperties)) throw Error('Empty or duplicate update')
      seen.add(cell)
      const label = insert || spec.label !== undefined ? text(spec.label) : undefined
      const geo = insert ? new mxGeometry(0,0,120,50) : model.getGeometry(cell)?.clone()
      let moved = false
      for (const key of geometry) {
        const n = spec[key]
        if (n === undefined) continue
        const rule = fields[cellFields[key]]
        const size = rule === fields.size
        if (!geo || !Number.isFinite(n) || n < rule.minimum || n > rule.maximum || geo.relative ||
            (cell && !(size ? graph.isCellResizable(cell) : graph.isCellMovable(cell)))) throw Error('Invalid or protected geometry')
        geo[key] = n
        moved = true
      }
      for (const color of [spec.fill,spec.stroke]) {
        if (color !== undefined && (typeof color !== 'string' || !colorPattern.test(color))) throw Error('Expected #RRGGBB')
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
        if (!Object.hasOwn(operations,name)) throw Error('Unknown operation')
        const op = operations[name]
        keys(args,op.args,op.required)
        if (name === 'undo') {
          if (!lastEdit || top() !== lastEdit || !undoManager.canUndo()) throw Error('No current MCP edit to undo')
          undoManager.undo()
          lastEdit = null
        } else {
          // Resolve and validate the whole batch before beginning a single undo step.
          const changes = plan(name,args,op)
          const previous = top()
          model.beginUpdate()
          try { result.ids = changes.map(apply => apply().id) }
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
