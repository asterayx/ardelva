"""Read JSON on stdin. Units never mix and an unknown observation never becomes zero."""
import json,sys
from decimal import Decimal

def number(x):
    v=Decimal(str(x))
    if not v.is_finite() or v<0: raise ValueError("non-negative finite quantities required")
    return v

def calculate(spec):
    mode=spec["mode"]
    if mode not in ("nutrients","cost","shopping"):raise ValueError(mode)
    totals={}
    for i,r in enumerate(spec["rows"]):
        key=(r["item"], r["unit"]) if mode!="cost" else ("total",r["currency"])
        total,missing=totals.setdefault(key,[None,[]])
        if mode=="nutrients":
            if r.get("grams") is None or r.get("per100") is None:
                missing.append(i);continue
            waste=number(r.get("wastePercent",0))
            if waste>100:raise ValueError("wastePercent")
            value=number(r["grams"])*(100-waste)*number(r["per100"])/10000
        elif mode=="cost":value=number(r["quantity"])*number(r["price"])
        else:value=number(r["quantity"])
        totals[key][0]=value if total is None else total+value
    output=[]
    for (item,unit),(v,missing) in totals.items():
        if mode=="shopping":v=max(Decimal(0),v-number(spec.get("stock",{}).get(item+"/"+unit,0)))
        output.append(dict(item=item,unit=unit,knownSubtotal=str(v) if v is not None else None,
            total=None if missing else str(v),missingRows=missing))
    return output

if __name__=="__main__":print(json.dumps(calculate(json.load(sys.stdin)),ensure_ascii=False))
