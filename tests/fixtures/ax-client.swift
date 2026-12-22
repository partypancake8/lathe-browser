// Another app, as far as macOS is concerned: talks to the hidden swyr a test started through the accessibility API.
//   ax-client <pid> ask             sets AXManualAccessibility, as launchers, dictation and password tools do
//   ax-client <pid> read <title>    prints the text of the web page in the window with that title
// "read" goes to windows by their number, because a hidden app lists no windows. Prints the result code first (0 is
// fine; -25211: this terminal may not use accessibility).
import ApplicationServices
import Foundation

let args = CommandLine.arguments
guard args.count >= 3, let pid = pid_t(args[1]) else { exit(2) }
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 5)

func attribute(_ e: AXUIElement, _ name: String) -> (code: AXError, value: CFTypeRef?) {
  var v: CFTypeRef?
  let code = AXUIElementCopyAttributeValue(e, name as CFString, &v)
  return (code, v)
}

if args[2] == "ask" {
  print(AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue).rawValue)
  exit(0)
}

print(attribute(app, "AXRole").code.rawValue)
typealias Make = @convention(c) (CFData) -> Unmanaged<AXUIElement>?
guard args.count == 4, let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementCreateWithRemoteToken") else { exit(2) }
let make = unsafeBitCast(symbol, to: Make.self)

func texts(_ e: AXUIElement, _ depth: Int, inPage: Bool) {
  let role = attribute(e, "AXRole").value as? String ?? ""
  if inPage, role == "AXStaticText", let text = attribute(e, "AXValue").value as? String { print(text) }
  guard depth < 40 else { return }
  for child in (attribute(e, "AXChildren").value as? [AXUIElement]) ?? [] { texts(child, depth + 1, inPage: inPage || role == "AXWebArea") }
}

for id in 0..<4000 {
  var token = withUnsafeBytes(of: pid) { Data($0) }
  token.append(Data(count: 4))
  token.append(withUnsafeBytes(of: Int32(0x636f_636f)) { Data($0) })
  token.append(withUnsafeBytes(of: UInt64(id)) { Data($0) })
  guard let e = make(token as CFData)?.takeRetainedValue() else { continue }
  if attribute(e, "AXRole").value as? String == "AXWindow", attribute(e, "AXTitle").value as? String == args[3] { texts(e, 0, inPage: false) }
}
