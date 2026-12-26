import Cocoa
let pid=Int32(CommandLine.arguments[1])!
let action=CommandLine.arguments[2]
func window()->[String:Any]? {
    let all=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
    return all.first { w in
        guard w["kCGWindowOwnerPID"] as? Int32 == pid, let bounds=w["kCGWindowBounds"] as? [String:Double] else {return false}
        return (bounds["Width"] ?? 0) > 490 && (bounds["Height"] ?? 0) > 280
    }
}
if action=="wait" {
    for _ in 0..<300 {if let w=window(){print(w["kCGWindowNumber"]!);exit(0)}; usleep(30000)}
    exit(1)
}
guard let w=window() else {exit(2)}
if action=="title" {print(w["kCGWindowName"] ?? "");exit(0)}
func press(_ key: CGKeyCode, _ flags: CGEventFlags) {
    for down in [true,false]{
        let e=CGEvent(keyboardEventSource:nil,virtualKey:key,keyDown:down)!
        e.flags=flags
        e.postToPid(pid)
        usleep(35000)
    }
    usleep(220000)
}
if action=="edit" {
    guard let app=NSRunningApplication(processIdentifier:pid) else {exit(1)}
    app.activate(options:[])
    usleep(250000)
    press(0,.maskCommand)
    press(2,.maskCommand)
    press(1,.maskCommand)
}
