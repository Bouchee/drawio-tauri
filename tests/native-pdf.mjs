// Run with a debug native editor. Only the final call to the system printer is intercepted.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmodSync,cpSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {PDFDocument,PDFName,extractPageContents,parseContentStream,decodePDFRawStream,PDFHexString,PDFRawStream} from '@cantoo/pdf-lib'

function exercise(stage,name) {
  const ready = window.desktopReady
  const {invoke} = window.desktop
  const check = (ok,label) => { if (!ok) throw Error(label) }
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  const until = async (test,label) => {
    for (let i=0; i<400; i++) {
      if (test()) return
      await wait(50)
    }
    throw Error('timeout '+label)
  }
  window.desktopReady = ui => {
    ready(ui)
    const close = window.desktopClose
    window.desktopClose = async (...args) => {
      const result = await close(...args)
      if (args[2]?.entry) window.opened = true
      return result
    }
    test(ui).then(()=>'PASS '+stage,e=>'FAIL '+stage+' '+e+' '+e.stack)
      .then(message=>invoke('report',{message})).finally(()=>window.desktopClose(false,async ()=>'discard'))
  }
  async function test(ui) {
    const graph = ui.editor.graph
    const handle = () => ui.getCurrentFile()?.fileHandle
    await until(()=>window.opened && handle()?.name===name,'opening '+name)
    const file = ui.getCurrentFile()
    const source = handle()
    const insert = value => graph.insertVertex(graph.getDefaultParent(),null,value,60,150,120,40)
    const has = label => graph.getChildVertices(graph.getDefaultParent()).some(c=>c.value===label)
    const intact = label => handle()===source && file.isModified() && has(label)
    let error
    ui.handleError = e => { error = e.message || String(e) }
    if (stage==='export') {
      ui.editor.autosave = false
      const cell = insert('待保存')
      const dialog = async action => {
        await until(()=>!ui.dialog && !ui.isBehindModal(graph.container),'previous dialog')
        const command = ui.actions.get(action)
        check(command?.isVisible() && command.isEnabled(),action+' unavailable')
        command.funct()
        await until(()=>document.querySelector('.geDialog #gePrintDlgAllPages'),action)
        return document.querySelector('.geDialog')
      }
      const click = (dlg,key) => {
        const btn = [...dlg.querySelectorAll('button')].find(b=>b.textContent===mxResources.get(key))
        check(btn,'button '+key)
        btn.click()
      }
      const save = ui.saveLocalFile.bind(ui)
      let saved
      ui.saveLocalFile = async (...args) => saved = await save(...args)
      for (const embed of [false,true]) {
        const dlg = await dialog('exportPdf')
        click(dlg,'allPages')
        if (dlg.querySelector('#gePrintDlgInclude').checked!==embed) click(dlg,'includeCopyOfMyDiagram')
        if (dlg.querySelector('#gePrintDlgCrop').checked!==embed) click(dlg,'cropToDiagram')
        dlg.querySelector('#gePrintDlgZoom').value = embed ? '175%' : '100%'
        dlg.querySelector('#gePrintDlgBorder').value = embed ? 17 : 0
        saved = undefined
        dlg.querySelector('.gePrimaryBtn').click()
        await until(()=>error || saved!=null,'PDF write')
        check(!error && saved && intact('待保存'),error || 'export changed source')
      }
      check(!await save(await ui.desktopPdf({crop:true}),'取消.pdf') && !error && intact('待保存'),'cancelled export')
      check(await ui.desktopPdf({from:2,to:1}).then(()=>false,()=>true),'invalid range accepted')
      const single = await PDFLib.PDFDocument.load(await ui.desktopPdf({from:2,to:2,crop:true,embed:true}))
      const xml = mxUtils.parseXml(decodeURIComponent(single.getSubject()))
      check(single.getPageCount()===1 && xml.getElementsByTagName('diagram').length===1 &&
        xml.getElementsByTagName('diagram')[0].getAttribute('id')==='Two','page range')
      graph.setSelectionCell(cell)
      const selected = await dialog('exportPdf')
      click(selected,'selection')
      if (!selected.querySelector('#gePrintDlgCrop').checked) click(selected,'cropToDiagram')
      selected.querySelector('#gePrintDlgZoom').value = '100%'
      selected.querySelector('#gePrintDlgBorder').value = 0
      saved = undefined
      selected.querySelector('.gePrimaryBtn').click()
      await until(()=>error || saved!=null,'selection export')
      check(!error && saved && intact('待保存'),error || 'selection export')
      const far = graph.insertVertex(graph.getDefaultParent(),null,'Third',2*graph.pageFormat.width*graph.pageScale+50,50,90,40)
      const print = await dialog('print')
      click(print,'currentPage')
      // Fusion remembers the preceding selection crop. Use the original sheets for this print.
      print.querySelector('#gePrintDlgPageView').click()
      if (!print.querySelector('#gePrintDlgSkipEmpty').checked) click(print,'skipEmptyPages')
      print.querySelector('.gePrimaryBtn').click()
      await until(()=>error || window.printArgs,'print preview')
      check(!error,error)
      if (mxClient.IS_MAC) {
        const [bytes,options] = window.printArgs
        const [size,landscape] = JSON.parse(options.headers.paper)
        const {width,height} = graph.pageFormat
        check(size.width===Math.min(width,height)*254 && size.height===Math.max(width,height)*254 &&
          landscape===(width>height),'paper settings')
        check((await PDFLib.PDFDocument.load(bytes)).getPageCount()===2,'sparse print PDF')
      } else {
        check(!window.printArgs.length && document.querySelectorAll('#desktop-print img').length===2,'sparse print DOM')
        window.dispatchEvent(new Event('afterprint'))
        check(!document.querySelector('#desktop-print'),'print cleanup')
      }
      graph.removeCells([far])
      check(intact('待保存'),'printing changed document')
    } else if (stage==='open') {
      ui.editor.autosave = false
      insert('保留')
      for (const invalid of ['plain','broken']) {
        error = null
        await window.desktopClose(true,async ()=>'discard',{})
        check(error && intact('保留'),'opening '+invalid+' replaced current file')
      }
      await window.desktopClose(true,async ()=>'discard',{})
      check(handle()?.name==='编辑.drawio.pdf' && has('待保存'),'open through picker')
      insert('已保存')
      check(await ui.saveFile(false) && !ui.getCurrentFile().isModified(),'in-place save')
    } else if (stage==='autosave') {
      check(has('已保存'),'saved edit missing')
      const ordinary = ui.editor.autosave
      const action = ui.actions.get('autosave')
      check(action.isEnabled() && !action.isSelected() && !file.isAutosave(),'PDF autosave default')
      insert('自动保存')
      action.funct()
      check(action.isSelected() && file.isAutosave() && ui.editor.autosave===ordinary,'PDF autosave independence')
      await until(()=>!file.isModified(),'automatic save')
      action.funct()
      check(!file.isAutosave() && ui.editor.autosave===ordinary,'disable autosave')
    } else if (stage==='protect') {
      check(has('自动保存'),'autosave readback')
      insert('本地')
      const {id} = source
      const bytes = await ui.desktopPdf({embed:true,crop:true})
      check(!await ui.saveLocalFile(bytes,name) && error && intact('本地'),'export overwrote source')
      const committed = await invoke('read_document',{id})
      const other = await invoke('refresh_document',{id})
      await invoke('write_document',{id:other.id,data:(await new Promise(resolve=>
        EditorUi.readEmbedBlob(new Blob([bytes]),'dataUrl',resolve))).split(',')[1],backup:false})
      await invoke('release_document',{id:other.id})
      await until(()=>file.inConflictState,'external PDF edit')
      check(await invoke('write_document',{id,data:committed.data}).then(()=>false,()=>true) && intact('本地'),'stale write')
    } else {
      const {id} = source
      check(!await invoke('writable',{id}),'read-only PDF writable')
      const {data} = await invoke('read_document',{id})
      check(await invoke('write_document',{id,data}).then(()=>false,()=>true),'wrote read-only PDF')
    }
  }
}

const binary = resolve(process.argv[2] || 'src-native/target/debug/drawio-native')
const tauri = process.argv[3] && resolve(process.argv[3])
const dir = mkdtempSync(join(tmpdir(),'drawio-pdf-'))
const path = name => join(dir,name)
const web = path('dist')
const source = '源.drawio', editable = '编辑.drawio.pdf'
const read = name => readFileSync(path(name))
const env = {...process.env,HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_DIAGNOSTICS:'1',
  DRAWIO_TEST_DIR:dir,WEBVIEW2_USER_DATA_FOLDER:path('webview')}
const page = (id,label,width,height) => '<diagram id="'+id+'" name="'+id+'"><mxGraphModel page="1" pageScale="1" pageWidth="'+width+'" pageHeight="'+height+'">'+
  '<root><mxCell id="0"/><mxCell id="1" parent="0"/><object id="2" label="'+label+'"'+(id==='One'?' link="data:page/id,Two"':'')+'>'+
  '<mxCell parent="1" vertex="1"><mxGeometry x="50" y="50" width="160" height="60" as="geometry"/></mxCell></object></root></mxGraphModel></diagram>'
const sample = '<mxfile>'+page('One','中文 Start 齿轮',600,400)+page('Two','测试 End',400,600)+'</mxfile>'

function checkVector(page,label) {
  const items = extractPageContents(page.node)
  // pdf-lib ignores ActualText. Apply each single-glyph override at its original character position.
  const runs = items.filter(i=>i.kind==='text').map(i=>Array.from(i.getText().replace(/\n/g,'')))
  const fonts = page.node.Resources().lookup(PDFName.of('Font'))
  let run = -1, index, width
  for (const ref of page.node.Contents().asArray()) {
    const stream = page.doc.context.lookup(ref)
    if (!(stream instanceof PDFRawStream)) continue
    for (const {name,args} of parseContentStream(decodePDFRawStream(stream).decode())) {
      if (name==='BT') { run++; index=0 }
      if (name==='Tf') {
        const font = fonts.lookup(PDFName.of(args[0].value))
        width = font.lookup(PDFName.of('Subtype'))===PDFName.of('Type0') ? 2 : 1
      }
      if (name==='BDC' && args[1]?.ActualText) {
        const hex = Buffer.from(args[1].ActualText.bytes).toString('hex')
        const text = PDFHexString.of(hex).decodeText()
        assert.equal(Array.from(text).length,1,'expected a single-glyph override')
        assert.ok(runs[run]?.[index],'override outside text')
        runs[run][index] = text
      }
      if (name==='Tj' || name==='TJ') {
        for (const part of args.flat()) if (part.bytes) index += part.bytes.length/width
      }
    }
  }
  const text = runs.flat().join('').replace(/\s/g,'')
  assert.ok(text.includes(label),'missing searchable text '+label+' in '+text)
  assert.ok(items.some(item=>item.kind==='graphics' && item.width>10 && item.width<page.getWidth()-1),'no vector shape')
}
try {
  cpSync('dist',web,{recursive:true})
  const exports = join(web,'export.js')
  const capture = readFileSync(exports,'utf8')
  const boundary = 'const invoke = window.desktop.invoke'
  assert.equal(capture.split(boundary).length,2)
  writeFileSync(exports,capture.replace(boundary,
    "const invoke = (cmd,...args) => cmd==='print_preview' ? (window.printArgs=args) : window.desktop.invoke(cmd,...args)"))
  const desktop = join(web,'desktop.js')
  const original = readFileSync(desktop,'utf8')
  function run(stage,name,picks=[]) {
    writeFileSync(path('picks.json'),JSON.stringify(picks))
    writeFileSync(desktop,original+'\n;('+exercise.toString()+')('+JSON.stringify(stage)+','+JSON.stringify(name)+')\n')
    const result = spawnSync(binary,['--dist',web,path(name)],{env,cwd:dir,encoding:'utf8',timeout:90000})
    assert.equal(result.status,0,result.stderr+'\n'+(result.error || ''))
    assert.ok(result.stderr.includes('PASS '+stage),result.stderr)
    console.log('PASS',stage,name)
  }
  writeFileSync(path(source),sample)
  run('export',source,['plain.pdf',editable,null,'selected.pdf'])
  assert.equal(read(source).toString(),sample)
  const plain = await PDFDocument.load(read('plain.pdf'))
  assert.equal(plain.getPageCount(),2)
  assert.ok(!plain.getSubject())
  assert.deepEqual(plain.getPages().map(p=>[Math.round(p.getWidth()),Math.round(p.getHeight())]),[[432,288],[288,432]])
  checkVector(plain.getPage(0),'中文Start齿轮')
  checkVector(plain.getPage(1),'测试')
  const link = plain.getPage(0).node.Annots().lookup(0).lookup(PDFName.of('Dest'))
  assert.equal(link.get(0).toString(),plain.getPage(1).ref.toString())
  const selected = await PDFDocument.load(read('selected.pdf'))
  assert.equal(selected.getPageCount(),1)
  assert.ok(selected.getPage(0).getWidth()<120,'selection crop')
  const originalPdf = read(editable)
  const embedded = await PDFDocument.load(originalPdf)
  assert.equal(embedded.getPageCount(),2)
  assert.ok(decodeURIComponent(embedded.getSubject()).startsWith('<mxfile'))
  console.log('PASS vector paths, Chinese text, page sizes, links, selection and embed')
  writeFileSync(path('broken.pdf'),'%PDF-1.7\nbroken')
  run('open',source,['plain.pdf','broken.pdf',editable])
  assert.deepEqual(read('.$'+editable+'.bkp'),originalPdf)
  run('autosave',editable)
  const saved = read(editable)
  const xml = decodeURIComponent((await PDFDocument.load(saved)).getSubject())
  for (const setting of ['pdfCrop="true"','pdfPercent="175"','pdfBorder="17"']) assert.ok(xml.includes(setting),setting)
  if (tauri) {
    const result = spawnSync(tauri,['-x','-u','-o',path('reopen.xml'),path(editable)],{env,cwd:dir,encoding:'utf8',timeout:30000})
    assert.equal(result.status,0,result.stderr)
    for (const label of ['已保存','自动保存']) assert.ok(read('reopen.xml').toString().includes(label),label)
    console.log('PASS Tauri readback')
  }
  writeFileSync(path('readonly.pdf'),saved)
  chmodSync(path('readonly.pdf'),0o444)
  try { run('readonly','readonly.pdf') }
  finally { chmodSync(path('readonly.pdf'),0o600) }
  assert.deepEqual(read('readonly.pdf'),saved)
  writeFileSync(path('conflict.pdf'),saved)
  run('protect','conflict.pdf',['conflict.pdf'])
  assert.notDeepEqual(read('conflict.pdf'),saved)
  if (process.env.DRAWIO_PDF_ARTIFACTS) {
    const output = mkdtempSync(join(resolve(process.env.DRAWIO_PDF_ARTIFACTS),'pdf-'))
    for (const name of [source,'plain.pdf','selected.pdf',editable]) cpSync(path(name),join(output,name))
    console.log('PDF artifacts',output)
  }
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:250})
}
