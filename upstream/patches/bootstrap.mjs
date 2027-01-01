import {copyFileSync,readFileSync} from 'node:fs'
import {replace,section} from './helpers.mjs'

export function patchBootstrap(out,entries,source) {
  const sync = readFileSync(source+'/js/diagramly/DiffSync.js','utf8').replaceAll('\r\n','\n')
  const pages = section(sync,'EditorUi.prototype.getPagesForNode = function','\n};')+'\n};'
  const viewer = readFileSync(new URL('./viewer.js',import.meta.url),'utf8').replace('// getPagesForNode',pages)
  const bootstrap = out+'/js/bootstrap.js'
  copyFileSync(out+'/index.html',out+'/cli.html')
  for (const [name,scripts] of Object.entries(entries)) {
    replace(out+'/'+name,/<script src="js\/bootstrap\.js">/,`<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src https://fonts.googleapis.com https://fonts.gstatic.com 'self' ipc: http://ipc.localhost data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'">
${scripts.map(name => `<script src="${name}"></script>`).join('\n')}
<script src="js/bootstrap.js">`)
  }
  replace(bootstrap,/App\.main\(\);/,`if(window.cliProfile) window.cliProfile.app=Date.now();
        window.installDesktopPdfReader();
        if (window.desktopCli) {
            App.main(window.desktopReady, () => new HeadlessEditorUi());
        } else {
            window.installDesktopFiles();
            window.installDeferredPalettes();
            // Explicit editor settings in App.main take precedence over retired plugins.
            for (const path of window.desktopPluginPaths()) App.applyRetiredPlugin(path);
            App.main(window.desktopReady);
        }`)
  replace(bootstrap,/var mxIsElectron = [^;]+;/,`var mxIsElectron = false;
if (!window.desktopCli) {
    urlParams['appLang'] = window.desktopLocale || navigator.language;
    let theme;
    try { theme = JSON.parse(localStorage.getItem('.drawio-config'))?.ui; }
    catch { /* Keep the default if settings are unreadable. */ }
    urlParams['ui'] = ['kennedy','simple','min','sketch','atlas'].includes(theme) ? theme : 'fusion';
}
urlParams['contrast'] = '0';
if (window.desktopCli) urlParams['chrome'] = '0';
urlParams['dev'] = '0';
urlParams['pwa'] = '0';
urlParams['isGoogleFontsEnabled'] = window.desktopGoogleFonts ? '1' : '0';`)
  // Keep the localhost startup order without references to the omitted Electron and dev scripts.
  replace(bootstrap,/\/\/ Changes paths for local development environment[\s\S]*?(?=\/\/ Adds basic error handling)/,`
if(window.cliProfile) window.cliProfile.bootstrap=Date.now();
if (window.cliViewer && urlParams.full !== '1') {
    if (window.cliProfile) window.cliProfile.viewer=true;
    ${viewer}
    startViewer(startFullEditor).catch(loadFullEditor);
} else {
    startFullEditor();
}
function startFullEditor() {
if (window.cliProfile && window.cliViewer) window.cliProfile.viewer=false;
mxscript('js/PreConfig.js', function() {
    mxscript('js/app.min.js', function() {
        if (!window.desktopCli) {
            // Only WKWebView receives native precision flags from mac.rs.
            if (mxClient.IS_MAC) {
                Graph.zoomWheel = true;
                Graph.prototype.isTrackpadWheelEvent = () => window.desktopPrecise === true;
            }
            Editor.fusionThemeOffered = true;
            Editor.isSettingsEnabled = () => true;
            App.initPluginCallback();
            EditorUi.prototype.isScratchpadEnabled = () => true;
        }
        mxScriptsLoaded = true;
        checkAllLoaded();
        mxscript('js/PostConfig.js');
    });
});
}
`)
}
