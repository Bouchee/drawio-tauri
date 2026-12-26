// bridge/menu.js has already called upstream readMenus and getMenuLabels.
// Only normalized Command shortcuts become key equivalents.
static void menuKey(NSMenuItem *item, NSString *key, NSMutableSet *used) {
    if (![key isKindOfClass:NSString.class] || ![key hasPrefix:@"Command+"] || [used containsObject:key]) return;
    NSString *rest = [key substringFromIndex:8];
    NSEventModifierFlags flags = NSEventModifierFlagCommand;
    for (NSString *prefix in @[@"Control+", @"Alt+", @"Shift+"]) {
        if (![rest hasPrefix:prefix]) continue;
        flags |= [prefix isEqual:@"Control+"] ? NSEventModifierFlagControl :
                 [prefix isEqual:@"Alt+"] ? NSEventModifierFlagOption : NSEventModifierFlagShift;
        rest = [rest substringFromIndex:prefix.length];
    }
    if (rest.length != 1 || ![@"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,=-" containsString:rest]) return;
    [used addObject:key];
    item.keyEquivalent = rest.lowercaseString;
    item.keyEquivalentModifierMask = flags;
}

static NSMenu *childMenu(NSMenu *parent, NSString *title) {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:title];
    menu.autoenablesItems = NO;
    [parent addItemWithTitle:title action:nil keyEquivalent:@""].submenu = menu;
    return menu;
}

@implementation EditorHost (Menu)
- (void)runEditorMenu:(NSMenuItem *)item {
    if (!item.enabled || NSApp.keyWindow != self.window) return;
    WKWebView *view = (WKWebView *)self.window.contentView;
    // IDs can contain translated labels, quotes and paths. Pass them as data.
    [view callAsyncJavaScript:@"return window.desktopMenu?.(command)"
                    arguments:@{@"command":item.representedObject} inFrame:nil
               inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (NSMenuItem *)editorItem:(NSString *)title command:(NSString *)command inMenu:(NSMenu *)menu {
    NSMenuItem *item = [menu addItemWithTitle:title action:@selector(runEditorMenu:) keyEquivalent:@""];
    item.target = self;
    item.representedObject = command;
    return item;
}

- (void)populateMenu:(NSMenu *)menu group:(NSDictionary *)group payload:(NSDictionary *)m used:(NSMutableSet *)used {
    NSString *parent = group[@"id"];
    NSDictionary *labels = m[@"labels"];
    BOOL blocked = [m[@"blocked"] isEqual:@YES];
    BOOL close = NO;
    NSString *fullScreen = labels[@"fullScreen"];
    for (NSDictionary *row in group[@"items"]) {
        if (![row isKindOfClass:NSDictionary.class]) continue;
        if ([row[@"separator"] isEqual:@YES]) {
            [menu addItem:NSMenuItem.separatorItem];
            continue;
        }
        NSString *path = row[@"id"], *key = row[@"key"], *title = row[@"label"];
        if (![path isKindOfClass:NSString.class] || ![path hasPrefix:[parent stringByAppendingString:@"/"]] ||
            ![title isKindOfClass:NSString.class] || !title.length) continue;
        BOOL enabled = !blocked && ![row[@"enabled"] isEqual:@NO];
        if ([row[@"items"] isKindOfClass:NSArray.class]) {
            NSMenu *sub = childMenu(menu,title);
            menu.itemArray.lastObject.enabled = enabled;
            [self populateMenu:sub group:row payload:m used:used];
            continue;
        }
        if ([title hasSuffix:@"..."] && ![group[@"key"] isEqual:@"openRecent"])
            title = [[title substringToIndex:title.length-3] stringByAppendingString:@"…"];
        if ([parent isEqual:@"file"] && [key isEqual:@"close"]) {
            [menu addItemWithTitle:title action:@selector(performClose:) keyEquivalent:@"w"];
            close = YES;
            continue;
        }
        if ([parent isEqual:@"view"] && [key isEqual:@"fullscreen"]) {
            fullScreen = title;
            continue;
        }
        NSString *shortcut = row[@"accelerator"];
        if ([parent isEqual:@"edit"] && key) {
            NSDictionary *keys = @{@"cut":@"x",@"copy":@"c",@"paste":@"v"};
            if (keys[key]) {
                SEL native = [key isEqual:@"cut"] ? @selector(cut:) :
                             [key isEqual:@"copy"] ? @selector(copy:) : @selector(paste:);
                [menu addItemWithTitle:title action:native keyEquivalent:keys[key]];
                if ([key isEqual:@"paste"]) {
                    NSMenuItem *match = [menu addItemWithTitle:labels[@"pasteAndMatchStyle"]
                                                        action:@selector(pasteAsPlainText:) keyEquivalent:@"v"];
                    match.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption | NSEventModifierFlagShift;
                }
                continue;
            }
            NSString *edit = @{@"undo":@"Command+Z",@"redo":@"Command+Shift+Z",@"selectAll":@"Command+A"}[key];
            if (edit) {
                shortcut = edit;
                enabled = YES;
            }
        }
        if ([key isEqual:@"zoomIn"]) shortcut = @"Command+=";
        if ([key isEqual:@"zoomOut"]) shortcut = @"Command+-";
        NSMenuItem *item = [self editorItem:title command:path inMenu:menu];
        item.enabled = enabled;
        if ([row[@"checked"] isEqual:@YES]) item.state = NSControlStateValueOn;
        menuKey(item,shortcut,used);
    }
    if ([parent isEqual:@"file"] && !close) {
        [menu addItem:NSMenuItem.separatorItem];
        [menu addItemWithTitle:labels[@"close"] action:@selector(performClose:) keyEquivalent:@"w"];
    }
    if ([parent isEqual:@"view"]) {
        if (!menu.itemArray.lastObject.isSeparatorItem) [menu addItem:NSMenuItem.separatorItem];
        NSMenu *zoom = childMenu(menu,labels[@"interfaceSize"]);
        [self editorItem:labels[@"actualSize"] command:@"desktopResetZoom" inMenu:zoom];
        [self editorItem:labels[@"zoomIn"] command:@"desktopZoomIn" inMenu:zoom];
        [self editorItem:labels[@"zoomOut"] command:@"desktopZoomOut" inMenu:zoom];
        [menu addItemWithTitle:fullScreen action:@selector(toggleFullScreen:) keyEquivalent:@"f"]
            .keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
    }
}

- (void)updateMenus:(NSDictionary *)m {
    NSDictionary *labels = m[@"labels"];
    if (![labels isKindOfClass:NSDictionary.class] || ![m[@"menus"] isKindOfClass:NSArray.class]) return;
    for (NSString *key in @[@"about",@"settings",@"hide",@"hideOthers",@"showAll",@"quit",@"close",
                            @"window",@"minimize",@"zoom",@"front",@"pasteAndMatchStyle",@"interfaceSize",
                            @"actualSize",@"zoomIn",@"zoomOut",@"fullScreen",@"services"]) {
        if (![labels[key] isKindOfClass:NSString.class]) return;
    }
    NSMenu *bar = [NSMenu new];
    NSMenu *app = childMenu(bar, NSProcessInfo.processInfo.processName);
    [app addItemWithTitle:labels[@"about"] action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    NSMenuItem *settings = [self editorItem:labels[@"settings"] command:@"settings" inMenu:app];
    settings.enabled = ![m[@"blocked"] isEqual:@YES];
    settings.keyEquivalent = @",";
    [app addItem:NSMenuItem.separatorItem];
    NSApp.servicesMenu = childMenu(app, labels[@"services"]);
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:labels[@"hide"] action:@selector(hide:) keyEquivalent:@"h"];
    [app addItemWithTitle:labels[@"hideOthers"] action:@selector(hideOtherApplications:) keyEquivalent:@"h"]
        .keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    [app addItemWithTitle:labels[@"showAll"] action:@selector(unhideAllApplications:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    // The single editor's close delegate owns the pending-save decision.
    [app addItemWithTitle:labels[@"quit"] action:@selector(performClose:) keyEquivalent:@"q"];
    NSMutableSet *used = [NSMutableSet setWithArray:@[@"Command+M",@"Command+Alt+Shift+V"]];
    NSMenu *help = nil;
    for (NSDictionary *group in m[@"menus"]) {
        if (![group isKindOfClass:NSDictionary.class] || ![group[@"items"] isKindOfClass:NSArray.class] ||
            ![group[@"label"] isKindOfClass:NSString.class] || ![group[@"id"] isKindOfClass:NSString.class] ||
            ![group[@"id"] isEqual:group[@"key"]] || [group[@"id"] containsString:@"/"]) continue;
        NSMenu *menu = childMenu(bar, group[@"label"]);
        [self populateMenu:menu group:group payload:m used:used];
        if ([group[@"key"] isEqual:@"help"]) help = menu;
    }
    NSMenu *window = childMenu(bar,labels[@"window"]);
    [window addItemWithTitle:labels[@"minimize"] action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [window addItemWithTitle:labels[@"zoom"] action:@selector(performZoom:) keyEquivalent:@""];
    [window addItem:NSMenuItem.separatorItem];
    [window addItemWithTitle:labels[@"front"] action:@selector(arrangeInFront:) keyEquivalent:@""];
    if (help) {
        NSMenuItem *item = [bar itemAtIndex:[bar indexOfItemWithSubmenu:help]];
        [bar removeItem:item];
        [bar addItem:item];
    }
    NSApp.mainMenu = bar;
    NSApp.windowsMenu = window;
    NSApp.helpMenu = help;
}
@end
