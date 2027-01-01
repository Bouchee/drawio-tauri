// SVG image printing can lose the original character of a shared glyph.
// Match complete visible labels, never infer a document-wide font substitution.
function originalRuns(runs, labels) {
  const compact = text => Array.from(text.replace(/\s/g, ''))
  const printed = []
  const boundaries = new Set([0])
  for (const run of runs) {
    for (const c of compact(run)) printed.push(c)
    boundaries.add(printed.length)
  }
  const uncertain = /[\p{Radical}\u31c0-\u31ef]/u
  const han = /[\p{Unified_Ideograph}\p{Radical}\u31c0-\u31ef]/u
  if (!printed.some(c => uncertain.test(c))) return runs
  const changes = new Map()
  const supported = new Set()
  // Index only radical compatibility forms. Leave all other characters literal.
  const fold = c => uncertain.test(c) ? c.normalize('NFKC') : c
  const folded = printed.map(fold)
  const positions = new Map()
  folded.forEach((c, i) => {
    if (!positions.has(c)) positions.set(c, [])
    positions.get(c).push(i)
  })
  const counts = new Map()
  let labelLength = 0
  for (const label of labels) {
    const text = label.replace(/\s/g, '')
    labelLength += Array.from(text).length
    counts.set(text, (counts.get(text) || 0) + 1)
  }
  // On a cropped sheet even a partial literal label can explain a shared glyph.
  const partial = labelLength !== printed.length
  const literals = partial && new Set(labels.join(''))
  // Clipping can make a longer label look complete. For radicals without a
  // Unicode fold, require a neighbour that identifies one reading across all labels.
  const before = new Map(), after = new Map()
  function record(map, key, c) {
    if (key && han.test(c)) map.set(key, map.has(key) && map.get(key) !== c ? null : c)
  }
  if (partial && folded.some(c => uncertain.test(c))) {
    for (const text of counts.keys()) {
      const chars = Array.from(text)
      chars.forEach((c, j) => {
        record(before, chars[j+1], c)
        record(after, chars[j-1], c)
      })
    }
  }
  for (const [text, count] of counts) {
    const chars = Array.from(text)
    if (!chars.some(c => han.test(c))) continue
    const keys = chars.map(fold)
    // Use the rarest known character. A literal radical can also veto a replacement.
    let anchor = -1
    for (let i = 0; i < keys.length; i++) {
      if (!positions.has(keys[i])) continue
      if (anchor < 0 || positions.get(keys[i]).length < positions.get(keys[anchor]).length) anchor = i
    }
    if (anchor < 0) continue
    const matches = []
    const whole = []
    for (const i of positions.get(keys[anchor])) {
      const pos = i - anchor
      if (pos < 0 || pos + chars.length > printed.length) continue
      const bounded = boundaries.has(pos) && boundaries.has(pos + chars.length)
      if (chars.every((c, j) => {
        const k = pos + j
        if (printed[k] === c) return true
        if (!uncertain.test(printed[k]) || !han.test(c) || uncertain.test(c)) return false
        if (partial && literals.has(printed[k])) return false
        if (folded[k] === c) return true
        if (!uncertain.test(folded[k])) return false
        if (!partial) return true
        return bounded && (
          (j+1 < chars.length && before.get(printed[k+1]) === c) ||
          (j > 0 && after.get(printed[k-1]) === c))
      })) {
        matches.push(pos)
        if (bounded) whole.push(pos)
      }
    }
    // A label may span fonts. Prefer complete runs over a prefix of a longer label.
    const candidates = whole.length ? whole : matches
    for (const pos of candidates) {
      chars.forEach((c, j) => {
        const index = pos + j
        if (!uncertain.test(printed[index])) return
        // A weak match can veto a competing reading, but cannot justify a change.
        if (candidates.length <= count) supported.add(index)
        if (changes.has(index) && changes.get(index) !== c) changes.set(index, null)
        else changes.set(index, c)
      })
    }
  }
  for (const index of changes.keys()) if (!supported.has(index)) changes.delete(index)
  let offset = 0
  return runs.map(run => run.replace(/\S/gu, c => changes.get(offset++) ?? c))
}

// PDFKit searches ToUnicode even inside ActualText. Only amend singleton
// mappings when every occurrence agrees and no label uses the literal radical.
function restoreUnicode(pdf, page, runs, original, labels) {
  const keep = new Set(original.join('') + labels.join(''))
  const replacements = new Map()
  const chars = Array.from(original.join(''))
  Array.from(runs.join('')).forEach((c, i) => {
    if (keep.has(c)) return
    const normalized = c.normalize('NFKC')
    if (normalized === chars[i]) replacements.set(c, normalized)
    else keep.add(c)
  })
  if (!replacements.size) return
  const fonts = page.Resources()?.lookup(PDFLib.PDFName.of('Font'))
  if (!(fonts instanceof PDFLib.PDFDict)) return
  const key = PDFLib.PDFName.of('ToUnicode')
  for (const [, ref] of fonts.entries()) {
    const font = pdf.context.lookup(ref)
    const map = font instanceof PDFLib.PDFDict && font.lookup(key)
    if (!(map instanceof PDFLib.PDFRawStream)) continue
    const data = PDFLib.arrayAsString(PDFLib.decodePDFRawStream(map).decode())
    const updated = data.replace(/\bbeginbf(char|range)\b[\s\S]*?\bendbf\1\b/g, (block, kind) => {
      const entry = kind === 'char' ? /^(<([0-9a-f]{2,4})> +<)([0-9a-f]{4})>$/gim
        : /^(<([0-9a-f]{2,4})><\2><)([0-9a-f]{4})>$/gim
      return block.replace(entry, (line, prefix, code, hex) => {
        const c = String.fromCharCode(parseInt(hex, 16))
        return !keep.has(c) && replacements.has(c) ? prefix + replacements.get(c).charCodeAt(0).toString(16) + '>' : line
      })
    })
    if (updated !== data) font.set(key, pdf.context.register(pdf.context.flateStream(updated)))
  }
}

// The native engines emit simple one-byte fonts or two-byte Identity-H CIDs.
function glyphMap(font) {
  if (!(font instanceof PDFLib.PDFDict)) return
  const cmap = font.lookup(PDFLib.PDFName.of('ToUnicode'))
  if (!(cmap instanceof PDFLib.PDFRawStream)) return
  const type = font.lookup(PDFLib.PDFName.of('Subtype'))?.toString()
  const width = type === '/Type0' ? 2 : 1
  if (width === 2 && font.lookup(PDFLib.PDFName.of('Encoding'))?.toString() !== '/Identity-H') return
  if (!['/Type0','/Type1','/TrueType','/Type3','/MMType1'].includes(type)) return
  return {width, map:PDFLib.parseToUnicode(PDFLib.decodePDFRawStream(cmap).decode())}
}

// Only locate the native operands here. PDFLib decodes their escapes, bytes and spacing.
function markGlyphs(body, ops, fonts, cache, printed, original) {
  const before = Array.from(printed), after = Array.from(original)
  if (before.length !== after.length) return
  const shows = body.matchAll(/(?:\((?:\\[\s\S]|[^()\\])*\)|<[\da-fA-F\s]*>)\s*Tj\b|\[(?:\((?:\\[\s\S]|[^()\\])*\)|[^\[\]()])*\]\s*TJ\b/g)
  let pos = 0, from = 0, font
  const out = []
  for (const {name,args} of ops) {
    if (name === 'Tf') {
      if (args[0]?.type !== 'name') return
      const key = PDFLib.PDFName.of(args[0].value)
      if (!cache.has(key)) cache.set(key,glyphMap(fonts.lookup(key)))
      font = cache.get(key)
    } else if (name === 'Tj' || name === 'TJ') {
      const match = shows.next().value
      if (!font || !match?.[0].endsWith(name) || args.length !== 1) return
      const prefix = body.slice(from,match.index)
      if (/[()%<>\[\]]/.test(prefix)) return
      out.push(prefix)
      from = match.index + match[0].length
      const {width,map} = font
      const parts = name === 'TJ' ? args[0] : args
      if (!Array.isArray(parts)) return
      const pieces = []
      let changed = false
      for (const part of parts) {
        if (name === 'TJ' && Number.isFinite(part)) {
          pieces.push('['+PDFLib.PDFNumber.of(part)+'] TJ')
          continue
        }
        const bytes = part.bytes
        if (!bytes || bytes.length % width) return
        let plain = ''
        for (let i=0; i<bytes.length; i+=width) {
          const code = width === 1 ? bytes[i] : bytes[i]*256 + bytes[i+1]
          if (pos >= before.length || map.get(code) !== before[pos]) return
          const hex = code.toString(16).padStart(width*2,'0')
          if (before[pos] === after[pos]) plain += hex
          else {
            if (plain) pieces.push('<'+plain+'> Tj')
            plain = ''
            changed = true
            const actual = PDFLib.PDFHexString.fromText(after[pos])
            pieces.push('/Span << /ActualText '+actual+' >> BDC','<'+hex+'> Tj','EMC')
          }
          pos++
        }
        if (plain) pieces.push('<'+plain+'> Tj')
      }
      out.push(changed ? pieces.join('\n') : match[0])
    } else if (['q','Q','gs',"'",'"','BDC','BMC','EMC'].includes(name)) return
  }
  if (pos === before.length && shows.next().done) return out.join('')+body.slice(from)
}

function restoreSearchText(pdf, labels) {
  const page = pdf.getPage(0).node
  const runs = PDFLib.extractPageContents(page).filter(item => item.kind === 'text')
    .map(item => item.getText().replace(/\n/g, ''))
  const original = originalRuns(runs, labels)
  if (runs.every((text, i) => text === original[i])) return
  const fonts = page.Resources()?.lookup(PDFLib.PDFName.of('Font'))
  if (!(fonts instanceof PDFLib.PDFDict)) return
  // Stage changes until all native text object boundaries agree with the parser.
  const contents = page.Contents()
  const cache = new Map()
  const streams = []
  let i = 0
  for (const [index, ref] of contents.asArray().entries()) {
    const stream = pdf.context.lookup(ref)
    if (!(stream instanceof PDFLib.PDFRawStream)) continue
    const bytes = PDFLib.decodePDFRawStream(stream).decode()
    const data = PDFLib.arrayAsString(bytes)
    if (/\bBI\b/.test(data)) return
    // WebView2 supplies ActualText on live pages. Preserve its spans and
    // repair only unambiguous font mappings for readers that ignore them.
    if (/\/ActualText\b/.test(data)) return restoreUnicode(pdf, page, runs, original, labels)
    const objects = Array.from(data.matchAll(/(?<!\S)BT(?=\s)[\s\S]*?\sET(?!\S)/g))
    if (!objects.length) continue
    const ops = PDFLib.parseContentStream(bytes)
    if (data.match(/(?<!\S)(BT|ET)(?!\S)/g).length !== objects.length*2 ||
        ops.filter(op => op.name === 'BT').length !== objects.length ||
        ops.filter(op => op.name === 'ET').length !== objects.length) return
    const chunks = []
    let from = 0, cursor = 0
    for (const match of objects) {
      while (ops[cursor]?.name !== 'BT' && cursor < ops.length) cursor++
      const start = cursor
      while (ops[cursor]?.name !== 'ET' && cursor < ops.length) cursor++
      // WebView2 emits empty BT/ET pairs for clipped text. They have no extracted run.
      if (cursor === start + 1 && /^BT\s+ET$/.test(match[0])) continue
      if (cursor >= ops.length || i >= runs.length) return
      const text = original[i]
      if (text === runs[i++]) continue
      const marked = markGlyphs(match[0],ops.slice(start,cursor+1),fonts,cache,runs[i-1],text)
      if (!marked) {
        original[i-1] = runs[i-1]
        continue
      }
      chunks.push(data.slice(from, match.index),marked)
      from = match.index + match[0].length
    }
    if (chunks.length) streams.push({index, data:chunks.join('')+data.slice(from)})
  }
  if (i !== runs.length || !streams.length) return
  restoreUnicode(pdf, page, runs, original, labels)
  for (const {index, data} of streams) {
    const bytes = Uint8Array.from(data, c => c.charCodeAt(0))
    contents.set(index, pdf.context.register(pdf.context.flateStream(bytes)))
  }
}

// Native captures embed the same font programs on many sheets. Keep the font
// dictionaries and their per-page text mappings separate.
function sharePdfFonts(pdf) {
  const {PDFArray,PDFDict,PDFName,PDFNumber,PDFRawStream,PDFRef,PDFStream} = PDFLib
  const ctx = pdf.context
  const objects = ctx.enumerateIndirectObjects()
  const programs = new Map()
  const replaced = new Set()
  const fields = ['FontFile','FontFile2','FontFile3'].map(name=>PDFName.of(name))

  function share(dict,key,kind) {
    const ref = dict.get(key)
    if (!(ref instanceof PDFRef)) return
    const stream = ctx.lookup(ref)
    if (!(stream instanceof PDFRawStream)) return
    const metadata = []
    for (const [name,value] of stream.dict.entries()) {
      const field = name.toString()
      const entry = /^\/Length[123]?$/.test(field) ? ctx.lookup(value) : value
      if (!(entry instanceof PDFNumber || entry instanceof PDFName)) return
      metadata.push([field,entry.toString()])
    }
    const bytes = stream.contents
    const signature = JSON.stringify([kind,bytes.length,metadata.sort()])
    let bucket = programs.get(signature)
    if (!bucket) programs.set(signature,bucket=[])
    for (const prior of bucket) {
      if (ref === prior.ref) return
      let i = 0
      while (i < bytes.length && bytes[i] === prior.bytes[i]) i++
      if (i === bytes.length) {
        dict.set(key,prior.ref)
        replaced.add(ref)
        return
      }
    }
    bucket.push({ref,bytes})
  }

  for (const [,dict] of objects) {
    if (!(dict instanceof PDFDict)) continue
    const type = dict.get(PDFName.of('Type'))
    if (type === PDFName.of('FontDescriptor')) {
      for (const key of fields) share(dict,key,key.toString())
    } else if (type === PDFName.of('Font') && dict.get(PDFName.of('Subtype')) === PDFName.of('Type3')) {
      const glyphs = dict.lookup(PDFName.of('CharProcs'))
      if (glyphs instanceof PDFDict) for (const key of glyphs.keys()) share(glyphs,key,'glyph')
    }
  }
  if (!replaced.size) return

  // Inspect direct children too. A stream can still be referenced outside a font.
  function retain(obj) {
    if (obj instanceof PDFRef) replaced.delete(obj)
    else if (obj instanceof PDFArray) for (const value of obj.asArray()) retain(value)
    else if (obj instanceof PDFDict) for (const value of obj.values()) retain(value)
    else if (obj instanceof PDFStream) retain(obj.dict)
  }
  for (const [,obj] of objects) retain(obj)
  for (const obj of Object.values(ctx.trailerInfo)) retain(obj)
  for (const ref of replaced) ctx.delete(ref)
}
