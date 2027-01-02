#!/usr/bin/env python3
"""金狗AI雷达流水线 v2（本地版，不推送、不改线上）。

输入：候选线索 JSON（线索源只作线索，核实字段由核实者回官方源填写）。
输出：kind 分类与屏蔽隔离、核实分档、去重/过期判定、情报局 JSON 条目、
      X 短帖文案、证据表、分类统计与隔离清单报告。
kind：genuine=真福利 / lottery=抽奖 / trial=试用 / promo=推广。
分档：official=官方证实 / third_party=第三方待验 / exaggerated=夸大不实。
红线：不登录、不注册、不领取、不绑卡；夸大条目不进情报局；隔离条目
      不进核实队列、不上架、不出 X 文案；不催领；无外部请求。
分类/屏蔽词以同目录 sources.json 为准（缺失时用内置默认值）。
"""
import argparse, json, re, sys
from datetime import date
from difflib import SequenceMatcher
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlparse

GRADES = {
    "official": ("官方证实", "限时 · 官方证实", "mid"),
    "third_party": ("第三方待验", "第三方 · 只试免费", "mid"),
    "exaggerated": ("夸大不实", "夸大 · 不上架", "warn"),
}

KINDS = {"genuine": "真福利", "lottery": "抽奖", "trial": "试用", "promo": "推广"}
ISOLATED_KINDS = ("lottery", "promo")

# 内置默认值与 sources.json classification 保持一致；sources.json 存在时以它为准。
DEFAULT_CFG = {
    "keywords": {
        "genuine": ["官方免费", "限时免费", "免费额度", "免费领取", "免费赠送",
                    "赠送额度", "免费token", "免费参加", "限免", "免费开放", "赠送"],
        "lottery": ["抽奖", "抽中", "中奖", "幸运抽", "raffle"],
        "trial": ["免费试用", "试用期", "试用", "体验版", "free trial"],
        "promo": ["推广", "广告", "返利", "拉新", "拼车", "代充", "共享账号",
                  "低价账号", "卖号", "带货", "恰饭", "affiliate", "sponsored",
                  "邀请奖励", "软文"],
    },
    "hard": ["抽奖", "中奖", "拼车", "代充", "共享账号", "低价账号", "卖号", "博彩", "赌博"],
    "soft": ["推广", "广告", "返利", "拉新", "带货", "恰饭", "affiliate",
             "sponsored", "邀请奖励", "软文"],
}

# 线索域：条目 url 在这些域时，同域 evidence 只算线索，不升官方证实。
# GitHub 是例外中的例外：官方仓库 /releases 链接可作证据（见 grade）。
LEAD_DOMAINS = {
    "linux.do", "nodeseek.com", "v2ex.com", "epicgames.com", "steampowered.com",
    "reddit.com", "t.me", "telegram.org", "x.com", "twitter.com",
    "news.ycombinator.com", "github.com",
}


def load_cfg(sources_path=None):
    """读 sources.json 的 classification；读不到/读坏用内置默认值，不抛错。"""
    cfg = {"keywords": {k: list(v) for k, v in DEFAULT_CFG["keywords"].items()},
           "hard": list(DEFAULT_CFG["hard"]), "soft": list(DEFAULT_CFG["soft"])}
    path = Path(sources_path) if sources_path else Path(__file__).parent / "sources.json"
    try:
        cls = json.loads(path.read_text(encoding="utf-8")).get("classification", {})
        for kind, spec in (cls.get("kinds") or {}).items():
            if kind in cfg["keywords"] and spec.get("keywords"):
                cfg["keywords"][kind] = [str(w).lower() for w in spec["keywords"]]
        block = cls.get("blocklist") or {}
        if block.get("hard"):
            cfg["hard"] = [str(w).lower() for w in block["hard"]]
        if block.get("soft"):
            cfg["soft"] = [str(w).lower() for w in block["soft"]]
    except Exception:
        pass
    return cfg


def domain(u):
    try:
        # 尾点是 FQDN 根域写法（x.com. 与 x.com 同一主机），必须剥掉，
        # 否则 same_domain/线索域判定会被尾点绕过（如 store.epicgames.com.）。
        return (urlparse(u).hostname or "").lower().removeprefix("www.").rstrip(".")
    except Exception:
        return ""


def valid_url(u):
    """合法 http/https URL：无空格、无嵌入账号密码、主机名完整、端口可解析。"""
    if not isinstance(u, str) or not u.strip() or any(ch.isspace() for ch in u):
        return False
    try:
        p = urlparse(u)
        _ = p.port  # 坏端口在此抛错
    except Exception:
        return False
    if p.scheme not in ("http", "https") or not p.hostname:
        return False
    if p.username or p.password:
        return False
    host = p.hostname.lower()
    return host == "localhost" or "." in host


def same_domain(a, b):
    """同域或互为子域/父域（如 river.ai 与 docs.river.ai）；仿冒域不算。"""
    if not a or not b:
        return False
    return a == b or a.endswith("." + b) or b.endswith("." + a)


def _github_release_evidence(c, evidence):
    """GitHub 例外：条目是仓库时，同仓库 /releases 链接算官方证据。"""
    if domain(c.get("url", "")) != "github.com":
        return False
    repo = [s for s in urlparse(c["url"]).path.split("/") if s][:2]
    if len(repo) < 2:
        return False
    for e in evidence:
        if not valid_url(e) or domain(e) != "github.com":
            continue
        seg = [s for s in urlparse(e).path.split("/") if s]
        if seg[:2] == repo and len(seg) > 2 and seg[2] == "releases":
            return True
    return False


def _evidence_list(c):
    """evidence 归一：None/缺失/非列表一律按空列表，坏输入不拖垮整批。

    非列表的 evidence 由 validate 判数据不合格；grade 单独被调用时
    也只降为无证据（第三方），不抛错。
    """
    ev = c.get("evidence") if isinstance(c, dict) else None
    return ev if isinstance(ev, list) else []


def grade(c):
    if not isinstance(c, dict):
        return "third_party"
    if c.get("exaggerated") or (c.get("official_evidence") and not c.get("official_supports_claim")):
        return "exaggerated"
    if c.get("third_party_only"):
        # 第三方网关/市场封顶第三方待验，永不标官方证实（sources.json 口径）。
        return "third_party"
    if c.get("official_evidence") and c.get("official_supports_claim"):
        # 官方证实强制：evidence 必须含合法且与条目同域的官方链接，防填表误判；
        # 条目本身在线索域（含其子域，如 store.epicgames.com）时同域链接
        # 只算线索（GitHub 官方仓库 Release 例外）。
        cd = domain(c.get("url", ""))
        evidence = [e for e in _evidence_list(c) if valid_url(e)]
        is_lead = any(same_domain(cd, lead) for lead in LEAD_DOMAINS)
        if cd and not is_lead and any(same_domain(domain(e), cd) for e in evidence):
            return "official"
        if _github_release_evidence(c, evidence):
            return "official"
        return "third_party"
    return "third_party"


REQUIRED = ["name", "amount", "card", "deadline", "desc", "pit", "threshold", "url"]


BOOL_FIELDS = ("official_evidence", "official_supports_claim",
               "exaggerated", "third_party_only")


def validate(c):
    """字段/类型校验：坏条目标数据不合格，不抛错、不拖垮整批。

    必填字段必须是 非空字符串（数字/列表/None 等一律不合格，防
    str() 洗白后在 norm/上架环节崩或把 "None" 当正文上架）；
    evidence=None 按无证据归一（与 deadline_iso=null 同口径），
    非列表或列表内坏 URL 才判不合格。
    """
    if not isinstance(c, dict):
        return ["条目非对象"]
    errs = []
    for k in REQUIRED:
        v = c.get(k)
        if v is None or (isinstance(v, str) and not v.strip()):
            errs.append(f"缺字段:{k}")
        elif not isinstance(v, str):
            errs.append(f"字段类型不合法:{k}")
    url = c.get("url")
    if isinstance(url, str) and url.strip() and not valid_url(url):
        errs.append("URL非合法http/https")
    kind = c.get("kind")
    if kind is not None and (not isinstance(kind, str) or kind not in KINDS):
        errs.append(f"kind不合法:{kind}")
    if c.get("claim") is not None and not isinstance(c.get("claim"), str):
        errs.append("字段类型不合法:claim")
    for k in BOOL_FIELDS:
        if c.get(k) is not None and not isinstance(c.get(k), bool):
            errs.append(f"字段类型不合法:{k}")
    ev = c.get("evidence")
    if ev is not None and not isinstance(ev, list):
        errs.append("evidence非列表")
    elif isinstance(ev, list):
        for e in ev:
            if not valid_url(e):
                errs.append(f"证据URL不合法:{e}")
    for k in ("deadline_iso", "verified_at"):
        v = c.get(k)
        if v:
            try:
                if not isinstance(v, str):
                    raise TypeError(k)
                date.fromisoformat(v)
            except Exception:
                errs.append(f"坏日期:{k}")
    return errs


def _screen_text(c):
    # pit/card 不参与初筛：坑提示里提及抽奖/绑卡是警告，不是条目性质。
    # 非字符串字段不参与（validate 已判不合格，防 list repr 里的词洗白）。
    if not isinstance(c, dict):
        return ""
    return " ".join(c[k] for k in ("name", "claim", "amount", "desc", "threshold")
                    if isinstance(c.get(k), str)).lower()


def screen(c, cfg=None):
    """kind 分类 + 屏蔽词初筛。

    返回 dict(kind, kind_label, isolated, block_hits, exempt, reason)。
    豁免逻辑：软屏蔽词 + 真福利关键词 → 豁免放行核实（防误杀官方推广帖
    里的真额度；放行不等于证实）。显式 kind=lottery/promo（及推断为
    lottery）永不软豁免，不许被真福利词洗成真福利上架；显式
    kind=genuine 本身也不构成软豁免，无真福利关键词照样隔离（与
    README/sources.json 口径一致）。硬屏蔽词（抽奖/拼车/代充等）关键词
    本身不豁免，防推广帖堆词绕过；仅显式 kind=genuine 且 grade 实际判
    official（同域官方证据、非线索域、非 third_party_only）才豁免。
    """
    cfg = cfg or load_cfg()
    if not isinstance(c, dict):
        return {"kind": "genuine", "kind_label": KINDS["genuine"], "isolated": True,
                "block_hits": [], "exempt": False, "reason": "条目非对象，隔离"}
    text = _screen_text(c)
    kw = cfg["keywords"]
    hits_hard = [w for w in cfg["hard"] if w in text]
    hits_soft = [w for w in cfg["soft"] if w in text]
    hits = hits_hard + hits_soft
    genuine_kw = [w for w in kw["genuine"] if w in text]
    explicit = c.get("kind") if isinstance(c.get("kind"), str) \
        and c.get("kind") in KINDS else None

    if explicit:
        kind, reason = explicit, "显式kind"
    elif any(w in text for w in kw["lottery"]):
        kind, reason = "lottery", "关键词推断:抽奖"
    elif any(w in text for w in kw["promo"]):
        kind, reason = "promo", "关键词推断:推广"
    elif any(w in text for w in kw["trial"]):
        kind, reason = "trial", "关键词推断:试用"
    elif genuine_kw:
        kind, reason = "genuine", "关键词推断:真福利"
    else:
        kind, reason = "genuine", "无分类关键词，默认真福利待核实"

    exempt, isolated = False, False
    if hits:
        if hits_hard:
            exempt = explicit == "genuine" and grade(c) == "official"
        else:
            # 软豁免前先排除显式隔离类：lottery/promo 堆真福利词也不洗白。
            exempt = bool(genuine_kw) and explicit not in ISOLATED_KINDS \
                and kind != "lottery"
        isolated = not exempt
        if exempt:
            # 显式 genuine/trial 保留原 kind；仅推断类（多为 promo）改真福利。
            if not explicit:
                kind = "genuine"
            reason = reason + f"；命中屏蔽词{hits}但真福利豁免，放行核实"
        else:
            reason = reason + f"；命中屏蔽词{hits}且未豁免，隔离"
    if kind in ISOLATED_KINDS and not exempt:
        isolated = True
        if not hits:
            reason = reason + "；抽奖/推广类默认隔离"
    return {"kind": kind, "kind_label": KINDS[kind], "isolated": isolated,
            "block_hits": hits, "exempt": exempt, "reason": reason}


def norm(s):
    if not isinstance(s, str):
        s = "" if s is None else str(s)
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", s.lower())


def canonical_url(u):
    if not valid_url(u):
        return ""
    p = urlparse(u)
    query = urlencode([(k, v) for k, v in parse_qsl(p.query)
                       if not k.lower().startswith("utm_") and k.lower() not in ("ref", "spm", "from")])
    return f"{domain(u)}{p.path.rstrip('/')}" + (f"?{query}" if query else "")


def load_intel(path):
    if not path or not Path(path).exists():
        return []
    d = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(d, dict) or not isinstance(d.get("sections"), list):
        return []
    return [it for s in d["sections"] if isinstance(s, dict)
            for it in (s.get("items") if isinstance(s.get("items"), list) else [])
            if isinstance(it, dict)]


def is_dup(c, intel):
    """去重：同名 / 标题相似 / 同域+标题相近 / 规范化 URL 相同。"""
    cn, cd, cu = norm(c["name"]), domain(c.get("url", "")), canonical_url(c.get("url", ""))
    for it in intel:
        iname, idom = norm(it.get("name", "")), domain(it.get("url", ""))
        if cn and cn == iname:
            return it.get("name")
        if cu and cu == canonical_url(it.get("url", "")):
            return it.get("name")
        if cn and iname and min(len(cn), len(iname)) >= 6:
            ratio = SequenceMatcher(None, cn, iname).ratio()
            if ratio >= 0.85:
                return it.get("name")
            if cd and cd == idom and (ratio >= 0.60 or cn.startswith(iname) or iname.startswith(cn)):
                return it.get("name")
    return None


def expiry(c, today):
    if not isinstance(c, dict):
        return ("invalid", None)
    iso = c.get("deadline_iso")
    if not iso:
        # 无截止日条目 14 天复查，防限时促销变僵尸条目
        v = c.get("verified_at")
        try:
            if v and (today - date.fromisoformat(v)).days > 14:
                return ("review_overdue", None)
        except Exception:
            return ("invalid", None)
        return ("unknown", None)
    try:
        d = date.fromisoformat(iso)
    except Exception:
        return ("invalid", None)
    days = (d - today).days
    if days < 0:
        return ("expired", days)
    if days <= 1:
        return ("urgent_24h", days)
    if days <= 7:
        return ("closing_7d", days)
    return ("open", days)


def intel_entry(c, g):
    # 情报局条目固定 12 字段，kind/隔离信息只进证据表与报告，不进上架条目。
    _, level, cls = GRADES[g]
    return {
        "name": c["name"], "amount": c["amount"], "card": c["card"],
        "deadline": c["deadline"], "desc": c["desc"], "pit": c["pit"],
        "threshold": c["threshold"], "url": c["url"],
        "cta": "官方入口 →" if g == "official" else "查看入口 →",
        "hot": g == "official", "level": level, "level_class": cls,
    }


def x_post(c, g):
    head = {"official": "验过了，是真的，但有坑。",
            "third_party": "第三方羊毛，先说坑。",
            "exaggerated": "这条转发夸大了，别急着绑卡。"}[g]
    post = f"{head}\n{c['name']}：{c['amount']}。\n坑：{c['pit']}。"
    # X 加权：中文约2；预留 URL 长度，截正文不截链接
    def w(t):
        return sum(2 if ord(ch) > 127 else 1 for ch in t)
    while w(post) + 24 > 270 and len(post) > 10:
        post = post[:-1]
    return post + "\n" + c["url"]


def summarize(rows):
    """分类统计 + 隔离清单（报告用）。"""
    by_kind = {label: 0 for label in KINDS.values()}
    by_grade, isolated = {}, []
    for r in rows:
        if r.get("kind_label") in by_kind:
            by_kind[r["kind_label"]] += 1
        by_grade[r["grade"]] = by_grade.get(r["grade"], 0) + 1
        if r.get("isolated"):
            isolated.append({"name": r["name"], "kind_label": r["kind_label"],
                             "block_hits": r.get("block_hits", []),
                             "reason": r.get("screen_reason", "")})
    return {"total": len(rows), "by_kind": by_kind, "by_grade": by_grade,
            "publishable": sum(1 for r in rows if r["publishable"]),
            "isolated": isolated}


def run(candidates, intel_path, today, sources_path=None):
    intel = load_intel(intel_path)
    cfg = load_cfg(sources_path)
    rows, entries, posts = [], [], []
    seen_items = []  # 同批已处理（非隔离）候选，用于批内去重
    if not isinstance(candidates, (list, tuple)):
        candidates = [candidates]
    for c in candidates:
        errs = validate(c)
        if errs:
            raw_name = c.get("name") if isinstance(c, dict) else None
            rows.append({"name": raw_name if isinstance(raw_name, str) and raw_name.strip()
                                 else "(无名)",
                         "grade": "数据不合格",
                         "grade_code": "invalid", "kind": None, "kind_label": "未分类",
                         "isolated": False, "block_hits": [], "exempt": False,
                         "screen_reason": "数据不合格，未进分类初筛",
                         "duplicate_of": None, "expiry": "invalid", "days_left": None,
                         "publishable": False, "evidence": list(_evidence_list(c)),
                         "reminder": "修数据后重跑：" + ",".join(errs)})
            continue
        sc = screen(c, cfg)
        exp, days = expiry(c, today)
        base = {"name": c["name"], "kind": sc["kind"], "kind_label": sc["kind_label"],
                "isolated": sc["isolated"], "block_hits": sc["block_hits"],
                "exempt": sc["exempt"], "screen_reason": sc["reason"],
                "expiry": exp, "days_left": days, "evidence": list(_evidence_list(c))}
        if sc["isolated"]:
            # 隔离：不进核实队列、不上架、不出 X 文案，只记证据表；不占去重位。
            rows.append({**base, "grade": f"隔离（{sc['kind_label']}）",
                         "grade_code": "isolated", "duplicate_of": None,
                         "publishable": False,
                         "reminder": "隔离：不进核实队列/不上架/不出X文案，只记证据表"})
            continue
        g = grade(c)
        dup = is_dup(c, intel) or is_dup(c, seen_items)
        seen_items.append(c)
        publishable = g != "exaggerated" and not dup \
            and exp not in ("expired", "review_overdue", "invalid")
        if publishable:
            entries.append(intel_entry(c, g))
        posts.append({"name": c["name"], "grade": g, "post": x_post(c, g)})
        rows.append({**base, "grade": GRADES[g][0], "grade_code": g,
                     "duplicate_of": dup, "publishable": publishable,
                     "reminder": "24小时内截止，可破例提醒一条" if exp == "urgent_24h"
                                 else "7天内截止，汇总时提醒" if exp == "closing_7d"
                                 else "不催领，只记录"})
    return rows, entries, posts


def render_report(rows, entries, posts, today_iso):
    s = summarize(rows)
    rep = [f"# 雷达验收报告 {today_iso}\n",
           "| 条目 | 类型 | 分档 | 去重 | 过期 | 可上架 | 提醒 |",
           "|---|---|---|---|---|---|---|"]
    for r in rows:
        rep.append(f"| {r['name']} | {r['kind_label']} | {r['grade']} | "
                   f"{r['duplicate_of'] or '无'} | {r['expiry']} | "
                   f"{'是' if r['publishable'] else '否'} | {r['reminder']} |")
    rep.append("\n## 分类统计\n")
    rep.append(f"- 候选共 {s['total']} 条，可上架 {s['publishable']} 条，"
               f"隔离 {len(s['isolated'])} 条。")
    rep.append("- 按类型：" + "、".join(f"{k} {v}" for k, v in s["by_kind"].items()) + "。")
    rep.append("- 按分档：" + "、".join(f"{k} {v}" for k, v in s["by_grade"].items()) + "。")
    rep.append("\n## 隔离清单（不进核实队列/不上架/不出X文案）\n")
    if s["isolated"]:
        for it in s["isolated"]:
            hits = ",".join(it["block_hits"]) or "无屏蔽词命中"
            rep.append(f"- {it['name']}（{it['kind_label']}，命中：{hits}）{it['reason']}")
    else:
        rep.append("- 无")
    rep.append(f"\n情报局条目 {len(entries)} 条，X 文案 {len(posts)} 条。"
               "未推送、未改线上，待用户批准。")
    return "\n".join(rep)


def main():
    ap = argparse.ArgumentParser(description="金狗AI雷达流水线 v2")
    ap.add_argument("--candidates", required=True)
    ap.add_argument("--intel", default=str(Path(__file__).parent.parent / "jingouai-site" / "intel-data.json"))
    ap.add_argument("--sources", default=None, help="sources.json 路径（默认同目录）")
    ap.add_argument("--today", default=date.today().isoformat())
    ap.add_argument("--out", default=str(Path(__file__).parent / "out"))
    a = ap.parse_args()
    cands = json.loads(Path(a.candidates).read_text(encoding="utf-8"))
    rows, entries, posts = run(cands, a.intel, date.fromisoformat(a.today), a.sources)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "intel-entries.json").write_text(json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "evidence.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    md = ["# X 短帖文案（整框复制，用户本人发布；隔离条目不出文案）\n"]
    for p in posts:
        md.append(f"## {p['name']}（{p['grade']}）\n\n```\n{p['post']}\n```\n")
    (out / "x-posts.md").write_text("\n".join(md), encoding="utf-8")
    report = render_report(rows, entries, posts, a.today)
    (out / "report.md").write_text(report, encoding="utf-8")
    print(report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
