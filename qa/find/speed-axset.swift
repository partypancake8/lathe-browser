// Asks one process for its accessibility tree the way launchers, dictation and password tools ask every app they see:
//   speed-axset <pid> <attribute>     (AXManualAccessibility, or AXEnhancedUserInterface)
// Used by qa/find/speed.mjs ("axtool") on the hidden browsers it started itself, never on another process. Prints the
// result code: 0 set, -25205 the app has no such attribute, -25211 this terminal may not use accessibility.
import ApplicationServices

let args = CommandLine.arguments
guard args.count == 3, let pid = pid_t(args[1]) else { exit(2) }
let result = AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), args[2] as CFString, kCFBooleanTrue)
print(result.rawValue)
