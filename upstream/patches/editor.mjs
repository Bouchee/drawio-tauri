import assert from 'node:assert/strict'
import {replace} from './helpers.mjs'

// A second Fusion layout can move the edge after WebKit has already clamped the scroll.
function patchScroll(code) {
  const [,page] = code.match(/null!=([\w$]+\.currentPage)/)
  const [,last] = code.match(/null!=([\w$]+)&&\1\.scale==this\.view\.scale/)
  const once = (pattern, replacement) => {
    assert.equal(code.match(pattern)?.length,1,'Unexpected scroll code: '+pattern)
    code = code.replace(pattern,replacement)
  }
  // Preserve the last scroll through ordinary size notifications, scoped to its page.
  once(/}}([\w$]+)=null;(?=[\w$]+\.apply\(this,arguments\))/g,(_, cache) => {
    assert.equal(cache,last)
    return '}}'
  })
  once(/([\w$]+)\.tx==this\.view\.translate\.x&&\s*\1\.ty==this\.view\.translate\.y/g,`${last}.page==${page}`)
  once(/(?<=\{)x:[\w$]+\.x,y:[\w$]+\.y,width:[\w$]+\.x!=([\w$]+)\.scrollLeft/g,
    `page:${page},left:$1.scrollLeft,top:$1.scrollTop,$&`)
  // Keep the offset if another resize clamps it further on the same axis.
  once(/([\w$]+)\.x>=([\w$]+)\.scrollWidth-\2\.clientWidth-1/g,
    `${last}.tx==this.view.translate.x&&($1.x==${last}.left||$1.x<${last}.left&&$&)`)
  once(/([\w$]+)\.y>=([\w$]+)\.scrollHeight-\2\.clientHeight-1/g,
    `${last}.ty==this.view.translate.y&&($1.y==${last}.top||$1.y<${last}.top&&$&)`)
  return code
}

export function patchEditor(out) {
  const editor = out+'/js/app.min.js'
  // Keep the original listener identity and order, including selection and text editing events.
  let format = 0
  replace(editor, /(Format\.prototype\.init=function\(\)\{var [^;]+,([\w$]+)=[\w$]+\.graph;this\.update=mxUtils\.bind\(this,function\(([\w$]+),([\w$]+)\)\{)this\.refresh\(\)/g,
    (_, start, graph, sender, event) => {
      assert.equal(++format,1,'Duplicate format update handler')
      return start+'if ('+sender+'!=='+graph+'.model||!'+graph+'.desktopKeepFormat?.('+event+'))this.refresh()'
    })
  // Check the rendered labels before the upstream change listener hides the canvas.
  let math = 0
  replace(editor, /(function\(([\w$]+),([\w$]+)\)\{if\(null!=this\.graph\.container&&this\.graph\.mathEnabled\))(Editor\.mathOutputSize&&\(this\.graph\.container\.style\.visibility="hidden"\),Editor\.MathJaxRender\(this\.graph\.container\))/g,
    (_, start, source, event, render) => {
      assert.equal(++math,1,'Duplicate math refresh handler')
      return start+'this.graph.desktopMathCurrent?.('+source+','+event+')||('+render+')'
    })
  // exportImage receives the converted SVG alongside the canvas. Fail inside its save error handler.
  let imageExport = 0
  replace(editor, /this\.editor\.exportToCanvas\(mxUtils\.bind\(this,function\([\w$]+\)\{if\(![\w$]+\)\{[\w$]+\|\|this\.spinner\.stop\(\);try\{/g, start => {
    assert.equal(++imageExport,1,'Duplicate image export callback')
    return start+'window.checkExportImages(arguments[1]);'
  })
  // Defer only App.start's default document while the native host opens a file.
  let startup = 0
  replace(editor, /(?<=this\.loadFile\(\):)this\.createFile\(this\.defaultFilename,this\.getFileData\(\),null,null,null,null,null,!0\)(?=:this\.checkDrafts\(\))/g, create => {
    assert.equal(++startup,1,'Duplicate startup document')
    return 'window.desktopOpenPending?(window.desktopOpenPending=false,void(this.desktopBlank=()=>'+create+')):'+create
  })
  // Keep the captured stencil paths and the upstream registration order.
  let libraries = 0
  replace(editor, /this\.addAlibabaCloudPalette\(\);[\s\S]*?this\.addSignsPalette\([\w$]+,[\w$]+\);/g, factories => {
    assert.equal(++libraries,1,'Duplicate specialist libraries')
    return '{const register=()=>{'+factories+'};this.registerDesktopPalettes?this.registerDesktopPalettes(register):register()}'
  })
  let scrollSections = 0
  replace(editor,/\.getUnclampedScroll=function[\s\S]*?(?=,"undefined"!==typeof ResizeObserver)/g,code => {
    assert.equal(++scrollSections,1,'Duplicate getUnclampedScroll')
    return patchScroll(code)
  })
  // Keep browser document storage off. Enable local configuration, preferences and the
  // local scratchpad. Assert the upstream guards still exist after upgrades.
  const allowDesktop = '(isLocalStorage||!window.desktopCli)'
  replace(editor,/isLocalStorage(?=\)try\{var \w+=localStorage\.getItem\("\.drawio-config"\);[^;]*\.language)/,allowDesktop)
  replace(editor,/(null==urlParams\.lang&&)isLocalStorage(?=&&[^;]{0,55}mxSettings\.settings\.language)/g,'$1'+allowDesktop)
  // Let Init.js resolve the system locale and saved language just as in Electron.
  replace(editor,/window\.mxIsElectron(?=&&\(\w+=urlParams\.appLang,)/,'!window.desktopCli')
  // Use Editor.featureDefaults for desktop, including theme, config and URL overrides.
  replace(editor,/(Editor\.getFeaturePlatform=function\(\)\{return )window\.mxIsElectron(?=\?"desktop")/,'$1!window.desktopCli')
  // Keep the built-in Help input and Fusion's search hook. Register the desktop actions when Help opens.
  replace(editor,/(this\.put\("help",new Menu\(mxUtils\.bind\(this,function\(\w+,\w+\)\{if\(mxClient\.IS_CHROMEAPP\|\|!)\w+\.isOffline\(\)/,'$1window.desktopCli')
  replace(editor,/EditorUi\.isElectronApp(?=\?\(\w+\.actions\.addAction\("website\.\.\.")/,'!window.desktopCli')
  replace(editor,/\b\w+\.actions\.addAction\("check4Updates",function\(\)\{\w+\.checkForUpdates\(\)\}\),\w+\.actions\.addAction\("restartToUpdate",function\(\)\{\w+\.installUpdate\(\)\}\),/,'')
  replace(editor,/"1"!=urlParams\.disableUpdate&&this\.addMenuItems\(\w+,\[[^\]]+"restartToUpdate":"check4Updates","-"\],\w+\),/,'')
  // Offline mode disables cloud services. It is not a network fault for local desktop files.
  replace(editor,/(prototype\.getNetworkStatus=function\(\)\{var \w+=null;if\()this\.isOffline\(!0\)/,
    '$1this.isOffline(!0)&&!this.isStandaloneApp()')
  replace(editor,/EditorUi\.isElectronApp(?=\?\w+\.openLink\("[^"]+drawio-desktop\/wiki\/Getting-Support")/,'!window.desktopCli')
  // Editor.js and Menus.js both expose the same math help link on desktop.
  replace(editor,/EditorUi\.isElectronApp(?=\)&&[^;]{0,80}\/faq\/math-typesetting")/g,'!window.desktopCli')
  // Match desktop defaults without resetting an explicit autosave preference.
  replace(editor,/(autosave[:=])!EditorUi\.isElectronApp/g,'$1false')
  replace(editor,/mxClient\.IS_CHROMEAPP\|\|\s*EditorUi\.isElectronApp(?=\)this\.editor\.addListener\("autosaveChanged")/,'!window.desktopCli')
  // Dialog help still goes through the native external-link confirmation.
  replace(editor,/\b\w+\.isOffline\(\)(?=\|\|\s*(?:null==\w+\|\|)?\w+\.appendChild\(\w+\.createHelpIcon\()/g,'window.desktopCli')
  // Named export presets use the same desktop preferences as the last export.
  replace(editor,/isLocalStorage(?=&&0<=mxUtils\.indexOf\(EditorUi\.exportPresetFormats,)/,allowDesktop)
  // Enable both the configuration dialog and its startup reader.
  replace(editor,/isLocalStorage(?=&&\s*null!=localStorage&&"1"!=urlParams\.embed\?\w+\.actions\.addAction\("configuration\.\.\.")/,allowDesktop)
  replace(editor,/isLocalStorage(?=&&\s*null!=localStorage&&"1"!=urlParams\.embed\)\{var \w+=localStorage\.getItem\(Editor\.configurationKey\))/,allowDesktop)
  replace(editor,/isLocalStorage(?=\)\{\w+\.updateOfflineLanguages\(\))/,allowDesktop)
  replace(editor,/isLocalStorage(?=&&\s*"undefined"!==typeof JSON\)try\{delete mxSettings\.settings\.isNew)/,allowDesktop)
  replace(editor,/isLocalStorage(?=&&\s*"undefined"!==typeof JSON&&mxSettings\.parse)/,allowDesktop)
  replace(editor,/isLocalStorage(?=&&localStorage\.removeItem\(mxSettings\.key\))/,allowDesktop)
  replace(editor,/isLocalStorage(?=\|\|mxClient\.IS_CHROMEAPP\)[^;]{0,65}"scratchpad")/g,allowDesktop)
  replace(editor,/isLocalStorage(?=\|\|mxClient\.IS_CHROMEAPP\)&&window\.setTimeout\(mxUtils\.bind\(this,\s*function\(\)\{try\{var \w+=decodeURIComponent)/,allowDesktop)
  // Register the upstream embedding dialogs without enabling browser cloud storage.
  replace(editor,/d\.isOffline\(\)\|\|(?="1"==urlParams.embed\|\|\s*\(d.actions.addAction\("microsoftOffice)/,'window.desktopCli||')
  replace(editor,/c\.isOffline\(\)\|\|(?=\("1"!=urlParams.embed&&c.actions.put\("embedNotion)/,'window.desktopCli||')
  replace(editor,/c\.isOffline\(\)\|\|(?=this.addMenuItems\(\w+,\s*\["embedIframe"\])/,'window.desktopCli||')
  // Menus.js includes Embed under Export As in desktop Fusion.
  replace(editor,/\b\w+\.isOffline\(\)(?=\|\|\s*\(\w+\.addSeparator\(\w+\),\w+\.menus\.addSubmenu\("embed")/,'window.desktopCli')
  // Select the desktop menu branches without installing Electron IPC handlers.
  // Menus.js places desktop preferences before Configuration in Simple and before Math in Classic.
  replace(editor,/EditorUi\.isElectronApp&&((?:\w+\.menus|this)\.addMenuItems\(\w+,)x(,\w+\))/g,
    'this.desktopItems&&$1this.desktopItems$2')
  replace(editor,/!\w+\.isOfflineApp\(\)&&isLocalStorage(?=&&this\.addMenuItem\(\w+,"plugins",)/,'!window.desktopCli')
  replace(editor,/EditorUi\.isElectronApp(?=\|\|"draw.io"!=\w+\.getServiceName\(\)\|\|\w+\.addItem\(mxResources\.get\("openInNewWindow"\))/g,'!window.desktopCli')
  replace(editor,/window\.mxIsElectron(?=\|\|\(\w+\.actions\.addAction\("dataSources\.\.\.")/,'!window.desktopCli')
  // Keep the three original FilenameDialogs. Only the native bridge may fetch their URLs.
  const urlMenus = []
  replace(editor,/this\.put\("(importFrom|openFrom|openLibraryFrom)",new Menu[\s\S]*?mxResources\.get\("url"\)\);/g,
    (menu,mode) => {
      urlMenus.push(mode)
      const gate = /(\w+)\.isOffline\(\)\|\|(?=\(\w+\.addSeparator\(\w+\),\w+\.addItem\(mxResources\.get\("url"\))/
      const callback = /(new FilenameDialog\((\w+),"",mxResources\.get\("(?:import|open)"\),)function\(\w+\)\{[\s\S]*\}(?=,mxResources\.get\("url"\)\);$)/
      assert.match(menu,gate)
      assert.match(menu,callback)
      return menu.replace(gate,'$1.desktopUrlImport&&').replace(callback,'$1url=>$2.desktopUrlImport("'+mode+'",url)')
    })
  assert.deepEqual(urlMenus,['importFrom','openFrom','openLibraryFrom'])
  replace(editor,/EditorUi\.isElectronApp(?=\?\(c.menus.addMenuItems\(\w+,\["new","open"\])/,'!window.desktopCli')
  replace(editor,/EditorUi\.isElectronApp(?=\|\|"atlassian"==c.getServiceName\(\)\?c.menus.addMenuItems\(\w+,\["import"\])/,'!window.desktopCli')
  replace(editor,/c\.isOfflineApp\(\)(?=\?"upload":"makeCopy")/,'window.desktopCli')
  replace(editor,/!c\.isOffline\(\)(?=\)\);if\(\(isLocalStorage\|\|!window.desktopCli\))/,'!window.desktopCli')
  replace(editor,/c\.insertTemplateEnabled&&\s*!c\.isOffline\(\)/g,'c.insertTemplateEnabled')
  replace(editor,/if\(null!=h&&null!=h\.fileObject&&null!=h\.fileObject\.path\)\{[^}]+pathFilename[^}]+\}/,
    fields => fields.replaceAll('h.fileObject','h.fileHandle'))
  replace(editor,/EditorUi\.isElectronApp(?=\)\{var \w+=a\.getPdfFileProperties\(a\.fileNode\)\.notes)/,'!window.desktopCli')
  // Print help opens in the system browser, like the desktop math help link.
  replace(editor,/\b\w+\.isOffline\(\)(?=&&!mxClient\.IS_CHROMEAPP[^;]{0,130}\/print-diagram)/g,'window.desktopCli')
  // Expose the desktop Notes control and pass its value to the local PDF bridge.
  replace(editor,/(\.lastPrintIcons:!1;null!=\w+&&)EditorUi\.isElectronApp/,'$1!window.desktopCli')
  replace(editor,/(\.icons=\w+\.checked&&)EditorUi\.isElectronApp/,'$1!window.desktopCli')
  const fusion = out+'/js/fusion.min.js'
  // Use Fusion's existing read/write pass once across tabs. Touch hit areas need the original order.
  replace(fusion,/this\.applyControls\((\w+\[\w+\]\.elt)\)/,'this.applyControls($1,!EditorUi.prototype.isCoarsePointer())')
  replace(fusion,/this\.addSimpleFillOpacity\((\w+\[\w+\]\.elt,\w+\[\w+\]\.panel)\)/,
    'this.addSimpleFillOpacity($1,!EditorUi.prototype.isCoarsePointer())')
  replace(fusion,/this\.applySimpleSteppers\(\w+\)(?=};Format\.prototype\.applySimpleSteppers=)/,'arguments[1]||$&')
  replace(fusion,/this\.applySimpleSteppers\(\w+\)(?=\),\w+\.appendChild\()/,'arguments[2]||$&')
  replace(fusion,/(\.classList\.toggle\("geSmMoreOpen",this\.isSimpleMoreExpanded\(\)\);)SimpleUi\.updateScrollThumb\((\w+)\)/,
    '$1EditorUi.prototype.isCoarsePointer()||this.applySimpleSteppers($2);SimpleUi.updateScrollThumb($2)')
  // Preserve Fusion's font and checkbox measurements, then write the two widths before grid layout.
  replace(fusion,/(Format\.prototype\.fitSimpleEffectLabels=function\(\)\{)([\s\S]*?)((\w+)\.style\.setProperty\("--sm-effect-text",Math\.floor\((\w+)\)\+"px"\),\4\.style\.setProperty\("--sm-effect-bold",Math\.ceil\((\w+)\+(\w+)\)\+1\+"px"\))([\s\S]*?)(?=this\.layoutSimpleEffectGrids\(\)\};)/,
    (_, start, measure, write, label, width, bold, lead, rest) => {
      const fields = [label,width,bold,lead].join(',')
      return start+'const widths=[];'+measure+'widths.push(['+fields+'])'+rest+'for(const ['+fields+'] of widths){'+write+'}'
    })
  // Fusion uses this flag to remember library switches across restarts.
  replace(fusion,/(\.setSimpleLibraryOn=function\([^)]*\)\{var [^;]*?=)isLocalStorage(?=\|\|mxClient\.IS_CHROMEAPP;)/,'$1'+allowDesktop)
  replace(fusion,/!\w+\.isOfflineApp\(\)&&isLocalStorage(?=&&this\.addMenuItems\(\w+,\["plugins"\],)/,'!window.desktopCli')
  replace(fusion,/(\.isSimpleOmnibox\(\)&&\(mxClient\.IS_CHROMEAPP\|\|!)this\.isOffline\(\)/,'$1window.desktopCli')
  replace(fusion,/(\w+)\.insertTemplateEnabled&&!\1\.isOffline\(\)/g,'$1.insertTemplateEnabled')
  replace(fusion,/h\.isOffline\(\)(?=\|\|\(this.simpleEmbedItem)/,'window.desktopCli')
}
