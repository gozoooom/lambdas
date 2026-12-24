"""Build zipCounty.json: {zcta: [primaryCountyFips, lat, lng]} from Census 2020 files.
Primary county = the county holding the largest AREALAND_PART of the ZCTA (ties: larger water part).
usage: python3 -I build_zip_county.py <rel.txt> <gazetteer.txt> <out.json>"""
import json, sys
rel, gaz, out = sys.argv[1:4]
best = {}
with open(rel, encoding="utf-8-sig") as f:
    hdr = f.readline().rstrip("\n").split("|")
    iz, ic, il, iw = hdr.index("GEOID_ZCTA5_20"), hdr.index("GEOID_COUNTY_20"), hdr.index("AREALAND_PART"), hdr.index("AREAWATER_PART")
    for line in f:
        p = line.rstrip("\n").split("|")
        z, c = p[iz], p[ic]
        if not z or not c: continue
        key = (int(p[il] or 0), int(p[iw] or 0))
        if z not in best or key > best[z][0]: best[z] = (key, c)
coords = {}
with open(gaz, encoding="utf-8-sig") as f:
    hdr = [h.strip() for h in f.readline().split("\t")]
    ig, ila, ilo = hdr.index("GEOID"), hdr.index("INTPTLAT"), hdr.index("INTPTLONG")
    for line in f:
        p = [x.strip() for x in line.split("\t")]
        coords[p[ig]] = (round(float(p[ila]), 3), round(float(p[ilo]), 3))
data = {}
missing = 0
for z in sorted(best):
    c = best[z][1]
    if z in coords: data[z] = [c, *coords[z]]
    else: data[z] = [c, None, None]; missing += 1
with open(out, "w") as f:
    json.dump(data, f, separators=(",", ":"))
print(f"{len(data)} ZCTAs, {missing} without coordinates, gazetteer rows {len(coords)}, not in rel: {len(set(coords)-set(best))}")
