import Cocoa
let pid=pid_t(CommandLine.arguments[1])!
guard let app=NSRunningApplication(processIdentifier:pid) else {exit(1)}
let cmd=CommandLine.arguments[2]
func send(_ k:CGKeyCode, _ flags:CGEventFlags=[]) {
    for down in [true,false]{
        let e=CGEvent(keyboardEventSource:nil,virtualKey:k,keyDown:down)!
        e.flags=flags
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier==pid else {exit(4)}; e.post(tap:.cghidEventTap)
        usleep(45000)
    }
    usleep(260000)
}
func windows() -> [[String:Any]] {
    let ws=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] ?? []
    return ws.filter { w in
        guard w["kCGWindowOwnerPID"] as? Int32 == pid, let b=w["kCGWindowBounds"] as? [String:Double] else {return false}
        return (b["Width"] ?? 0)>260 && (b["Height"] ?? 0)>130
    }
}
if cmd=="windows" {
    print(String(data:try! JSONSerialization.data(withJSONObject:windows()),encoding:.utf8)!)
    exit(0)
}
guard let w=windows().last, let b=w["kCGWindowBounds"] as? [String:Double] else {exit(2)}
app.activate(options:[])
usleep(200000)
let initial=CGEvent(source:nil)!.location
defer {if ["up","track","down","click"].contains(cmd) {CGWarpMouseCursorPosition(initial)}}
func move(_ pt:CGPoint) {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier==pid else {exit(4)}
    let event=CGEvent(mouseEventSource:nil,mouseType:.mouseMoved,mouseCursorPosition:pt,mouseButton:.left)!
    event.post(tap:.cghidEventTap);usleep(150000)
}
for key in CommandLine.arguments.dropFirst(2) {
    switch key {
    case "up","down","track","point","ctrl":
        let pt=CGPoint(x:b["X"]!+b["Width"]!*0.50,y:b["Y"]!+b["Height"]!*0.55)
        let e=CGEvent(scrollWheelEvent2Source:nil,units:key=="track" ? .pixel : .line,wheelCount:1,wheel1:key=="up" || key=="point" || key=="ctrl" ? 1 : key=="track" ? -72 : -1,wheel2:0,wheel3:0)!
        move(pt)
        e.location=pt
        e.flags=[]
        e.setIntegerValueField(.scrollWheelEventIsContinuous,value:key=="track" ? 1 : 0)
        if key=="point" { e.setIntegerValueField(.scrollWheelEventPointDeltaAxis1,value:15) }
        if key=="ctrl" {e.flags = .maskControl}
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier==pid else {exit(4)}
        e.post(tap:.cghidEventTap)
        usleep(750000)
    case "click":
        let pt=CGPoint(x:b["X"]!+Double(CommandLine.arguments[3])!,y:b["Y"]!+Double(CommandLine.arguments[4])!)
        move(pt)
        for type in [CGEventType.leftMouseDown,.leftMouseUp] {
            let e=CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:pt,mouseButton:.left)!
            e.setIntegerValueField(.mouseEventClickState,value:1)
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier==pid else {exit(4)};e.post(tap:.cghidEventTap);usleep(90000)
        }
        CGWarpMouseCursorPosition(initial);exit(0)
    case "esc": send(53)
    case "redo":send(6,[.maskCommand,.maskShift])
    case "right":send(124)
    default:
        let keys:[String:CGKeyCode]=["m":46,"a":0,"s":1,"d":2,"z":6,"p":35,"w":13,"0":29]
        send(keys[key]!, .maskCommand)
    }
}
