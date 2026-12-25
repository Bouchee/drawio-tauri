import {execFileSync} from 'node:child_process'
import {mkdirSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

// A minimal Visio package with a real page relationship and a text shape.
export function visio(dir) {
  const write = (file,data) => writeFileSync(join(dir,file),data)
  const ns = 'http://schemas.microsoft.com/office/visio/2012/main'
  const rel = 'http://schemas.openxmlformats.org/package/2006/relationships'
  mkdirSync(join(dir,'visio/pages/_rels'), {recursive:true})
  write('visio/document.xml', `<VisioDocument xmlns="${ns}"/>`)
  write('visio/pages/pages.xml', `<Pages xmlns="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
    <Page ID="0" Name="Sheet" NameU="Sheet"><PageSheet><Cell N="PageWidth" V="8"/><Cell N="PageHeight" V="11"/>
    <Cell N="PageScale" V="1"/><Cell N="DrawingScale" V="1"/></PageSheet><Rel r:id="rId1"/></Page></Pages>`)
  write('visio/pages/_rels/pages.xml.rels', `<Relationships xmlns="${rel}"><Relationship Id="rId1"
    Type="http://schemas.microsoft.com/visio/2010/relationships/page" Target="page1.xml"/></Relationships>`)
  write('visio/pages/page1.xml', `<PageContents xmlns="${ns}"><Shapes><Shape ID="1" Type="Shape">
    <Cell N="PinX" V="2"/><Cell N="PinY" V="2"/><Cell N="Width" V="2"/><Cell N="Height" V="1"/>
    <Cell N="LocPinX" V="1"/><Cell N="LocPinY" V="0.5"/><Text>VisioText</Text></Shape></Shapes></PageContents>`)
  if (process.platform === 'win32') {
    execFileSync('tar.exe',['-acf','sheet.zip','visio'],{cwd:dir})
    renameSync(join(dir,'sheet.zip'),join(dir,'sheet.vsdx'))
  } else execFileSync('/usr/bin/zip',['-qr','sheet.vsdx','visio'],{cwd:dir})
}
