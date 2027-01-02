import XCTest
@testable import RevenueHog

final class MessageStringsTests: XCTestCase {
    private let languages = ["ar", "de", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt-BR", "pt-PT",
                             "ru", "sv", "tr", "zh-Hans", "zh-Hant"]
    private let keys = [
        "title", "new", "close", "placeholder", "send", "greeting", "only_read", "no_secrets", "off", "too_long",
        "not_loaded", "try_again", "delete", "sending", "waiting", "not_sent", "you", "team", "unread",
        "about", "about.question", "about.bug", "about.idea", "about.praise",
    ]

    private func text(_ key: String, _ language: String) -> String {
        ChurnSurveyStrings.localized("messages." + key, "MISSING", localization: language)
    }

    func testEveryLanguageHasEveryText() {
        for language in languages {
            for key in keys {
                let value = text(key, language)
                XCTAssertNotEqual(value, "MISSING", "\(language) \(key)")
                XCTAssertNotEqual(value, "messages." + key, "\(language) \(key)")
                XCTAssertFalse(value.contains("\u{2014}"), "\(language) \(key)")
                XCTAssertEqual(value.components(separatedBy: "%d").count, key == "unread" ? 2 : 1, "\(language) \(key)")
            }
        }
    }

    func testSentencesAreTranslated() {
        for language in languages where language != "en" {
            for key in ["greeting", "only_read", "no_secrets", "off", "too_long", "not_loaded"] {
                XCTAssertNotEqual(text(key, language), text(key, "en"), "\(language) \(key)")
            }
        }
    }

    /// Words of the team's side.
    func testTheCustomerDoesNotReadHowItWorks() {
        for key in keys {
            for word in ["chat", "ticket", "conversation", "thread", "resolved", "kind"] {
                XCTAssertFalse(text(key, "en").lowercased().contains(word), "\(key): \(word)")
            }
        }
    }
}

#if os(iOS) || os(macOS)
final class MessagesViewTests: XCTestCase {
    private func links(_ text: String) -> [String] {
        Links.found(in: text).runs.compactMap { $0.link?.absoluteString }
    }

    func testLinksInAnAnswer() {
        XCTAssertEqual(links("See https://acme.example.com/help, please."), ["https://acme.example.com/help"])
        XCTAssertEqual(links("👩‍👩‍👧 Écrivez à help@acme.example.com"), ["mailto:help@acme.example.com"])
        XCTAssertEqual(links("Version 2.1, tomorrow at 10:30."), [])
        XCTAssertEqual(String(Links.found(in: "a https://b.example.com c").characters), "a https://b.example.com c")
    }

    func testADayIsNamedOnce() throws {
        let noon = try XCTUnwrap(Calendar.current.date(bySettingHour: 12, minute: 0, second: 0, of: Date()))
        XCTAssertTrue(MessageDates.beginsDay(noon, after: nil))
        XCTAssertFalse(MessageDates.beginsDay(noon.addingTimeInterval(3_600), after: noon))
        XCTAssertTrue(MessageDates.beginsDay(noon, after: noon.addingTimeInterval(-86_400)))
    }
}
#endif
