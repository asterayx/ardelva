import Foundation
import CoreLocation
import MapKit

// MARK: - 设备定位

/// 一次性获取当前位置（使用期间授权）。
@MainActor
final class LocationService: NSObject, CLLocationManagerDelegate {
    static let shared = LocationService()

    private let manager = CLLocationManager()
    private var authWaiters: [CheckedContinuation<CLAuthorizationStatus, Never>] = []
    private var locationWaiters: [CheckedContinuation<CLLocation, Error>] = []

    override private init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    }

    func current() async throws -> CLLocation {
        if let l = manager.location, -l.timestamp.timeIntervalSinceNow < 120, l.horizontalAccuracy <= 200 {
            return l
        }
        var status = manager.authorizationStatus
        if status == .notDetermined {
            status = await withCheckedContinuation { c in
                authWaiters.append(c)
                manager.requestWhenInUseAuthorization()
            }
        }
        guard status == .authorizedWhenInUse || status == .authorizedAlways else {
            throw ToolError.message("没有位置权限。请告诉用户到 设置 > 隐私与安全性 > 定位服务 中允许本 App 使用位置，或者直接说出所在地点。")
        }
        return try await withCheckedThrowingContinuation { c in
            locationWaiters.append(c)
            if locationWaiters.count == 1 { manager.requestLocation() }
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ m: CLLocationManager) {
        let s = m.authorizationStatus
        Task { @MainActor in
            guard s != .notDetermined else { return }
            let ws = self.authWaiters
            self.authWaiters = []
            ws.forEach { $0.resume(returning: s) }
        }
    }

    nonisolated func locationManager(_ m: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let l = locations.last else { return }
        Task { @MainActor in self.finish(.success(l)) }
    }

    nonisolated func locationManager(_ m: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in self.finish(.failure(ToolError.message("定位失败：\(error.localizedDescription)"))) }
    }

    private func finish(_ r: Result<CLLocation, Error>) {
        let ws = locationWaiters
        locationWaiters = []
        ws.forEach { $0.resume(with: r) }
    }

    /// 坐标 → 中文地址（Apple 地理编码，不需要密钥）
    static func address(of loc: CLLocation) async -> String? {
        guard let p = try? await CLGeocoder().reverseGeocodeLocation(loc, preferredLocale: Locale(identifier: "zh_CN")).first
        else { return nil }
        return format(p)
    }

    nonisolated static func format(_ p: CLPlacemark) -> String {
        var parts: [String] = []
        for s in [p.country, p.administrativeArea, p.locality, p.subLocality, p.thoroughfare, p.subThoroughfare, p.name] {
            if let s, !s.isEmpty, !parts.contains(s) { parts.append(s) }
        }
        return parts.joined(separator: " ")
    }
}

// MARK: - 地点搜索 / 地理编码

struct Place {
    var name: String
    var address: String = ""
    var latitude: Double
    var longitude: Double
    var distance: Double?
    var phone: String?
    var url: String?
    var category: String?
    var rating: Double?

    func line(_ i: Int) -> String {
        var s = "\(i). \(name)"
        if let category, !category.isEmpty { s += "（\(category)）" }
        if !address.isEmpty { s += "\n   地址：\(address)" }
        if let distance { s += "\n   距离：约 \(distance >= 1000 ? String(format: "%.1f 公里", distance / 1000) : "\(Int(distance)) 米")" }
        if let rating { s += "\n   评分：\(rating)" }
        if let phone, !phone.isEmpty { s += "\n   电话：\(phone)" }
        if let url, !url.isEmpty { s += "\n   链接：\(url)" }
        s += String(format: "\n   坐标：%.6f, %.6f", latitude, longitude)
        return s
    }
}

enum MapsClient {
    /// 在 near 附近（WGS84）搜索地点；near 为空时全局搜索
    static func search(_ query: String, near: CLLocation?, radius: Double, count: Int,
                       cfg: ServiceConfig?, key: String) async throws -> [Place] {
        switch cfg?.kind {
        case .amap?: return try await amapSearch(query, near: near, radius: radius, count: count, key: key)
        case .googleMaps?: return try await googleSearch(query, near: near, radius: radius, count: count, key: key)
        default: return try await appleSearch(query, near: near, radius: radius, count: count)
        }
    }

    static func geocode(_ address: String, cfg: ServiceConfig?, key: String) async throws -> [Place] {
        switch cfg?.kind {
        case .amap?: return try await amapGeocode(address, key: key)
        case .googleMaps?: return try await googleGeocode(address, key: key)
        default:
            let ps = try await CLGeocoder().geocodeAddressString(address, in: nil, preferredLocale: Locale(identifier: "zh_CN"))
            return ps.compactMap { p in
                guard let c = p.location?.coordinate else { return nil }
                return Place(name: p.name ?? address, address: LocationService.format(p),
                             latitude: c.latitude, longitude: c.longitude)
            }
        }
    }

    /// 返回结果用的坐标系说明
    static func coordinateNote(_ cfg: ServiceConfig?) -> String {
        switch cfg?.kind {
        case .amap?: return "坐标为 GCJ-02（国内地图通用）"
        case .googleMaps?: return "坐标为 WGS84"
        default: return "坐标来自 Apple 地图"
        }
    }

    // Apple MapKit

    private static func appleSearch(_ q: String, near: CLLocation?, radius: Double, count: Int) async throws -> [Place] {
        let req = MKLocalSearch.Request()
        req.naturalLanguageQuery = q
        if let near {
            req.region = MKCoordinateRegion(center: near.coordinate, latitudinalMeters: radius * 2, longitudinalMeters: radius * 2)
        }
        let resp = try await MKLocalSearch(request: req).start()
        return resp.mapItems.prefix(count).map { item in
            let c = item.placemark.coordinate
            return Place(name: item.name ?? q,
                         address: LocationService.format(item.placemark),
                         latitude: c.latitude, longitude: c.longitude,
                         distance: near.map { CLLocation(latitude: c.latitude, longitude: c.longitude).distance(from: $0) },
                         phone: item.phoneNumber, url: item.url?.absoluteString,
                         category: item.pointOfInterestCategory.map(categoryName))
        }
    }

    private static func categoryName(_ c: MKPointOfInterestCategory) -> String {
        let map: [MKPointOfInterestCategory: String] = [
            .restaurant: "餐厅", .cafe: "咖啡", .bakery: "面包店", .hotel: "酒店", .hospital: "医院",
            .pharmacy: "药店", .parking: "停车场", .gasStation: "加油站", .evCharger: "充电站",
            .store: "商店", .foodMarket: "超市", .publicTransport: "公共交通", .airport: "机场",
            .bank: "银行", .atm: "ATM", .school: "学校", .university: "大学", .museum: "博物馆",
            .park: "公园", .movieTheater: "电影院", .fitnessCenter: "健身房", .library: "图书馆",
        ]
        return map[c] ?? c.rawValue.replacingOccurrences(of: "MKPOICategory", with: "")
    }

    // 高德 Web 服务 https://lbs.amap.com/api/webservice/summary

    private static func amapGet(_ path: String, _ items: [String: String], key: String) async throws -> [String: Any] {
        guard !key.isEmpty else { throw ToolError.message("高德地图需要 Key，请到 设置 > 地图与位置 中填写。") }
        var comps = URLComponents(string: "https://restapi.amap.com" + path)!
        comps.queryItems = (items.merging(["key": key, "output": "JSON"]) { a, _ in a })
            .map { URLQueryItem(name: $0.key, value: $0.value) }
        var req = URLRequest(url: comps.url!)
        req.timeoutInterval = 20
        let obj = try await HTTPUtil.sendJSON(req)
        guard obj["status"] as? String == "1" else {
            throw ToolError.message("高德接口错误：\(obj["info"] as? String ?? JSONText.string(obj))")
        }
        return obj
    }

    private static func lnglat(_ s: String?) -> (Double, Double)? {
        let p = (s ?? "").split(separator: ",").compactMap { Double($0) }
        return p.count == 2 ? (p[1], p[0]) : nil
    }

    private static func amapSearch(_ q: String, near: CLLocation?, radius: Double, count: Int, key: String) async throws -> [Place] {
        var params = ["keywords": q, "page_size": "\(min(count, 25))", "show_fields": "business"]
        let path: String
        if let near {
            let g = CoordConvert.wgs84ToGcj02(near.coordinate)
            params["location"] = String(format: "%.6f,%.6f", g.longitude, g.latitude)
            params["radius"] = "\(Int(min(max(radius, 100), 50000)))"
            params["sortrule"] = "distance"
            path = "/v5/place/around"
        } else {
            path = "/v5/place/text"
        }
        let obj = try await amapGet(path, params, key: key)
        return (obj["pois"] as? [[String: Any]] ?? []).compactMap { p in
            guard let (lat, lng) = lnglat(p["location"] as? String) else { return nil }
            let area = [p["pname"], p["cityname"], p["adname"]].compactMap { $0 as? String }
            let biz = p["business"] as? [String: Any]
            return Place(name: p["name"] as? String ?? q,
                         address: (area + [p["address"] as? String ?? ""]).filter { !$0.isEmpty }.joined(separator: " "),
                         latitude: lat, longitude: lng,
                         distance: (p["distance"] as? String).flatMap(Double.init),
                         phone: biz?["tel"] as? String,
                         category: (p["type"] as? String)?.split(separator: ";").last.map(String.init),
                         rating: (biz?["rating"] as? String).flatMap(Double.init))
        }
    }

    private static func amapGeocode(_ address: String, key: String) async throws -> [Place] {
        let obj = try await amapGet("/v3/geocode/geo", ["address": address], key: key)
        return (obj["geocodes"] as? [[String: Any]] ?? []).compactMap { g in
            guard let (lat, lng) = lnglat(g["location"] as? String) else { return nil }
            let addr = g["formatted_address"] as? String ?? address
            return Place(name: addr, address: addr, latitude: lat, longitude: lng)
        }
    }

    // Google Maps Platform

    private static func googleSearch(_ q: String, near: CLLocation?, radius: Double, count: Int, key: String) async throws -> [Place] {
        guard !key.isEmpty else { throw ToolError.message("Google Maps 需要 API Key，请到 设置 > 地图与位置 中填写。") }
        var req = URLRequest(url: URL(string: "https://places.googleapis.com/v1/places:searchText")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 20
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(key, forHTTPHeaderField: "X-Goog-Api-Key")
        req.setValue("places.displayName,places.formattedAddress,places.location,places.nationalPhoneNumber,places.websiteUri,places.rating,places.primaryTypeDisplayName,places.googleMapsUri",
                     forHTTPHeaderField: "X-Goog-FieldMask")
        var body: [String: Any] = ["textQuery": q, "pageSize": min(count, 20), "languageCode": "zh-CN"]
        if let near {
            body["locationBias"] = ["circle": [
                "center": ["latitude": near.coordinate.latitude, "longitude": near.coordinate.longitude],
                "radius": min(max(radius, 100), 50000),
            ]]
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let obj = try await HTTPUtil.sendJSON(req)
        return (obj["places"] as? [[String: Any]] ?? []).compactMap { p in
            guard let loc = p["location"] as? [String: Any],
                  let lat = loc["latitude"] as? Double, let lng = loc["longitude"] as? Double else { return nil }
            return Place(name: (p["displayName"] as? [String: Any])?["text"] as? String ?? q,
                         address: p["formattedAddress"] as? String ?? "",
                         latitude: lat, longitude: lng,
                         distance: near.map { CLLocation(latitude: lat, longitude: lng).distance(from: $0) },
                         phone: p["nationalPhoneNumber"] as? String,
                         url: (p["websiteUri"] as? String) ?? (p["googleMapsUri"] as? String),
                         category: (p["primaryTypeDisplayName"] as? [String: Any])?["text"] as? String,
                         rating: p["rating"] as? Double)
        }
    }

    private static func googleGeocode(_ address: String, key: String) async throws -> [Place] {
        guard !key.isEmpty else { throw ToolError.message("Google Maps 需要 API Key。") }
        var comps = URLComponents(string: "https://maps.googleapis.com/maps/api/geocode/json")!
        comps.queryItems = [URLQueryItem(name: "address", value: address), URLQueryItem(name: "key", value: key),
                            URLQueryItem(name: "language", value: "zh-CN")]
        let obj = try await HTTPUtil.sendJSON(URLRequest(url: comps.url!))
        if let s = obj["status"] as? String, s != "OK", s != "ZERO_RESULTS" {
            throw ToolError.message("Google 地理编码错误：\(s) \(obj["error_message"] as? String ?? "")")
        }
        return (obj["results"] as? [[String: Any]] ?? []).compactMap { r in
            guard let loc = (r["geometry"] as? [String: Any])?["location"] as? [String: Any],
                  let lat = loc["lat"] as? Double, let lng = loc["lng"] as? Double else { return nil }
            let addr = r["formatted_address"] as? String ?? address
            return Place(name: addr, address: addr, latitude: lat, longitude: lng)
        }
    }

    // MARK: 路程时间（Apple 地图，不需要密钥）

    struct ETA {
        var travelTime: TimeInterval
        var distance: Double
        var arrival: Date
        var destinationName: String
    }

    static func eta(to destination: String, from origin: String?, mode: MKDirectionsTransportType,
                    depart: Date?, near: CLLocation?) async throws -> ETA {
        func find(_ q: String) async throws -> MKMapItem {
            let req = MKLocalSearch.Request()
            req.naturalLanguageQuery = q
            if let near { req.region = MKCoordinateRegion(center: near.coordinate, latitudinalMeters: 100_000, longitudinalMeters: 100_000) }
            guard let item = try await MKLocalSearch(request: req).start().mapItems.first else {
                throw ToolError.message("找不到地点：\(q)")
            }
            return item
        }
        let req = MKDirections.Request()
        if let origin { req.source = try await find(origin) } else { req.source = MKMapItem.forCurrentLocation() }
        let dest = try await find(destination)
        req.destination = dest
        req.transportType = mode
        if let depart { req.departureDate = depart }
        let r = try await MKDirections(request: req).calculateETA()
        return ETA(travelTime: r.expectedTravelTime, distance: r.distance, arrival: r.expectedArrivalDate,
                   destinationName: dest.name ?? destination)
    }
}

// MARK: - 坐标系转换

/// WGS84（GPS）→ GCJ-02（国内地图），境外坐标不转换
enum CoordConvert {
    private static let a = 6378245.0
    private static let ee = 0.00669342162296594323

    static func outOfChina(_ c: CLLocationCoordinate2D) -> Bool {
        c.longitude < 72.004 || c.longitude > 137.8347 || c.latitude < 0.8293 || c.latitude > 55.8271
    }

    static func wgs84ToGcj02(_ c: CLLocationCoordinate2D) -> CLLocationCoordinate2D {
        if outOfChina(c) { return c }
        var dLat = transformLat(c.longitude - 105.0, c.latitude - 35.0)
        var dLng = transformLng(c.longitude - 105.0, c.latitude - 35.0)
        let radLat = c.latitude / 180.0 * .pi
        var magic = sin(radLat)
        magic = 1 - ee * magic * magic
        let sqrtMagic = sqrt(magic)
        dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * .pi)
        dLng = (dLng * 180.0) / (a / sqrtMagic * cos(radLat) * .pi)
        return CLLocationCoordinate2D(latitude: c.latitude + dLat, longitude: c.longitude + dLng)
    }

    private static func transformLat(_ x: Double, _ y: Double) -> Double {
        var r = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * sqrt(abs(x))
        r += (20.0 * sin(6.0 * x * .pi) + 20.0 * sin(2.0 * x * .pi)) * 2.0 / 3.0
        r += (20.0 * sin(y * .pi) + 40.0 * sin(y / 3.0 * .pi)) * 2.0 / 3.0
        r += (160.0 * sin(y / 12.0 * .pi) + 320 * sin(y * .pi / 30.0)) * 2.0 / 3.0
        return r
    }

    private static func transformLng(_ x: Double, _ y: Double) -> Double {
        var r = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * sqrt(abs(x))
        r += (20.0 * sin(6.0 * x * .pi) + 20.0 * sin(2.0 * x * .pi)) * 2.0 / 3.0
        r += (20.0 * sin(x * .pi) + 40.0 * sin(x / 3.0 * .pi)) * 2.0 / 3.0
        r += (150.0 * sin(x / 12.0 * .pi) + 300.0 * sin(x / 30.0 * .pi)) * 2.0 / 3.0
        return r
    }
}
