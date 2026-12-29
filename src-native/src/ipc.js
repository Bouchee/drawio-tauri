// Each main frame owns its pending calls and subscriptions.
(() => {
  if (window.top !== window.self) return
  const pending = new Map()
  const listeners = new Set()
  let sequence = 0
  let closed = false

  function take(id) {
    const call = pending.get(id)
    if (call) {
      pending.delete(id)
      if (call.timer !== undefined) clearTimeout(call.timer)
    }
    return call
  }

  async function invoke(command, args, options) {
    if (closed) throw Error('Page closed')
    if (typeof command !== 'string' || !command) throw Error('Invalid command')
    // Wry carries JSON only. Keep the binary Tauri call unchanged at the editor boundary.
    if (command === 'print_preview' && ArrayBuffer.isView(args)) {
      const bytes = new Uint8Array(args.buffer, args.byteOffset, args.byteLength)
      const paper = JSON.parse(options?.headers?.paper)
      let data = ''
      if (bytes.toBase64) data = bytes.toBase64()
      else {
        // Each chunk must end at a base64 triplet boundary except the last.
        for (let i = 0; i < bytes.length; i += 24576) {
          data += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)))
        }
      }
      args = {data, paper}
    }
    const timeout = options?.timeoutMs ?? 0
    if (!Number.isInteger(timeout) || timeout < 0 || timeout > 2147483647) {
      throw Error('Invalid IPC timeout')
    }
    // Keep id last. An argument getter or toJSON can send another call first.
    let id
    const message = JSON.stringify({
      command, args,
      get id() {
        id = ++sequence
        return id
      }
    })
    if (closed) throw Error('Page closed')
    if (!Number.isSafeInteger(id)) throw Error('IPC request limit reached')
    const result = await new Promise((resolve, reject) => {
      const call = {resolve, reject}
      if (timeout) call.timer = setTimeout(() => take(id)?.reject(Error('IPC request timed out')), timeout)
      pending.set(id, call)
      try {
        window.ipc.postMessage(message)
      } catch (error) {
        take(id)?.reject(error)
      }
    })
    if (command === 'capture_pdf' || command === 'copy_png') {
      return Uint8Array.fromBase64?.(result) ?? Uint8Array.from(atob(result), c => c.charCodeAt(0))
    }
    return result
  }

  function on(event, listener) {
    if (closed) throw Error('Page closed')
    if (typeof event !== 'string' || typeof listener !== 'function') throw Error('Invalid subscription')
    const subscription = {event, listener}
    listeners.add(subscription)
    return () => listeners.delete(subscription)
  }

  function close() {
    closed = true
    listeners.clear()
    for (const id of pending.keys()) take(id).reject(Error('Page closed'))
  }

  async function notify(listener, payload) {
    try { await listener(payload) }
    catch (error) { console.error(error) }
  }

  function receive(message) {
    if (closed || !message || typeof message !== 'object') return false
    if (typeof message.event === 'string' && !('id' in message)) {
      for (const item of [...listeners]) {
        if (item.event === message.event && listeners.has(item)) notify(item.listener, message.payload)
      }
      return true
    }
    const call = take(message.id)
    if (!call) return false
    if ('result' in message && !('error' in message) && !('event' in message)) {
      call.resolve(message.result)
    } else if (typeof message.error === 'string' && !('result' in message) && !('event' in message)) {
      call.reject(Error(message.error))
    } else {
      call.reject(Error('Malformed IPC reply'))
      return false
    }
    if (message.terminal === true) close()
    return true
  }

  window.addEventListener('pagehide', () => {
    if (closed) return
    close()
    try { window.ipc.postMessage(JSON.stringify({event:'pagehide'})) }
    catch { /* The native endpoint may already be gone. */ }
  }, {once:true})
  Object.defineProperty(window, 'desktop', {value:Object.freeze({invoke, on, receive})})
})()
