// Run with a debug host. Record external requests in a disposable Fusion bundle only.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {cpSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

function exercise() {
  const ready = window.desktopReady
  const {invoke} = window.desktop
  const check = (ok,label) => { if (!ok) throw Error(label) }
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
  async function until(test,label) {
    for (let i=0; i<150; i++) {
      if (test()) return
      await wait(50)
    }
    throw Error('timeout '+label)
  }
  const links = [], errors = []
  let open = () => null
  let fonts = () => invoke('local_fonts')
  let reads = 0
  window.testInvoke = async (command,args) => {
    if (command==='open_external') {
      links.push(args)
      return open()
    }
    if (command==='local_fonts') {
      reads++
      return fonts()
    }
    return invoke(command,args)
  }
  window.open = () => null
  window.desktopReady = ui => {
    ready(ui)
    test(ui).then(()=>'PASS native links',e=>'FAIL '+e+' '+e.stack)
      .then(message=>invoke('report',{message})).finally(()=>invoke('close_editor'))
  }
  async function test(ui) {
    const graph = ui.editor.graph
    await until(()=>ui.getCurrentFile() && !ui.isBehindModal(graph.container),'blank editor')
    ui.editor.autosave = false
    ui.handleError = error => errors.push(error.message)
    const file = ui.getCurrentFile()
    const cell = graph.insertVertex(graph.getDefaultParent(),null,'未保存',80,80,120,60)
    const shape = url => {
      graph.setLinkForCell(cell,url)
      graph.openLink(graph.getAbsoluteUrl(graph.getLinkForCell(cell)))
    }
    function click(url,consumed=false) {
      const a = document.createElement('a')
      a.setAttribute('href',url)
      const child = a.appendChild(document.createElement('span'))
      if (consumed) a.onclick = event => event.preventDefault()
      document.body.appendChild(a)
      // Prevent default navigation even when the bridge misses a click.
      let handled
      window.addEventListener('click',event=>{
        handled = event.defaultPrevented
        event.preventDefault()
      },{once:true})
      child.click()
      a.remove()
      return handled
    }
    for (const url of ['http://example.invalid/a','https://example.invalid/b?q=1','mailto:test@example.invalid']) {
      for (const send of [shape,click]) {
        const count = links.length
        const handled = send(url)
        await wait(0)
        check(send===shape || handled,'anchor navigation '+url)
        check(links.length===count+1 && links[count].url===url && links[count].language===mxClient.language,
          'external route '+url+' '+JSON.stringify(links.slice(count)))
      }
    }
    const count = links.length
    click('https://example.invalid/consumed',true)
    click('#section')
    click('./relative')
    graph.openLink(graph.getAbsoluteUrl('./relative'))
    graph.openLink(graph.getAbsoluteUrl('#section'),'_top')
    await until(()=>location.hash==='#section','same-page anchor')
    check((await invoke('local_fonts')).length,'lost IPC after anchor')
    check(links.length===count && !errors.length,'unexpected external request or error')
    let release
    open = () => new Promise(resolve=>{ release = resolve })
    shape('https://example.invalid/pending')
    click('https://example.invalid/duplicate')
    check(links.length===count+1,'duplicate while awaiting confirmation')
    release(null)
    await wait(0)
    const failures = [['https://user@example.invalid/','invalidPublicUrl'],['file:///test','invalidPublicUrl'],
      ['https://[','invalidPublicUrl'],['https://example.invalid/fail','cannotOpenFile']]
    for (const [url,key] of failures) {
      open = () => { throw Error('mx:'+key) }
      click(url)
      await wait(0)
      check(links.at(-1).url===url && errors.shift()===mxResources.get(key),'error handling '+url)
    }
    check(!errors.length && ui.getCurrentFile()===file && file.isModified() && graph.getLabel(cell)==='未保存',
      'link error changed document')
    graph.clearSelection()
    graph.customLinkClicked('data:action/json,'+JSON.stringify({actions:[{select:{cells:[cell.id]}}]}),cell)
    await until(()=>graph.getSelectionCell()===cell,'internal cell selection')
    const first = ui.currentPage
    const next = ui.insertPage()
    ui.selectPage(first)
    graph.customLinkClicked('data:page/id,'+next.getId(),cell)
    check(ui.currentPage===next && links.length===count+1+failures.length,'internal page navigation')

    await until(()=>reads && Editor.localFonts?.length,'startup fonts')
    const startup = Editor.localFonts
    const focus = () => window.dispatchEvent(new Event('focus'))
    const before = reads
    focus()
    await until(()=>Editor.localFonts!==startup,'real font refresh')
    check(reads===before+1 && Editor.localFonts.length,'font listener count')
    const dlg = new FontDialog(ui,'Arial',null,'s',()=>{})
    ui.showDialog(dlg.container,380,null,true,true)
    dlg.init()
    const field = dlg.controls.systemName
    const options = () => Array.from(field.list.options,o=>o.value).join('\n')
    check(field.isConnected && options()===Editor.localFonts.join('\n'),'system font choices')
    field.focus()
    field.value = 'Unfinished'
    release = null
    fonts = () => new Promise(resolve=>{ release = resolve })
    focus()
    fonts = () => ['Latest']
    focus()
    await until(()=>options()==='Latest','open picker refresh')
    release(['Stale'])
    await wait(0)
    check(options()==='Latest' && Editor.localFonts[0]==='Latest','late font response')
    fonts = () => { throw Error('font read failed') }
    focus()
    await wait(0)
    check(errors.length===1 && options()==='Latest' && Editor.localFonts[0]==='Latest','font failure')
    fonts = () => ['Recovered']
    focus()
    await until(()=>options()==='Recovered','font retry')
    check(document.activeElement===field && field.value==='Unfinished','refresh replaced input')
    ui.hideDialog()
  }
}

const exe = resolve(process.argv[2] || 'src-native/target/debug/drawio-native')
const dir = mkdtempSync(join(tmpdir(),'drawio-links-'))
const web = join(dir,'dist')
try {
  cpSync('dist',web,{recursive:true})
  const path = join(web,'desktop.js')
  const source = readFileSync(path,'utf8')
  const anchor = 'const rawInvoke = window.desktop.invoke'
  assert.equal(source.split(anchor).length,2,'missing desktop invoke boundary')
  writeFileSync(path,source.replace(anchor,'const rawInvoke = (...args) => window.testInvoke(...args)')+
    '\n;('+exercise.toString()+')()\n')
  const result = spawnSync(exe,['-c','--dist',web],{cwd:dir,encoding:'utf8',timeout:35000,
    env:{...process.env,HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_TEST_DIR:dir,
      DRAWIO_SMOKE_TEST:'1',DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:join(dir,'webview')}})
  if (result.error) throw result.error
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stderr,/PASS native links/)
  console.log('PASS native link routing, internal navigation and font picker refresh')
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
