"""WDI bulk adapter. Preserve the original number and report the display scale separately."""

import csv
from decimal import ROUND_HALF_EVEN, Decimal
from io import TextIOWrapper
from zipfile import ZipFile

SERIES = {
    "Population": "SP.POP.TOTL SP.POP.GROW SP.POP.DPND SP.POP.0014.TO.ZS SP.POP.1564.TO.ZS SP.POP.65UP.TO.ZS SP.URB.TOTL SP.URB.TOTL.IN.ZS SP.URB.GROW SP.RUR.TOTL SP.DYN.LE00.IN SP.DYN.TFRT.IN SL.TLF.TOTL.IN SL.TLF.CACT.ZS SL.TLF.TOTL.FE.ZS SL.UEM.TOTL.ZS SL.UEM.1524.ZS SL.EMP.TOTL.SP.ZS SL.EMP.INDU.ZS SL.EMP.SERV.ZS",
    "GDP": "NY.GDP.MKTP.CD NY.GDP.MKTP.KD NY.GDP.MKTP.KD.ZG NY.GDP.PCAP.CD NY.GDP.PCAP.KD NY.GDP.PCAP.KD.ZG NY.GDP.MKTP.PP.CD NY.GDP.PCAP.PP.CD NY.GNP.MKTP.CD NY.GNP.PCAP.CD NY.GNS.ICTR.ZS NY.GDP.DEFL.KD.ZG FP.CPI.TOTL.ZG FP.CPI.TOTL PA.NUS.FCRF PA.NUS.PPP NE.CON.PRVT.CD NE.CON.PRVT.ZS NE.CON.GOVT.ZS NE.CON.TOTL.ZS",
    "Trade": "NE.TRD.GNFS.ZS NE.EXP.GNFS.CD NE.EXP.GNFS.ZS NE.EXP.GNFS.KD.ZG NE.IMP.GNFS.CD NE.IMP.GNFS.ZS NE.IMP.GNFS.KD.ZG TX.VAL.MRCH.CD.WT TM.VAL.MRCH.CD.WT TX.VAL.MANF.ZS.UN TM.VAL.MANF.ZS.UN TX.VAL.TECH.CD TX.VAL.TECH.MF.ZS TX.VAL.ICTG.ZS.UN TM.VAL.ICTG.ZS.UN BX.GSR.CCIS.CD BX.GSR.NFSV.CD BM.GSR.NFSV.CD BN.CAB.XOKA.GD.ZS TG.VAL.TOTL.GD.ZS",
    "Industry": "NV.IND.TOTL.CD NV.IND.TOTL.ZS NV.IND.TOTL.KD.ZG NV.IND.MANF.CD NV.IND.MANF.ZS NV.IND.MANF.KD.ZG NV.SRV.TOTL.CD NV.SRV.TOTL.ZS NV.SRV.TOTL.KD.ZG NV.AGR.TOTL.CD NV.AGR.TOTL.ZS NV.AGR.TOTL.KD.ZG NV.MNF.TECH.ZS.UN SL.GDP.PCAP.EM.KD SL.IND.EMPL.ZS SL.SRV.EMPL.ZS",
    "Infrastructure": "IT.NET.USER.ZS IT.NET.BBND IT.NET.BBND.P2 IT.CEL.SETS IT.CEL.SETS.P2 IT.MLT.MAIN IT.MLT.MAIN.P2 IT.NET.SECR IT.NET.SECR.P6 IS.AIR.PSGR IS.AIR.GOOD.MT.K1 IS.SHP.GOOD.TU IS.RRS.TOTL.KM IS.RRS.GOOD.MT.K6 LP.LPI.OVRL.XQ LP.LPI.INFR.XQ",
    "Investment": "BX.KLT.DINV.CD.WD BX.KLT.DINV.WD.GD.ZS BM.KLT.DINV.CD.WD BM.KLT.DINV.WD.GD.ZS NE.GDI.TOTL.ZS NE.GDI.FTOT.ZS NE.GDI.FTOT.CD FS.AST.PRVT.GD.ZS FD.AST.PRVT.GD.ZS CM.MKT.LCAP.CD CM.MKT.LCAP.GD.ZS CM.MKT.LDOM.NO CM.MKT.TRAD.GD.ZS FR.INR.LEND FR.INR.RINR FB.CBK.BRCH.P5 IC.BUS.NREG IC.BUS.NDNS.ZS",
    "Education": "SE.PRM.ENRR SE.SEC.ENRR SE.TER.ENRR SE.TER.ENRR.FE SE.ADT.LITR.ZS SE.ADT.1524.LT.ZS SE.XPD.TOTL.GD.ZS SE.PRM.CMPT.ZS SE.PRM.ENRL.TC.ZS SE.SEC.ENRL.TC.ZS GB.XPD.RSDV.GD.ZS SP.POP.SCIE.RD.P6 IP.PAT.RESD IP.PAT.NRES IP.JRN.ARTC.SC SL.TLF.ADVN.ZS",
    "Energy": "EG.ELC.ACCS.ZS EG.ELC.ACCS.RU.ZS EG.ELC.ACCS.UR.ZS EG.USE.ELEC.KH.PC EG.USE.PCAP.KG.OE EG.FEC.RNEW.ZS EG.ELC.RNEW.ZS EG.ELC.FOSL.ZS EG.ELC.HYRO.ZS EG.ELC.NUCL.ZS EG.ELC.COAL.ZS EG.ELC.NGAS.ZS EG.ELC.LOSS.ZS EG.IMP.CONS.ZS EG.EGY.PRIM.PP.KD EG.USE.COMM.FO.ZS",
}


def build(pkg, path):
    with ZipFile(path) as archive:

        def rows(file):
            return csv.DictReader(TextIOWrapper(archive.open(file + ".csv"), encoding="utf-8-sig"))

        groups = {k: g for g, keys in SERIES.items() for k in keys.split()}
        series = {
            r["Series Code"]: r
            for r in rows("WDISeries")
            if r["Series Code"] in groups
            and r["License Type"] == "CC BY-4.0"
            and r["Periodicity"] == "Annual"
        }
        if not 100 <= len(series) <= 200:
            raise ValueError(f"WDI licensed indicator count {len(series)}")
        countries = {r["Country Code"]: r for r in rows("WDICountry")}
        # Some vintages include INX in WDICSV but omit it in WDICountry.
        if "INX" not in countries:
            name = next((r["Country Name"] for r in rows("WDICSV") if r["Country Code"] == "INX"), None)
            if name:
                countries["INX"] = {"Short Name": name, "Region": "", "Income Group": ""}
        pkg.table(
            "Economies",
            "economy name region income groupType",
            (
                (
                    k,
                    r["Short Name"],
                    r["Region"],
                    r["Income Group"],
                    "economy" if r["Region"] else "aggregate",
                )
                for k, r in countries.items()
            ),
            unique=["economy"],
        )
        pkg.table(
            "Indicators",
            "indicator name topic definition unit source license",
            (
                (
                    k,
                    r["Indicator Name"],
                    groups[k],
                    r["Long definition"],
                    r["Unit of measure"] or r["Indicator Name"],
                    r["Source"],
                    r["License Type"],
                )
                for k, r in series.items()
            ),
            unique=["indicator"],
        )

        def observations():
            for r in rows("WDICSV"):
                k, c = r["Indicator Code"], r["Country Code"]
                if k not in series:
                    continue
                kind = "economy" if countries[c]["Region"] else "aggregate"
                for year, v in r.items():
                    if year.isdigit() and int(year) >= 2000:
                        # One common scale for sums. Keep exact text for high-precision work.
                        number = Decimal(v) if v else None
                        yield (
                            c,
                            k,
                            year,
                            kind,
                            groups[k],
                            v,
                            number.quantize(Decimal("0.0001"), ROUND_HALF_EVEN) if v else None,
                        )

        pkg.table(
            "Observations",
            "economy indicator year:i groupType topic raw value:4",
            observations(),
            indexes=[["indicator", "year", "groupType"], ["economy", "indicator"], ["topic"]],
        )
        pkg.note(
            "Indicator Definitions.md",
            "\n\n".join(
                f"**{k}** {r['Indicator Name']}\n\n{r['Long definition']}" for k, r in series.items()
            ),
        )
        pkg.note(
            "Data Dictionary.md",
            "Join Observations to Economies or Indicators using economy or indicator. Filter groupType = economy before aggregating. Missing is NULL. raw is authoritative. value is rounded to four decimals, ties to even. Use raw for greater precision. Units and methodology vary by indicator. Source vintage is the offline WDI release in SOURCES.",
        )
        pkg.note(
            "Source Index.md",
            "\n\n".join(
                f"[{k}](https://data.worldbank.org/indicator/{k}) — {r['Source']}" for k, r in series.items()
            ),
        )
        for group in SERIES:
            pkg.note(
                group + ".md",
                pkg.view(
                    "Observations",
                    dict(
                        filters=[
                            dict(column="topic", op="eq", value=group),
                            dict(column="groupType", op="eq", value="economy"),
                        ]
                    ),
                    group,
                ),
            )
