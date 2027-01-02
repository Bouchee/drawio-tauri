import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {basename} from 'node:path'

function replaceChecked(code, label, pattern, replacement, expected = 1) {
  if (expected > 1) assert(pattern.global, `${label}: multi-match rule requires /g: ${pattern}`)
  const counter = pattern.global ? pattern : new RegExp(pattern.source, pattern.flags + 'g')
  const actual = code.match(counter)?.length ?? 0
  assert.equal(actual, expected, `${label}: expected ${expected} match(es) for ${pattern}, got ${actual}`)
  return code.replace(pattern, replacement)
}

// A second Fusion layout can move the edge after WebKit has already clamped the scroll.
function patchScroll(code, label) {
  const [,page] = code.match(/null!=([\w$]+\.currentPage)/)
  const [,last] = code.match(/null!=([\w$]+)&&\1\.scale==this\.view\.scale/)
  const once = (pattern, replacement) => {
    code = replaceChecked(code, label, pattern, replacement)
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
  const name = basename(path)
  let code = readFileSync(path,'utf8')
  patch((pattern,replacement,expected = 1) => {
    code = replaceChecked(code,name,pattern,replacement,expected)
  },name)
  writeFileSync(path,code)
}

function patchSharedMenus(replace, count, templates) {
  // These paired checks guard preferences and scratchpad. Never enable browser document storage.
  replace(/isLocalStorage\|\|mxClient\.IS_CHROMEAPP|mxClient\.IS_CHROMEAPP\|\|isLocalStorage/g,
    'Editor.isSettingsEnabled()',count)
  replace(/!\w+\.isOfflineApp\(\)&&isLocalStorage(?=&&this\.addMenuItems?\(\w+,\[?"plugins")/g,
    '!window.desktopCli',1)
  replace(/(\w+)\.insertTemplateEnabled&&\s*!\1\.isOffline\(\)(?=&&\s*(?:\1\.menus|this)\.add(?:MenuItems|SimpleMenuHint)\()/g,'$1.insertTemplateEnabled',templates)
}

function patchApp(replace, path) {
  // Keep the original listener identity and order, including selection and text editing events.
  replace(/(Format\.prototype\.init=function\(\)\{var [^;]+,([\w$]+)=[\w$]+\.graph;this\.update=mxUtils\.bind\(this,function\(([\w$]+),([\w$]+)\)\{)this\.refresh\(\)/g,
    (_, start, graph, sender, event) =>
      start+'if ('+sender+'!=='+graph+'.model||!'+graph+'.desktopKeepFormat?.('+event+'))this.refresh()')
  // Check the rendered labels before the upstream change listener hides the canvas.
  replace(/(function\(([\w$]+),([\w$]+)\)\{if\(null!=this\.graph\.container&&this\.graph\.mathEnabled\))(Editor\.mathOutputSize&&\(this\.graph\.container\.style\.visibility="hidden"\),Editor\.MathJaxRender\(this\.graph\.container\))/g,
    (_, start, source, event, render) =>
      start+'this.graph.desktopMathCurrent?.('+source+','+event+')||('+render+')')
  // exportImage receives the converted SVG alongside the canvas. Fail inside its save error handler.
  replace(/this\.editor\.exportToCanvas\(mxUtils\.bind\(this,function\([\w$]+\)\{if\(![\w$]+\)\{[\w$]+\|\|this\.spinner\.stop\(\);try\{/g,
    '$&window.checkExportImages(arguments[1]);')
  // Defer only App.start's default document while the native host opens a file.
  replace(/(?<=this\.loadFile\(\):)this\.createFile\(this\.defaultFilename,this\.getFileData\(\),null,null,null,null,null,!0\)(?=:this\.checkDrafts\(\))/g,
    'window.desktopOpenPending?(window.desktopOpenPending=false,void(this.desktopBlank=()=>$&)):$&')
  // Keep the captured stencil paths and the upstream registration order.
  replace(/this\.addAlibabaCloudPalette\(\);[\s\S]*?this\.addSignsPalette\([\w$]+,[\w$]+\);/g, factories =>
    '{const register=()=>{'+factories+'};this.registerDesktopPalettes?this.registerDesktopPalettes(register):register()}')
  replace(/\.getUnclampedScroll=function[\s\S]*?(?=,"undefined"!==typeof ResizeObserver)/g,code =>
    patchScroll(code,path))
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
  replace(/EditorUi\.isElectronApp(?=\)&&[^;]{0,80}\/faq\/math-typesetting")/g,'!window.desktopCli',2)
  // Match desktop defaults without resetting an explicit autosave preference.
  replace(/(autosave[:=])!EditorUi\.isElectronApp/g,'$1false',2)
  replace(/mxClient\.IS_CHROMEAPP\|\|\s*EditorUi\.isElectronApp(?=\)this\.editor\.addListener\("autosaveChanged")/,'!window.desktopCli')
  // Dialog help still goes through the native external-link confirmation.
  replace(/\b\w+\.isOffline\(\)(?=\|\|\s*(?:null==\w+\|\|)?\w+\.appendChild\(\w+\.createHelpIcon\()/g,'window.desktopCli',12)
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
    },3)
  assert.deepEqual(urlMenus,['importFrom','openFrom','openLibraryFrom'])
  replace(/EditorUi\.isElectronApp(?=\?\(\w+\.menus\.addMenuItems\(\w+,\["new","open"\])/,'!window.desktopCli')
  replace(/EditorUi\.isElectronApp(?=\|\|"atlassian"==(\w+)\.getServiceName\(\)\?\1\.menus\.addMenuItems\(\w+,\["import"\])/,'!window.desktopCli')
  replace(/\w+\.isOfflineApp\(\)(?=\?"upload":"makeCopy")/,'window.desktopCli')
  replace(/!\w+\.isOffline\(\)(?=\)\);if\(isLocalStorage\|\|mxClient\.IS_CHROMEAPP\))/,'!window.desktopCli')
  replace(/if\(null!=(\w+)&&null!=\1\.fileObject&&null!=\1\.fileObject\.path\)\{[^}]+pathFilename[^}]+\}/,
    (fields,file) => fields.replaceAll(file+'.fileObject',file+'.fileHandle'))
  replace(/EditorUi\.isElectronApp(?=\)\{var \w+=(\w+)\.getPdfFileProperties\(\1\.fileNode\)\.notes)/,'!window.desktopCli')
  // Only the four-argument PrintDialog override gates the Notes control, its payload and two help links.
  replace(/PrintDialog\.prototype\.create=function\([\w$]+,[\w$]+,[\w$]+,[\w$]+\)\{[\s\S]*?this\.container=[\w$]+};/g, dialog => {
    const offline = /[\w$]+\.isOffline\(\)/g
    assert.equal(dialog.match(/EditorUi\.isElectronApp/g)?.length,2,'Review PrintDialog Notes')
    assert.equal(dialog.match(offline)?.length,2,'Review PrintDialog help')
    return dialog.replaceAll('EditorUi.isElectronApp','!window.desktopCli').replace(offline,'window.desktopCli')
  },1)
  patchSharedMenus(replace,13,3)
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
  patchSharedMenus(replace,6,1)
  replace(/(\.isSimpleOmnibox\(\)&&\(mxClient\.IS_CHROMEAPP\|\|!)this\.isOffline\(\)/,'$1window.desktopCli')
  replace(/\w+\.isOffline\(\)(?=\|\|\(this.simpleEmbedItem)/,'window.desktopCli')
}

export function patchEditor(out) {
  patchBundle(out+'/js/app.min.js',patchApp)
  patchBundle(out+'/js/fusion.min.js',patchFusion)
}
