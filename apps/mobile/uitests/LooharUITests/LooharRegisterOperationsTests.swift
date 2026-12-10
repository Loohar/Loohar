import XCTest

/// Day-to-day register operations on an already activated POS app: card sale on a simulated reader,
/// manager-approved refund and void, order recovery after a restart, idle lock, revocation and day close.
///
/// Local, disposable data only (scripts/native/local-fixture.mjs). Run after
/// LooharRegisterTests, which activates the register. Each test is run on its own; the ones that need
/// the server to change something mid-run leave a "<name>.ready" file in LOOHAR_SHOT_DIR and wait for
/// the matching "<name>.done".
final class LooharRegisterOperationsTests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipIf(value("LOOHAR_PIN_FIRST").isEmpty, "register PINs are not set")
        app = XCUIApplication(bundleIdentifier: "com.loohar.pos")
    }

    private func value(_ name: String) -> String {
        let found = env[name] ?? ""
        return found.hasPrefix("${") ? "" : found
    }

    private func save(_ name: String) {
        let folder = value("LOOHAR_SHOT_DIR")
        guard !folder.isEmpty else { return }
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(folder)/\(name).png"))
    }

    private func waitForServer(_ name: String) {
        let folder = value("LOOHAR_SHOT_DIR")
        FileManager.default.createFile(atPath: "\(folder)/\(name).ready", contents: Data())
        for _ in 0..<120 {
            if FileManager.default.fileExists(atPath: "\(folder)/\(name).done") { return }
            sleep(1)
        }
        XCTFail("the server step \(name) never happened")
    }

    private func button(_ pattern: String) -> XCUIElement {
        app.webViews.buttons.matching(NSPredicate(format: "label MATCHES[c] %@", pattern)).firstMatch
    }

    private func text(containing value: String) -> XCUIElement {
        app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
    }

    private func tap(_ pattern: String, _ step: String) {
        let found = button(pattern)
        XCTAssertTrue(found.waitForExistence(timeout: 30), "\(step): button \(pattern) exists")
        let ready = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: found)
        wait(for: [ready], timeout: 30)
        // Web content below the fold is not hittable until scrolled to.
        for _ in 0..<6 where !found.isHittable { app.webViews.firstMatch.swipeUp(velocity: .slow) }
        found.tap()
        sleep(2)
    }

    private func type(into element: XCUIElement, _ value: String, _ step: String) {
        XCTAssertTrue(element.waitForExistence(timeout: 30), "\(step): field exists")
        for _ in 0..<6 where !element.isHittable { app.webViews.firstMatch.swipeUp(velocity: .slow) }
        // A field scrolled up under the status bar counts as hittable but does not take the tap.
        for _ in 0..<4 where element.frame.minY < 120 { app.webViews.firstMatch.swipeDown(velocity: .slow) }
        element.tap()
        sleep(1)
        element.typeText(value)
        // Put the keyboard away so the next control is not underneath it.
        let done = app.toolbars.buttons["Done"]
        if done.exists { done.tap() }
        sleep(1)
    }

    private func signIn(_ person: String, _ pin: String) {
        let who = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", person)).firstMatch
        XCTAssertTrue(who.waitForExistence(timeout: 60), "employee \(person) is listed")
        who.tap()
        XCTAssertTrue(app.webViews.buttons["1"].waitForExistence(timeout: 10))
        for digit in pin { app.webViews.buttons[String(digit)].tap() }
        sleep(1)
        let counter = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label ENDSWITH %@", "digits entered")).firstMatch
        XCTAssertEqual(counter.label, "\(pin.count) digits entered", "every digit of \(person)'s PIN registers")
        app.webViews.buttons["Sign in"].tap()
        XCTAssertTrue(app.webViews.buttons["Switch or lock"].waitForExistence(timeout: 60), "\(person) reaches the register")
        sleep(3)
    }

    private func launchAsCashier() {
        app.launch()
        signIn("Casey", value("LOOHAR_PIN_FIRST"))
    }

    private func startOrderWithMomo() {
        tap("New order.*", "new order")
        let walkIn = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label MATCHES[c] %@", "Walk-in")).firstMatch
        if walkIn.waitForExistence(timeout: 10) { walkIn.tap() }
        tap("Start order.*", "start order")
        tap(".*Chicken Momo.*", "add item")
    }

    private func openShiftIfNeeded() {
        tap("Shift.*", "open shift screen")
        if button("Open shift").waitForExistence(timeout: 8) { tap("Open shift", "open shift") }
        sleep(2)
        tap(".*(Back|Home).*", "back to home")
    }

    func testCardSaleOnSimulatedReader() {
        launchAsCashier()
        openShiftIfNeeded()
        startOrderWithMomo()
        tap("View current order.*", "view order")
        tap(".*(Charge|Pay|Checkout|Take payment).*", "go to payment")
        tap("Card", "choose card")
        save("20-card-tender")
        tap("Charge \\$.*", "send to the simulated reader")
        XCTAssertTrue(text(containing: "Payment complete").waitForExistence(timeout: 60), "the card sale completes once the settlement arrives")
        save("21-card-sale-complete")
    }

    func testManagerApprovedCashRefund() {
        launchAsCashier()
        tap("Recent orders.*", "recent orders")
        save("30-recent-orders")
        // Takes the newest order that was paid in cash.
        tap("Refund cash", "choose refund")
        type(into: app.webViews.textFields["Refund amount"].exists ? app.webViews.textFields["Refund amount"] : app.webViews.descendants(matching: .any)["Refund amount"], "5.00", "amount")
        type(into: app.webViews.textFields["Refund reason"], "Guest returned one item", "reason")
        let handedBack = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "handing this cash")).firstMatch
        if handedBack.exists {
            for _ in 0..<6 where !handedBack.isHittable { app.webViews.firstMatch.swipeUp(velocity: .slow) }
        }
        let checkbox = app.webViews.switches.firstMatch
        if checkbox.exists { checkbox.tap() } else { handedBack.tap() }
        save("31-refund-form")
        tap("Refund \\$5\\.00", "submit refund")
        approveAsManager("32-manager-authorization")
        XCTAssertTrue(text(containing: "refund recorded").waitForExistence(timeout: 60), "the refund is recorded after the manager approves")
        save("33-refund-recorded")
        XCTAssertTrue(app.webViews.buttons["Switch or lock"].exists, "the cashier stays signed in")
    }

    private func approveAsManager(_ shot: String) {
        XCTAssertTrue(text(containing: "Manager authorization").waitForExistence(timeout: 30), "a manager must authorize")
        let picker = app.webViews.descendants(matching: .any)["Authorizing manager"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 15))
        for _ in 0..<6 where !picker.isHittable { app.webViews.firstMatch.swipeUp(velocity: .slow) }
        picker.tap()
        sleep(2)
        let wheel = app.pickerWheels.firstMatch
        if wheel.exists {
            wheel.adjust(toPickerWheelValue: "Morgan Manager")
            if app.toolbars.buttons["Done"].exists { app.toolbars.buttons["Done"].tap() }
        } else {
            let choice = app.buttons["Morgan Manager"].firstMatch
            XCTAssertTrue(choice.waitForExistence(timeout: 10), "the manager can be chosen")
            choice.tap()
        }
        sleep(1)
        type(into: app.webViews.secureTextFields.firstMatch, "551177", "manager PIN")
        save(shot)
        tap("Approve", "approve")
    }

    func testManagerApprovedVoidOfUnpaidOrder() {
        launchAsCashier()
        waitForServer("void-order")
        tap("Open orders.*", "open orders")
        save("40-open-orders")
        tap("Void.*", "choose void")
        type(into: app.webViews.textFields["Void reason"], "Guest left before paying", "reason")
        tap("Void order", "submit void")
        approveAsManager("41-void-authorization")
        XCTAssertTrue(text(containing: "is voided").waitForExistence(timeout: 60), "the order is voided after the manager approves")
        save("42-voided")
    }

    func testHeldOrderSurvivesRestart() {
        launchAsCashier()
        startOrderWithMomo()
        tap("View current order.*", "view order")
        save("50-order-before-hold")
        tap("Hold.*", "hold the order")
        sleep(3)
        app.terminate()
        launchAsCashier()
        save("51-home-after-restart")
        tap("Held orders.*", "held orders")
        save("52-held-orders-after-restart")
        tap(".*(Recall|Resume|Open).*", "recall the held order")
        sleep(3)
        save("53-recalled")
        XCTAssertTrue(text(containing: "Chicken Momo").waitForExistence(timeout: 30) || button("View current order.*").exists, "the held order comes back with its item")
    }

    /// Run after testHeldOrderSurvivesRestart: recalls the held order after a visit to Recent orders.
    func testHeldOrderIsRecallableOnceListsAreLoaded() {
        launchAsCashier()
        tap("Recent orders.*", "recent orders loads the lists")
        sleep(4)
        tap(".*Back.*", "back to home")
        tap("Held orders.*", "held orders")
        save("57-held-orders-after-refresh")
        tap("Recall", "recall the held order")
        sleep(4)
        save("58-recalled")
        XCTAssertTrue(text(containing: "Chicken Momo").waitForExistence(timeout: 30) || button("View current order.*").exists, "the held order comes back with its item")
    }

    /// Interface only, no printer: the receipt opens on the register, and Print says plainly that the
    /// app cannot print instead of doing nothing.
    func testReceiptScreenAcceptsPrint() {
        launchAsCashier()
        tap("Recent orders.*", "recent orders")
        sleep(3)
        tap("Open", "open the newest order")
        XCTAssertTrue(button("Print").waitForExistence(timeout: 30), "the receipt screen is shown")
        sleep(3)
        save("90-receipt-screen")
        tap("Print", "print the receipt")
        XCTAssertTrue(text(containing: "Nothing was sent to a printer").waitForExistence(timeout: 15), "the app says it cannot print")
        save("91-after-print")
        tap("Back", "close the receipt")
        XCTAssertTrue(button("Open").waitForExistence(timeout: 15), "back on the order list")
    }

    // MARK: - Send to Kitchen and open checks. Run in this order.

    private func field(_ label: String) -> XCUIElement { app.webViews.textFields[label] }

    private func chooseOrderType(_ label: String) {
        let choice = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
        XCTAssertTrue(choice.waitForExistence(timeout: 15), "order type \(label)")
        choice.tap()
        sleep(1)
    }

    func test1SendDineInAndTakeoutToKitchen() {
        launchAsCashier()
        openShiftIfNeeded()
        tap("New order.*", "new order")
        chooseOrderType("Dine-in")
        type(into: field("Table"), "12", "table")
        type(into: field("Server"), "Casey", "server")
        type(into: field("Guest count"), "2", "guest count")
        save("A1-dine-in-setup")
        tap("Start order.*", "start order")
        tap(".*Chicken Momo.*", "add item")
        tap("View current order.*", "view order")
        tap("Send to Kitchen", "send the dine-in order")
        XCTAssertTrue(button("Register home").waitForExistence(timeout: 60), "the dine-in order is sent without payment")
        save("A2-dine-in-sent")
        tap("Register home", "home")

        tap("New order.*", "new order")
        chooseOrderType("Pickup")
        type(into: field("Pickup name"), "Priya", "name")
        type(into: field("Phone"), "3035550100", "phone")
        pickDateTime("Pickup time")
        save("A3-takeout-setup")
        tap("Start order.*", "start order")
        tap(".*Veg Chowmein.*", "add item")
        tap("View current order.*", "view order")
        tap("Send to Kitchen", "send the takeout order")
        XCTAssertTrue(button("Register home").waitForExistence(timeout: 60), "the takeout order is sent without payment")
        save("A4-takeout-sent")
    }

    /// The iOS date and time picker: open it, take today, close it.
    private func pickDateTime(_ label: String) {
        let input = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).allElementsBoundByIndex.last!
        for _ in 0..<6 where !input.isHittable { app.webViews.firstMatch.swipeUp(velocity: .slow) }
        input.tap()
        sleep(2)
        save("A3a-date-picker")
        let today = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Today")).firstMatch
        if today.waitForExistence(timeout: 5) { today.tap() }
        sleep(1)
        if app.buttons["Done"].exists { app.buttons["Done"].tap() } else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap() }
        sleep(1)
    }

    /// Restart, then add to the dine-in check. Both checks must be there straight after PIN sign-in.
    func test2RestartRecoversOpenChecksAndAddsItems() {
        launchAsCashier()
        // Three: the two checks, and the paid sale from LooharRegisterTests that is still in the kitchen.
        XCTAssertTrue(button("Open orders.*3 in progress.*").waitForExistence(timeout: 30), "both open checks are counted right after sign-in")
        save("B1-home-after-restart")
        tap("Open orders.*", "open orders")
        XCTAssertTrue(text(containing: "Table 12").waitForExistence(timeout: 15), "the dine-in check shows its table")
        save("B2-open-checks")
        // Newest first, so the dine-in check is the second one.
        tapNth("Add items", 1, "add items to the dine-in check")
        tap(".*Masala Tea.*", "add item")
        tap("View current order.*", "view order")
        save("B3-adding-items")
        tap("Send to Kitchen", "send the new item")
        XCTAssertTrue(button("Register home").waitForExistence(timeout: 60), "the added item is sent")
        save("B4-items-added")
    }

    private func tapNth(_ label: String, _ index: Int, _ step: String) {
        let matches = app.webViews.buttons.matching(NSPredicate(format: "label == %@", label))
        XCTAssertTrue(matches.element(boundBy: index).waitForExistence(timeout: 30), "\(step): \(label) #\(index)")
        let found = matches.element(boundBy: index)
        for _ in 0..<8 where !found.isHittable { app.webViews.firstMatch.swipeUp(velocity: .slow) }
        found.tap()
        sleep(2)
    }

    func test3SecondCashierSeesAndPaysTheCheck() {
        launchAsCashier()
        tap("Switch or lock", "switch cashier")
        signIn("Sam", value("LOOHAR_PIN_SECOND"))
        XCTAssertTrue(button("Open orders.*3 in progress.*").waitForExistence(timeout: 30), "the second cashier sees both checks")
        openShiftIfNeeded()
        tap("Open orders.*", "open orders")
        XCTAssertTrue(text(containing: "Table 12").waitForExistence(timeout: 15))
        save("C1-second-cashier-open-checks")
        tapNth("Take payment", 1, "pay the dine-in check")
        tap("Cash.*", "choose cash")
        tap(".*Exact.*", "exact amount")
        save("C2-cash-tender")
        tap(".*(Complete cash|Take cash|Record cash|Confirm|Complete sale|Complete payment).*", "complete payment")
        XCTAssertTrue(text(containing: "Payment complete").waitForExistence(timeout: 60), "the check is paid")
        save("C3-paid")
        tap("View receipt", "receipt from the paid sale screen")
        XCTAssertTrue(button("Print").waitForExistence(timeout: 30), "the receipt is shown")
        sleep(3)
        save("C4-receipt")
        tap("Print", "print")
        XCTAssertTrue(text(containing: "Nothing was sent to a printer").waitForExistence(timeout: 15), "the app says it cannot print")
        save("C5-print-message")
        tap("Back", "close the receipt")
        tap("Done", "finish")
    }

    func test4ManagerVoidsTheOtherCheck() {
        launchAsCashier()
        tap("Open orders.*", "open orders")
        tap("Void order", "choose void")
        type(into: app.webViews.textFields["Void reason"], "Guest cancelled the takeout", "reason")
        tap("Void order", "submit void")
        approveAsManager("D1-void-authorization")
        XCTAssertTrue(text(containing: "is voided").waitForExistence(timeout: 60), "the check is voided after the manager approves")
        save("D2-voided")
    }

    /// Records what happens to a cart that was never held when the app is killed.
    func testUnheldCartAfterRestart() {
        launchAsCashier()
        startOrderWithMomo()
        save("55-unheld-cart")
        app.terminate()
        launchAsCashier()
        save("56-unheld-cart-after-restart")
    }

    func testIdleRegisterLocksItself() {
        waitForServer("idle-setting")
        launchAsCashier()
        // The fixture sets the shortest idle limit the server allows; nothing is touched while waiting.
        let picker = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Casey")).firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 150), "the idle register returns to the employee list")
        XCTAssertFalse(app.webViews.buttons["Switch or lock"].exists, "the previous employee is no longer signed in")
        save("60-idle-locked")
    }

    func testRevokedSessionLocksTheRegister() {
        launchAsCashier()
        waitForServer("session-revoke")
        tap("Recent orders.*", "use the register after the session was revoked")
        let picker = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Casey")).firstMatch
        sleep(8)
        save("61-after-session-revoked")
        XCTAssertTrue(picker.waitForExistence(timeout: 60) && !app.webViews.buttons["Switch or lock"].exists, "a revoked session cannot keep working")
    }

    func testRevokedDeviceCannotSignIn() {
        app.launch()
        XCTAssertTrue(app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Casey")).firstMatch.waitForExistence(timeout: 60))
        waitForServer("device-revoke")
        app.terminate()
        app.launch()
        sleep(10)
        save("62-after-device-revoked")
        let who = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Casey")).firstMatch
        if who.exists {
            who.tap()
            for digit in value("LOOHAR_PIN_FIRST") { app.webViews.buttons[String(digit)].tap() }
            app.webViews.buttons["Sign in"].tap()
            sleep(8)
            save("63-revoked-device-sign-in-attempt")
        }
        XCTAssertFalse(app.webViews.buttons["Switch or lock"].exists, "a revoked device never reaches the register")
    }

    func testManagerClosesThePreviousBusinessDay() {
        app.launch()
        signIn("Morgan", "551177")
        tap("End of day.*", "end of day")
        tap("Review day", "review")
        XCTAssertTrue(button("Close this day").waitForExistence(timeout: 30), "yesterday can be closed")
        save("70-day-review")
        tap("Close this day", "close")
        tap("Yes, close the day", "confirm")
        XCTAssertTrue(text(containing: "is closed").waitForExistence(timeout: 60), "the day is reported closed")
        save("71-day-closed")
    }
}
