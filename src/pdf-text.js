// SVG image printing can lose the original character of a shared glyph.
// Match complete visible labels, never infer a document-wide font substitution.
function originalRuns(runs, labels) {
  const compact = text => Array.from(text.replace(/\s/g, ''))
  const printed = compact(runs.join(''))
  const uncertain = /[\p{Radical}\u31c0-\u31ef]/u
  const han = /[\p{Unified_Ideograph}\p{Radical}\u31c0-\u31ef]/u
  const changes = new Map()
  const positions = new Map()
  printed.forEach((c, i) => {
    if (!positions.has(c)) positions.set(c, [])
    positions.get(c).push(i)
  })
  for (const label of labels) {
    const chars = compact(label)
    if (!chars.some(c => han.test(c))) continue
    // Use a non-Han anchor when possible. A CID may represent either Han form.
    let anchor = chars.findIndex(c => !han.test(c))
    if (anchor < 0) anchor = chars.findIndex(c => !uncertain.test(c) && positions.has(c))
    if (anchor < 0) continue
    const candidates = positions.get(chars[anchor]) || []
    let start
    for (const i of candidates) {
      const pos = i - anchor
      if (pos < 0 || pos + chars.length > printed.length) continue
      if (!chars.every((c, j) => c === printed[pos+j] ||
          (han.test(c) && uncertain.test(printed[pos+j])))) continue
      if (start !== undefined) { start = undefined; break }
      start = pos
    }
    if (start === undefined) continue
    chars.forEach((c, j) => {
      const index = start + j
      if (changes.has(index) && changes.get(index) !== c) changes.set(index, null)
      else changes.set(index, c)
    })
  }
  let offset = 0
  return runs.map(run => run.replace(/\S/gu, c => changes.get(offset++) ?? c))
}

function restoreSearchText(pdf, labels) {
  const page = pdf.getPage(0).node
  const runs = PDFLib.extractPageContents(page).filter(item => item.kind === 'text')
    .map(item => item.getText().replace(/\n/g, ''))
  const original = originalRuns(runs, labels)
  if (runs.every((text, i) => text === original[i])) return
  // Only wrap native text objects when the parser and stream boundaries agree.
  const contents = page.Contents()
  const streams = []
  let count = 0
  for (const [index, ref] of contents.asArray().entries()) {
    const stream = pdf.context.lookup(ref)
    if (!(stream instanceof PDFLib.PDFRawStream)) continue
    const bytes = PDFLib.decodePDFRawStream(stream).decode()
    const data = PDFLib.arrayAsString(bytes)
    if (/\bBI\b|\/ActualText\b/.test(data)) return
    const objects = Array.from(data.matchAll(/(?<!\S)BT\s[\s\S]*?\sET(?!\S)/g))
    if (!objects.length) continue
    const ops = PDFLib.parseContentStream(bytes)
    if (ops.filter(op => op.name === 'BT').length !== objects.length ||
        ops.filter(op => op.name === 'ET').length !== objects.length) return
    streams.push({index, data, objects})
    count += objects.length
  }
  if (count !== runs.length) return
  let i = 0
  for (const {index, data, objects} of streams) {
    const chunks = []
    let from = 0
    for (const match of objects) {
      const text = original[i]
      if (text === runs[i++]) continue
      const actual = PDFLib.PDFHexString.fromText(text)
      chunks.push(data.slice(from, match.index), '/Span << /ActualText ' + actual + ' >> BDC\n', match[0], '\nEMC')
      from = match.index + match[0].length
    }
    if (!chunks.length) continue
    chunks.push(data.slice(from))
    const bytes = Uint8Array.from(chunks.join(''), c => c.charCodeAt(0))
    contents.set(index, pdf.context.register(pdf.context.flateStream(bytes)))
  }
}
