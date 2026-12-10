import XCTest

/// A PIN with repeated digits, typed at an ordinary pace, must register every digit.
/// Needs an activated register (local, disposable data). Nothing is submitted.
final class LooharPinKeypadTests: XCTestCase {
    private func digitsShown(_ app: XCUIApplication) -> String {
        let counter = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label ENDSWITH %@", "digits entered")).firstMatch
        return counter.waitForExistence(timeout: 5) ? counter.label : "(no counter)"
    }

    private func typePin(_ app: XCUIApplication, _ pin: String, pause: UInt32) -> [String] {
        var seen: [String] = []
        for digit in pin {
            app.webViews.buttons[String(digit)].tap()
            if pause > 0 { usleep(pause) }
            seen.append("\(digit):\(digitsShown(app).prefix(1))")
        }
        return seen
    }

    func testRepeatedDigitsAllRegister() throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipIf((env["LOOHAR_PIN_FIRST"] ?? "").isEmpty || (env["LOOHAR_PIN_FIRST"] ?? "").hasPrefix("${"), "no register under test")
        let app = XCUIApplication(bundleIdentifier: "com.loohar.pos")
        app.launch()
        let who = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Morgan")).firstMatch
        XCTAssertTrue(who.waitForExistence(timeout: 60), "the employee list is showing")
        who.tap()
        XCTAssertTrue(app.webViews.buttons["1"].waitForExistence(timeout: 10))
        sleep(2)

        for sample in ["123456", "111111", "551177", "551177"] {
            for digit in sample { app.webViews.buttons[String(digit)].tap() }
            sleep(1)
            print("PIN-KEYPAD sample=\(sample) shown=\(digitsShown(app))")
            app.webViews.buttons["Clear"].tap()
            sleep(1)
        }

        // As fast as the test runner can tap.
        var quick: [String] = []
        for digit in "551177" { app.webViews.buttons[String(digit)].tap() }
        sleep(1)
        quick.append(digitsShown(app))
        app.webViews.buttons["Clear"].tap()
        sleep(1)

        // With a pause long enough that two taps can never be one gesture.
        let slow = typePin(app, "551177", pause: 800_000)
        print("PIN-KEYPAD quick=\(quick) slow=\(slow)")
        XCTAssertEqual(quick.first, "6 digits entered", "quick taps lost a digit (slow entry: \(slow))")
    }
}
