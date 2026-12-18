import Foundation

/// 本地 PDF 的品牌选择：IO 在 Swift，规则在服务器共用的 brandChoice.ts。
@MainActor
enum NoteBrandSelection {
    struct Publication: Codable {
        var rev: Int
        var brand: BrandSettings
        var allowPersonal: Bool
        var required: Bool
    }
    struct Candidate: Codable { var id: String; var publication: Publication }
    struct Choice: Codable { var id: String; var brand: BrandSettings? }
    struct Reply { var status: Int; var data: Data }
    private struct Lookup: Decodable { var orgs: [String]? }
    private struct Organization: Decodable { var id: String }
    private struct Organizations: Decodable { var orgs: [Organization] }

    static func select(_ settings: AppSettings, candidates: [Candidate]) throws -> Choice {
        guard let choice = try JSCore.tryCall("brand.selectPersonal", settings, candidates, as: Choice.self) else {
            throw unavailable()
        }
        return choice
    }

    static func resolve(_ settings: AppSettings, read: ((String) async throws -> Reply)?) async throws -> Choice {
        guard let plan = try JSCore.tryCall("brand.lookup", settings, as: Lookup.self) else { throw unavailable() }
        // 无云端账号时没有组织；个人品牌仍可完全离线使用。
        guard let read else { return try select(settings, candidates: []) }
        let ids: [String]
        if let known = plan.orgs { ids = known }
        else {
            let reply = try await read("/orgs")
            if reply.status == 404 { return try select(settings, candidates: []) }
            guard reply.status == 200 else { throw unavailable() }
            ids = try JSONDecoder().decode(Organizations.self, from: reply.data).orgs.map(\.id)
        }
        var candidates: [Candidate] = []
        for id in Set(ids).sorted() {
            let segment = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? ""
            let reply = try await read("/o/\(segment)/brand")
            if reply.status == 403 || reply.status == 404 { continue }
            // An incomplete list must never make multiple organizations look unique.
            guard reply.status == 200 else { throw unavailable() }
            candidates.append(Candidate(id: id, publication: try JSONDecoder().decode(Publication.self, from: reply.data)))
        }
        return try select(settings, candidates: candidates)
    }

    static func unavailable() -> NSError {
        NSError(domain: "NoteBrandSelection", code: 1,
                userInfo: [NSLocalizedDescriptionKey: String(localized: "无法读取组织品牌")])
    }
}
