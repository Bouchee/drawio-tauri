;(() => {
  /* company-storage.js */
  // The native loader filters policy keys before the upstream storage merge.
  if (window.desktopCli || !window.editorPolicy) return
  const keys = {configuration:'.configuration', record:RECORD_KEY, settings:'.drawio-config'}
  try {
    const company = window.editorPolicy
    const strings = Object.fromEntries(Object.entries(keys).map(([name,key]) => [name,localStorage.getItem(key)]))
    if (!strings.record && !Object.keys(company.defaults).length && !Object.keys(company.enforced).length) return
    const result = applyCompanyConfiguration(strings,company,company)
    if (result.invalidConfiguration) console.warn('Invalid local editor configuration')
    for (const [name,key] of Object.entries(keys)) {
      if (result[name] === null) localStorage.removeItem(key)
      else if (result[name] !== undefined) localStorage.setItem(key,result[name])
    }
  } catch (error) {
    console.warn('Cannot apply editor policy',error)
  }
})()
