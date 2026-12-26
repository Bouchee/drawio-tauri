import PDFKit
for f in CommandLine.arguments.dropFirst() {
 guard let doc=PDFDocument(url:URL(fileURLWithPath:f)),let page=doc.page(at:0) else{exit(1)}
 print(f,doc.pageCount,page.bounds(for:.mediaBox),String(describing:doc.string?.prefix(60)))
}
