import Foundation
import Compression

/// 极简 ZIP 读取器，足够解析 docx / xlsx / pptx（Office Open XML 本质是 ZIP 包）。
/// 支持“存储”和“Deflate”两种压缩方式；不支持 ZIP64 和加密。
struct ZipReader {
    struct Entry {
        let method: UInt16
        let compressedSize: Int
        let uncompressedSize: Int
        let localHeaderOffset: Int
    }

    private let bytes: [UInt8]
    private(set) var entries: [String: Entry] = [:]

    var names: [String] { Array(entries.keys) }

    init(data: Data) throws {
        bytes = [UInt8](data)
        let b = bytes
        guard b.count >= 22 else { throw ToolError.message(String(localized: "文件太小，不是有效的 Office 文档")) }

        // 从末尾找 End of Central Directory 记录
        var eocd = -1
        var i = b.count - 22
        let lowest = max(0, b.count - 22 - 65_535)
        while i >= lowest {
            if b[i] == 0x50 && b[i + 1] == 0x4B && b[i + 2] == 0x05 && b[i + 3] == 0x06 { eocd = i; break }
            i -= 1
        }
        guard eocd >= 0 else { throw ToolError.message(String(localized: "文件已损坏或不是 Office 文档（找不到 ZIP 目录）")) }

        let count = Int(Self.u16(b, eocd + 10))
        var p = Int(Self.u32(b, eocd + 16))
        for _ in 0..<count {
            guard p + 46 <= b.count, Self.u32(b, p) == 0x0201_4B50 else { break }
            let method = Self.u16(b, p + 10)
            let csize = Self.u32(b, p + 20)
            let usize = Self.u32(b, p + 24)
            let nameLen = Int(Self.u16(b, p + 28))
            let extraLen = Int(Self.u16(b, p + 30))
            let commentLen = Int(Self.u16(b, p + 32))
            let offset = Self.u32(b, p + 42)
            guard p + 46 + nameLen <= b.count else { break }
            let name = String(decoding: b[(p + 46)..<(p + 46 + nameLen)], as: UTF8.self)
            if csize != 0xFFFF_FFFF && usize != 0xFFFF_FFFF && offset != 0xFFFF_FFFF {
                entries[name] = Entry(method: method, compressedSize: Int(csize),
                                      uncompressedSize: Int(usize), localHeaderOffset: Int(offset))
            }
            p += 46 + nameLen + extraLen + commentLen
        }
        guard !entries.isEmpty else { throw ToolError.message(String(localized: "ZIP 包为空或格式不受支持")) }
    }

    func read(_ name: String) -> Data? {
        guard let e = entries[name] else { return nil }
        let b = bytes
        let p = e.localHeaderOffset
        guard p + 30 <= b.count, Self.u32(b, p) == 0x0403_4B50 else { return nil }
        let start = p + 30 + Int(Self.u16(b, p + 26)) + Int(Self.u16(b, p + 28))
        guard start + e.compressedSize <= b.count else { return nil }
        let slice = b[start..<(start + e.compressedSize)]
        switch e.method {
        case 0: return Data(slice)
        case 8: return Self.inflate(slice, size: e.uncompressedSize)
        default: return nil
        }
    }

    /// Apple 的 COMPRESSION_ZLIB 是不带头部的原始 DEFLATE，正好对应 ZIP 的压缩方式 8
    private static func inflate(_ src: ArraySlice<UInt8>, size: Int) -> Data? {
        guard size > 0 else { return Data() }
        guard !src.isEmpty else { return nil }
        var dst = [UInt8](repeating: 0, count: size)
        let n = src.withUnsafeBufferPointer { s -> Int in
            dst.withUnsafeMutableBufferPointer { d -> Int in
                compression_decode_buffer(d.baseAddress!, size, s.baseAddress!, s.count, nil, COMPRESSION_ZLIB)
            }
        }
        guard n > 0 else { return nil }
        return Data(dst[0..<n])
    }

    private static func u16(_ b: [UInt8], _ i: Int) -> UInt16 {
        UInt16(b[i]) | UInt16(b[i + 1]) << 8
    }

    private static func u32(_ b: [UInt8], _ i: Int) -> UInt32 {
        UInt32(b[i]) | UInt32(b[i + 1]) << 8 | UInt32(b[i + 2]) << 16 | UInt32(b[i + 3]) << 24
    }
}

/// 基于 XMLParser 的轻量遍历器（不处理命名空间，元素名形如 "w:p"）
final class XMLWalker: NSObject, XMLParserDelegate {
    private let onStart: (String, [String: String]) -> Void
    private let onEnd: (String) -> Void
    private let onText: (String) -> Void

    private init(start: @escaping (String, [String: String]) -> Void,
                 end: @escaping (String) -> Void,
                 text: @escaping (String) -> Void) {
        onStart = start
        onEnd = end
        onText = text
    }

    static func walk(_ data: Data,
                     start: @escaping (String, [String: String]) -> Void = { _, _ in },
                     end: @escaping (String) -> Void = { _ in },
                     text: @escaping (String) -> Void = { _ in }) {
        let walker = XMLWalker(start: start, end: end, text: text)
        let parser = XMLParser(data: data)
        parser.delegate = walker
        parser.parse()
    }

    func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
                qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
        onStart(elementName, attributeDict)
    }

    func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?,
                qualifiedName qName: String?) {
        onEnd(elementName)
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) {
        onText(string)
    }
}
