(() => {
  if (window !== top || location.hostname !== 'tauri.localhost') return
  const stage='__STAGE__'
  const baseline='__BASELINE__'
  const send=msg=>window.chrome.webview.postMessage(msg)
  const bytes=text=>Uint8Array.from(atob(text),ch=>ch.charCodeAt(0))
  const encoded=data=>btoa(String.fromCharCode(...data))
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const request=msg=>new Promise(resolve=>{
    window.chrome.webview.addEventListener('message',e=>resolve(e.data),{once:true})
    send(msg)
  })
  const wasm=WebAssembly.instantiate(bytes('__BLOOD_WASM__')).then(({instance})=>{
    const e=instance.exports
    e.__wasm_call_ctors?.()
    return (disk,data)=>{
      const inputs=[bytes(disk),bytes(baseline),data]
      const size=inputs.reduce((n,input)=>n+input.length,0)
      const addr=e.blood_alloc(size,16)>>>0
      if(!addr) throw Error('Allocation failed')
      try {
        const args=[]
        let p=addr
        for(const input of inputs) {
          new Uint8Array(e.memory.buffer,p,input.length).set(input)
          args.push(p,input.length)
          p+=input.length
        }
        return e.can_save(...args)
      } finally { e.blood_free(addr,size) }
    }
  })
  let saved=false,ui
  Object.defineProperty(window,'desktopReady',{configurable:true,set(callback){
    Object.defineProperty(window,'desktopReady',{value:editor=>{ui=editor;callback(editor)}})
  }})
  async function verify(info) {
    if(info.version!=='33.0.9'||!info.fusion||!info.local||info.rendered!==info.vertices) throw Error('Editor not ready')
    const graph=ui.editor.graph
    const cells=()=>graph.getChildVertices(graph.getDefaultParent())
    const check=await wasm
    const stale=bytes(baseline)
    stale[1]^=1
    if(check(encoded(stale),bytes(baseline))!==0||check(baseline,Uint8Array.of(255))!==0||check(baseline,bytes(baseline))!==1) throw Error('WASM checks')
    send('Blood wasm validation valid=1 same-length-conflict=0 invalid-UTF8=0')
    const expected=stage==='edit'?1:2
    if(cells().length!==expected||cells().some(c=>c.value!=='WebView2验证')) throw Error('Unexpected cells')
    const positions=cells().map(c=>c.geometry.x).join(',')
    if(positions!==(stage==='edit'?'160':'160,170')) throw Error('Unexpected geometry')
    send('verified x='+positions)
    if(stage==='edit') {
      window.desktopMenu('selectAll')
      window.desktopMenu('duplicate')
      if(cells().length!==2) throw Error('Duplicate failed')
      window.desktopMenu('undo')
      if(cells().length!==1) throw Error('Undo failed')
      window.desktopMenu('redo')
      if(cells().length!==2) throw Error('Redo failed')
      send('selectAll duplicate undo redo PASS')
      window.desktopMenu('save')
      for(let i=0;i<60&&!saved;i++) await pause(100)
      if(!saved) throw Error('Save timed out')
    }
    await pause(300)
    send('done')
  }
  window.__TAURI__={core:{async invoke(op,args={}) {
    switch(op) {
      case 'ready':return {entry:{name:'sample.drawio',path:'sample.drawio',id:1}}
      case 'read_document':return {data:baseline,modified:1}
      case 'write_document':{
        const data=args.text?new TextEncoder().encode(args.text):bytes(args.data)
        const check=await wasm
        if(!check(await request('read'),data)) throw Error('Blood rejected write')
        saved=await request('write '+encoded(data))==='saved'
        return Date.now()
      }
      case 'writable':return true
      case 'restore_libraries':case 'file_drafts':case 'local_fonts':case 'recent_files':return []
      case 'changed':case 'editor_fullscreen':return false
      case 'report':
        send(args.message)
        if(args.message.startsWith('{"version"')) verify(JSON.parse(args.message)).catch(e=>send('fail '+e.stack))
        break
      case 'update_menu':case 'set_title':case 'snapshot':case 'release_document':break
      default: send('unknown '+op)
    }
  }}}
})()
