import XCTest

/// Activation, employee PIN, switching and restart on the installed POS app.
///
/// Takes only throwaway values for a local, disposable database: a single-use activation code and the
/// PINs of two demo employees. Never point it at a hosted environment or give it a real account.
final class LooharRegisterTests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment

    private func value(_ name: String) throws -> String {
        let found = env[name] ?? ""
        try XCTSkipIf(found.isEmpty || found.hasPrefix("${"), "\(name) is not set")
        return found
    }

    private func save(_ app: XCUIApplication, _ name: String) {
        guard let folder = env["LOOHAR_SHOT_DIR"], !folder.hasPrefix("${") else { return }
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(folder)/\(name).png"))
    }

    private func button(_ app: XCUIApplication, containing text: String) -> XCUIElement {
        app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    private func signIn(_ app: XCUIApplication, _ person: String, _ pin: String) {
        let who = button(app, containing: person)
        XCTAssertTrue(who.waitForExistence(timeout: 30), "employee \(person) is listed")
        who.tap()
        XCTAssertTrue(app.webViews.buttons["1"].waitForExistence(timeout: 10))
        for digit in pin { app.webViews.buttons[String(digit)].tap() }
        app.webViews.buttons["Sign in"].tap()
        XCTAssertTrue(app.webViews.buttons["Switch or lock"].waitForExistence(timeout: 60), "\(person) reaches the register")
    }

    /// Taps the first web button whose label matches, waiting for it to be usable.
    private func tap(_ app: XCUIApplication, _ pattern: String, _ step: String) {
        let found = app.webViews.buttons.matching(NSPredicate(format: "label MATCHES[c] %@", pattern)).firstMatch
        XCTAssertTrue(found.waitForExistence(timeout: 30), "\(step): button exists")
        let ready = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: found)
        wait(for: [ready], timeout: 30)
        found.tap()
        sleep(2)
    }

    private func cashSale(_ app: XCUIApplication) {
        tap(app, "Shift.*", "open shift screen")
        tap(app, "Open shift", "open shift")
        sleep(3)
        save(app, "06-shift-open")
        tap(app, ".*(Back|Home).*", "back to home")
        tap(app, "New order.*", "new order")
        let walkIn = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label MATCHES[c] %@", "Walk-in")).firstMatch
        if walkIn.waitForExistence(timeout: 10) { walkIn.tap() }
        save(app, "06b-order-setup")
        tap(app, "Start order.*", "start order")
        tap(app, ".*Chicken Momo.*", "add item")
        save(app, "07-item-added")
        tap(app, "View current order.*", "view order")
        save(app, "08-order")
        tap(app, ".*(Charge|Pay|Checkout|Take payment).*", "go to payment")
        tap(app, "Cash.*", "choose cash")
        tap(app, ".*Exact.*", "exact amount")
        save(app, "09-cash-tender")
        tap(app, ".*(Complete cash|Take cash|Record cash|Confirm|Complete sale|Complete payment).*", "complete sale")
        sleep(5)
        save(app, "10-sale-complete")
    }

    func testRegisterActivationPinSwitchAndRestart() throws {
        let code = try value("LOOHAR_ACTIVATION_CODE")
        let first = try value("LOOHAR_PIN_FIRST")
        let second = try value("LOOHAR_PIN_SECOND")
        let app = XCUIApplication(bundleIdentifier: "com.loohar.pos")
        app.launch()

        let field = app.webViews.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 90), "a new install asks for activation")
        save(app, "01-activate")
        field.tap()
        field.typeText(code)
        button(app, containing: "Activate").tap()
        XCTAssertTrue(button(app, containing: "Casey").waitForExistence(timeout: 30))
        save(app, "02-employee-picker")

        signIn(app, "Casey", first)
        sleep(4)
        save(app, "03-first-employee-register")
        cashSale(app)
        app.webViews.buttons["Switch or lock"].tap()
        signIn(app, "Sam", second)
        sleep(4)
        save(app, "04-second-employee-register")

        app.terminate()
        app.launch()
        XCTAssertTrue(button(app, containing: "Casey").waitForExistence(timeout: 90), "restart keeps activation and asks who is working")
        XCTAssertFalse(app.webViews.buttons["Switch or lock"].exists, "restart never resumes an employee")
        save(app, "05-after-restart")
    }
}
