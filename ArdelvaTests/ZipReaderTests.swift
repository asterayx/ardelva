#if canImport(Compression)
import Compression
import Foundation
import XCTest
@testable import Ardelva

final class ZipReaderTests: XCTestCase {

    private func makeDeflateZip(name: String, raw: Data, claimedUncompressedSize: UInt32? = nil) -> Data {
        var compressed = [UInt8](repeating: 0, count: max(64, raw.count + 64))
        let cLen = raw.withUnsafeBytes { src -> Int in
            compressed.withUnsafeMutableBufferPointer { dst -> Int in
                guard let s = src.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return compression_encode_buffer(dst.baseAddress!, dst.count, s, raw.count, nil, COMPRESSION_ZLIB)
            }
        }
        precondition(cLen > 0)
        let compData = Data(compressed[0..<cLen])
        let nameBytes = Data(name.utf8)
        let claimed = claimedUncompressedSize ?? UInt32(raw.count)

        func u16(_ v: UInt16) -> Data {
            Data([UInt8(v & 0xFF), UInt8((v >> 8) & 0xFF)])
        }
        func u32(_ v: UInt32) -> Data {
            Data([UInt8(v & 0xFF), UInt8((v >> 8) & 0xFF), UInt8((v >> 16) & 0xFF), UInt8((v >> 24) & 0xFF)])
        }

        var local = Data()
        local.append(u32(0x0403_4B50))
        local.append(u16(20))
        local.append(u16(0))
        local.append(u16(8)) // DEFLATE
        local.append(u16(0))
        local.append(u16(0))
        local.append(u32(0)) // CRC ignored by ZipReader
        local.append(u32(UInt32(compData.count)))
        local.append(u32(claimed))
        local.append(u16(UInt16(nameBytes.count)))
        local.append(u16(0))
        local.append(nameBytes)
        local.append(compData)

        let cdOffset = UInt32(local.count)
        var cd = Data()
        cd.append(u32(0x0201_4B50))
        cd.append(u16(20))
        cd.append(u16(20))
        cd.append(u16(0))
        cd.append(u16(8))
        cd.append(u16(0))
        cd.append(u16(0))
        cd.append(u32(0))
        cd.append(u32(UInt32(compData.count)))
        cd.append(u32(claimed))
        cd.append(u16(UInt16(nameBytes.count)))
        cd.append(u16(0))
        cd.append(u16(0))
        cd.append(u16(0))
        cd.append(u16(0))
        cd.append(u32(0))
        cd.append(u32(0)) // local header offset = 0
        cd.append(nameBytes)

        var eocd = Data()
        eocd.append(u32(0x0605_4B50))
        eocd.append(u16(0))
        eocd.append(u16(0))
        eocd.append(u16(1))
        eocd.append(u16(1))
        eocd.append(u32(UInt32(cd.count)))
        eocd.append(u32(cdOffset))
        eocd.append(u16(0))

        return local + cd + eocd
    }

    func testForgedHugeUncompressedSizeDoesNotAllocateGigabytesAndReadsActualBytes() throws {
        let expected = Data("Hello streaming ZipReader!".utf8)
        // 伪造 1.5 GB 的 uncompressedSize，实际只有 26 字节
        let archive = makeDeflateZip(name: "word/document.xml", raw: expected, claimedUncompressedSize: 1_500_000_000)
        let reader = try ZipReader(data: archive)
        XCTAssertEqual(reader.read("word/document.xml"), expected)
    }

    func testZipBombWithForgedTinyHeaderAbortsAtBudgetLimit() throws {
        let payload = Data(repeating: 0x41, count: 200_000)
        // 伪造 uncompressedSize = 64，实际解压 200 KB，限制整包预算为 100 KB
        let archive = makeDeflateZip(name: "word/document.xml", raw: payload, claimedUncompressedSize: 64)
        let reader = try ZipReader(data: archive, maxTotalBytes: 100_000)
        XCTAssertNil(reader.read("word/document.xml"))
    }
}
#endif
