import {test} from 'node:test'
import assert from 'node:assert/strict'
import {convertSource} from '../../mcp/shared/convert/index.js'

test('Mermaid keeps icon-only labels and removes rendered prefixes from text', async () => {
  const {xml} = await convertSource('mermaid','flowchart LR\nA[fa:fa-car Car] --> B[fa:fa-bus]')
  assert.match(xml,/value="Car"/)
  assert.match(xml,/value="fa:fa-bus"/)
})

test('PlantUML keeps different markers on the two ends', async () => {
  const {xml} = await convertSource('plantuml','@startuml\nAlice x->o Bob: Hi\n@enduml')
  assert.match(xml,/startArrow=cross;/)
  assert.match(xml,/endArrow=oval;/)
})
