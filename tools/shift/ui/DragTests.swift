// Temporary: a real finger on real Safari. Each case: open the page, drag it right and left and hold, scroll a table, turn the phone.
import XCTest
import Darwin
final class DragTests: XCTestCase {
  let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
  // A plain socket: the test's own app may not open http addresses.
  @discardableResult func call(_ path: String) -> String {
    let fd = socket(AF_INET, SOCK_STREAM, 0); defer { close(fd) }
    var a = sockaddr_in(); a.sin_family = sa_family_t(AF_INET); a.sin_port = UInt16(8123).bigEndian; a.sin_addr.s_addr = inet_addr("127.0.0.1")
    let ok = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    if ok != 0 { return "" }
    let q = Array("GET \(path) HTTP/1.0\r\nHost: x\r\n\r\n".utf8); _ = q.withUnsafeBytes { send(fd, $0.baseAddress!, q.count, 0) }
    var out = [UInt8](), b = [UInt8](repeating: 0, count: 4096)
    while true { let n = recv(fd, &b, b.count, 0); if n <= 0 { break }; out += b[0..<n] }
    let t = String(decoding: out, as: UTF8.self); return t.range(of: "\r\n\r\n").map { String(t[$0.upperBound...]) } ?? ""
  }
  func at(_ x: Double, _ y: Double) -> XCUICoordinate { safari.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }
  func drag(_ name: String, _ x0: Double, _ x1: Double, _ y: Double, _ y1: Double? = nil) {
    call("/mark?m=drag%20" + name)
    at(x0, y).press(forDuration: 0.05, thenDragTo: at(x1, y1 ?? y), withVelocity: XCUIGestureVelocity(rawValue: 260), thenHoldForDuration: 1.6)
    call("/mark?m=end%20" + name); sleep(1)
  }
  func testAll() {
    continueAfterFailure = true
    let cases = call("/cases").split(separator: "\n").map(String.init)
    for c in cases {
      call("/mark?m=CASE%20" + c); XCUIDevice.shared.orientation = .portrait
      XCUIDevice.shared.system.open(URL(string: "http://127.0.0.1:8123/?" + c)!)
      call("/ready"); sleep(1)
      if c == cases[0] { let b = safari.buttons["Close"].firstMatch; if b.exists { b.tap(); sleep(1) } }
      drag("right", 0.25, 0.85, 0.40); drag("left", 0.85, 0.25, 0.40); drag("low-right", 0.25, 0.85, 0.72)
      drag("up", 0.5, 0.52, 0.70, 0.35)
      if c.contains("turn") {
        call("/mark?m=sideways"); XCUIDevice.shared.orientation = .landscapeLeft; sleep(3)
        call("/mark?m=upright"); XCUIDevice.shared.orientation = .portrait; sleep(3)
        drag("right-after-turn", 0.25, 0.85, 0.40)
      }
    }
    call("/mark?m=DONE")
  }
}
