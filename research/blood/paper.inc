#import <PDFKit/PDFKit.h>
typedef void (^Response)(id, NSString *);

// Render one SVG image in a separate WebView without the editor's message handlers.
@interface Sheet : NSObject <WKNavigationDelegate>
@property(nonatomic,strong) WKWebView *view;
@property(nonatomic,copy) Response reply;
@property(nonatomic) BOOL transparent;
@end
@implementation Sheet
- (void)finish:(NSData *)data {
    if (!_reply) return;
    _reply([data base64EncodedStringWithOptions:0],data ? nil : @"PDF capture failed");
    _reply = nil;
    _view = nil;
}
- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)nav {
    WKPDFConfiguration *config = [WKPDFConfiguration new];
    config.rect = webView.bounds;
    if (@available(macOS 14.0,*)) config.allowTransparentBackground = self.transparent;
    [webView createPDFWithConfiguration:config completionHandler:^(NSData *data,NSError *error){
        [self finish:data];
    }];
}
+ (void)capture:(NSDictionary *)m reply:(Response)reply {
    NSInteger w=[m[@"width"] integerValue], h=[m[@"height"] integerValue];
    if (w<1 || h<1 || w>32768 || h>32768 || ![m[@"svg"] isKindOfClass:NSString.class]) {
        reply(nil,@"Invalid page"); return;
    }
    Sheet *sheet=[Sheet new];
    sheet.reply=reply;
    sheet.transparent=[m[@"transparent"] boolValue];
    WKWebViewConfiguration *config=[WKWebViewConfiguration new];
    config.websiteDataStore=WKWebsiteDataStore.nonPersistentDataStore;
    config.defaultWebpagePreferences.allowsContentJavaScript=NO;
    sheet.view=[[WKWebView alloc] initWithFrame:NSMakeRect(0,0,w,h) configuration:config];
    sheet.view.navigationDelegate=sheet;
    NSString *svg=[[m[@"svg"] dataUsingEncoding:NSUTF8StringEncoding] base64EncodedStringWithOptions:0];
    NSString *html=[NSString stringWithFormat:@"<!doctype html><meta http-equiv='Content-Security-Policy' content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:\"><body style='margin:0;overflow:hidden'><img width='%ld' height='%ld' src='data:image/svg+xml;base64,%@'>",(long)w,(long)h,svg];
    [sheet.view loadHTMLString:html baseURL:nil];
    // Navigation delegates are weak. Retain this page until it finishes or times out.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,15*NSEC_PER_SEC),dispatch_get_main_queue(),^{[sheet finish:nil];});
}
@end

static void preview(NSWindow *owner, NSDictionary *m, Response reply) {
    NSArray *paper=m[@"paper"];
    NSData *data=[[NSData alloc] initWithBase64EncodedString:m[@"pdf"] options:0];
    PDFDocument *pdf=[[PDFDocument alloc] initWithData:data];
    if (!pdf.pageCount || ![paper isKindOfClass:NSArray.class] || paper.count!=2 ||
        ![paper[0] isKindOfClass:NSDictionary.class]) { reply(nil,@"Invalid print data"); return; }
    CGFloat w=[paper[0][@"width"] doubleValue]*72/25400, h=[paper[0][@"height"] doubleValue]*72/25400;
    if (!(w>0 && w<=h && isfinite(h))) {reply(nil,@"Invalid paper");return;}
    NSPrintInfo *info=NSPrintInfo.sharedPrintInfo.copy;
    info.paperSize=NSMakeSize(w,h);
    info.orientation=[paper[1] boolValue] ? NSPaperOrientationLandscape : NSPaperOrientationPortrait;
    info.topMargin=info.leftMargin=info.rightMargin=info.bottomMargin=0;
    NSPrintOperation *op=[pdf printOperationForPrintInfo:info scalingMode:kPDFPrintPageScaleToFit autoRotate:NO];
    if (!op) {reply(nil,@"No print operation");return;}
    op.showsPrintPanel=YES;
    [op runOperationModalForWindow:owner delegate:nil didRunSelector:NULL contextInfo:NULL];
    reply(NSNull.null,nil);
}
