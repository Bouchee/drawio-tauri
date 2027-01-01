import {visio} from './visio.mjs'
import {buildHtmlExport} from '../dist/html-export.js'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {inflateSync} from 'node:zlib'
import {PDFDocument, PDFName} from '@cantoo/pdf-lib'

const exe = resolve(process.argv[2] || 'src-tauri/target/aarch64-apple-darwin/release/bundle/macos/draw.io Tauri.app/Contents/MacOS/drawio-tauri')
const dir = mkdtempSync(join(tmpdir(), 'drawio-cli-'))
const page = label => `<diagram id="${label}" name="${label}"><mxGraphModel><root>
<mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" parent="0" visible="0"/>
<mxCell id="3" value="Visible-${label}" vertex="1" parent="1"><mxGeometry x="5" y="5" width="120" height="40" as="geometry"/></mxCell>
<object id="4" label="Hidden-${label}" code="layer-2"><mxCell vertex="1" parent="2"><mxGeometry x="30" y="70" width="120" height="40" as="geometry"/></mxCell></object>
</root></mxGraphModel></diagram>`

function run(args, expected = 0, env = {}) {
  const result = spawnSync(exe, ['-x','--timeout','20', ...args], {
    cwd:dir, encoding:'utf8', timeout:90000, env:{...process.env, HOME:dir, ...env}
  })
  if (result.error) throw result.error
  assert.equal(result.status, expected, args.join(' ') + '\n' + result.stdout + result.stderr)
  console.log('PASS', args.join(' '), 'exit', expected)
  return result.stderr
}
function convert(source, output, ...flags) {
  run([...flags,'-o',output,source])
  return readFileSync(join(dir,output))
}
function write(file, data) {
  writeFileSync(join(dir,file), data)
}

try {
  const source = '中文.drawio'
  const xml = '<mxfile>' + page('One') + page('Two') + '</mxfile>'
  write(source, xml)
  // Ignore duplicate IDs outside the selection. Preserve unknown attributes on non-current pages.
  write('subset.drawio','<mxfile>'+page('One')+page('Two')+
    page('Three').replace('<mxGraphModel>', '<mxGraphModel custom="keep">')+page('One')+'</mxfile>')
  const subset = convert('subset.drawio','subset.xml','-g','2..3','--layers','1','-u').toString()
  assert.doesNotMatch(subset,/Visible-One/)
  assert.match(subset,/Visible-Two[\s\S]*custom="keep"[\s\S]*Visible-Three/)
  assert.equal(subset.match(/<mxCell id="1"[^>]*visible="0"/g)?.length,2)
  assert.match(run(['-g','2..3','--layers','2','-o','invalid-layer.xml',source],1),/Page out of range/)
  assert.match(run(['-p','2','--layers','2','-o','invalid-layer.xml',source],1),/Layer out of range on page 2/)
  write('fragment.drawio','<diagram><mxGraphModel><root/></mxGraphModel></diagram>')
  for (const args of [[],['-p','1']]) {
    run([...args,'-o','fragment.xml','fragment.drawio'],1)
    assert(!existsSync(join(dir,'fragment.xml')))
  }
  const aligned = [0,1].map(i => convert(source,'layer'+i+'.png','--layers',String(i),'--all-layers-bounds'))
  assert.deepEqual(aligned[0].subarray(16,24),aligned[1].subarray(16,24))
  const dark = convert(source,'dark.svg','--svg-theme','dark').toString()
  assert.match(dark,/color-scheme: dark/)
  assert.match(dark,/background: transparent/)
  const bg = page('Color').replace('<mxGraphModel>', '<mxGraphModel background="#4488ff">')
  write('background.drawio','<mxfile>'+page('Clear')+bg+'</mxfile>')
  const pages = convert('background.drawio','background.svg','-a').toString()
  assert.deepEqual(Array.from(pages.matchAll(/<svg [^>]*?background: ([^;"]+)/g),m => m[1]), ['transparent','#4488ff'])
  assert.doesNotMatch(pages, /<rect [^>]*fill="#ffffff"[^>]*width="100%"/)
  const clear = convert('background.drawio','clear.svg','-p','2','-t').toString()
  assert.match(clear,/background: transparent/)
  assert.doesNotMatch(clear, /<rect [^>]*width="100%"/)
  for (const args of [['--theme','light','--svg-theme','dark'],['--svg-theme','dark','--theme','light']]) {
    assert.match(convert(source,'priority.svg',...args).toString(),/color-scheme: light/)
  }
  assert.match(convert(source,'layout.xml','-u','--normalize','--layout','verticalFlow').toString(),/mxGeometry/)
  run(['--layout','unknown-layout','-o','bad.xml',source],1)
  const png = convert(source,'image.png','-p','2','--width','384','-b','8','-t','-e')
  assert.equal(png.readUInt32BE(16), 384)
  assert.equal(png[25], 6)
  const chunks = []
  for (let i=8; i<png.length; i+=png.readUInt32BE(i)+12) {
    if (png.toString('ascii',i+4,i+8) === 'IDAT') chunks.push(png.subarray(i+8,i+8+png.readUInt32BE(i)))
  }
  assert.equal(inflateSync(Buffer.concat(chunks))[4], 0, 'transparent PNG corner')
  const roundTrip = convert('image.png','png.xml','-u').toString()
  assert.match(roundTrip,/Visible-Two/)
  assert.doesNotMatch(roundTrip,/Visible-One/)
  const fitted = convert(source,'fitted.png','--width','255')
  assert.equal(fitted.readUInt32BE(16),255)
  write('paper.drawio','<mxfile>'+page('Paper').replace('<mxGraphModel>',
    '<mxGraphModel page="1" pageWidth="680" pageHeight="460" pageScale="1">')+'</mxfile>')
  assert.match(convert('paper.drawio','paper.svg','--size','page').toString(),/viewBox="0 0 680 460"/)
  write('shadow.drawio','<mxfile>'+page('Shadow').replace('<mxGraphModel>',
    '<mxGraphModel shadow="1" page="1" pageWidth="680" pageHeight="460" pageScale="1">')
    .replace('value="Visible-', 'style="shadow=1" value="Visible-')+'</mxfile>')
  assert.equal(convert('shadow.drawio','shadow.png','--width','733').readUInt32BE(16),733)
  const paper = convert('shadow.drawio','shadow-page.png','--size','page','--width','720')
  assert.deepEqual([paper.readUInt32BE(16),paper.readUInt32BE(20)],[720,491])
  const scaled = convert('shadow.drawio','scaled.png','--size','page','--scale','2')
  const sized = convert('shadow.drawio','sized.png','--size','page','--height',String(scaled.readUInt32BE(20)))
  assert(sized.equals(scaled),'fitting a page must preserve scaled strokes and shadow')
  const boxed = convert('shadow.drawio','shadow-box.png','--width','448','--height','120')
  assert(boxed.readUInt32BE(16) <= 448 && boxed.readUInt32BE(20) === 120)
  const remote = 'https://example.invalid/plot.png?token=private-link'
  write('external.drawio',xml.replace('value="Visible-Two"',`style="shape=image;image=${remote};"`))
  assert.match(convert('external.drawio','external.svg','-p','2').toString(),/plot\.png/)
  convert('external.drawio','first.png','-p','1')
  convert('external.drawio','hidden.pdf','-a','--layers','1')
  for (const ext of ['png','jpg','pdf']) {
    const output = 'external.'+ext
    write(output,'previous')
    const error = run([...(ext === 'pdf' ? ['-a'] : ['-p','2']),'-o',output,'external.drawio'],1)
    assert.match(error,/Embed external images before exporting/)
    assert.doesNotMatch(error,/private-link/)
    assert.equal(readFileSync(join(dir,output),'utf8'),'previous')
  }
  const icon = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160">'+
    '<rect fill="#20765D" x="48" y="56" width="64" height="48"/></svg>').toString('base64')
  // The edge label moves above the image once its transparent margins have been traced.
  write('outline.drawio','<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+
    '<mxCell id="v" parent="1" vertex="1" style="shape=image;aspect=fixed;perimeter=outlinePerimeter;image=data:image/svg+xml,'+
    icon+';"><mxGeometry x="40" y="40" width="160" height="160" as="geometry"/></mxCell>'+
    '<mxCell id="w" parent="1" vertex="1" value="End"><mxGeometry x="80" y="340" width="80" height="40" as="geometry"/></mxCell>'+
    '<mxCell id="e" parent="1" edge="1" source="v" target="w" value="Outline" style="endArrow=block;html=1;">'+
    '<mxGeometry x="-1" relative="1" as="geometry"><mxPoint x="0" y="-230" as="offset"/></mxGeometry></mxCell></root></mxGraphModel>')
  const outlined = convert('outline.drawio','outline.png','--width','162','--height','450')
  assert(outlined.readUInt32BE(16) <= 162 && outlined.readUInt32BE(20) === 450)
  const jpeg = convert('shadow.drawio','image.jpg','--height','120','-q','75')
  assert.equal(jpeg.readUInt16BE(0),0xffd8)
  // Read the JPEG start-of-frame height on both WebKit and WebView2.
  let frame = 2
  while (frame + 9 <= jpeg.length && ![0xffc0,0xffc1,0xffc2].includes(jpeg.readUInt16BE(frame))) {
    frame += 2 + jpeg.readUInt16BE(frame+2)
  }
  assert(frame + 9 <= jpeg.length, 'Missing JPEG frame')
  assert.equal(jpeg.readUInt16BE(frame+5),120)
  const svg = convert(source,'image.svg','-l','1','--width','401','-t','--embed-svg-metadata',
    '--embed-svg-images','--embed-svg-fonts','false').toString()
  assert.match(svg,/width="401px"/)
  assert.match(svg,/data-meta-code="layer-2"/)
  assert.match(svg,/Hidden-One/)
  assert.doesNotMatch(svg,/Visible-One|Hidden-Two/)
  const embeddedSvg = convert(source,'pages.svg','-a','-u','-e').toString()
  assert.match(embeddedSvg,/<view\b/)
  assert.match(embeddedSvg,/&lt;mxGraphModel/)
  assert.match(convert('pages.svg','svg.xml','-u').toString(),/Visible-Two/)
  const sizedSvg = convert(source,'sized-pages.svg','-a','-u','-e','--width','420').toString()
  assert.match(sizedSvg,/<svg [^>]*width="420px"/)
  assert.match(sizedSvg,/<view\b/)
  assert.match(convert('sized-pages.svg','sized-svg.xml','-u').toString(),/Visible-Two/)
  const pageText = page => page.extractContents().filter(i => i.kind === 'text').map(i => i.getText()).join('')
  // At the origin the stroke extends half a unit into the preceding row and column.
  function sheet(name, positions) {
    write(name+'.drawio','<mxGraphModel page="0" pageWidth="400" pageHeight="300" pageScale="1"><root>'+
      '<mxCell id="0"/><mxCell id="1" parent="0"/>'+positions.map(([x,y],i)=>
        `<mxCell id="${i+2}" parent="1" vertex="1" style="html=1;" value="Cell${i}"><mxGeometry x="${x}" y="${y}" width="80" height="30" as="geometry"/></mxCell>`
      ).join('')+'</root></mxGraphModel>')
    return PDFDocument.load(convert(name+'.drawio',name+'.pdf'))
  }
  const oneSheet = await sheet('one-sheet',[[40,40]])
  assert.equal(oneSheet.getPageCount(),1)
  assert.match(pageText(oneSheet.getPage(0)),/Cell0/)
  const across = await sheet('origin',[[0,0],[820,20]])
  assert.equal(across.getPageCount(),3)
  assert.match(pageText(across.getPage(2)), /Cell1/)
  const negative = await sheet('negative',[[-90,-60],[20,20]])
  assert.equal(negative.getPageCount(),4)
  assert.match(pageText(negative.getPage(3)), /Cell1/)
  assert.equal((await sheet('offset',[[850,650]])).getPageCount(),1)
  // Two sheets of the first drawing followed by one sheet of the next.
  const spread = page('First').replace('</root>', '<mxCell id="5" parent="1" vertex="1" value="Right">'+
    '<mxGeometry x="450" y="20" width="100" height="40" as="geometry"/></mxCell></root>')
  const drawings = ('<mxfile>'+spread+page('Last')+'</mxfile>').replaceAll(
    '<mxGraphModel>', '<mxGraphModel page="1" pageWidth="400" pageHeight="300" pageScale="1">')
  for (const gradient of [false,true]) {
    write('spread.drawio', gradient ? drawings.replace('<mxGraphModel ',
      '<mxGraphModel background="#eeeeff" backgroundGradient="#15396a" backgroundGradientDirection="east" ') : drawings)
    const timing = run(['-a','-o','spread.pdf','spread.drawio'],0,{DRAWIO_PROFILE:'1'})
    assert.equal(timing.includes('"preview":true'),!gradient)
    const printed = await PDFDocument.load(readFileSync(join(dir,'spread.pdf')))
    // WebView2 can split a label across PDF text runs. Only remove the reader's line breaks.
    const labels = printed.getPages().map(page => pageText(page).replace(/[\r\n]/g,''))
    assert.deepEqual(labels, ['Visible-First','Right','Visible-Last'])
  }
  const output = '50%20off.drawio.PDF'
  const pdf = await PDFDocument.load(convert(source,output,'-g','1..2','-e','--crop','-s','1.2'))
  assert.equal(pdf.getPageCount(),2)
  assert.equal(pdf.getTitle(),'50%20off')
  run([source])
  const title = async path => (await PDFDocument.load(readFileSync(join(dir,path)))).getTitle()
  assert.equal(await title('中文.pdf'),'中文')
  run(['--check','-o','中文.pdf',source])
  assert.equal(await title('中文-1.pdf'),'中文-1')
  const linked = xml.replace('<mxCell id="3" value="Visible-One"', '<object id="3" link="data:page/id,Two" label="中文 Start ⽂ 人工"><mxCell style="html=1;"')
    .replace('</mxCell>', '</mxCell></object>')
  write('linked.drawio', linked)
  const doc = await PDFDocument.load(convert('linked.drawio','linked.pdf','-a','--crop'))
  // The literal radical ⽂ must not prevent restoring the other characters in an HTML label.
  assert.match(pageText(doc.getPage(0)), /人工/)
  const annotations = doc.getPage(0).node.Annots()
  const target = annotations.lookup(0).lookup(PDFName.of('Dest'))
  assert.equal(target.get(0).toString(),doc.getPage(1).ref.toString())
  for (const [id,extra,index] of [[' Two ','',1],['unknown','',null],[' Two ',page(' Two '),2]]) {
    const data=linked.replace('data:page/id,Two','data:page/id,'+id).replace('</mxfile>',extra+'</mxfile>')
    write('spaces.drawio',data)
    const pdf=await PDFDocument.load(convert('spaces.drawio','spaces.pdf','-a','--crop'))
    const links=pdf.getPage(0).node.Annots()
    if (index == null) assert.equal(links?.size() ?? 0,0)
    else {
      assert.equal(links?.size(),1)
      assert.equal(links.lookup(0).lookup(PDFName.of('Dest')).get(0).toString(),pdf.getPage(index).ref.toString())
    }
    if (extra) {
      const partial=await PDFDocument.load(convert('spaces.drawio','partial.pdf','-g','1..2','--crop'))
      assert.equal(partial.getPage(0).node.Annots()?.size() ?? 0,0)
    }
  }
  const single = await PDFDocument.load(convert('linked.drawio','single.pdf','-p','1','--crop'))
  assert.equal(single.getPage(0).node.Annots()?.size() ?? 0,0)
  assert.match(convert(output,'pdf.xml','-u').toString(), /Visible-Two/)
  // Some desktop PDFs have a top-level Subject outside the compressed object stream.
  const direct = await PDFDocument.create()
  direct.addPage()
  direct.setSubject(encodeURIComponent(xml))
  const bytes = await direct.save({useObjectStreams:false})
  assert.match(Buffer.from(bytes).toString('latin1'),/\/Subject <FEFF/)
  write('direct.pdf',bytes)
  assert.match(convert('direct.pdf','direct.xml','-u').toString(), /Visible-Two/)
  const json = JSON.parse(convert(source,'first.json','-e').toString())
  assert.equal(json.pages.length,1)
  assert.match(json.data,/Visible-One/)
  const escapedTitle = "图 & '🌐'.v2"
  const special = '<?xml version="1.0" encoding="UTF-8"?>\r\n' +
    xml.replace('Visible-One','A &amp; B &quot;一&quot; 🌐')
  write(escapedTitle+'.xml',special)
  run(['-a','-f','html','-o','web',source,escapedTitle+'.xml'])
  for (const [name,data] of [['中文',xml],[escapedTitle,special]]) {
    const actual = readFileSync(join(dir,'web',name+'.html'))
    assert.deepEqual(actual,Buffer.from([...buildHtmlExport(data,name,{allPages:true})].join('')))
    assert.match(actual.toString(),/pages zoom layers tags lightbox/)
  }
  const custom = convert(source,'custom.html','-p','2','--html-theme','dark','--html-link-target','self',
    '--html-link-color','#abcdef','--html-edit-link','https://example.org/edit','--html-zoom','false',
    '--html-layers','false','--html-tags','false','--html-lightbox','false','--html-fit','false').toString()
  assert.equal(custom,[...buildHtmlExport(xml,'中文',{
    pageIndex:1,htmlTheme:'dark',htmlLinkTarget:'self',htmlLinkColor:'#abcdef',htmlEditLink:'https://example.org/edit',
    htmlZoom:false,htmlLayers:false,htmlTags:false,htmlLightbox:false,htmlFit:false
  })].join(''))
  assert.match(custom,/style="" data-mxgraph=/)
  for (const htmlFit of [false,true]) {
    for (const htmlZoom of [false,true]) {
      const options = {htmlFit,htmlZoom,htmlTags:false,htmlLayers:false}
      const flags = ['--html-fit',String(htmlFit),'--html-zoom',String(htmlZoom),'--html-tags','false','--html-layers','false']
      const out = convert(escapedTitle+'.xml','layout.html',...flags)
      assert.equal(out.toString(),[...buildHtmlExport(special,escapedTitle,options)].join(''))
    }
  }
  const viewer = JSON.parse(custom.match(/data-mxgraph="([^"]+)"/)[1].replaceAll('&quot;','"'))
  assert.equal(viewer.page,1)
  assert.match(viewer.xml,/One.*Two/s)
  assert.deepEqual([viewer['dark-mode'],viewer.target,viewer.highlight,viewer.edit,viewer.lightbox,viewer.toolbar],
    ['dark','_self','#abcdef','https://example.org/edit',false,undefined])
  for (const flags of [['--layout','verticalFlow'],['--normalize'],['--layers','99'],['--all-layers-bounds']]) {
    write('guard.html','previous')
    assert.match(run([...flags,'-f','svg','-o','guard.html',source],1),/not supported for HTML/)
    assert.equal(readFileSync(join(dir,'guard.html'),'utf8'),'previous')
  }
  const warning = run(['-a','--optimize-svg','-o','first.png',source])
  assert.match(warning,/ignored for png export.*--optimize-svg/)
  assert(readFileSync(join(dir,'first.png')).equals(convert(source,'first-only.png','-p','1')))
  write('truncated.drawio','<mxfile><diagram')
  write('truncated.html','protected')
  run(['-o','truncated.html','truncated.drawio'],1)
  assert.equal(readFileSync(join(dir,'truncated.html'),'utf8'),'protected')
  write('invalid.mmd',Buffer.concat([Buffer.from('graph TD\nA['),Buffer.from([255]),Buffer.from('] --> B')]))
  run(['-o','invalid.xml','invalid.mmd'],1)
  assert(!existsSync(join(dir,'invalid.xml')))
  mkdirSync(join(dir,'batch/sub'), {recursive:true})
  write('batch/sub/graph.mmd','graph TD\nA[MermaidA] --> B[MermaidB]\n')
  write('batch/list.csv','# label: %name%\nname,number\nCsvExample,1\nCsvOther,2\n')
  run(['-r','-f','xml','-u','-o','converted','batch'])
  assert.match(readFileSync(join(dir,'converted/sub/graph.xml'),'utf8'),/MermaidA/)
  assert.match(readFileSync(join(dir,'converted/list.xml'),'utf8'),/CsvExample/)
  assert.match(convert('batch/sub/graph.mmd','static.xml','-u','--mermaid-image','true').toString(),/shape=image/)
  visio(dir)
  assert.match(convert('sheet.vsdx','visio.xml','-u').toString(),/VisioText/)
  write('batch/sub/diagram.VsDx',readFileSync(join(dir,'sheet.vsdx')))
  write('batch/sub/unsupported.vdx','<VisioDocument/>')
  for (const ext of ['vstx','vssx','vsd','vst','vss']) write('batch/sub/skip.'+ext,'unrelated')
  write('batch/sub/flow.mermaid',readFileSync(join(dir,'batch/sub/graph.mmd')))
  write('batch/plan.drawio',xml)
  write('batch/other.DIO',xml)
  write('batch/source.xml',xml)
  // Ordinary previews must be excluded before checking for duplicate output names.
  write('batch/plan.png',fitted)
  write('batch/picture.svg',dark)
  write('batch/print.pdf',readFileSync(join(dir,'one-sheet.pdf')))
  write('batch/embedded.PnG',png)
  write('batch/views.svg',embeddedSvg)
  write('batch/blank.svg','<svg xmlns="http://www.w3.org/2000/svg" content="&lt;mxfile&gt;&lt;diagram id=&quot;a&quot; name=&quot;Blank&quot;/&gt;&lt;/mxfile&gt;"/>')
  write('batch/document.pdf',readFileSync(join(dir,output)))
  write('batch/broken.png','broken')
  mkdirSync(join(dir,'rescanned/broken.xml'),{recursive:true})
  const ignored = run(['--optimize-svg','-r','-f','xml','-u','-o','rescanned','batch'])
  assert.equal(ignored.match(/ignored for xml export/g)?.length,1)
  assert.match(readFileSync(join(dir,'rescanned/sub/diagram.xml'),'utf8'),/VisioText/)
  assert(!existsSync(join(dir,'rescanned/sub/unsupported.xml')))
  assert(!existsSync(join(dir,'rescanned/sub/skip.xml')))
  assert.match(readFileSync(join(dir,'rescanned/blank.xml'),'utf8'),/name="Blank"/)
  assert.match(readFileSync(join(dir,'rescanned/sub/flow.xml'),'utf8'),/MermaidA/)
  for (const file of ['plan','other','source','embedded','views','document']) {
    assert.match(readFileSync(join(dir,'rescanned',file+'.xml'),'utf8'),/Visible-Two/,file)
  }
  for (const file of ['picture','print']) assert(!existsSync(join(dir,'rescanned',file+'.xml')))
  const previews = ['plan.png','picture.svg','print.pdf']
  const errors = run(['-f','xml','-o','explicit',...previews.map(name=>'batch/'+name)],1)
  for (const name of previews) {
    assert(errors.includes(name),errors)
    assert(!existsSync(join(dir,'explicit',name.split('.')[0]+'.xml')))
  }
  // A real embedded diagram with the same stem still conflicts with the native input.
  write('batch/plan.png',png)
  write('rescanned/plan.xml','previous')
  assert.match(run(['-f','xml','-o','rescanned','batch'],1),/Duplicate destination/)
  assert.equal(readFileSync(join(dir,'rescanned/plan.xml'),'utf8'),'previous')
  assert.deepEqual(readFileSync(join(dir,'batch/plan.png')),png)
  mkdirSync(join(dir,'guard'))
  run(['-f','xml','-o','guard-output','guard'],1)
  write('guard/plan.png',fitted)
  run(['-f','xml','-o','guard-output','guard'])
  assert(!existsSync(join(dir,'guard-output/plan.xml')))
  write('guard/plan.drawio',xml)
  run(['-f','png','guard'],1)
  assert.deepEqual(readFileSync(join(dir,'guard/plan.png')),fitted)
  assert.equal(readFileSync(join(dir,'guard/plan.drawio'),'utf8'),xml)
  run(['-o','unsupported.xml','batch/sub/unsupported.vdx'],1)
  assert(!existsSync(join(dir,'unsupported.xml')))
  write('plan','original')
  run(['-k','-f','svg','-o','plan',source])
  assert.equal(readFileSync(join(dir,'plan'),'utf8'),'original')
  assert.match(readFileSync(join(dir,'plan-1'),'utf8'), /Visible-One/)
  write('first.json','protected')
  run(['-k','-o','first.json',source])
  assert.match(readFileSync(join(dir,'first-1.json'),'utf8'), /Visible-One/)
  assert.equal(readFileSync(join(dir,'first.json'),'utf8'),'protected')
  write('other.drawio',xml.replaceAll('One','Other').replaceAll('Two','Last'))
  // An omitted paper size must not inherit the first diagram's print geometry.
  write('sized.drawio','<mxfile>'+page('Sized').replace('<mxGraphModel>',
    '<mxGraphModel page="1" grid="1" fold="1" dx="123" dy="234" pageWidth="300" pageHeight="180" pageScale="1" background="#d9ebfe">')+'</mxfile>')
  const geometry = bytes => bytes.toString().match(/<svg [^>]+>/)[0].match(/(?:width|height|viewBox)="[^"]+"/g)
  const standalone = geometry(convert('other.drawio','standalone.svg','--size','page'))
  run(['--size','page','-f','svg','-o','paper','sized.drawio','other.drawio'])
  assert.deepEqual(geometry(readFileSync(join(dir,'paper/sized.svg'))),
    ['width="300px"','height="180px"','viewBox="0 0 300 180"'])
  const editable = convert('sized.drawio','settings.xml','-u').toString()
  for (const attr of ['page="1"','fold="1"','grid="1"','dx="123"','dy="234"']) assert(editable.includes(attr),attr)
  write('hidden.drawio',editable.replace('page="1"','page="0"').replace('pageScale="1"','pageScale="1.5"'))
  const image = convert('hidden.drawio','hidden.png','--size','page')
  assert.deepEqual([image.readUInt32BE(16),image.readUInt32BE(20)],[450,270])
  assert.deepEqual(geometry(readFileSync(join(dir,'paper/other.svg'))),standalone)
  const later = page('Later').replace('<mxGraphModel>',
    '<mxGraphModel page="0" pageWidth="300" pageHeight="180" pageScale="1.5">').replace('x="5"', 'x="700"')
  write('offset-pages.drawio','<mxfile>'+page('First')+later+'</mxfile>')
  const views = convert('offset-pages.drawio','offset-pages.svg','-a','-e','--size','page').toString()
  assert.match(views, /<view id="Later" viewBox="[^"]+ 450 270"/)
  write('batch.drawio.svg','protected')
  write('batch.drawio-1.svg','previous')
  run(['-k','-o','batch.drawio.svg',source,'other.drawio'])
  assert.equal(readFileSync(join(dir,'batch.drawio.svg'),'utf8'),'protected')
  assert.equal(readFileSync(join(dir,'batch.drawio-1.svg'),'utf8'),'previous')
  assert.match(readFileSync(join(dir,'batch.drawio-2.svg'),'utf8'), /Visible-One/)
  assert.match(readFileSync(join(dir,'batch.drawio-3.svg'),'utf8'), /Visible-Other/)
  run(['-p','3','-o','bad.svg',source],1)
  assert(!existsSync(join(dir,'bad.svg')))
  write('empty.drawio','<notDiagram/>')
  run(['-a','-o','pdfs',source,'sized.drawio','other.drawio'])
  assert.equal(await title('pdfs/中文.pdf'),'中文')
  assert.equal(await title('pdfs/other.pdf'),'other')
  const sheets = async bytes => (await PDFDocument.load(bytes)).getPages().map(p=>[p.getSize(),pageText(p)])
  assert.deepEqual(await sheets(readFileSync(join(dir,'pdfs/other.pdf'))),
    await sheets(convert('other.drawio','standalone.pdf','-a')))
  run(['-a','-f','svg','-o','mixed',source,'other.drawio','empty.drawio','batch/sub/graph.mmd'],1)
  const second = readFileSync(join(dir,'mixed/other.svg'),'utf8')
  assert.match(second,/Visible-Other/)
  assert.match(second,/Visible-Last/)
  assert.doesNotMatch(second,/Visible-One|Visible-Two/)
  assert.match(readFileSync(join(dir,'mixed/graph.svg'),'utf8'),/MermaidA/)
  assert(!existsSync(join(dir,'mixed/empty.svg')))
  assert(existsSync(join(dir,'mixed/中文.svg')))
  assert.equal(readFileSync(join(dir,source),'utf8'),xml)
  console.log('PASS CLI formats, embedded diagrams, imports, batch and failure handling')
} finally {
  rmSync(dir,{recursive:true,force:true})
}
