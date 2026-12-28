import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import * as PDFLib from '@cantoo/pdf-lib'

const source = readFileSync(new URL('../bridge/pdf-text.js', import.meta.url), 'utf8')
const original = runInNewContext(source + '\noriginalRuns')
test('preserves intentional radicals in the same label and across text runs', () => {
  assert.deepEqual(original(['轴⻮','⻮ 轮','⻮页'], ['轴齿⻮ 轮', '⻮页']), ['轴齿','⻮ 轮','⻮页'])
  assert.deepEqual(original(['门⻢甲','第⻚'], ['门马甲','第页']), ['门马甲','第页'])
})
test('leaves ambiguous or incomplete labels alone', () => {
  assert.deepEqual(original(['⻮轮','⻮轮'], ['齿轮','⻮轮']), ['⻮轮','⻮轮'])
  assert.deepEqual(original(['⻮轮'], ['齿轮轴']), ['⻮轮'])
})

test('repairs unambiguous Quartz and WebView2 glyphs outside the codespace definition', async () => {
  const repair = runInNewContext(source + '\nrestoreSearchText', {PDFLib, Uint8Array})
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
