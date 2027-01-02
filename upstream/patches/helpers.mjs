import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'

export function section(text, first, next) {
  const start = text.indexOf(first)
  assert(start >= 0, 'Missing upstream section: '+first)
  assert.equal(text.indexOf(first,start+1),-1,'Ambiguous upstream section: '+first)
  const end = text.indexOf(next,start+first.length)
  assert(end > start, 'Missing upstream section end: '+next+' after '+first)
  const code = text.slice(start,end).trimEnd()
  assert.doesNotMatch(code,/\b(?:electron|require|eval)\b|\bApp\.prototype/)
  return code
}

export function replace(path, before, after) {
  const text = readFileSync(path,'utf8')
  assert.match(text,before,path)
  writeFileSync(path,text.replace(before,after))
}
