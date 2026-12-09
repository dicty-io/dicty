#if canImport(XCTest)
import XCTest
@testable import Dicty

final class EditLearningWatcherTests: XCTestCase {
    private func span(_ value: String, pasted: String, prefix: String, suffix: String, offset: Int) -> String? {
        EditLearningWatcher.dictatedSpan(in: value, pasted: pasted, prefix: prefix, suffix: suffix, prefixOffset: offset)
    }

    func testFindsEditedSpanBetweenAnchors() {
        let edited = "Hi team, we deploy it to Kubernetes tomorrow. Thanks!"
        XCTAssertEqual(
            span(edited, pasted: "we deploy it to cooper netties tomorrow.", prefix: "Hi team, ", suffix: " Thanks!", offset: 0),
            "we deploy it to Kubernetes tomorrow."
        )
    }

    func testPastedIntoEmptyField() {
        XCTAssertEqual(span("open Grafana", pasted: "open grafanna", prefix: "", suffix: "", offset: 0), "open Grafana")
    }

    func testPicksPrefixOccurrenceNearestToOriginalPosition() {
        // The anchor text appears twice; the dictation sits after the second one.
        let value = "Note: first line\nNote: check the Grafana dashboard"
        let offset = (value as NSString).range(of: "Note: ", options: .backwards).location
        XCTAssertEqual(
            span(value, pasted: "check the grafanna dashboard", prefix: "Note: ", suffix: "", offset: offset),
            "check the Grafana dashboard"
        )
    }

    func testGivesUpWhenAnchorsAreGone() {
        XCTAssertNil(span("completely new text", pasted: "open grafanna", prefix: "Hello ", suffix: "", offset: 0))
    }

    func testDoesNotIncludeTextTypedAfterDictationAtFieldEnd() {
        XCTAssertEqual(
            span("open Grafana\n\nprivate note", pasted: "open grafanna", prefix: "", suffix: "", offset: 0),
            "open Grafana"
        )
        XCTAssertEqual(
            span("Hi open Grafana\n\nprivate note", pasted: "open grafanna", prefix: "Hi ", suffix: "", offset: 0),
            "open Grafana"
        )
        // Same line: at most a few extra words beyond the dictation.
        XCTAssertEqual(
            span("open Grafana and then my private words", pasted: "open grafanna", prefix: "", suffix: "", offset: 0),
            "open Grafana and then my"
        )
    }

    func testDoesNotIncludeTextTypedBeforeDictationAtFieldStart() {
        XCTAssertEqual(
            span("private note\n\nopen Grafana", pasted: "open grafanna", prefix: "", suffix: "", offset: 0),
            "open Grafana"
        )
    }

    func testPastedRangePrefersOccurrenceAtCaret() {
        let value = "fix grafanna\nfix grafanna"
        let firstEnd = ("fix grafanna" as NSString).length
        let r = EditLearningWatcher.pastedRange(of: "fix grafanna", in: value, caretUTF16: firstEnd)
        XCTAssertEqual(r.map { value.distance(from: value.startIndex, to: $0.lowerBound) }, 0)
        let noCaret = EditLearningWatcher.pastedRange(of: "fix grafanna", in: value, caretUTF16: nil)
        XCTAssertEqual(noCaret.map { value.distance(from: value.startIndex, to: $0.lowerBound) }, 13)
    }

    func testGivesUpWhenSpanSizeIsImplausible() {
        let value = "Hi " + String(repeating: "lots of new text ", count: 20)
        XCTAssertNil(span(value, pasted: "open grafanna", prefix: "Hi ", suffix: " Bye", offset: 0))
    }

    func testIgnoresOpenEdgeWhenReadDidNotReachIt() {
        // Text typed before the window shifted the dictation; the read stops
        // mid-term ("Next.j") and must not be reported as an edit.
        let cut = String(repeating: "P", count: 39) + " open Next.j"
        XCTAssertNil(EditLearningWatcher.dictatedSpan(
            in: cut, pasted: "open Next.js", prefix: String(repeating: "P", count: 39) + " ", suffix: "",
            prefixOffset: 0, reachesStart: false, reachesEnd: false))
        XCTAssertNil(EditLearningWatcher.dictatedSpan(
            in: "open Grafana", pasted: "open grafanna", prefix: "", suffix: " bye",
            prefixOffset: 0, reachesStart: false, reachesEnd: true))
    }

    func testShortDictationMayBeReplacedEntirely() {
        XCTAssertEqual(span("Kubernetes", pasted: "cooper net ease", prefix: "", suffix: "", offset: 0), "Kubernetes")
    }

    func testDoesNotSendUnrelatedText() {
        let value = "Hi " + String(repeating: "lots of new text ", count: 20)
        XCTAssertNil(span(value, pasted: "please open the grafanna board", prefix: "Hi ", suffix: "", offset: 0))
    }
}
#endif
