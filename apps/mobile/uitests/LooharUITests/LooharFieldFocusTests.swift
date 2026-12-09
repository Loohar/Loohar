import XCTest

/// Focusing a text field must not zoom the page and push content off the screen.
final class LooharFieldFocusTests: XCTestCase {
    func testFocusingAFieldKeepsTheScreenInBounds() throws {
        let env = ProcessInfo.processInfo.environment
        let bundle = env["LOOHAR_APP_BUNDLE_ID"] ?? ""
        try XCTSkipIf(bundle.isEmpty || bundle.hasPrefix("${"), "no app chosen")
        let app = XCUIApplication(bundleIdentifier: bundle)
        app.launch()
        let field = app.webViews.textFields.firstMatch
        try XCTSkipIf(!field.waitForExistence(timeout: 60), "the first screen has no text field")
        let before = field.frame
        field.tap()
        sleep(3)
        if let folder = env["LOOHAR_SHOT_DIR"], !folder.hasPrefix("${") {
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(folder)/\(bundle)-field-focused.png"))
        }
        let after = field.frame
        XCTAssertGreaterThanOrEqual(after.minX, 0, "field is cut off on the left")
        XCTAssertLessThanOrEqual(after.maxX, app.frame.width, "field is cut off on the right")
        XCTAssertEqual(after.width, before.width, accuracy: 1, "the page zoomed")
    }
}
