import Foundation
import Compression

/// 极简 ZIP 读取器，足够解析 docx / xlsx / pptx（Office Open XML 本质是 ZIP 包）。
/// 支持“存储”和“Deflate”两种压缩方式；不支持 ZIP64 和加密。
/// 流式逐块解压并限制单条目（25 MB）与整包累计（50 MB）解压字节数，不信任中央目录里可伪造的 uncompressedSize。
struct ZipReader {
    static let maxEntryBytes = 25_000_000
    static let maxTotalBytes = 50_000_000

    struct Entry {
        let method: UInt16
        let compressedSize: Int
        let uncompressedSize: Int
        let localHeaderOffset: Int
    }

    private final class Budget {
        var remaining: Int
        init(_ total: Int) { remaining = total }
    }

    private let bytes: [UInt8]
    private let budget: Budget
    private(set) var entries: [String: Entry] = [:]

    var names: [String] { Array(entries.keys) }

    init(data: Data, maxTotalBytes: Int = Self.maxTotalBytes) throws {
        bytes = [UInt8](data)
        budget = Budget(maxTotalBytes)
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
        let limit = min(Self.maxEntryBytes, budget.remaining)
        guard limit >= 0 else { return nil }
        let b = bytes
        let p = e.localHeaderOffset
        guard p + 30 <= b.count, Self.u32(b, p) == 0x0403_4B50 else { return nil }
        let start = p + 30 + Int(Self.u16(b, p + 26)) + Int(Self.u16(b, p + 28))
        guard e.compressedSize >= 0, start + e.compressedSize <= b.count else { return nil }
        let slice = b[start..<(start + e.compressedSize)]
        switch e.method {
        case 0:
            guard slice.count <= limit else { return nil }
            budget.remaining -= slice.count
            return Data(slice)
        case 8:
            guard let data = Self.inflateBounded(slice, hintSize: e.uncompressedSize, maxBytes: limit) else { return nil }
            budget.remaining -= data.count
            return data
        default:
            return nil
        }
    }

    /// Apple 的 COMPRESSION_ZLIB 是不带头部的原始 DEFLATE，正好对应 ZIP 的压缩方式 8。
    /// 使用固定 64 KB 块流式解压，不按 header 声明的 size 一次性分配内存，超限立即中止。
    private static func inflateBounded(_ src: ArraySlice<UInt8>, hintSize: Int, maxBytes: Int) -> Data? {
        if src.isEmpty { return hintSize == 0 ? Data() : nil }
        let streamPtr = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { streamPtr.deallocate() }
        let emptyPtr = UnsafePointer<UInt8>(bitPattern: 1)!
        let emptyDst = UnsafeMutablePointer<UInt8>(bitPattern: 1)!
        streamPtr.initialize(to: compression_stream(dst_ptr: emptyDst, dst_size: 0, src_ptr: emptyPtr, src_size: 0, state: nil))
        defer { streamPtr.deinitialize(count: 1) }

        var status = compression_stream_init(streamPtr, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB)
        guard status != COMPRESSION_STATUS_ERROR else { return nil }
        defer { compression_stream_destroy(streamPtr) }

        return src.withUnsafeBufferPointer { s -> Data? in
            guard let srcBase = s.baseAddress else { return Data() }
            streamPtr.pointee.src_ptr = srcBase
            streamPtr.pointee.src_size = s.count

            let chunkSize = 65_536
            var chunk = [UInt8](repeating: 0, count: chunkSize)
            var out = Data()
            if hintSize > 0 {
                out.reserveCapacity(min(hintSize, min(chunkSize * 4, maxBytes)))
            }

            while true {
                let produced = chunk.withUnsafeMutableBufferPointer { d -> Int in
                    streamPtr.pointee.dst_ptr = d.baseAddress!
                    streamPtr.pointee.dst_size = chunkSize
                    status = compression_stream_process(streamPtr, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                    return chunkSize - streamPtr.pointee.dst_size
                }
                if status == COMPRESSION_STATUS_ERROR { return nil }
                if produced > 0 {
                    if out.count + produced > maxBytes { return nil }
                    out.append(contentsOf: chunk[0..<produced])
                }
                if status == COMPRESSION_STATUS_END {
                    return out
                }
                if produced == 0 && streamPtr.pointee.src_size == 0 {
                    return nil
                }
            }
        }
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
        parser.shouldResolveExternalEntities = false
        parser.externalEntityResolvingPolicy = .never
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
