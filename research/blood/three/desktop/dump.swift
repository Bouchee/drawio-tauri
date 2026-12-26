import Cocoa
let pid=pid_t(CommandLine.arguments[1])!
let app=AXUIElementCreateApplication(pid)
func attr(_ e:AXUIElement,_ key:String)->AnyObject? {
    var x:CFTypeRef?; AXUIElementCopyAttributeValue(e,key as CFString,&x);return x
}
func traverse(_ e:AXUIElement,_ depth:Int) {
    if depth>4 {return}
    let role=attr(e,"AXRole") as? String ?? ""
    let name=attr(e,"AXTitle") as? String ?? ""
    let key=(attr(e,"AXMenuItemCmdChar") as? String ?? "").lowercased()
    if depth<4 || ["a","s","d"].contains(key) || name.contains("复制") || name.contains("全选") {
        print(depth,role,name,key,attr(e,"AXEnabled") ?? "na" as NSString)
        if CommandLine.arguments.count==3 && key==CommandLine.arguments[2] && depth==3 {
            print("press",name, AXUIElementPerformAction(e, "AXPress" as CFString).rawValue)
            exit(0)
        }
    }
    for c in (attr(e,"AXChildren") as? [AXUIElement] ?? []) {traverse(c,depth+1)}
}
if let b=attr(app,"AXMenuBar") {traverse(b as! AXUIElement,0)}
