// Temporary: a real finger on real Safari. Each case: open the page, drag it right and left and hold, scroll a table, turn the phone.
import XCTest
final class DragTests: XCTestCase {
  let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
  func call(_ path: String) -> String {
    var out = ""; let done = expectation(description: path)
    var q = URLRequest(url: URL(string: "http://127.0.0.1:8123" + path)!); q.timeoutInterval = 100
    URLSession.shared.dataTask(with: q) { d, _, _ in out = String(data: d ?? Data(), encoding: .utf8) ?? ""; done.fulfill() }.resume()
    wait(for: [done], timeout: 110); return out
  }
  func at(_ x: Double, _ y: Double) -> XCUICoordinate { safari.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }
  func drag(_ name: String, _ x0: Double, _ x1: Double, _ y: Double, _ y1: Double? = nil) {
    _ = call("/mark?m=drag%20" + name)
    at(x0, y).press(forDuration: 0.05, thenDragTo: at(x1, y1 ?? y), withVelocity: 260, thenHoldForDuration: 1.6)
    _ = call("/mark?m=end%20" + name); sleep(1)
  }
  func testAll() {
    continueAfterFailure = true
    let cases = call("/cases").split(separator: "\n").map(String.init)
    for c in cases {
      _ = call("/mark?m=CASE%20" + c); XCUIDevice.shared.orientation = .portrait
      XCUIDevice.shared.system.open(URL(string: "http://127.0.0.1:8123/?" + c)!)
      _ = call("/ready"); sleep(1)
      drag("right", 0.25, 0.85, 0.40); drag("left", 0.85, 0.25, 0.40); drag("low-right", 0.25, 0.85, 0.72)
      drag("up", 0.5, 0.52, 0.70, 0.35)
      if c.contains("turn") {
        _ = call("/mark?m=sideways"); XCUIDevice.shared.orientation = .landscapeLeft; sleep(3)
        _ = call("/mark?m=upright"); XCUIDevice.shared.orientation = .portrait; sleep(3)
        drag("right-after-turn", 0.25, 0.85, 0.40)
      }
    }
    _ = call("/mark?m=DONE")
  }
}
