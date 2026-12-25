import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const original = runInNewContext(readFileSync(new URL('../bridge/pdf-text.js', import.meta.url), 'utf8') + '\noriginalRuns')
test('preserves intentional radicals in the same label and across text runs', () => {
  assert.deepEqual(original(['轴⻮','⻮ 轮','⻮页'], ['轴齿⻮ 轮', '⻮页']), ['轴齿','⻮ 轮','⻮页'])
  assert.deepEqual(original(['门⻢甲','第⻚'], ['门马甲','第页']), ['门马甲','第页'])
})
test('leaves ambiguous or incomplete labels alone', () => {
  assert.deepEqual(original(['⻮轮','⻮轮'], ['齿轮','⻮轮']), ['⻮轮','⻮轮'])
  assert.deepEqual(original(['⻮轮'], ['齿轮轴']), ['⻮轮'])
})
