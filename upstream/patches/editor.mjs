import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'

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

// Check each upstream assumption in memory before writing either large bundle.
function patchBundle(path, patch) {
  let code = readFileSync(path,'utf8')
  patch((pattern,replacement,count) => {
    if (count == null) assert.match(code,pattern,path)
    else assert.equal(code.match(pattern)?.length,count,'Review '+path+' '+pattern)
    code = code.replace(pattern,replacement)
  })
  writeFileSync(path,code)
}

function patchSharedMenus(replace, count) {
  // These paired checks guard preferences and scratchpad. Never enable browser document storage.
  replace(/isLocalStorage\|\|mxClient\.IS_CHROMEAPP|mxClient\.IS_CHROMEAPP\|\|isLocalStorage/g,
    'Editor.isSettingsEnabled()',count)
  replace(/!\w+\.isOfflineApp\(\)&&isLocalStorage(?=&&this\.addMenuItems?\(\w+,\[?"plugins")/g,
    '!window.desktopCli',1)
  replace(/(\w+)\.insertTemplateEnabled&&\s*!\1\.isOffline\(\)(?=&&\s*(?:\1\.menus|this)\.add(?:MenuItems|SimpleMenuHint)\()/g,'$1.insertTemplateEnabled')
}

function patchApp(replace) {
  // Keep the original listener identity and order, including selection and text editing events.
  let format = 0
  replace(/(Format\.prototype\.init=function\(\)\{var [^;]+,([\w$]+)=[\w$]+\.graph;this\.update=mxUtils\.bind\(this,function\(([\w$]+),([\w$]+)\)\{)this\.refresh\(\)/g,
    (_, start, graph, sender, event) => {
      assert.equal(++format,1,'Duplicate format update handler')
      return start+'if ('+sender+'!=='+graph+'.model||!'+graph+'.desktopKeepFormat?.('+event+'))this.refresh()'
    })
  // Check the rendered labels before the upstream change listener hides the canvas.
  let math = 0
  replace(/(function\(([\w$]+),([\w$]+)\)\{if\(null!=this\.graph\.container&&this\.graph\.mathEnabled\))(Editor\.mathOutputSize&&\(this\.graph\.container\.style\.visibility="hidden"\),Editor\.MathJaxRender\(this\.graph\.container\))/g,
    (_, start, source, event, render) => {
      assert.equal(++math,1,'Duplicate math refresh handler')
      return start+'this.graph.desktopMathCurrent?.('+source+','+event+')||('+render+')'
    })
  // exportImage receives the converted SVG alongside the canvas. Fail inside its save error handler.
  let imageExport = 0
  replace(/this\.editor\.exportToCanvas\(mxUtils\.bind\(this,function\([\w$]+\)\{if\(![\w$]+\)\{[\w$]+\|\|this\.spinner\.stop\(\);try\{/g, start => {
    assert.equal(++imageExport,1,'Duplicate image export callback')
    return start+'window.checkExportImages(arguments[1]);'
  })
  // Defer only App.start's default document while the native host opens a file.
  let startup = 0
  replace(/(?<=this\.loadFile\(\):)this\.createFile\(this\.defaultFilename,this\.getFileData\(\),null,null,null,null,null,!0\)(?=:this\.checkDrafts\(\))/g, create => {
    assert.equal(++startup,1,'Duplicate startup document')
    return 'window.desktopOpenPending?(window.desktopOpenPending=false,void(this.desktopBlank=()=>'+create+')):'+create
  })
  // Keep the captured stencil paths and the upstream registration order.
  let libraries = 0
  replace(/this\.addAlibabaCloudPalette\(\);[\s\S]*?this\.addSignsPalette\([\w$]+,[\w$]+\);/g, factories => {
    assert.equal(++libraries,1,'Duplicate specialist libraries')
    return '{const register=()=>{'+factories+'};this.registerDesktopPalettes?this.registerDesktopPalettes(register):register()}'
  })
  let scrollSections = 0
  replace(/\.getUnclampedScroll=function[\s\S]*?(?=,"undefined"!==typeof ResizeObserver)/g,code => {
    assert.equal(++scrollSections,1,'Duplicate getUnclampedScroll')
    return patchScroll(code)
  })
  // Initialize the upstream capability itself before redirecting its consumers.
  replace(/(Editor\.isSettingsEnabled=\s*function\(\)\{return"undefined"!==typeof window\.mxSettings&&)\(isLocalStorage\|\|mxClient\.IS_CHROMEAPP\)/,
    '$1(isLocalStorage||!window.desktopCli||mxClient.IS_CHROMEAPP)')
  // Init.js reads the locale before Editor exists.
  replace(/isLocalStorage(?=\)try\{var \w+=localStorage\.getItem\("\.drawio-config"\);[^;]*\.language)/,'(isLocalStorage||!window.desktopCli)')
  replace(/(null==urlParams\.lang&&)isLocalStorage(?=&&[^;]{0,55}mxSettings\.settings\.language)/g,'$1Editor.isSettingsEnabled()',3)
  // Let Init.js resolve the system locale and saved language just as in Electron.
  replace(/window\.mxIsElectron(?=&&\(\w+=urlParams\.appLang,)/,'!window.desktopCli')
  // Use Editor.featureDefaults for desktop, including theme, config and URL overrides.
  replace(/(Editor\.getFeaturePlatform=function\(\)\{return )window\.mxIsElectron(?=\?"desktop")/,'$1!window.desktopCli')
  // Keep the built-in Help input and Fusion's search hook. Register the desktop actions when Help opens.
  replace(/(this\.put\("help",new Menu\(mxUtils\.bind\(this,function\(\w+,\w+\)\{if\(mxClient\.IS_CHROMEAPP\|\|!)\w+\.isOffline\(\)/,'$1window.desktopCli')
  replace(/EditorUi\.isElectronApp(?=\?\(\w+\.actions\.addAction\("website\.\.\.")/,'!window.desktopCli')
  replace(/\b\w+\.actions\.addAction\("check4Updates",function\(\)\{\w+\.checkForUpdates\(\)\}\),\w+\.actions\.addAction\("restartToUpdate",function\(\)\{\w+\.installUpdate\(\)\}\),/,'')
  replace(/"1"!=urlParams\.disableUpdate&&this\.addMenuItems\(\w+,\[[^\]]+"restartToUpdate":"check4Updates","-"\],\w+\),/,'')
  // Offline mode disables cloud services. It is not a network fault for local desktop files.
  replace(/(prototype\.getNetworkStatus=function\(\)\{var \w+=null;if\()this\.isOffline\(!0\)/,
    '$1this.isOffline(!0)&&!this.isStandaloneApp()')
  replace(/EditorUi\.isElectronApp(?=\?\w+\.openLink\("[^"]+drawio-desktop\/wiki\/Getting-Support")/,'!window.desktopCli')
  // Editor.js and Menus.js both expose the same math help link on desktop.
  replace(/EditorUi\.isElectronApp(?=\)&&[^;]{0,80}\/faq\/math-typesetting")/g,'!window.desktopCli')
  // Match desktop defaults without resetting an explicit autosave preference.
  replace(/(autosave[:=])!EditorUi\.isElectronApp/g,'$1false')
  replace(/mxClient\.IS_CHROMEAPP\|\|\s*EditorUi\.isElectronApp(?=\)this\.editor\.addListener\("autosaveChanged")/,'!window.desktopCli')
  // Dialog help still goes through the native external-link confirmation.
  replace(/\b\w+\.isOffline\(\)(?=\|\|\s*(?:null==\w+\|\|)?\w+\.appendChild\(\w+\.createHelpIcon\()/g,'window.desktopCli')
  const settings = 'Editor.isSettingsEnabled()'
  replace(/var mxSettings=\{[\s\S]*?(?=;\("undefined"==typeof mxLoadSettings)/, block => {
    assert.equal(block.match(/\bisLocalStorage\b/g)?.length,3)
    return block.replaceAll('isLocalStorage',settings)
  })
  replace(/(EditorUi\.(?:get|set)StoredLayoutSettings=function\(\w+(?:,\w+)?\)\{[^{}]*?if\()isLocalStorage/g,'$1'+settings,2)
  replace(/isLocalStorage(?=&&0<=mxUtils\.indexOf\(EditorUi\.exportPresetFormats,)/,settings)
  replace(/isLocalStorage(?=&&\s*null!=localStorage&&"1"!=urlParams\.embed(?:\?\w+\.actions\.addAction\("configuration\.\.\."|\)\{var \w+=localStorage\.getItem\(Editor\.configurationKey\)))/g,settings,2)
  // Register the upstream embedding dialogs without enabling browser cloud storage.
  replace(/(\w+)\.isOffline\(\)\|\|(?="1"==urlParams.embed\|\|\s*\(\1\.actions\.addAction\("microsoftOffice)/,'window.desktopCli||')
  replace(/(\w+)\.isOffline\(\)\|\|(?=\("1"!=urlParams.embed&&\1\.actions\.put\("embedNotion)/,'window.desktopCli||')
  replace(/\w+\.isOffline\(\)\|\|(?=this\.addMenuItems\(\w+,\s*\["embedIframe"\])/,'window.desktopCli||')
  // Menus.js includes Embed under Export As in desktop Fusion.
  replace(/\b\w+\.isOffline\(\)(?=\|\|\s*\(\w+\.addSeparator\(\w+\),\w+\.menus\.addSubmenu\("embed")/,'window.desktopCli')
  // Select the desktop menu branches without installing Electron IPC handlers.
  // Menus.js places desktop preferences before Configuration in Simple and before Math in Classic.
  replace(/EditorUi\.isElectronApp&&((?:\w+\.menus|this)\.addMenuItems\(\w+,)\w+(,\w+\))/g,
    'this.desktopItems&&$1this.desktopItems$2',2)
  replace(/EditorUi\.isElectronApp(?=\|\|"draw.io"!=\w+\.getServiceName\(\)\|\|\w+\.addItem\(mxResources\.get\("openInNewWindow"\))/g,'!window.desktopCli')
  replace(/window\.mxIsElectron(?=\|\|\(\w+\.actions\.addAction\("dataSources\.\.\.")/,'!window.desktopCli')
  // Keep the three original FilenameDialogs. Only the native bridge may fetch their URLs.
  const urlMenus = []
  replace(/this\.put\("(importFrom|openFrom|openLibraryFrom)",new Menu[\s\S]*?mxResources\.get\("url"\)\);/g,
    (menu,mode) => {
      urlMenus.push(mode)
      const gate = /(\w+)\.isOffline\(\)\|\|(?=\(\w+\.addSeparator\(\w+\),\w+\.addItem\(mxResources\.get\("url"\))/
      const callback = /(new FilenameDialog\((\w+),"",mxResources\.get\("(?:import|open)"\),)function\(\w+\)\{[\s\S]*\}(?=,mxResources\.get\("url"\)\);$)/
      assert.match(menu,gate)
      assert.match(menu,callback)
      return menu.replace(gate,'$1.desktopUrlImport&&').replace(callback,'$1url=>$2.desktopUrlImport("'+mode+'",url)')
    })
  assert.deepEqual(urlMenus,['importFrom','openFrom','openLibraryFrom'])
  replace(/EditorUi\.isElectronApp(?=\?\(\w+\.menus\.addMenuItems\(\w+,\["new","open"\])/,'!window.desktopCli')
  replace(/EditorUi\.isElectronApp(?=\|\|"atlassian"==(\w+)\.getServiceName\(\)\?\1\.menus\.addMenuItems\(\w+,\["import"\])/,'!window.desktopCli')
  replace(/\w+\.isOfflineApp\(\)(?=\?"upload":"makeCopy")/,'window.desktopCli')
  replace(/!\w+\.isOffline\(\)(?=\)\);if\(isLocalStorage\|\|mxClient\.IS_CHROMEAPP\))/,'!window.desktopCli')
  replace(/if\(null!=(\w+)&&null!=\1\.fileObject&&null!=\1\.fileObject\.path\)\{[^}]+pathFilename[^}]+\}/,
    (fields,file) => fields.replaceAll(file+'.fileObject',file+'.fileHandle'))
  replace(/EditorUi\.isElectronApp(?=\)\{var \w+=(\w+)\.getPdfFileProperties\(\1\.fileNode\)\.notes)/,'!window.desktopCli')
  // Print help opens in the system browser, like the desktop math help link.
  replace(/\b\w+\.isOffline\(\)(?=&&!mxClient\.IS_CHROMEAPP[^;]{0,130}\/print-diagram)/g,'window.desktopCli')
  // Expose the desktop Notes control and pass its value to the local PDF bridge.
  replace(/(\.lastPrintIcons:!1;null!=\w+&&)EditorUi\.isElectronApp/,'$1!window.desktopCli')
  replace(/(\.icons=\w+\.checked&&)EditorUi\.isElectronApp/,'$1!window.desktopCli')
  patchSharedMenus(replace,13)
}

function patchFusion(replace) {
  // Use Fusion's existing read/write pass once across tabs. Touch hit areas need the original order.
  replace(/this\.applyControls\((\w+\[\w+\]\.elt)\)/,'this.applyControls($1,!EditorUi.prototype.isCoarsePointer())')
  replace(/this\.addSimpleFillOpacity\((\w+\[\w+\]\.elt,\w+\[\w+\]\.panel)\)/,
    'this.addSimpleFillOpacity($1,!EditorUi.prototype.isCoarsePointer())')
  replace(/this\.applySimpleSteppers\(\w+\)(?=};Format\.prototype\.applySimpleSteppers=)/,'arguments[1]||$&')
  replace(/this\.applySimpleSteppers\(\w+\)(?=\),\w+\.appendChild\()/,'arguments[2]||$&')
  replace(/(\.classList\.toggle\("geSmMoreOpen",this\.isSimpleMoreExpanded\(\)\);)SimpleUi\.updateScrollThumb\((\w+)\)/,
    '$1EditorUi.prototype.isCoarsePointer()||this.applySimpleSteppers($2);SimpleUi.updateScrollThumb($2)')
  // Preserve Fusion's font and checkbox measurements, then write the two widths before grid layout.
  replace(/(Format\.prototype\.fitSimpleEffectLabels=function\(\)\{)([\s\S]*?)((\w+)\.style\.setProperty\("--sm-effect-text",Math\.floor\((\w+)\)\+"px"\),\4\.style\.setProperty\("--sm-effect-bold",Math\.ceil\((\w+)\+(\w+)\)\+1\+"px"\))([\s\S]*?)(?=this\.layoutSimpleEffectGrids\(\)\};)/,
    (_, start, measure, write, label, width, bold, lead, rest) => {
      const fields = [label,width,bold,lead].join(',')
      return start+'const widths=[];'+measure+'widths.push(['+fields+'])'+rest+'for(const ['+fields+'] of widths){'+write+'}'
    })
  patchSharedMenus(replace,6)
  replace(/(\.isSimpleOmnibox\(\)&&\(mxClient\.IS_CHROMEAPP\|\|!)this\.isOffline\(\)/,'$1window.desktopCli')
  replace(/\w+\.isOffline\(\)(?=\|\|\(this.simpleEmbedItem)/,'window.desktopCli')
}

export function patchEditor(out) {
  patchBundle(out+'/js/app.min.js',patchApp)
  patchBundle(out+'/js/fusion.min.js',patchFusion)
}
