import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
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
  for (const [printed, labels, expected, single] of [
    ['!"', ['中文'], '中文'],
    ['!"', ['中文'], '中文', true],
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
    page.addContentStream(ctx.register(ctx.flateStream('BT /F1 12 Tf ('+printed+') Tj ET')))
    repair(pdf, labels)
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
