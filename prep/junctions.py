"""
Trail junctions for the v2 map: make it clear which trail goes where where runs meet.

OSM runs are centerlines that touch end to end. Drawn as plain stripes, two greens that meet
read as one continuous green line (e.g. Lower Arrow and Lower Mountain Road). This module:

  1. Finds junction nodes: clusters of run endpoints, plus any run whose middle passes through.
  2. Decides which runs go *through* each node: runs passing through the middle, or the best
     end-to-start continuation (same name, or nearly straight on with the same difficulty).
  3. Trims every other run's stripe so it stops short of the through runs, leaving a ring of
     white snow around the through stripe, like a minor road meeting a main road on a road map.
  4. Gives touching runs of the same difficulty alternating tones (two greens, two blues), so
     neighbours stay distinguishable even where they run side by side.

Coordinates are UTM metres (the same as prep_v2.py's projected trails).
"""
from __future__ import annotations

import math

import numpy as np

NODE_SNAP_M = 8.0        # endpoints this close are one node; a run passing this close goes through
GAP_M = 2.5              # white snow between a through stripe and the stripe that stops short
CROSS_GAP_M = 1.0        # smaller gap where a run carries on across the other (reads as passing under)
TRIM_REACH_M = 70.0      # only trim this far from the node (so runs that later run parallel stay)
MIN_PIECE_M = 15.0       # drop stripe slivers shorter than this
DIR_SAMPLE_M = 30.0      # how far along a run to measure its direction at a node
CONTINUE_DEG = 40.0      # end -> start pairs this straight count as one trail continuing
CONTINUE_SAME_NAME_DEG = 85.0


def _densify(xy, step=1.0):
    xy = np.asarray(xy, float)
    seg = np.hypot(*np.diff(xy, axis=0).T)
    cum = np.concatenate([[0], np.cumsum(seg)])
    if cum[-1] == 0:
        return xy, cum
    n = max(2, int(math.ceil(cum[-1] / step)) + 1)
    d = np.linspace(0, cum[-1], n)
    return np.column_stack([np.interp(d, cum, xy[:, 0]), np.interp(d, cum, xy[:, 1])]), d


def _dist_to_line(pts, xy):
    """Distance from each of pts (N, 2) to polyline xy (M, 2)."""
    a, b = xy[:-1], xy[1:]
    d = b - a
    L2 = (d * d).sum(1) + 1e-12
    out = np.full(len(pts), np.inf)
    for i in range(0, len(pts), 512):
        p = pts[i:i + 512, None, :]
        t = np.clip(((p - a) * d).sum(2) / L2, 0, 1)
        q = a + d * t[..., None]
        out[i:i + 512] = np.hypot(*(p - q).transpose(2, 0, 1)).min(1)
    return out


def _direction(xy, at_end):
    """Unit direction of travel (start -> end) over the first/last DIR_SAMPLE_M of a run."""
    dense, cum = _densify(xy, 2.0)
    if at_end:
        k = np.searchsorted(cum, cum[-1] - DIR_SAMPLE_M)
        v = dense[-1] - dense[min(k, len(dense) - 2)]
    else:
        k = np.searchsorted(cum, DIR_SAMPLE_M)
        v = dense[min(k, len(dense) - 1)] - dense[0]
    n = np.hypot(*v)
    return v / n if n > 0 else np.array([0.0, 0.0])


def _crossings(A, B):
    """Points where polylines A and B cross (proper segment intersections)."""
    out = []
    a0, a1 = A[:-1], A[1:]
    # bounding-box prefilter
    bmin, bmax = B.min(0) - 1, B.max(0) + 1
    for p, q in zip(a0, a1):
        if (np.maximum(p, q) < bmin).any() or (np.minimum(p, q) > bmax).any():
            continue
        r = q - p
        s_ = B[1:] - B[:-1]
        den = r[0] * s_[:, 1] - r[1] * s_[:, 0]
        ok = np.abs(den) > 1e-9
        qp = B[:-1] - p
        t = np.where(ok, (qp[:, 0] * s_[:, 1] - qp[:, 1] * s_[:, 0]) / np.where(ok, den, 1), -1)
        u = np.where(ok, (qp[:, 0] * r[1] - qp[:, 1] * r[0]) / np.where(ok, den, 1), -1)
        hit = ok & (t > 0) & (t < 1) & (u > 0) & (u < 1)
        for k in np.where(hit)[0]:
            out.append(p + r * t[k])
    return out


def plan_stripes(T, stripe_width_m, difficulty_of):
    """
    T: prep_v2.py's projected trails ({"xy", "poly", "p"}).
    Returns (pieces, nodes):
      pieces: [{"xy": (N,2) array, "t": index into T, "tone": 0|1}] stripe polylines after trimming
      nodes:  [{"at": (x, y), "through": [t...], "stop": [t...]}] for junction markers / debugging
    """
    lines = [i for i, t in enumerate(T) if not t["poly"] and len(t["xy"]) >= 2]
    XY = {i: np.asarray(T[i]["xy"], float) for i in lines}
    name = {i: (T[i]["p"].get("name") or f"#{i}") for i in lines}

    # --- 1. nodes: cluster endpoints -------------------------------------------------
    ends = []  # (x, y, trail, 'start'|'end')
    for i in lines:
        ends.append((*XY[i][0], i, "start"))
        ends.append((*XY[i][-1], i, "end"))
    pts = np.array([[e[0], e[1]] for e in ends])
    cluster = -np.ones(len(ends), int)
    nc = 0
    for k in range(len(ends)):
        if cluster[k] >= 0:
            continue
        stack, cluster[k] = [k], nc
        while stack:  # single-linkage flood fill
            j = stack.pop()
            near = np.where((np.hypot(*(pts - pts[j]).T) < NODE_SNAP_M) & (cluster < 0))[0]
            cluster[near] = nc
            stack.extend(near.tolist())
        nc += 1

    nodes = []
    for c in range(nc):
        members = [ends[k] for k in np.where(cluster == c)[0]]
        P = np.mean([[m[0], m[1]] for m in members], axis=0)
        at_end = {(m[2], m[3]) for m in members}
        touching = {m[2] for m in members}
        # runs whose middle passes through the node
        passing = []
        for i in lines:
            if i in touching:
                continue
            if _dist_to_line(P[None], XY[i])[0] < NODE_SNAP_M:
                passing.append(i)
        if len(touching) + len(passing) < 2:
            continue  # a lone run end: nothing to separate

        through = set(passing)
        # end -> start continuations
        best = None
        for (a, ra) in at_end:
            if ra != "end":
                continue
            da = _direction(XY[a], True)
            for (b, rb) in at_end:
                if rb != "start" or b == a:
                    continue
                db = _direction(XY[b], False)
                ang = math.degrees(math.acos(float(np.clip(da @ db, -1, 1))))
                same = name[a] == name[b]
                same_diff = difficulty_of(T[a]) == difficulty_of(T[b])
                ok = ang < CONTINUE_SAME_NAME_DEG if same else (ang < CONTINUE_DEG and same_diff)
                if not ok:
                    continue
                # A run passing through the middle wins over a pair of different-named runs.
                if passing and not same:
                    continue
                score = ang - (60 if same else 0)
                if best is None or score < best[0]:
                    best = (score, a, b)
        if best:
            through |= {best[1], best[2]}
        if not through:
            # Nothing obviously continues: the longest run here goes through.
            through = {max(touching, key=lambda i: float(np.hypot(*np.diff(XY[i], axis=0).T).sum()))}
        stop = sorted(touching - through)
        # Runs that stop here but carry on across the through run (an end -> start pair that
        # is roughly straight, like Upper Arrow -> Lower Arrow across Lower Mountain Road).
        across = set()
        for (a, ra) in at_end:
            for (b, rb) in at_end:
                if ra == "end" and rb == "start" and a in stop and b in stop:
                    da, db = _direction(XY[a], True), _direction(XY[b], False)
                    if float(da @ db) > math.cos(math.radians(60)):
                        across |= {a, b}
        nodes.append({"at": (float(P[0]), float(P[1])), "through": sorted(through), "stop": stop,
                      "continues": [best[1], best[2]] if best else None, "across": sorted(across)})

    # --- 1b. crossings: two runs whose middles cross (no endpoint there) ------------------
    run_len = {i: float(np.hypot(*np.diff(XY[i], axis=0).T).sum()) for i in lines}
    name_len = {}
    for i in lines:
        name_len[name[i]] = name_len.get(name[i], 0) + run_len[i]
    known = np.array([n["at"] for n in nodes]) if nodes else np.zeros((0, 2))
    for ia, a in enumerate(lines):
        for b in lines[ia + 1:]:
            if name[a] == name[b]:
                continue
            for P in _crossings(XY[a], XY[b]):
                if len(known) and np.hypot(*(known - P).T).min() < 3 * NODE_SNAP_M:
                    continue
                # The longer trail (by name) goes through; the other breaks around it.
                th, st = (a, b) if name_len[name[a]] >= name_len[name[b]] else (b, a)
                nodes.append({"at": (float(P[0]), float(P[1])), "through": [th], "stop": [st],
                              "continues": None, "across": [st], "crossing": True})
                known = np.vstack([known, P[None]])

    # --- 2. trim stopping runs near each node -------------------------------------------
    dense = {i: _densify(XY[i], 1.0)[0] for i in lines}
    drop = {i: np.zeros(len(dense[i]), bool) for i in lines}
    for n in nodes:
        if not n["stop"]:
            continue
        P = np.array(n["at"])
        for i in n["stop"]:
            gap = CROSS_GAP_M if i in n["across"] else GAP_M
            keep_gap = stripe_width_m + gap  # centreline to centreline
            d_node = np.hypot(*(dense[i] - P).T)
            near = d_node < TRIM_REACH_M
            if not near.any():
                continue
            dmin = np.full(len(dense[i]), np.inf)
            for j in n["through"]:
                dmin[near] = np.minimum(dmin[near], _dist_to_line(dense[i][near], XY[j]))
            drop[i] |= near & (dmin < keep_gap)

    pieces = []
    for i in lines:
        keep = ~drop[i]
        k = 0
        while k < len(keep):
            if not keep[k]:
                k += 1
                continue
            e = k
            while e < len(keep) and keep[e]:
                e += 1
            seg = dense[i][k:e]
            if len(seg) >= 2 and (e - k - 1) >= MIN_PIECE_M:
                pieces.append({"xy": seg, "t": i})
            k = e

    # --- 2b. sign posts: where each trimmed stripe stops, the run's own sign --------------
    for n in nodes:
        P = np.array(n["at"])
        n["signs"] = []
        for i in n["stop"]:
            if i in n["across"]:
                continue  # the run carries on: no sign needed
            kept = dense[i][~drop[i]]
            if len(kept) < 2:
                continue
            d = np.hypot(*(kept - P).T)
            k = int(np.argmin(d))
            if d[k] > TRIM_REACH_M + 10:
                continue
            # direction from the stripe end toward the junction
            j = k - 3 if k >= 3 and np.hypot(*(kept[k - 3] - P)) > d[k] else min(k + 3, len(kept) - 1)
            v = kept[k] - kept[j]
            nv = np.hypot(*v)
            if nv == 0:
                continue
            n["signs"].append({"t": i, "at": (float(kept[k][0]), float(kept[k][1])),
                               "dir": (float(v[0] / nv), float(v[1] / nv))})

    # --- 3. tones: neighbouring runs of the same difficulty alternate ---------------------
    group = {nm: nm for nm in name.values()}  # union-find: a run and the run it continues into

    def root(nm):
        while group[nm] != nm:
            group[nm] = group[group[nm]]
            nm = group[nm]
        return nm
    for n in nodes:
        if n.get("continues"):
            a, b = n["continues"]
            group[root(name[a])] = root(name[b])
    nbr = {}
    for n in nodes:
        ids = n["through"] + n["stop"]
        for a in ids:
            for b in ids:
                ga, gb = root(name[a]), root(name[b])
                if ga != gb and difficulty_of(T[a]) == difficulty_of(T[b]):
                    nbr.setdefault(ga, set()).add(gb)
    length = {}
    for i in lines:
        g = root(name[i])
        length[g] = length.get(g, 0) + run_len[i]
    tone = {}
    for g in sorted(length, key=lambda k: -length[k]):  # longest runs keep the main colour
        done = [o for o in nbr.get(g, ()) if o in tone]
        used = {tone[o] for o in done}
        if 0 not in used:
            tone[g] = 0
        elif 1 not in used:
            tone[g] = 1
        else:  # both shades taken: at least differ from the biggest neighbour
            tone[g] = 1 - tone[max(done, key=lambda o: length[o])]
    for pc in pieces:
        pc["tone"] = tone[root(name[pc["t"]])]
    return pieces, nodes
