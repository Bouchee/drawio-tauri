import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'

export function section(text, first, next) {
  const start = text.indexOf(first)
  const end = text.indexOf(next,start)
  assert(start >= 0 && end > start, 'Missing upstream section: '+first)
  const code = text.slice(start,end).trimEnd()
  assert.doesNotMatch(code,/\b(?:electron|require|eval)\b|\bApp\.prototype/)
  return code
}

export function replace(path, before, after) {
  const text = readFileSync(path,'utf8')
  assert.match(text,before,path)
  writeFileSync(path,text.replace(before,after))
}
