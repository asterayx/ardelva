import Foundation

/// 写 ZIP（只用 stored 不压缩）。Office 文档就是 ZIP 包，存储方式完全合法。
struct ZipWriter {
    private var body = Data()
    private var central = Data()
    private var count: UInt16 = 0

    mutating func add(_ name: String, _ data: Data) {
        let nameData = Data(name.utf8)
        let crc = Self.crc32(data)
        let offset = UInt32(body.count)
        let (time, date) = Self.dosTime(Date())

        var local = Data()
        local.le32(0x04034b50)
        local.le16(20)          // 解压所需版本
        local.le16(0x0800)      // 文件名为 UTF-8
        local.le16(0)           // stored
        local.le16(time); local.le16(date)
        local.le32(crc)
        local.le32(UInt32(data.count)); local.le32(UInt32(data.count))
        local.le16(UInt16(nameData.count)); local.le16(0)
        local.append(nameData)
        body.append(local)
        body.append(data)

        var c = Data()
        c.le32(0x02014b50)
        c.le16(20); c.le16(20)
        c.le16(0x0800); c.le16(0)
        c.le16(time); c.le16(date)
        c.le32(crc)
        c.le32(UInt32(data.count)); c.le32(UInt32(data.count))
        c.le16(UInt16(nameData.count))
        c.le16(0); c.le16(0); c.le16(0); c.le16(0)
        c.le32(0)
        c.le32(offset)
        c.append(nameData)
        central.append(c)
        count += 1
    }

    mutating func add(_ name: String, _ text: String) { add(name, Data(text.utf8)) }

    func finish() -> Data {
        var out = body
        out.append(central)
        var end = Data()
        end.le32(0x06054b50)
        end.le16(0); end.le16(0)
        end.le16(count); end.le16(count)
        end.le32(UInt32(central.count))
        end.le32(UInt32(body.count))
        end.le16(0)
        out.append(end)
        return out
    }

    private static let table: [UInt32] = (0..<256).map { n -> UInt32 in
        var c = UInt32(n)
        for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB88320 ^ (c >> 1) : c >> 1 }
        return c
    }

    static func crc32(_ data: Data) -> UInt32 {
        var c: UInt32 = 0xFFFFFFFF
        for b in data { c = table[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8) }
        return c ^ 0xFFFFFFFF
    }

    private static func dosTime(_ d: Date) -> (UInt16, UInt16) {
        let c = Calendar(identifier: .gregorian).dateComponents([.year, .month, .day, .hour, .minute, .second], from: d)
        // 分开写（一个长式子里又有 ?? 又有位运算，Linux 上的编译器推不出类型）
        let hour: Int = c.hour ?? 0, minute: Int = c.minute ?? 0, second: Int = c.second ?? 0
        let year: Int = max(0, (c.year ?? 1980) - 1980), month: Int = c.month ?? 1, day: Int = c.day ?? 1
        let time: Int = (hour << 11) | (minute << 5) | (second / 2)
        let date: Int = (year << 9) | (month << 5) | day
        return (UInt16(time), UInt16(date))
    }
}

private extension Data {
    mutating func le16(_ v: UInt16) { append(UInt8(v & 0xFF)); append(UInt8(v >> 8)) }
    mutating func le32(_ v: UInt32) { for s in stride(from: 0, to: 32, by: 8) { append(UInt8((v >> UInt32(s)) & 0xFF)) } }
}
