import contextlib, copy, io, json, sys, tempfile, unittest
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))
import radar

BASE = Path(__file__).parent.parent
SAMPLE = json.loads((BASE / "samples/today-2027-01-02.json").read_text(encoding="utf-8"))
SOURCES = json.loads((BASE / "sources.json").read_text(encoding="utf-8"))
TODAY = date(2027, 1, 2)
# 核心用例用空 intel 夹具：线上 intel-data.json 已含 River/9key，
# 依赖活数据会让样本被判重、结论随线上变化。去重对 intel 的行为
# 由 test_dup_against_intel_fixture 用合成夹具单独覆盖。
EMPTY_INTEL = str(BASE / "tests" / "__no_such_intel__.json")


def clone(idx, **over):
    c = copy.deepcopy(SAMPLE[idx])
    c.update(over)
    return c


class OriginalThreeCases(unittest.TestCase):
    """原三案结论不许变：MLH 夸大、River 官方、9key 第三方。"""

    def setUp(self):
        self.rows, self.entries, self.posts = radar.run(SAMPLE, EMPTY_INTEL, TODAY)
        self.by_name = {r["name"]: r for r in self.rows}

    def test_grades(self):
        g = {r["name"]: r["grade"] for r in self.rows}
        self.assertEqual(g["MLH Global Hack Week: Beginners Week"], "夸大不实")
        self.assertEqual(g["River Pilot 限时免费顶级模型"], "官方证实")
        self.assertEqual(g["9key 每日签到免费Token"], "第三方待验")

    def test_exaggerated_not_published(self):
        names = [e["name"] for e in self.entries]
        self.assertNotIn("MLH Global Hack Week: Beginners Week", names)
        self.assertEqual(len(self.entries), 2)

    def test_entry_fields_match_intel_schema(self):
        want = {"amount", "card", "cta", "deadline", "desc", "hot", "level",
                "level_class", "name", "pit", "threshold", "url"}
        self.assertEqual(len(want), 12)
        for e in self.entries:
            self.assertEqual(set(e), want)

    def test_posts_short_no_quote_format(self):
        for p in self.posts:
            self.assertLessEqual(len(p["post"]), 270)
            self.assertNotIn("\n>", p["post"])

    def test_original_three_inferred_genuine_not_isolated(self):
        for name in ("MLH Global Hack Week: Beginners Week",
                     "River Pilot 限时免费顶级模型",
                     "9key 每日签到免费Token"):
            self.assertEqual(self.by_name[name]["kind"], "genuine", name)
            self.assertFalse(self.by_name[name]["isolated"], name)

    def test_expired_and_dup(self):
        c = clone(1, deadline_iso="2027-01-01")
        rows, entries, _ = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["expiry"], "expired")
        self.assertEqual(entries, [])
        rows2, entries2, _ = radar.run([SAMPLE[1], SAMPLE[1]], EMPTY_INTEL, TODAY)
        self.assertIsNotNone(rows2[1]["duplicate_of"])
        self.assertEqual(len(entries2), 1)

    def test_dup_against_intel_fixture(self):
        intel = {"sections": [{"items": [radar.intel_entry(SAMPLE[1], "official")]}]}
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "intel.json"
            p.write_text(json.dumps(intel, ensure_ascii=False), encoding="utf-8")
            rows, entries, _ = radar.run([SAMPLE[1]], str(p), TODAY)
        self.assertEqual(rows[0]["duplicate_of"], SAMPLE[1]["name"])
        self.assertEqual(entries, [])


class EvidenceRules(unittest.TestCase):
    def test_official_needs_same_domain_evidence(self):
        c = clone(1, evidence=["https://example.com/news"])
        self.assertEqual(radar.grade(c), "third_party")

    def test_subdomain_evidence_counts_as_official(self):
        c = clone(1, evidence=["https://docs.river.ai/pilot"])
        self.assertEqual(radar.grade(c), "official")

    def test_lookalike_domain_evidence_rejected(self):
        for ev in ("https://river.ai.evil.com/pilot", "https://evil-river.ai/pilot"):
            self.assertEqual(radar.grade(clone(1, evidence=[ev])), "third_party", ev)

    def test_lead_domain_same_domain_not_official(self):
        c = clone(1, url="https://x.com/someone/status/1",
                  evidence=["https://x.com/someone/status/1"])
        self.assertEqual(radar.grade(c), "third_party")

    def test_github_release_evidence_official_but_issue_not(self):
        base = clone(1, url="https://github.com/acme/tool")
        rel = dict(base, evidence=["https://github.com/acme/tool/releases/v1"])
        issue = dict(base, evidence=["https://github.com/acme/tool/issues/1"])
        other_repo = dict(base, evidence=["https://github.com/other/tool/releases/v1"])
        self.assertEqual(radar.grade(rel), "official")
        self.assertEqual(radar.grade(issue), "third_party")
        self.assertEqual(radar.grade(other_repo), "third_party")

    def test_trailing_dot_domain_not_bypass_lead_or_github_issue(self):
        # 尾点 FQDN 与无尾点是同一主机：domain() 须剥尾点，
        # 否则线索域判定被绕过、GitHub issue 也会被误升官方。
        self.assertEqual(radar.domain("https://store.epicgames.com./p/x"),
                         "store.epicgames.com")
        self.assertEqual(radar.domain("https://x.com./a/status/1"), "x.com")
        self.assertEqual(radar.domain("https://github.com./acme/tool"), "github.com")
        for url, evidence in (
            ("https://store.epicgames.com./p/x",
             ["https://store.epicgames.com./p/x"]),
            ("https://store.epicgames.com./p/x",
             ["https://epicgames.com/p/x"]),
            ("https://x.com./a/status/1", ["https://x.com./a/status/1"]),
            ("https://x.com/a/status/1", ["https://x.com./a/status/1"]),
            # GitHub 例外只认同仓库 /releases，尾点 issue 不得升官方
            ("https://github.com./acme/tool",
             ["https://github.com./acme/tool/issues/1"]),
            ("https://github.com/acme/tool",
             ["https://github.com./acme/tool/issues/1"]),
        ):
            with self.subTest(url=url, evidence=evidence):
                c = clone(1, url=url, evidence=evidence)
                self.assertEqual(radar.grade(c), "third_party")

    def test_trailing_dot_normal_official_still_official(self):
        # 正常官方域尾点同域证据仍是官方，不因剥尾点被误伤；
        # 尾点/无尾点混写、子域证据同样算同域。
        for url, evidence in (
            ("https://river.ai./pilot", ["https://river.ai./pilot"]),
            ("https://river.ai./pilot", ["https://river.ai/pilot"]),
            ("https://river.ai/pilot", ["https://docs.river.ai./pilot"]),
            # GitHub 尾点同仓库 /releases 仍走官方例外
            ("https://github.com./acme/tool",
             ["https://github.com./acme/tool/releases/v1"]),
        ):
            with self.subTest(url=url, evidence=evidence):
                c = clone(1, url=url, evidence=evidence)
                self.assertEqual(radar.grade(c), "official")

    def test_invalid_evidence_urls_rejected(self):
        for ev in ("javascript:alert(1)", "ftp://river.ai/x", "river.ai/pilot",
                   "https://user:pass@river.ai/pilot", "https://river .ai/pilot"):
            c = clone(1, evidence=[ev])
            self.assertTrue(any("证据URL不合法" in e for e in radar.validate(c)), ev)
            self.assertEqual(radar.grade(c), "third_party", ev)
        rows, entries, _ = radar.run([clone(1, evidence=["javascript:alert(1)"])],
                                     EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["grade"], "数据不合格")
        self.assertEqual(entries, [])

    def test_bad_input_isolated(self):
        rows, entries, _ = radar.run(
            [{"name": "坏条目", "url": "javascript:alert(1)"}, SAMPLE[1]],
            EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["grade"], "数据不合格")
        self.assertEqual(len(entries), 1)

    def test_unknown_review_overdue(self):
        rows, entries, _ = radar.run([SAMPLE[1]], EMPTY_INTEL, date(2027, 2, 1))
        self.assertEqual(rows[0]["expiry"], "review_overdue")
        self.assertEqual(entries, [])


class KindAndBlocklist(unittest.TestCase):
    def test_isolated_samples_no_entry_no_post(self):
        rows, entries, posts = radar.run(SAMPLE, EMPTY_INTEL, TODAY)
        isolated = [r for r in rows if r["isolated"]]
        self.assertEqual(len(isolated), 2)
        self.assertEqual({r["kind"] for r in isolated}, {"lottery", "promo"})
        for r in isolated:
            self.assertFalse(r["publishable"])
            self.assertTrue(r["block_hits"])
        post_names = {p["name"] for p in posts}
        entry_names = {e["name"] for e in entries}
        for r in isolated:
            self.assertNotIn(r["name"], post_names)
            self.assertNotIn(r["name"], entry_names)
        # 夸大条目仍出辟谣文案，与隔离条目不出文案要分清
        self.assertIn("MLH Global Hack Week: Beginners Week", post_names)

    def test_explicit_lottery_without_block_word_isolated(self):
        c = clone(2, name="某平台幸运活动", kind="lottery",
                  claim="参与活动有机会获得会员", desc="概率获得。")
        rows, entries, posts = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertTrue(rows[0]["isolated"])
        self.assertEqual(entries, [])
        self.assertEqual(posts, [])

    def test_inferred_promo_and_trial(self):
        promo = clone(2, name="低价拼车合租会员", claim="拼车推广",
                      url="https://promo.example.com/x")
        self.assertEqual(radar.screen(promo)["kind"], "promo")
        self.assertTrue(radar.screen(promo)["isolated"])
        trial = clone(1, name="某工具免费试用14天", kind=None,
                      claim="免费试用14天，到期自动续费",
                      desc="试用期14天，需绑卡。", url="https://trial.example.com")
        trial.pop("kind", None)
        sc = radar.screen(trial)
        self.assertEqual(sc["kind"], "trial")
        self.assertFalse(sc["isolated"])

    def test_explicit_trial_publishable(self):
        c = clone(1, name="River Pilot 试用档", kind="trial",
                  url="https://river.ai/trial")
        rows, entries, _ = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["kind"], "trial")
        self.assertTrue(rows[0]["publishable"])
        self.assertEqual(len(entries), 1)

    def test_soft_block_exempted_by_genuine_keyword(self):
        c = clone(1, desc=SAMPLE[1]["desc"] + "（官方推广帖，限时免费额度）")
        sc = radar.screen(c)
        self.assertIn("推广", sc["block_hits"])
        self.assertTrue(sc["exempt"])
        self.assertFalse(sc["isolated"])
        self.assertEqual(sc["kind"], "genuine")
        rows, entries, _ = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertTrue(rows[0]["publishable"])
        self.assertEqual(len(entries), 1)

    def test_hard_block_not_exempted_by_keyword_stuffing(self):
        # 第三方条目堆「免费Token」也绕不过抽奖硬屏蔽
        c = clone(2, name="9key 抽奖送免费Token", claim="抽奖送免费Token")
        sc = radar.screen(c)
        self.assertIn("抽奖", sc["block_hits"])
        self.assertFalse(sc["exempt"])
        self.assertTrue(sc["isolated"])

    def test_hard_block_exempted_only_when_verified_genuine(self):
        c = clone(1, kind="genuine",
                  desc=SAMPLE[1]["desc"] + "（另有社区抽奖活动，与免费额度无关）")
        sc = radar.screen(c)
        self.assertTrue(sc["exempt"])
        self.assertFalse(sc["isolated"])
        # 同样文字但无官方证据支持 → 不豁免
        c2 = clone(1, kind="genuine", official_evidence=False,
                   official_supports_claim=False,
                   desc=SAMPLE[1]["desc"] + "（另有社区抽奖活动）")
        self.assertTrue(radar.screen(c2)["isolated"])

    def test_invalid_kind_rejected(self):
        rows, entries, posts = radar.run([clone(1, kind="freebie")], EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["grade"], "数据不合格")
        self.assertEqual(entries, [])
        self.assertEqual(posts, [])

    def test_isolated_does_not_block_later_genuine_same_name(self):
        promo = clone(2, name="同名活动", kind="promo", claim="拼车推广",
                      url="https://promo.example.com/a")
        genuine = clone(1, name="同名活动")
        rows, entries, _ = radar.run([promo, genuine], EMPTY_INTEL, TODAY)
        self.assertTrue(rows[0]["isolated"])
        self.assertIsNone(rows[1]["duplicate_of"])
        self.assertEqual(len(entries), 1)


class AcceptanceFixes20270102(unittest.TestCase):
    """独立验收 3 阻塞 + 3 非阻塞的回归测试。"""

    def test_p1_explicit_isolated_kinds_not_soft_exempted(self):
        # 显式 lottery/promo + 软屏蔽词 + 真福利词 + 官方证据，也不得洗成真福利
        for kind in ("lottery", "promo"):
            with self.subTest(kind=kind):
                c = clone(1, kind=kind,
                          desc=SAMPLE[1]["desc"] + "（推广帖，限时免费额度）")
                sc = radar.screen(c)
                self.assertEqual(sc["kind"], kind)
                self.assertFalse(sc["exempt"])
                self.assertTrue(sc["isolated"])
                rows, entries, posts = radar.run([c], EMPTY_INTEL, TODAY)
                self.assertFalse(rows[0]["publishable"])
                self.assertEqual(entries, [])
                self.assertEqual(posts, [])

    def test_p1_inferred_lottery_not_soft_exempted(self):
        c = clone(1, name="某活动 raffle 限时免费", claim="raffle 推广 限时免费",
                  desc="推广活动，限时免费额度。")
        sc = radar.screen(c)
        self.assertEqual(sc["kind"], "lottery")
        self.assertTrue(sc["isolated"])

    def test_p2_lead_subdomains_not_official(self):
        for host in ("store.epicgames.com", "store.steampowered.com",
                     "old.reddit.com", "mobile.x.com", "api.linux.do",
                     "gist.github.com", "foo.news.ycombinator.com"):
            with self.subTest(host=host):
                c = clone(1, url=f"https://{host}/x", evidence=[f"https://{host}/x"])
                self.assertEqual(radar.grade(c), "third_party")
        # 子域条目 + 父域证据同样只算线索
        c = clone(1, url="https://store.epicgames.com/p/x",
                  evidence=["https://epicgames.com/p/x"])
        self.assertEqual(radar.grade(c), "third_party")
        # 形近但非线索域子域的域名不受牵连
        c = clone(1, url="https://notepicgames.com/x",
                  evidence=["https://notepicgames.com/x"])
        self.assertEqual(radar.grade(c), "official")

    def test_p3_evidence_none_normalized_batch_continues(self):
        c = clone(1, evidence=None)
        self.assertEqual(radar.validate(c), [])
        self.assertEqual(radar.grade(c), "third_party")  # 无证据不升官方
        rows, entries, _ = radar.run([c, SAMPLE[2]], EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["evidence"], [])
        self.assertEqual(len(entries), 2)
        c2 = clone(1)
        c2.pop("evidence")
        self.assertEqual(radar.grade(c2), "third_party")

    def test_p3_required_field_types_rejected_batch_continues(self):
        bad_values = [("name", 123), ("name", ["x"]), ("amount", None),
                      ("amount", 100), ("card", True), ("deadline", {"d": 1}),
                      ("desc", ["限时免费"]), ("pit", 0), ("threshold", None),
                      ("url", 123), ("name", "   ")]
        for field, bad in bad_values:
            with self.subTest(field=field, bad=repr(bad)):
                c = clone(1, **{field: bad})
                self.assertTrue(radar.validate(c))
                rows, entries, _ = radar.run([c, SAMPLE[2]], EMPTY_INTEL, TODAY)
                self.assertEqual(rows[0]["grade"], "数据不合格")
                self.assertIsInstance(rows[0]["name"], str)
                self.assertEqual(len(entries), 1)  # 好条目照常上架

    def test_p3_non_dict_and_bad_optional_types(self):
        rows, entries, _ = radar.run(
            [None, "x", 123, [], clone(1, kind=["lottery"]), SAMPLE[2]],
            EMPTY_INTEL, TODAY)
        self.assertEqual([r["grade"] for r in rows[:5]], ["数据不合格"] * 5)
        self.assertEqual(len(entries), 1)
        self.assertEqual(radar.validate(None), ["条目非对象"])
        self.assertEqual(radar.grade(None), "third_party")
        self.assertTrue(radar.screen(None)["isolated"])
        for over in ({"claim": 123}, {"official_evidence": "false"},
                     {"third_party_only": "true"}, {"deadline_iso": 20270102},
                     {"evidence": "https://river.ai/pilot"},
                     {"evidence": [None]}):
            with self.subTest(over=over):
                self.assertTrue(radar.validate(clone(1, **over)))

    def test_nb_soft_explicit_genuine_without_genuine_keyword_not_exempt(self):
        # 与 README/sources.json 对齐：显式 genuine 本身不构成软豁免
        c = clone(1, kind="genuine", name="某活动", claim="介绍",
                  amount="会员一个月", desc="推广帖介绍会员", threshold="注册")
        sc = radar.screen(c)
        self.assertFalse(sc["exempt"])
        self.assertTrue(sc["isolated"])
        rows, entries, posts = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertEqual(entries, [])
        self.assertEqual(posts, [])

    def test_nb_soft_exempt_keeps_explicit_trial_kind(self):
        c = clone(1, kind="trial",
                  desc=SAMPLE[1]["desc"] + "（推广帖，限时免费额度）")
        sc = radar.screen(c)
        self.assertTrue(sc["exempt"])
        self.assertEqual(sc["kind"], "trial")
        rows, entries, _ = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["kind"], "trial")
        self.assertEqual(len(entries), 1)

    def test_nb_third_party_only_caps_at_third_party(self):
        c = clone(1, third_party_only=True)  # 同域官方证据齐全也不升官方
        self.assertEqual(radar.grade(c), "third_party")
        rows, entries, _ = radar.run([c], EMPTY_INTEL, TODAY)
        self.assertEqual(rows[0]["grade"], "第三方待验")
        self.assertEqual(entries[0]["level"], "第三方 · 只试免费")
        self.assertFalse(entries[0]["hot"])
        # 夸大判定优先于封顶
        self.assertEqual(radar.grade(clone(1, third_party_only=True,
                                           exaggerated=True)), "exaggerated")

    def test_nb_hard_exempt_requires_grade_official(self):
        hard_desc = SAMPLE[1]["desc"] + "（另有社区抽奖活动）"
        cases = [
            # 线索域：official_evidence 宣称再全，grade 也只是第三方
            clone(1, kind="genuine", desc=hard_desc,
                  url="https://x.com/a/status/1",
                  evidence=["https://x.com/a/status/1"]),
            # 证据不同域
            clone(1, kind="genuine", desc=hard_desc,
                  evidence=["https://example.com/news"]),
            # third_party_only 封顶
            clone(1, kind="genuine", desc=hard_desc, third_party_only=True),
            # 无证据
            clone(1, kind="genuine", desc=hard_desc, evidence=None),
        ]
        for c in cases:
            with self.subTest(url=c["url"], evidence=c.get("evidence")):
                self.assertNotEqual(radar.grade(c), "official")
                sc = radar.screen(c)
                self.assertFalse(sc["exempt"])
                self.assertTrue(sc["isolated"])


class DedupStrengthened(unittest.TestCase):
    def test_similar_title_cross_domain_dup(self):
        a = clone(1)
        b = clone(1, name="River Pilot 限时免费顶级模型!", url="https://mirror.example.com/river")
        rows, entries, _ = radar.run([a, b], EMPTY_INTEL, TODAY)
        self.assertIsNotNone(rows[1]["duplicate_of"])
        self.assertEqual(len(entries), 1)

    def test_same_canonical_url_dup_despite_name(self):
        a = clone(1, url="https://river.ai/pilot?utm_source=x")
        b = clone(1, name="完全不同的名字条目", url="https://www.river.ai/pilot/?utm_medium=y")
        self.assertEqual(radar.is_dup(b, [a]), a["name"])

    def test_same_domain_similar_title_dup(self):
        a = {"name": "某云服务免费额度领取活动", "url": "https://cloud.example.com/a"}
        b = {"name": "某云服务免费额度领取", "url": "https://cloud.example.com/b"}
        self.assertEqual(radar.is_dup(b, [a]), a["name"])

    def test_distinct_entries_not_dup(self):
        self.assertIsNone(radar.is_dup(SAMPLE[2], [SAMPLE[1]]))
        self.assertIsNone(radar.is_dup(SAMPLE[0], [SAMPLE[1], SAMPLE[2]]))


class ReportAndSources(unittest.TestCase):
    def test_summarize_stats_and_isolated_list(self):
        rows, _, _ = radar.run(SAMPLE, EMPTY_INTEL, TODAY)
        s = radar.summarize(rows)
        self.assertEqual(s["total"], 5)
        self.assertEqual(s["by_kind"], {"真福利": 3, "抽奖": 1, "试用": 0, "推广": 1})
        self.assertEqual(s["publishable"], 2)
        self.assertEqual(len(s["isolated"]), 2)
        self.assertTrue(all(it["block_hits"] for it in s["isolated"]))

    def test_render_report_has_stats_and_isolation(self):
        rows, entries, posts = radar.run(SAMPLE, EMPTY_INTEL, TODAY)
        report = radar.render_report(rows, entries, posts, "2027-01-02")
        self.assertIn("## 分类统计", report)
        self.assertIn("## 隔离清单", report)
        self.assertIn("抽奖送会员", report)
        self.assertIn("未推送、未改线上", report)

    def test_main_writes_outputs_without_isolated_posts(self):
        with tempfile.TemporaryDirectory() as td:
            argv = ["radar.py", "--candidates", str(BASE / "samples/today-2027-01-02.json"),
                    "--intel", EMPTY_INTEL, "--today", "2027-01-02", "--out", td]
            with mock.patch.object(sys, "argv", argv), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(radar.main(), 0)
            posts_md = (Path(td) / "x-posts.md").read_text(encoding="utf-8")
            report = (Path(td) / "report.md").read_text(encoding="utf-8")
            entries = json.loads((Path(td) / "intel-entries.json").read_text(encoding="utf-8"))
        self.assertNotIn("隔离样本", posts_md)
        self.assertIn("隔离清单", report)
        self.assertEqual(len(entries), 2)

    def test_sources_v2_structure(self):
        self.assertEqual(SOURCES["version"], 2)
        by_id = {s["id"]: s for s in SOURCES["sources"]}
        for lead in ("linux-do", "nodeseek", "v2ex", "epic", "steam", "reddit",
                     "telegram", "github-leads", "x-leads"):
            self.assertEqual(by_id[lead]["tier"], "lead", lead)
        for ev in ("official-pricing-terms", "official-activity",
                   "official-announcement", "official-repo-release"):
            self.assertEqual(by_id[ev]["tier"], "evidence", ev)
        self.assertEqual(by_id["third-party-gateway"]["tier"], "caution")
        cls = SOURCES["classification"]
        self.assertEqual(set(cls["kinds"]), {"genuine", "lottery", "trial", "promo"})
        block = cls["blocklist"]["hard"] + cls["blocklist"]["soft"]
        for w in ("抽奖", "拼车", "推广"):
            self.assertIn(w, block)
        self.assertIn("soft", cls["blocklist"]["exemption"])
        self.assertIn("hard", cls["blocklist"]["exemption"])

    def test_code_defaults_match_sources(self):
        # sources.json 是分类/屏蔽词的单一事实源，内置默认值不许漂移
        cls = SOURCES["classification"]
        for kind, spec in cls["kinds"].items():
            self.assertEqual(radar.DEFAULT_CFG["keywords"][kind],
                             [w.lower() for w in spec["keywords"]], kind)
        self.assertEqual(radar.DEFAULT_CFG["hard"], cls["blocklist"]["hard"])
        self.assertEqual(radar.DEFAULT_CFG["soft"], cls["blocklist"]["soft"])
        cfg = radar.load_cfg()
        self.assertEqual(cfg["hard"], cls["blocklist"]["hard"])


if __name__ == "__main__":
    unittest.main()
