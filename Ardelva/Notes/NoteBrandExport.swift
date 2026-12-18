import UIKit

/// 只解析当前导出所需的品牌和浅色 Logo；组织模板每次导出核对当前权限。
@MainActor
enum NoteBrandExport {
    struct Source { var brand: BrandSettings?; var logo: UIImage? }

    static func resolve(_ settings: AppSettings, api: CloudAPI?) async throws -> Source {
        let read: ((String) async throws -> NoteBrandSelection.Reply)? = api.map { api in
            { path in
                do { return .init(status: 200, data: try await api.raw("GET", path, timeout: 20)) }
                catch CloudError.http(let status, _) { return .init(status: status, data: Data()) }
            }
        }
        let choice = try await NoteBrandSelection.resolve(settings, read: read)
        guard let brand = choice.brand else { return Source(brand: nil, logo: nil) }
        guard let ref = brand.logo.light else { return Source(brand: brand, logo: nil) }
        if choice.id == "personal" {
            // 设置同步已经缓存的个人 Logo 可在离线时使用。
            if let image = BrandLogos.image(ref) { return Source(brand: brand, logo: image) }
            if let api { await BrandLogos.sync(brand, api: api) }
            return Source(brand: brand, logo: BrandLogos.image(ref))
        }
        guard let api else { throw NoteBrandSelection.unavailable() }
        let data = try await api.raw("GET", "/o/\(CloudAPI.segment(choice.id))/brand/logo/\(CloudAPI.segment(ref.hash))", timeout: 20)
        guard let logo = await BrandLogos.image(ref, data: data) else { throw NoteBrandSelection.unavailable() }
        return Source(brand: brand, logo: logo)
    }
}
