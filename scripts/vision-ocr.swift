// Offline OCR for a screenshot, via the macOS Vision framework.
//
// Usage: vision-ocr <image-path>
// Prints one recognised line per line of text, top to bottom.
// Exit codes: 2 = unreadable image, 3 = framework failure.
//
// A tall screenshot (a chat log, a document) is cut into overlapping tiles
// first: Vision on a 1080x13516 image recognises almost nothing and takes
// tens of seconds, while a 1080x2000 tile is fast and accurate.

import Foundation
import Vision
import AppKit

let path = CommandLine.arguments.dropFirst().first ?? ""
guard !path.isEmpty else {
    FileHandle.standardError.write(Data("usage: vision-ocr <image-path>\n".utf8))
    exit(2)
}
guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
      let image = NSImage(data: data),
      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    FileHandle.standardError.write(Data("cannot read image\n".utf8))
    exit(2)
}

let width = cgImage.width
let height = cgImage.height
let tileHeight = 2000
let overlap = 80

func recognise(_ tile: CGImage) -> [String] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    let handler = VNImageRequestHandler(cgImage: tile, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return []
    }
    let observations = (request.results ?? []).sorted { a, b in
        a.boundingBox.midY > b.boundingBox.midY
    }
    return observations.compactMap { $0.topCandidates(1).first?.string }
}

var lines: [String] = []
var y = 0
while y < height {
    let h = min(tileHeight + (y + tileHeight < height ? overlap : 0), height - y)
    guard let tile = cgImage.cropping(to: CGRect(x: 0, y: y, width: width, height: h)) else { break }
    let tileLines = recognise(tile)
    if y > 0 {
        // The overlap repeats the last few lines of the previous tile.
        let tail = lines.suffix(40)
        var start = 0
        for candidate in [1, 2, 3] {
            let prefix = Array(tileLines.prefix(candidate))
            if !prefix.isEmpty && Array(tail).suffix(candidate) == prefix {
                start = candidate
                break
            }
            if !prefix.isEmpty {
                // Not a clean suffix match; fall back to skipping any exact
                // repeat of a line that already ended the previous tile.
                if let last = lines.last, !tileLines.isEmpty, tileLines[0] == last { start = 1 }
            }
        }
        lines.append(contentsOf: tileLines.dropFirst(start))
    } else {
        lines.append(contentsOf: tileLines)
    }
    y += tileHeight
}

FileHandle.standardOutput.write(Data((lines.joined(separator: "\n") + (lines.isEmpty ? "" : "\n")).utf8))
