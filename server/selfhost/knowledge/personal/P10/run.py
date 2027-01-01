"""Route lower bounds, instant conversion and unconverted budgets."""

import json, sys, math
from datetime import datetime
from decimal import Decimal
from zoneinfo import ZoneInfo


def calculate(data):
    mode = data["mode"]
    if mode == "time":
        t = datetime.fromisoformat(data["instant"])
        if t.tzinfo is None:
            raise ValueError("include UTC offset")
        return {z: t.astimezone(ZoneInfo(z)).isoformat() for z in data["zones"]}
    if mode == "distance":
        points = data["points"]
        if len(points) < 2:
            raise ValueError("route needs two points")
        for lat, lon in points:
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError("latitude or longitude")
        legs = []
        for (a, b), (c, d) in zip(points, points[1:]):
            a, b, c, d = map(math.radians, (a, b, c, d))
            h = math.sin((c - a) / 2) ** 2 + math.cos(a) * math.cos(c) * math.sin((d - b) / 2) ** 2
            legs.append(12742.0176 * math.asin(math.sqrt(min(1, h))))
        return {"km": round(sum(legs), 2), "legs": [round(x, 2) for x in legs]}
    if mode != "budget":
        raise ValueError(mode)
    cost = {}
    for row in data["rows"]:
        price, qty = map(lambda x: Decimal(str(x)), (row["price"], row["quantity"]))
        if not price.is_finite() or not qty.is_finite() or min(price, qty) < 0:
            raise ValueError("price or quantity")
        currency = row["currency"]
        cost[currency] = cost.get(currency, 0) + price * qty
    return {k: str(v) for k, v in cost.items()}


if __name__ == "__main__":
    print(json.dumps(calculate(json.load(sys.stdin)), ensure_ascii=False))
