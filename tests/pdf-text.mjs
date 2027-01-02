import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {compileFunction, runInNewContext} from 'node:vm'
import * as PDFLib from '@cantoo/pdf-lib'

const source = readFileSync(new URL('../bridge/pdf-text.js', import.meta.url), 'utf8')
const repair = runInNewContext(source + '\nrestoreSearchText', {PDFLib, Uint8Array})
const original = runInNewContext(source + '\noriginalRuns')
test('preserves intentional radicals in the same label and across text runs', () => {
  assert.deepEqual(original(['轴⻮','⻮ 轮','⻮页'], ['轴齿⻮ 轮', '⻮页']), ['轴齿','⻮ 轮','⻮页'])
  assert.deepEqual(original(['门⻢甲','第⻚'], ['门马甲','第页']), ['门马甲','第页'])
})
test('leaves ambiguous or incomplete labels alone', () => {
  assert.deepEqual(original(['⻮轮','⻮轮'], ['齿轮','⻮轮']), ['⻮轮','⻮轮'])
  assert.deepEqual(original(['⻮轮'], ['齿轮轴']), ['⻮轮'])
  assert.deepEqual(original(['⻮轮'], ['车轮','⻮轮机']), ['⻮轮'])
  assert.deepEqual(original(['⽂'], ['文','⽂学']), ['⽂'])
  assert.deepEqual(original(['⻮','轮'],['⻮','轮','齿轮']),['⻮','轮'])
})

test('repairs unambiguous Quartz and WebView2 glyphs outside the codespace definition', async () => {
  for (const [printed, labels, expected, single, marked] of [
    ['!"', ['中文'], '中文'],
    ['!"', ['中文'], '中文', true],
    ['!"', ['中文'], '中文', true, true],
    ['!"', ['中文','⽂'], '中⽂', true, true],
    ['!""', ['中文⽂'], '中⽂⽂'],
    ['!"', ['中文','⽂'], '中⽂'],
    ['!"', ['中门'], '中⽂']
  ]) {
    const pdf = await PDFLib.PDFDocument.create()
    const page = pdf.addPage().node
    const ctx = pdf.context
    const ToUnicode = ctx.register(ctx.flateStream(`begincmap
2 begincodespacerange
<00><FF>
<0000> <2F42>
endcodespacerange
${single ? '2 beginbfchar\n<21> <4E2D>\n<22> <2F42>\nendbfchar' : `2 beginbfrange
<21><21><4e2d>
<22><22><2f42>
endbfrange`}
endcmap`))
    const font = ctx.obj({Type:'Font',Subtype:'Type1',BaseFont:'Helvetica',ToUnicode})
    page.setFontDictionary(PDFLib.PDFName.of('F1'), ctx.register(font))
    const body = 'BT /F1 12 Tf ('+printed+') Tj ET'
    const stream = ctx.register(ctx.flateStream(marked ? '/Span << /ActualText <FEFF4E2D6587> >> BDC '+body+' EMC' : body))
    page.addContentStream(stream)
    repair(pdf, labels)
    if (marked) assert(page.Contents().asArray().includes(stream))
    const map = font.lookup(PDFLib.PDFName.of('ToUnicode'))
    assert.match(PDFLib.arrayAsString(PDFLib.decodePDFRawStream(map).decode()), /<0000> <2F42>/)
    const saved = await PDFLib.PDFDocument.load(await pdf.save())
    const text = PDFLib.extractPageContents(saved.getPage(0).node).find(item => item.kind==='text')
    assert.equal(text.getText(), expected)
  }
})

test('matches whole labels independently of drawing order and repeated occurrences', () => {
  for (const [runs,labels] of [
    [['中⽂'],['中文']],
    [['中⽂件'],['中文件']],
    [['中⽂、测试'],['中文、测试']],
    [['中⽂','中⽂'],['中文','中文']],
    [['⽂'],['文']],
    [['⼈⼯'],['人工']],
    [['⻮轮'],['齿轮']]
  ]) assert.deepEqual(original(runs,labels),labels)
  assert.deepEqual(original(['⽊材','A⼈','⽊材'],['A人','木材','木材']), ['木材','A人','木材'])
  assert.deepEqual(original(['⽂','⽂'],['文','⽂']),['⽂','⽂'])
})

test('a repeated label cannot override a competing reading from another sheet', () => {
  const printed = ['⻮轮','⻋轮','旁注']
  const labels = ['车轮','齿轮','齿轮']
  assert.deepEqual(original(printed,labels),printed)
  assert.deepEqual(original(printed,labels.reverse()),printed)
})

async function roundTrip(body,labels) {
  const pdf = await PDFLib.PDFDocument.create()
  const page = pdf.addPage().node
  const ctx = pdf.context
  for (const [id,subtype,range,mappings] of [
    ['F1','Type1','<00><FF>',['<28> <2EEE>','<29> <8F6E>','<30> <2EEE8F6E>','<20> <0020>','<45> <0045>','<54> <0054>']],
    ['F2','Type0','<0000><FFFF>',['<0128> <2EEE>','<0129> <8F6E>']]
  ]) {
    const ToUnicode = ctx.register(ctx.flateStream('begincmap\n1 begincodespacerange\n'+range+
      '\nendcodespacerange\n'+mappings.length+' beginbfchar\n'+mappings.join('\n')+'\nendbfchar\nendcmap'))
    const font = ctx.obj({Type:'Font',Subtype:subtype,BaseFont:'Helvetica',ToUnicode})
    if (subtype==='Type0') font.set(PDFLib.PDFName.of('Encoding'),PDFLib.PDFName.of('Identity-H'))
    page.setFontDictionary(PDFLib.PDFName.of(id),ctx.register(font))
  }
  page.addContentStream(ctx.register(ctx.flateStream(body)))
  repair(pdf,labels)
  const saved = await PDFLib.PDFDocument.load(await pdf.save())
  const node = saved.getPage(0).node
  const stream = saved.context.lookup(node.Contents().asArray()[0])
  return PDFLib.decodePDFRawStream(stream).decode()
}

test('marks individual glyphs without changing drawing bytes, font switches or spacing', async () => {
  const labels = ['齿轮','齿轮']
  const bytes = await roundTrip('BT /F1 12 Tf (\\050\\)) Tj /F2 11 Tf [<0128> -38.5 <0129>] TJ ET',labels)
  const events = PDFLib.parseContentStream(bytes).flatMap(({name,args}) => {
    if (name==='Tf') return [args[0].value,args[1]]
    if (name==='BDC') return [PDFLib.PDFHexString.of(Buffer.from(args[1].ActualText.bytes).toString('hex')).decodeText()]
    if (name==='Tj' || name==='TJ') return args.flat().map(v=>typeof v==='number' ? v : Buffer.from(v.bytes).toString('hex'))
    return [name]
  })
  assert.deepEqual(events,['BT','F1',12,'齿','28','EMC','29','F2',11,'齿','0128','EMC',-38.5,'0129','ET'])
})

test('leaves unsafe text boundaries, existing marks and multi-character codes intact', async () => {
  for (const body of ['BT /F1 12 Tf (0) Tj ET','BT /F1 12 Tf ( ET ()) Tj ET',
    'BT /F1 12 Tf /Span << /ActualText <FEFF9F7F> >> BDC <28> Tj EMC <29> Tj ET']) {
    assert.equal(PDFLib.arrayAsString(await roundTrip(body,['齿轮'])),body)
  }
})

test('matches whole labels across font runs and on separate sheets', () => {
  const labels = Array.from({length:500}, (_, i) => '齿轮0-'+i)
  const printed = labels.flatMap((_, i) => ['⻮轮', '0-'+i])
  const restored = labels.flatMap((_, i) => ['齿轮', '0-'+i])
  assert.deepEqual(original(printed,labels),restored)
  assert.deepEqual(original(printed.slice(0,20),labels),restored.slice(0,20))
  assert.deepEqual(original(['⻮轮','0-1'], ['齿轮0-1','车轮0-1','旁注']), ['⻮轮','0-1'])
  assert.deepEqual(original(['⻮轮','0-10'], ['齿轮0-1','旁注']), ['⻮轮','0-10'])
  assert.deepEqual(original(['⻮轮'], ['齿轮','⻮轮轴']), ['⻮轮'])
})

test('ignores empty WebView2 text objects without shifting the next glyph', async () => {
  const body = 'BT\nET\nBT /F1 12 Tf <2829> Tj ET\nBT ET'
  const marked = PDFLib.arrayAsString(await roundTrip(body,['齿轮']))
  assert.match(marked, /^BT\nET\nBT .*ActualText <FEFF9F7F>/)
  assert.ok(marked.endsWith('ET\nBT ET'))
})

test('a clipped longer label can veto a complete run with a different reading', () => {
  assert.deepEqual(original(['⻮轮'], ['车轮','齿轮轴']), ['⻮轮'])
  assert.deepEqual(original(['⻮轮','0-1'], ['车轮0-1','齿轮0-11']), ['⻮轮','0-1'])
  assert.deepEqual(original(['轮⻮'], ['轮车','轴轮齿']), ['轮⻮'])
})

// Run the actual export entry point. PDFLib checks that arrays belong to its realm.
const exportsJs = readFileSync(new URL('../dist/export.js',import.meta.url),'utf8')
const app = readFileSync(new URL('../dist/js/app.min.js',import.meta.url),'utf8')
const pixelSize = app.match(/EditorUi\.getSvgPixelSize=function[^}]+};/)[0]
const install = compileFunction(source+'\nconst EditorUi = {};'+pixelSize+'\n'+exportsJs,['window','PDFLib','Editor','mxUtils','Graph','document','mxResources',
  'mxPrintPreview','mxRectangle'])
async function exportSheets(items, invoke, pdfBatch, editor, options, viewer = {}) {
  const desktopCli = !editor
  const invokeBytes = async (...args) => (await invoke(...args)).buffer
  const window = {desktopCli,mxClient:{IS_MAC:options?.mac},PDFLib}
  const xml = '<mxfile/>'
  const snapshot = {xml,setAttribute(){},removeAttribute(){}}
  const mxUtils = {getXml:root=>root.xml,
    getNodeValue:node=>node.textContent,
    parseXml:()=>{viewer.parses?.push('parse');return {documentElement:snapshot}}}
  install(window,PDFLib,{webpSupported:true},mxUtils,{isPageLink:Boolean},viewer.document ?? {fonts:{}},
    {get:key=>key},viewer.Preview,viewer.Rectangle)
  const ui = {
    getPageByLink:(href,tabs)=>tabs.find(tab=>href==='page,'+tab.getId()),
    desktopPdfBatch:editor?.pdfBatch, desktopPdfSeries:editor?.pdfSeries,
    showPrintDialog(){}, actions:{get:()=>({})}, getFileData:()=>{viewer.parses?.push('serialize');return xml},
    getXmlFileData:(all,current,plain)=>{viewer.parses?.push(plain?'snapshot':'compressed');return snapshot}, updatePageRoot(){},
    editor:{addFontCss(){},convertImages:(_,done)=>done()},
    getPagesForNode:()=>items.map(({svg})=>({node:{remove(){},firstElementChild:{nodeName:'mxGraphModel'}},getId:()=>svg,getName:()=>svg})),
    createPageGraph(_,i) {
      const {svg,label='⽂',width=100,height=200,pageScale=1,link,note,image} = items[i]
      const size = {width,height,viewBox:items[i].viewBox}
      const root = {get xml(){return typeof svg==='function' ? svg(this) : svg},
        setAttribute(key,value){this[key]=value},getAttribute:key=>size[key],diagramOrigin:{x:0,y:0},
        querySelectorAll:selector=>selector === 'foreignObject' ? [] : selector === 'image, img, use'
          ? (image ? [{getAttribute:key=>key === 'href' ? image : null}] : [])
          : [{textContent:label}]}
      const states = {visit:fn=>fn('id',{x:5,y:10,width:40,height:20})}
      return {container:{remove(){}},pageFormat:size,pageScale,cellRenderer:{},selectionCellsHandler:{},
        getPrintBackground:color=>color,hasPendingOutlines:()=>false,
        getPageLayout:()=>items[i].layout,getSvg:()=>root,view:{scale:1,translate:{x:0,y:0},states},
        getLinkForCell:()=>link && 'page,'+link,convertValueToNote:()=>note}
    }
  }
  if (viewer.blank) ui.pages=[{node:{textContent:''}}]
  if (options?.reusePage) {
    ui.pages = ui.getPagesForNode()
    ui.currentPage = ui.pages[0]
    ui.currentPage.root = {}
    ui.editor.graph = {...ui.createPageGraph(null,0),model:{root:ui.currentPage.root},
      foldingEnabled:true,cellRenderer:{},selectionCellsHandler:{}}
  }
  window.installExports(ui,invokeBytes)
  const embed = options?.embed ?? editor?.embed ?? true
  const jobId = options && 'jobId' in options ? options.jobId : (desktopCli ? 0 : undefined)
  const preview = !!(desktopCli && jobId != null && options?.reusePage && !embed && options?.to <= 12)
  const batch = desktopCli && pdfBatch && !pdfBatch.series ? pdfBatch : null
  const capture = desktopCli
    ? {mode: batch ? 'batch' : 'single', batch, reusePage: !!options?.reusePage, preview}
    : ui.desktopPdfMode(embed)
  return ui.desktopPdf({crop:true,notes:true,embed,capture,jobId,...options})
}

async function sharedFontPages(count, lastWidth = 100, height = 200) {
  const pdf = await PDFLib.PDFDocument.create()
  const ctx = pdf.context
  const ToUnicode = ctx.register(ctx.flateStream('begincmap\n1 begincodespacerange\n<00><ff>\n'+
    'endcodespacerange\n1 beginbfchar\n<22> <2F42>\nendbfchar\nendcmap'))
  const font = ctx.register(ctx.obj({Type:'Font',Subtype:'Type1',BaseFont:'Helvetica',ToUnicode}))
  for (let i=0;i<count;i++) {
    const page = pdf.addPage([i===count-1 ? lastWidth : 100,height]).node
    page.setFontDictionary(PDFLib.PDFName.of('F'),font)
    page.addContentStream(ctx.register(ctx.flateStream('BT /F 12 Tf <22> Tj ET')))
  }
  return pdf.save()
}

test('CLI print preview paginates, restores the graph and retries SVG once on failure', async () => {
  const item = {svg:'fallback',label:'文',layout:{x:0,y:0,width:1,height:1}}
  const options = {crop:false,notes:false,reusePage:true,embed:false,to:1,title:'Preview'}
  const nodes = new Set()
  const parent = {append:node=>nodes.add(node)}
  const document = {fonts:{},body:parent,head:parent,createElement:()=>({
    children:[],append(node){this.children.push(node)},style:{},remove(){nodes.delete(this)},setAttribute(){},
    querySelector(selector){return selector === ':scope > svg' ? this : null},
    querySelectorAll:selector=>selector === 'foreignObject, text' ? [{textContent:'文'}] : [],
    getBoundingClientRect(){return {x:0,y:this.y,width:100,height:200}}
  })}
  let graph,fail
  class Preview {
    constructor(g) { graph = g }
    getClipBounds() {}
    appendGraph(g) { graph = g; this.open(null,this.wnd) }
    open(_,target) {
      this.wnd = target
      const {body,createElement} = target.document
      const count = graph.getPageLayout().width
      assert.equal(this.clipping,count > 1)
      for (let i=0;i<count;i++) {
        const page = createElement('div')
        page.y = (this.renderedPageCount ?? 0) * 200
        this.renderedPageCount = (this.renderedPageCount ?? 0) + 1
        body.children.push(page)
      }
      graph.view.states = null
      graph.view.decoratorPane = {}
      if (fail === 'draw') throw Error('draw')
    }
  }
  const viewer = {document,Preview,Rectangle:class {}}
  const page = await sharedFontPages(1)
  const calls = []
  const capture = (command,args) => {
    calls.push([command,args,nodes.size])
    if (fail === 'both' || (fail === 'capture' && !args.svg)) throw Error('capture')
    if (fail === 'count' && !args.svg) return sharedFontPages(2)
    return page
  }
  for (fail of [null,'draw','capture','count','both']) {
    calls.length = 0
    const result = exportSheets([item],capture,null,null,options,viewer)
    if (fail === 'both') await assert.rejects(result,/capture/)
    else {
      const pdf = await PDFLib.PDFDocument.load(await result)
      assert.equal(pdf.getTitle(),'Preview')
      assert.equal(pdf.getPageCount(),1)
      assert.equal(pdf.getPages()[0].extractContents().find(c=>c.kind==='text').getText(),'文')
    }
    const expected = fail === 'draw' ? ['fallback'] : fail ? ['','fallback'] : ['']
    assert.deepEqual(calls,expected.map(svg=>['capture_pdf',{svg,jobId:0,width:100,height:200,transparent:false},svg ? 0 : 2]))
    assert.equal(nodes.size,0)
    assert(graph.foldingEnabled && graph.view.states && !graph.view.decoratorPane)
  }
  // WebKit takes the sheets in order. WebView2 prints all sheets in one call.
  fail = null
  for (const items of [[{...item,layout:{...item.layout,width:2}}], [item,item]]) {
    for (const batch of [null,{cliSheets:12}]) {
      const captures = []
      const out = await exportSheets(items,(_,args)=>{
        captures.push(args.svg)
        return batch ? sharedFontPages(2) : page
      },batch,null,{...options,to:items.length},viewer)
      assert.equal((await PDFLib.PDFDocument.load(out)).getPageCount(),2)
      assert.deepEqual(captures, batch ? [''] : ['',''])
      assert.equal(nodes.size,0)
    }
  }
  for (const change of [{grid:true},{jobId:undefined},{scale:2},{selection:true}]) {
    calls.length = 0
    graph = fail = null
    await exportSheets([item],capture,null,null,{...options,...change},viewer)
    assert.equal(graph,null)
    assert.deepEqual(calls.map(([,args])=>args.svg),['fallback'])
  }
})

test('CLI tiles serialize one drawing per tab and only change its outer viewBox', async () => {
  let serializations = 0
  const draw = (tab,box) => `<svg viewBox="${box}"><svg viewBox="0 0 100 200"><text>${tab}</text></svg></svg>`
  const items = ['甲','乙'].map(tab=>({svg:({viewBox:box})=>{serializations++;return draw(tab,box)}}))
  const groups = []
  const bytes = await exportSheets(items,(_, {svg,following,viewBoxes})=>{
    assert.equal(following,undefined)
    assert.equal(viewBoxes.length,11)
    groups.push([svg,...viewBoxes.map(box=>svg.replace('viewBox="0 0 100 200"', 'viewBox="'+box+'"'))])
    return sharedFontPages(1+viewBoxes.length)
  },{sheets:8,cliSheets:12,bytes:8192},null,{crop:false,across:12,down:1})
  assert.equal(serializations,2)
  assert.deepEqual(groups,['甲','乙'].map(tab=>Array.from({length:12},(_,i)=>draw(tab,i*100+' 0 100 200'))))
  assert.equal((await PDFLib.PDFDocument.load(bytes)).getPageCount(),24)
})

test('desktop PDF reuses the outer viewport across sheets without CLI capture arguments', async () => {
  const draw = box => `<svg viewBox="${box}"><svg viewBox="0 0 8 8"/></svg>`
  for (const printSvg of [false,true]) {
    let writes = 0
    const item = {svg:root=>{writes++;return draw(root.viewBox)}}
    const batch = printSvg ? null : {sheets:8,cliSheets:12,bytes:8192}
    const sent = []
    await exportSheets([item],(_,args)=>{
      assert.equal(args.viewBoxes,undefined)
      const group = [args.svg,...args.following || []]
      sent.push(...group)
      return sharedFontPages(group.length)
    },null,{pdfBatch:batch,embed:false},{crop:false,across:3,down:1,printSvg})
    assert.deepEqual(sent,[0,100,200].map(x=>draw(x+' 0 100 200')))
    assert.equal(writes,1)
  }
})

test('Mac CLI crops one bounded drawing in row order and keeps editable or oversized pages separate', async () => {
  const page = await sharedFontPages(1)
  const item = {layout:{x:0,y:0,width:2,height:2},svg:({viewBox:box})=>`<svg viewBox="${box}"/>`}
  const options = {crop:false,mac:true,to:1,embed:false}
  const requests = []
  const capture = (_,args)=>{requests.push(args);return page}
  const result = await exportSheets([item],capture,null,null,options)
  assert.deepEqual(requests.map(r=>r.svg),['<svg viewBox="0 0 200 400"/>','','',''])
  assert.deepEqual(requests.map(r=>r.tile),[0,1,2,3].map(i=>[i,2,2]))
  const pdf = await PDFLib.PDFDocument.load(result)
  assert.equal(pdf.getPageCount(),4)
  for (const sheet of pdf.getPages()) {
    const stream = sheet.node.Contents().lookup(0)
    assert.match(PDFLib.arrayAsString(PDFLib.decodePDFRawStream(stream).decode()),/q 0 0 72 144 re W n/)
  }
  for (const [width,extra] of [[100,{embed:true}],[100,{grid:true}],[9000,{}]]) {
    requests.length=0
    await exportSheets([{...item,width}],capture,null,null,{...options,...extra})
    assert.equal(requests.length,4)
    assert(requests.every(r=>!r.tile && r.svg))
  }
})

test('fractional A4 sheets keep their viewBoxes and PDF sizes through integer capture', async () => {
  for (const [pageScale,editor] of [[0.5,null],[1.25,{pdfSeries:{series:true,sheets:8,bytes:8192}}]]) {
    const w = 827*pageScale, h = 1169*pageScale
    const sheet = await sharedFontPages(1,Math.ceil(w),Math.ceil(h))
    const item = {width:827,height:1169,pageScale,layout:{x:0,y:0,width:2,height:1},label:'文',
      svg:root=>[root.width,root.height,root.preserveAspectRatio,root.viewBox].join(' ')}
    const views = []
    const bytes = await exportSheets([item],(_, {width,height,svg,following=[]})=>{
      assert.deepEqual([width,height],[Math.ceil(w),Math.ceil(h)])
      views.push(svg,...following)
      return following.length ? seriesPacket(sheet,sheet) : sheet
    },null,editor,{crop:false})
    assert.deepEqual(views,[0,w].map(x=>[Math.ceil(w),Math.ceil(h),'none',x,0,w,h].join(' ')))
    const pages = (await PDFLib.PDFDocument.load(bytes)).getPages()
    assert.equal(pages.length,2)
    for (const page of pages) {
      assert(Math.abs(page.getWidth()-w*0.72)<1e-9 && Math.abs(page.getHeight()-h*0.72)<1e-9)
      assert.equal(page.extractContents().find(c=>c.kind==='text').getText(),'文')
    }
  }
})

test('rejects unresolved images before capturing a desktop or CLI PDF', async () => {
  const capture = () => assert.fail('unexpected PDF capture')
  const items = [{svg:'page',image:'https://example.invalid/chart.png'}]
  for (const editor of [{embed:false},{embed:true},undefined]) {
    await assert.rejects(exportSheets(items,capture,null,editor), /Embed external images/)
  }
  const sheet = await sharedFontPages(1)
  for (const image of ['#local','data:image/png;base64,AA==']) {
    await exportSheets([{svg:'page',image}],()=>sheet,null,{})
  }
})

test('only CLI jobs bypass the PDF writer timer, including job zero', async t => {
  const sheet = await sharedFontPages(1)
  const save = t.mock.method(PDFLib.PDFDocument.prototype,'save')
  const items = [{svg:'a'}]
  await exportSheets(items,()=>sheet)
  await exportSheets(items,()=>sheet,null,{})
  assert.deepEqual(save.mock.calls.map(call=>call.arguments[0].objectsPerTick),[Infinity,undefined])
})

test('one print can share a font without changing the intended radical on the next sheet', async () => {
  const items = [{svg:'a',label:'文',link:'b'},{svg:'b',label:'⽂',note:'批注'}]
  const bytes = await exportSheets(items, (command,args) => {
    assert.equal(command,'capture_pdf')
    assert.deepEqual(args,{svg:'a',jobId:0,width:100,height:200,transparent:false,following:['b']})
    return sharedFontPages(2)
  }, {sheets:2,bytes:2})
  const pdf = await PDFLib.PDFDocument.load(bytes)
  const pages = pdf.getPages()
  assert.deepEqual(pages.map(page=>PDFLib.extractPageContents(page.node).find(c=>c.kind==='text').getText()),['文','⽂'])
  assert.deepEqual(pages.map(page=>page.node.Contents().asArray().some(ref=>{
    const stream = pdf.context.lookup(ref)
    return stream instanceof PDFLib.PDFRawStream &&
      PDFLib.arrayAsString(PDFLib.decodePDFRawStream(stream).decode()).includes('/ActualText <FEFF6587>')
  })),[true,false])
  const streams = pdf.context.enumerateIndirectObjects().filter(([,obj])=>obj instanceof PDFLib.PDFRawStream)
  assert.equal(streams.filter(([,s])=>PDFLib.arrayAsString(PDFLib.decodePDFRawStream(s).decode())
    .includes('BT /F 12 Tf')).length,2,'superseded text stream in final PDF')
  const annotation = index => pages[index].node.Annots().lookup(0)
  assert.equal(annotation(0).lookup(PDFLib.PDFName.of('Dest')).get(0),pages[1].ref)
  assert.equal(annotation(1).lookup(PDFLib.PDFName.of('Contents')).decodeText(),'批注')
  assert.equal(decodeURIComponent(pdf.getSubject()),'<mxfile/>')
})

test('groups stay ordered and respect paper, UTF-8 bytes, sheet limits and single-page hosts', async () => {
  const items = ['a','b','c','d','文','字','图','123456'].map((svg,i)=>({svg,width:i<3 ? 100 : 200}))
  const groups = []
  const capture = (_, {svg,following=[]}) => {
    groups.push(svg+following.join(''))
    return sharedFontPages(1+following.length)
  }
  const limit = {sheets:2,bytes:5}
  const pdf = await PDFLib.PDFDocument.load(await exportSheets(items,capture,limit))
  assert.deepEqual(groups,['ab','c','d文','字','图','123456'])
  assert.deepEqual(pdf.getPages().map(p=>p.getWidth()),[72,72,72,144,144,144,144,144])
  groups.length = 0
  await exportSheets(items.slice(0,2),capture,undefined)
  await exportSheets(items.slice(0,2),capture,limit,{})
  await exportSheets(items.slice(0,2).map(item=>({...item,width:1})),capture,limit)
  await assert.rejects(exportSheets([{svg:'a',width:0},{svg:'b',width:0}],capture,limit),/drawingTooLarge/)
  assert.deepEqual(groups,['a','b','a','b','a','b'])
})

test('the editor uses only the host limits and retries incomplete groups from the first missing sheet', async () => {
  const groups = []
  const items = ['a','b','c','d'].map((svg,i)=>({svg,label:i%2 ? '⽂' : '文'}))
  const bytes = await exportSheets(items, (_, {svg,following=[],jobId}) => {
    assert.equal(jobId,undefined)
    groups.push(svg+following.join(''))
    return sharedFontPages(groups.length===2 ? 1 : 1+following.length)
  }, {sheets:4,bytes:100}, {pdfBatch:{sheets:2,cliSheets:4,bytes:100}})
  assert.deepEqual(groups,['ab','cd','c','d'])
  const pdf = await PDFLib.PDFDocument.load(bytes)
  assert.equal(decodeURIComponent(pdf.getSubject()),'<mxfile/>')
  assert.deepEqual(pdf.getPages().map(page=>PDFLib.extractPageContents(page.node).find(c=>c.kind==='text').getText()),
    ['文','⽂','文','⽂'])
})

test('retries unexpected page counts without duplicating sheets or swallowing a timeout', async () => {
  const items = ['a','b','c','d','e'].map(svg=>({svg}))
  const limit = {sheets:2,bytes:2}
  for (const invalid of [[3],[2,0],[2,110]]) {
    const groups = []
    const bytes = await exportSheets(items, (_, {svg,following=[]}) => {
      groups.push(svg+following.join(''))
      return groups.length === 2 ? sharedFontPages(...invalid) : sharedFontPages(1+following.length)
    },limit)
    assert.deepEqual(groups,['ab','cd','c','d','e'])
    assert.equal((await PDFLib.PDFDocument.load(bytes)).getPageCount(),5)
  }
  await assert.rejects(exportSheets(items,()=>sharedFontPages(2),limit), /Unexpected PDF sheet count/)
  await assert.rejects(exportSheets(items,()=>sharedFontPages(1,0),limit), /Invalid PDF page dimensions/)
  let calls = 0
  await assert.rejects(exportSheets(items,()=>{ calls++; throw Error('timeout') },limit),/timeout/)
  assert.equal(calls,1)
})

function seriesPacket(...sheets) {
  const bytes = new Uint8Array(sheets.reduce((n,p)=>n+4+p.length,0))
  let at = 0
  for (const pdf of sheets) {
    new DataView(bytes.buffer).setUint32(at,pdf.length,true)
    bytes.set(pdf,at+4)
    at += pdf.length+4
  }
  return bytes
}

test('one desktop WebKit request preserves independent sheet labels, links, notes and editable data', async () => {
  const items = [{svg:'a',label:'文',link:'b'},{svg:'b',label:'⽂',note:'批注'},{svg:'c',width:140}]
  const single = await sharedFontPages(1)
  const requests = []
  const bytes = await exportSheets(items, (command,args) => {
    assert.equal(command,'capture_pdf')
    assert.equal(args.jobId,undefined)
    requests.push(args.svg+(args.following || []).join(''))
    return args.following ? seriesPacket(single,single) : single
  }, undefined, {pdfSeries:{series:true,sheets:8,bytes:8192}})
  assert.deepEqual(requests,['ab','c'])
  const pdf = await PDFLib.PDFDocument.load(bytes)
  assert.equal(decodeURIComponent(pdf.getSubject()),'<mxfile/>')
  const pages = pdf.getPages()
  assert.deepEqual(pages.map(p=>PDFLib.extractPageContents(p.node).find(c=>c.kind==='text').getText()), ['文','⽂','⽂'])
  assert.deepEqual(pages.map(p=>p.getWidth()),[72,72,100.8])
  const annotation = i=>pages[i].node.Annots().lookup(0)
  assert.equal(annotation(0).lookup(PDFLib.PDFName.of('Dest')).get(0),pages[1].ref)
  assert.equal(annotation(1).lookup(PDFLib.PDFName.of('Contents')).decodeText(),'批注')
})

test('WebKit reply limit falls back without retrying malformed pages, closed windows or timeouts', async () => {
  const items = ['a','b'].map(svg=>({svg}))
  const limit = {series:true,sheets:8,bytes:8192}
  const single = await sharedFontPages(1)
  const requests = []
  const capture = (_,args)=>{
    requests.push(args.svg+(args.following || []).join(''))
    return args.following ? new Uint8Array(0) : single
  }
  await exportSheets(items,capture,undefined,{pdfSeries:limit})
  await exportSheets(items,capture,undefined,{pdfSeries:limit,embed:false})
  await exportSheets(items,capture,limit)
  await exportSheets(items,capture,null,{pdfBatch:limit})
  assert.deepEqual(requests,['ab','a','b','a','b','a','b','a','b'])
  const multi = await sharedFontPages(2)
  const invalid = await sharedFontPages(1,0)
  const wrongPaper = await sharedFontPages(1,110)
  for (const bad of [seriesPacket(single),seriesPacket(single,single,single),new Uint8Array(5),
    new Uint8Array(limit.bytes+1),seriesPacket(single,wrongPaper),
    seriesPacket(multi,single),seriesPacket(invalid,single),seriesPacket(single,single).slice(0,-1)]) {
    let calls = 0
    await assert.rejects(exportSheets(items,()=>{calls++;return bad},null,{pdfSeries:limit}),/PDF sheet/)
    assert.equal(calls,1)
  }
  for (const message of ['timeout','Editor closed']) {
    let calls = 0
    await assert.rejects(exportSheets(items,()=>{calls++;throw Error(message)},null,{pdfSeries:limit}),new RegExp(message))
    assert.equal(calls,1)
  }
})

test('shares embedded programs across sheets without merging fonts or Unicode maps', async () => {
  const name = PDFLib.PDFName.of
  const sheet = await PDFLib.PDFDocument.load(await sharedFontPages(1))
  const ctx = sheet.context
  const font = sheet.getPage(0).node.Resources().lookup(name('Font')).lookup(name('F'))
  const FontFile = ctx.register(ctx.flateStream('same program', {Length1:12}))
  font.set(name('FontDescriptor'), ctx.register(ctx.obj({Type:'FontDescriptor',FontFile})))
  const input = await sheet.save()
  const bytes = await exportSheets([{svg:'a',label:'文'},{svg:'b',label:'⽂'}],()=>input)
  const output = await PDFLib.PDFDocument.load(bytes)
  const fonts = output.getPages().map(page=>page.node.Resources().lookup(name('Font')).lookup(name('F')))
  const [a,b] = fonts.map(f=>f.lookup(name('FontDescriptor')))
  assert.notEqual(a,b)
  assert.equal(a.get(name('FontFile')),b.get(name('FontFile')))
  assert(a.lookup(name('FontFile')) instanceof PDFLib.PDFRawStream)
  assert.notEqual(fonts[0].get(name('ToUnicode')),fonts[1].get(name('ToUnicode')))
  assert.deepEqual(output.getPages().map(p=>PDFLib.extractPageContents(p.node).find(c=>c.kind==='text').getText()),['文','⽂'])
})

test('merges exact Type 3 glyphs only and keeps references outside CharProcs alive', async () => {
  const share = runInNewContext(source+'\nsharePdfFonts',{PDFLib})
  const pdf = await PDFLib.PDFDocument.create()
  const ctx = pdf.context, name = PDFLib.PDFName.of
  const stream = (data='same',props={}) => ctx.register(ctx.stream(data,props))
  const original = stream(), copy = stream(), alias = stream()
  const different = stream('sAme'), filtered = stream('same',{Filter:'ASCIIHexDecode'})
  const glyphs = ctx.obj({original,copy,alias,different,filtered})
  ctx.register(ctx.obj({Type:'Font',Subtype:'Type3',CharProcs:ctx.register(glyphs)}))
  const program = stream()
  ctx.register(ctx.obj({Type:'FontDescriptor',FontFile2:program}))
  ctx.register(ctx.stream('other',{Resources:{Refs:[alias]}}))
  share(pdf)
  assert.equal(glyphs.get(name('copy')),original)
  assert.equal(glyphs.get(name('alias')),original)
  assert.equal(ctx.lookup(copy),undefined)
  assert.equal(glyphs.get(name('different')),different)
  assert.equal(glyphs.get(name('filtered')),filtered)
  for (const ref of [original,alias,different,filtered,program]) assert(ctx.lookup(ref) instanceof PDFLib.PDFRawStream)
})

test('non-editable PDF takes a DOM snapshot and preserves supplied XML', async () => {
  const page = await sharedFontPages(1)
  for (const [options,expected] of [
    [{embed:false},['snapshot']],
    [{embed:false,xml:'<mxfile/>'},['parse']],
    [{embed:true},['serialize','parse']]
  ]) {
    const parses=[]
    await exportSheets([{svg:'page'}],()=>page,null,null,options,{parses})
    assert.deepEqual(parses,expected)
  }
  const parses = []
  await exportSheets([{svg:'page'}],()=>page,null,null,{embed:false},{parses,blank:true})
  assert.deepEqual(parses,['compressed'])
})

test('export paper uses the scaled page even when hidden and preserves layout offsets', () => {
  const window = {}
  class Rectangle { constructor(x,y,width,height){Object.assign(this,{x,y,width,height})} }
  install(window,PDFLib,{}, {}, {}, {}, {}, null,Rectangle)
  const graph={pageVisible:false,pageFormat:{width:200,height:300},pageScale:0.5,
    getPageLayout:()=>({x:-1,y:2,width:3,height:1})}
  graph.view={graph,scale:2,translate:{x:10,y:5}}
  window.installExportPaper(graph)
  assert.deepEqual(graph.getPageSize(),new Rectangle(0,0,100,150))
  assert.deepEqual(graph.view.getBackgroundPageBounds(),new Rectangle(-180,610,600,300))
})

test('desktop and CLI crop the same page to the requested bounds using the SVG viewBox', async () => {
  const page = await sharedFontPages(1,121,61)
  const pages = [{svg:'skip'},{svg:'chosen',width:null,height:null,viewBox:'0 0 120.5 60.25'}]
  for (const editor of [null,{}]) {
    const options = {from:2,to:2,width:241,height:100,scale:3}
    const data = await exportSheets(pages,(_, {width,height,svg})=>{
      assert.deepEqual([width,height,svg],[121,61,'chosen'])
      return page
    },null,editor,options)
    const pdf = await PDFLib.PDFDocument.load(data)
    assert.equal(pdf.getPageCount(),1)
    assert.deepEqual(pdf.getPage(0).getSize(),{width:144,height:72})
    for (const from of [0,1.5,3]) {
      await assert.rejects(exportSheets(pages,assert.fail,null,editor,{...options,from}),/pages|Page out of range/)
    }
  }
})
