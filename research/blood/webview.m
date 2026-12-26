#import <WebKit/WebKit.h>
#ifdef BLOOD_EDITOR
#include "paper.inc"
#endif

static BOOL validSender(WKScriptMessage *message) {
    return message.frameInfo.mainFrame &&
        [message.frameInfo.securityOrigin.protocol isEqual:@"tauri"] &&
        [message.frameInfo.securityOrigin.host isEqual:@"localhost"] &&
        [message.body isKindOfClass:NSDictionary.class];
}

// An offline SVG job and the editor share the same local resource loader.
@interface Probe : NSObject <WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKURLSchemeHandler>
@property(nonatomic, copy) NSString *input;
@property(nonatomic, copy) NSData *result;
@property(nonatomic) BOOL done;
@property(nonatomic) BOOL pdf;
@end
@implementation Probe
- (void)webView:(WKWebView *)view startURLSchemeTask:(id<WKURLSchemeTask>)task {
    NSURL *url = task.request.URL;
    NSString *root = [NSBundle.mainBundle pathForResource:@"dist" ofType:nil];
    if (!root) root = [NSFileManager.defaultManager.currentDirectoryPath stringByAppendingPathComponent:@"dist"];
    root = root.stringByResolvingSymlinksInPath;
    NSString *path = [[root stringByAppendingPathComponent:url.path] stringByResolvingSymlinksInPath];
    NSData *bytes = nil;
    if ([url.host isEqual:@"localhost"] && [path hasPrefix:[root stringByAppendingString:@"/"]])
        bytes = [NSData dataWithContentsOfFile:path];
    if (!bytes) {
        NSLog(@"missing %@",url);
        [task didFailWithError:[NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorFileDoesNotExist userInfo:nil]];
        return;
    }
    NSString *mime = @{@"html":@"text/html", @"js":@"text/javascript", @"css":@"text/css", @"svg":@"image/svg+xml", @"png":@"image/png", @"xml":@"text/xml", @"json":@"application/json"}[path.pathExtension] ?: @"application/octet-stream";
    [task didReceiveResponse:[[NSHTTPURLResponse alloc] initWithURL:url statusCode:200 HTTPVersion:@"HTTP/1.1" headerFields:@{@"Content-Type":mime}]];
    [task didReceiveData:bytes];
    [task didFinish];
}
- (void)webView:(WKWebView *)view stopURLSchemeTask:(id<WKURLSchemeTask>)task {}
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if (!validSender(message)) {
        reply(nil, @"invalid sender");
        return;
    }
    NSDictionary *m = message.body;
    NSString *op = m[@"op"];
#ifdef BLOOD_EDITOR
    if ([op isEqual:@"capture_pdf"]) { [Sheet capture:m reply:reply];return; }
    if ([op isEqual:@"local_fonts"]) {reply(NSFontManager.sharedFontManager.availableFontFamilies,nil);return;}
#endif
    if ([op isEqual:@"cli_job"] && [m[@"jobId"] isEqual:@0]) {
        reply(@{@"name":@"probe.drawio", @"format":self.pdf ? @"pdf" : @"svg", @"outputName":@"probe.pdf", @"data":self.input}, nil);
    } else if ([op isEqual:@"cli_done"] && [m[@"jobId"] isEqual:@0]) {
        if ([m[@"data"] isKindOfClass:NSString.class])
            self.result = self.pdf ? [[NSData alloc] initWithBase64EncodedString:m[@"data"] options:0] : [m[@"data"] dataUsingEncoding:NSUTF8StringEncoding];
        else NSLog(@"cli_done: %@", m[@"error"]);
        self.done = YES;
        reply(NSNull.null, nil);
    } else {
        NSLog(@"message: %@", m);
        reply(nil, @"unsupported command");
    }
}
- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)nav withError:(NSError *)error {
    NSLog(@"%@", error);
    self.done = YES;
}
@end

static WKWebView *makeView(Probe *probe, NSString *mode) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    [config setURLSchemeHandler:probe forURLScheme:@"tauri"];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    [config.userContentController addScriptMessageHandlerWithReply:probe
        contentWorld:WKContentWorld.pageWorld name:@"host"];
    NSString *init = [mode stringByAppendingString:
        @"window.__TAURI__={core:{invoke:async(op,args,options)=>{"
         "if(op==='print_preview'){const blob=new Blob([args]);const pdf=await new Promise((resolve,reject)=>{"
         "const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=reject;reader.readAsDataURL(blob)});"
         "args={pdf,paper:JSON.parse(options.headers.paper)}}"
         "const v=await window.webkit.messageHandlers.host.postMessage({op,...args});"
         "return op==='capture_pdf'?Uint8Array.from(atob(v),c=>c.charCodeAt(0)):v}}};"];
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:init
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    WKWebView *view = [[WKWebView alloc] initWithFrame:NSMakeRect(0,0,1200,800) configuration:config];
    view.navigationDelegate = probe;
    NSURL *root = [NSURL URLWithString:@"tauri://localhost/"];
    NSURL *page = [NSURL URLWithString:@"index.html?offline=1&splash=0&local=1&noSaveBtn=0&plugins=0&gh=0&db=0&od=0&gapi=0&tr=0&openInSameWin=1&sync=none" relativeToURL:root];
    [view loadRequest:[NSURLRequest requestWithURL:page.absoluteURL]];
    return view;
}

static uint64_t render(const uint8_t *in, size_t n, uint8_t *out, size_t cap, BOOL pdf) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        [NSApp finishLaunching];
        Probe *probe = [Probe new];
        probe.input = [[NSData dataWithBytes:in length:n] base64EncodedStringWithOptions:0];
        probe.pdf = pdf;
        WKWebView *view = makeView(probe, pdf ? @"window.desktopCli=true;window.cliJobId=0;" : @"window.desktopCli=true;window.cliSvg=true;window.cliJobId=0;");
        NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:8];
        while (!probe.done && limit.timeIntervalSinceNow>0) {
            [NSRunLoop.mainRunLoop runMode:NSDefaultRunLoopMode beforeDate:limit];
        }
        [view stopLoading];
        if (!probe.done) NSLog(@"timeout");
        if (!probe.result.length || probe.result.length>cap) return 0;
        [probe.result getBytes:out length:probe.result.length];
        return probe.result.length;
    }
}

uint64_t render_svg(const uint8_t *in, size_t n, uint8_t *out, size_t cap) {
    return render(in,n,out,cap,NO);
}

uint64_t render_pdf(const uint8_t *in, size_t n, uint8_t *out, size_t cap) {
    return render(in,n,out,cap,YES);
}

// The editor is optional. The CLI control builds without Blood callbacks.
#ifdef BLOOD_EDITOR
extern int32_t save_diagram(const uint8_t *, size_t, const uint8_t *, size_t, const uint8_t *, size_t);

uint64_t pick_diagram(uint8_t *path, size_t capacity) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        [NSApp activateIgnoringOtherApps:YES];
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.message = @"Blood 实验版仅用于测试副本。保存会写回选中的 .drawio 文件。";
        panel.allowsMultipleSelection = NO;
        if ([panel runModal] != NSModalResponseOK) return 0;
        NSData *name = [panel.URL.path dataUsingEncoding:NSUTF8StringEncoding];
        if (!name.length || name.length > capacity) return 0;
        [name getBytes:path length:name.length];
        return name.length;
    }
}
@interface EditorHost : Probe <NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, copy) NSString *path;
@property(nonatomic, strong) NSNumber *stamp;
@property(nonatomic, copy) NSString *draft;
@property(nonatomic, copy) NSData *lastDraft;
@property(nonatomic) BOOL awaitingRecovery;
@property(nonatomic, strong) NSMutableDictionary<NSNumber *,NSURL *> *exports;
@property(nonatomic) NSUInteger sequence;
@property(nonatomic, strong) NSNumber *activeID;
@property(nonatomic, strong) NSNumber *saveID;
@property(nonatomic, strong) NSData *saveBaseline;
@end
@interface EditorHost (Menu)
- (void)updateMenus:(NSDictionary *)m;
@end
@implementation EditorHost
- (void)windowWillClose:(NSNotification *)notification { [NSApp stop:nil]; }
- (BOOL)windowShouldClose:(NSWindow *)window {
    [(WKWebView *)window.contentView evaluateJavaScript:@"void window.desktopClose?.()" completionHandler:nil];
    return NO;
}
- (BOOL)saveDraft:(NSData *)xml {
    if (self.awaitingRecovery) return xml==nil;
    NSData *existing=[NSData dataWithContentsOfFile:self.draft];
    if (!(existing == self.lastDraft || [existing isEqual:self.lastDraft])) return NO;
    if (xml) {
        if (![xml writeToFile:self.draft options:existing ? NSDataWritingAtomic : NSDataWritingWithoutOverwriting error:nil]) return NO;
    } else if (existing && ![NSFileManager.defaultManager removeItemAtPath:self.draft error:nil]) return NO;
    self.lastDraft=xml;
    return YES;
}
- (void)pick:(NSDictionary *)m reply:(Response)reply {
    if ([m[@"purpose"] isEqual:@"open"]) {
        NSOpenPanel *panel=[NSOpenPanel openPanel];
        [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result){
            if (result==NSModalResponseOK && [panel.URL.pathExtension isEqual:@"drawio"])
                [self launch:panel.URL.path];
            reply(NSNull.null,nil);
        }];
        return;
    }
    NSSavePanel *panel=[NSSavePanel savePanel];
    if ([m[@"name"] isKindOfClass:NSString.class]) panel.nameFieldStringValue=[m[@"name"] lastPathComponent];
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result){
        if (result!=NSModalResponseOK) {reply(NSNull.null,nil);return;}
        NSURL *url=panel.URL;
        BOOL save=[m[@"purpose"] isEqual:@"save"] && [url.pathExtension isEqual:@"drawio"];
        if ([url.path isEqual:self.path] || (!save && ![m[@"purpose"] isEqual:@"export"])) {
            reply(nil,@"Select a separate file or use Save for the current document.");return;
        }
        NSNumber *key=@(++self.sequence);
        if (save) {
            self.saveID=key;
            self.saveBaseline=[NSData dataWithContentsOfURL:url];
        }
        self.exports[key]=url;
        reply(@{@"id":key,@"name":url.lastPathComponent,@"path":url.path},nil);
    }];
}
- (void)launch:(NSString *)path {
    NSTask *task=[NSTask new];
    task.executableURL=NSBundle.mainBundle.executableURL;
    task.arguments=path ? @[path] : @[];
    [task launchAndReturnError:nil];
}
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if (!validSender(message)) {
        reply(nil, @"invalid sender");
        return;
    }
    NSDictionary *m = message.body;
    NSString *op = m[@"op"];
    if ([op isEqual:@"capture_pdf"]) { [Sheet capture:m reply:reply]; return; }
    if ([op isEqual:@"print_preview"]) { preview(self.window,m,reply); return; }
    if ([op isEqual:@"read_document"] && [m[@"id"] isEqual:self.saveID]) {
        reply(@{@"data":[self.saveBaseline base64EncodedStringWithOptions:0] ?: @"", @"modified":@0},nil);
        return;
    }
    if ([op isEqual:@"pick"]) { [self pick:m reply:reply]; return; }
    if ([op isEqual:@"new_window"]) {
        [self launch:nil];
        reply(NSNull.null,nil);
    } else if ([op isEqual:@"ready"]) {
        reply(@{@"entry":@{@"name":self.path.lastPathComponent, @"path":self.path, @"id":@1}},nil);
    } else if ([op isEqual:@"read_document"] && [m[@"id"] isEqual:self.activeID]) {
        reply(@{@"data":self.input,@"modified":self.stamp},nil);
    } else if ([op isEqual:@"write_document"]) {
        NSData *bytes = [m[@"text"] isKindOfClass:NSString.class] ? [m[@"text"] dataUsingEncoding:NSUTF8StringEncoding] : nil;
        if (!bytes && [m[@"data"] isKindOfClass:NSString.class])
            bytes = [[NSData alloc] initWithBase64EncodedString:m[@"data"] options:0];
        if (![m[@"id"] isEqual:self.activeID]) {
            NSURL *target=self.exports[m[@"id"]];
            BOOL save=[m[@"id"] isEqual:self.saveID];
            NSDataWritingOptions opts=NSDataWritingAtomic;
            if (save) {
                if (!self.saveBaseline) opts=NSDataWritingWithoutOverwriting;
                else if (![self.saveBaseline isEqual:[NSData dataWithContentsOfURL:target]]) {
                    reply(nil,@"Target changed");return;
                }
            }
            if (!target || !bytes.length || ![bytes writeToURL:target options:opts error:nil]) {
                reply(nil,@"Export failed");return;
            }
            if (save) {
                [self saveDraft:nil];
                self.path=target.path;
                self.activeID=self.saveID;
                self.input=[bytes base64EncodedStringWithOptions:0];
                self.saveID=nil;
                self.saveBaseline=nil;
                self.draft=[self.path.stringByDeletingLastPathComponent stringByAppendingPathComponent:
                    [NSString stringWithFormat:@".$%@.blood.dtmp",self.path.lastPathComponent]];
                self.lastDraft=nil;
            }
            [self.exports removeObjectForKey:m[@"id"]];
            reply(@((long long)(NSDate.date.timeIntervalSince1970*1000)),nil);return;
        }
        // Bind writes to the file chosen by the host. Ignore paths from the page.
        NSData *baseline = [[NSData alloc] initWithBase64EncodedString:self.input options:0];
        NSData *name = [self.path dataUsingEncoding:NSUTF8StringEncoding];
        if ([m[@"backup"] boolValue] && [baseline isEqual:[NSData dataWithContentsOfFile:self.path]]) {
            NSString *name=[NSString stringWithFormat:@".$%@.bkp",self.path.lastPathComponent];
            NSString *backup=[self.path.stringByDeletingLastPathComponent stringByAppendingPathComponent:name];
            if (![baseline writeToFile:backup options:NSDataWritingAtomic error:nil]) {
                reply(nil,@"Could not write backup"); return;
            }
        }
        if (!bytes.length || !baseline || !save_diagram(bytes.bytes,bytes.length,baseline.bytes,baseline.length,name.bytes,name.length)) {
            reply(nil, @"Could not save. Check if the file changed on disk.");
            return;
        }
        self.input = [bytes base64EncodedStringWithOptions:0];
        self.stamp = @((long long)(NSDate.date.timeIntervalSince1970*1000));
        NSLog(@"Saved %lu bytes",(unsigned long)bytes.length);
        reply(self.stamp,nil);
    } else if ([op isEqual:@"writable"]) {
        reply(@YES,nil);
    } else if ([op isEqual:@"file_drafts"]) {
        NSString *xml=self.lastDraft ? [[NSString alloc] initWithData:self.lastDraft encoding:NSUTF8StringEncoding] : nil;
        reply(xml.length ? @[@{@"data":xml}] : @[],nil);
    } else if ([op isEqual:@"choose_draft"]) {
        if ([m[@"index"] isEqual:@0]) self.awaitingRecovery=NO;
        if ([m[@"index"] isEqual:@0] && ![m[@"restore"] boolValue] && ![self saveDraft:nil]) {
            reply(nil,@"Draft changed"); return;
        }
        reply(NSNull.null,nil);
    } else if ([op isEqual:@"snapshot"]) {
        NSDictionary *snap=m[@"data"];
        BOOL clear=[snap isEqual:NSNull.null] || !snap;
        NSData *xml=clear ? nil : [snap[@"xml"] dataUsingEncoding:NSUTF8StringEncoding];
        if ([m[@"preserve"] boolValue]) { reply(NSNull.null,nil); return; }
        if ((!clear && !xml.length) || ![self saveDraft:xml]) { reply(nil,@"Draft write failed");return; }
        reply(NSNull.null,nil);
    } else if ([op isEqual:@"close_choice"]) {
        NSAlert *alert=[NSAlert new];
        alert.messageText=self.path.lastPathComponent;
        for (NSString *label in @[@"Save",@"Cancel",@"Discard"]) [alert addButtonWithTitle:label];
        [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse choice){
            reply(choice==1000 ? @"save" : choice==1002 ? @"discard" : @"cancel",nil);
        }];
    } else if ([op isEqual:@"close_editor"] || [op isEqual:@"quit_editors"]) {
        reply(NSNull.null,nil);
        if ([op isEqual:@"close_editor"]) { [self saveDraft:nil]; [self.window close]; }
        else [self.window performClose:nil];
    } else if ([op isEqual:@"update_menu"]) {
        [self updateMenus:m];
        reply(NSNull.null,nil);
    } else if ([op isEqual:@"editor_fullscreen"]) {
        if ([m[@"toggle"] boolValue]) [self.window toggleFullScreen:nil];
        reply(@((self.window.styleMask & NSWindowStyleMaskFullScreen)!=0),nil);
    } else if ([op isEqual:@"interface_zoom"]) {
        CGFloat z=[m[@"scale"] doubleValue];
        if (z>=0.25 && z<=5) [(WKWebView *)self.window.contentView setPageZoom:z];
        reply(NSNull.null,nil);
    } else if ([op isEqual:@"local_fonts"]) {
        reply(NSFontManager.sharedFontManager.availableFontFamilies,nil);
    } else if ([@[@"restore_libraries",@"recent_files"] containsObject:op]) {
        reply(@[],nil);
    } else if ([op isEqual:@"refresh_document"]) {
        NSData *input=[NSData dataWithContentsOfFile:self.path];
        if (!input) {reply(nil,@"Could not read file");return;}
        self.input=[input base64EncodedStringWithOptions:0];
        self.activeID=@(++self.sequence);
        self.stamp=@((long long)(NSDate.date.timeIntervalSince1970*1000));
        reply(@{@"name":self.path.lastPathComponent,@"path":self.path,@"id":self.activeID},nil);
    } else if ([op isEqual:@"changed"]) {
        reply(@(![[[NSData dataWithContentsOfFile:self.path] base64EncodedStringWithOptions:0] isEqual:self.input]),nil);
    } else if ([@[@"set_title",@"report",@"release_document"] containsObject:op]) {
        if ([op isEqual:@"release_document"]) [self.exports removeObjectForKey:m[@"id"]];
        if ([op isEqual:@"report"]) NSLog(@"%@",m[@"message"]);
        if ([op isEqual:@"set_title"]) self.window.title = m[@"title"];
        reply(NSNull.null,nil);
    } else {
        NSLog(@"Unsupported: %@",op);
        reply(nil, @"Unavailable in this prototype");
    }
}
@end

#include "menu.inc"

int32_t open_editor(const uint8_t *input, size_t n, const uint8_t *path, size_t length) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        EditorHost *host = [EditorHost new];
        host.path = [[NSString alloc] initWithBytes:path length:length encoding:NSUTF8StringEncoding];
        host.input = [[NSData dataWithBytes:input length:n] base64EncodedStringWithOptions:0];
        host.activeID=@1;
        host.stamp = @1;
        host.sequence=1;
        host.exports=[NSMutableDictionary new];
        NSString *draft=[NSString stringWithFormat:@".$%@.blood.dtmp",host.path.lastPathComponent];
        host.draft=[host.path.stringByDeletingLastPathComponent stringByAppendingPathComponent:draft];
        host.lastDraft=[NSData dataWithContentsOfFile:host.draft];
        host.awaitingRecovery=host.lastDraft.length>0;
        WKWebView *view = makeView(host, @"");
        NSWindow *win = [[NSWindow alloc] initWithContentRect:view.frame styleMask:
            NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskResizable|NSWindowStyleMaskMiniaturizable
            backing:NSBackingStoreBuffered defer:NO];
        win.releasedWhenClosed = NO;
        win.contentView = view;
        host.window = win;
        win.delegate = host;
        __block NSInteger precise=-1;
        id monitor=[NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel handler:^NSEvent *(NSEvent *event) {
            if (event.window==win && (precise!=event.hasPreciseScrollingDeltas || event.phase==NSEventPhaseBegan)) {
                precise=event.hasPreciseScrollingDeltas;
                [view evaluateJavaScript:precise ? @"window.desktopPrecise=true" : @"window.desktopPrecise=false" completionHandler:nil];
            }
            return event;
        }];
        [win center];
        [win makeKeyAndOrderFront:nil];
        [win makeFirstResponder:view];
        [NSApp activateIgnoringOtherApps:YES];
        [NSApp run];
        [NSEvent removeMonitor:monitor];
        return 0;
    }
}
#endif
