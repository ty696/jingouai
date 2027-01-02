// 金狗AI Workers 入口：静态资产 + 邀请码 API + 贡献者中心/算力中心（D1 env.DB）
// 贡献凭证：积分记录真实贡献，可调用模型算力、解锁深度内容、激活身份权益；不是促销返利。
// 只存邀请码、剩余次数、X 用户名与积分；不存邮箱/密码/验证码。CORS 只允许 https://jingouai.com。
// 积分规则：关注纯跳转不发分；转发带专属链接，按真实访问/新用户回响记分；供码 +5 分；领码有分扣 1 分（没分不设门槛）；
//   每日签到 +3 分、快乐指数心情打卡（1-5 星）+2 分（北京时间每天各一次，今日快乐榜按星级展示）。
// 算力用途：模型聊天 1 分/次、AI 工具箱 2 分/次、推文生成短帖 1 分（280 加权）/长帖 5 分/深度 10 分、深度内容解锁 20/50 分、每日智能挑战答对 +2/答错 -1。
// 说明：不预发动作分，只奖励可归因的真实回响。
// 模型网关：POST /api/chat 扣 1 积分转发免费模型（OpenAI 兼容格式）。
//   密钥只放 Cloudflare 变量/密钥，绝不写进代码或仓库：
//   GEMINI_API_KEY（Google Gemini 免费层，Bearer，官方 OpenAI 兼容端点，模型 gemini-4-hydrogen）、
//   DOTS_API_KEY（小红书 Dots，请求头 api-key）、AMD_API_KEY（AMD Token Factory，Bearer）。
//   可选覆盖：GEMINI_BASE_URL / GEMINI_MODEL / DOTS_BASE_URL / DOTS_MODEL / AMD_BASE_URL / AMD_MODEL（AMD 模型名以官方控制台为准，未配则 AMD 通道视为未开通）。
//   auto 顺序：Gemini 免费优先 → Dots → AMD，失败逐级 fallback，只扣一次分，全失败退款。
//   未配置任何可用通道时返回友好提示且不扣积分；上游调用失败自动退回积分。

const ALLOWED_ORIGIN = "https://jingouai.com";
const CODE_RE = /^[A-Z0-9]{6}$/;
const CODE_TTL_HOURS = 48; // 与 Muse 官方 48 小时兑换窗口对齐，上架超过 48 小时自动下架
const RATE_LIMIT_PER_HOUR = 10;
const CLAIM_RATE_LIMIT_PER_HOUR = 5;
const X_USER_RE = /^[A-Za-z0-9_]{1,15}$/;
const POINTS_SUPPLY = 5;
const POINTS_USE_COST = 1;
const POINTS_CHAT_COST = 1;
const CHAT_RATE_LIMIT_PER_HOUR = 60;
const CHAT_MAX_MESSAGES = 12;
const CHAT_MAX_CONTENT_CHARS = 4000;
const POINTS_CHECKIN_DAILY = 3;
const POINTS_HAPPINESS_DAILY = 2;
const POINTS_TOOL_COST = 2;
const POINTS_TWEET_SHORT_COST = 1; // 短帖：280 加权字内（中文约140字，链接计23）
const POINTS_TWEET_LONG_COST = 5; // 长帖：蓝V长文档
const POINTS_TWEET_DEEP_COST = 10; // 深度推文：结构化深度长文
const POINTS_DRAW_COST = 5;
const POINTS_REPORT_COST = 50;
const DAILY_ACTIONS = { checkin: POINTS_CHECKIN_DAILY, task_verify: 5, task_card: 5, task_feedback: 3 };
const POINTS_ARENA_VOTE = 2;
// 参与心理设计（X 用户）：连签损失厌恶、限时稀缺、周榜竞争、徽章成就、邀请双得。
const STREAK_MILESTONES = { 3: 5, 7: 15, 14: 30, 30: 80 };
const POINTS_INVITE_INVITER = 10;
// 积分飞轮：补签/翻倍回收池、90天过期、抽奖保底、新手3天兑现。
const POINTS_EXPIRE_DAYS = 90;
const POINTS_EXPIRY_WARN_DAYS = 7;
const ITEM_DEFS = {
  makeup_card: { label: "补签卡", cost: 8, desc: "补上近7天内漏签的一天，保住连签（补签当天不发签到分）" },
  double_card: { label: "签到翻倍卡", cost: 6, desc: "使用后下一次签到总奖励翻倍（今天已签则明日生效）" },
};
const DRAW_PITY_EVERY = 10; // 连续9次未中>=5分，第10次必中>=5分
const NEWCOMER_CHECKIN_TARGET = 3;
const NEWCOMER_BONUS = 5;
// 回响型积分：动作只给启动分，真实回响给大头。专属链接点击 +1/次（同访客每天一次、每天上限50），新用户 +30。
const POINTS_ECHO_CLICK = 1;
const ECHO_CLICK_DAILY_CAP = 50;
const POINTS_ECHO_NEW_USER = 30;
const HEAT_POOL_TARGET = 50; // 当日全站专属链接有效访问达标，次日全员签到基础分双倍
const ECHO_REDEEM_DEFS = {
  topic_boost: { label: "话题加热/首页曝光位", cost: 150, desc: "你发起的话题进首页曝光，人工排期上站" },
  pin: { label: "帖子精选/置顶位", cost: 100, desc: "你的帖子/话题站内精选置顶，人工排期" },
  badge: { label: "编号身份徽章", cost: 300, desc: "专属编号徽章，可写进 X 简介展示，一人一号" },
}; // 签满3天奖5分，正好够抽一次奖，完成首次兑现
// 贡献者等级：按累计贡献（正向到账，退款与抽奖返还不计）晋升，花掉不降级。
const LEVEL_DEFS = [
  { id: "observer", name: "观察者", threshold: 0, desc: "刚来到实验室，先看看" },
  { id: "participant", name: "参与者", threshold: 30, desc: "已经开始参与共创" },
  { id: "contributor", name: "贡献者", threshold: 150, desc: "持续带来真实回响" },
  { id: "cocreator", name: "共创者", threshold: 500, desc: "与实验室一起往前走" },
];
// 深度内容：正文只存服务端，解锁后才下发，前端不预埋。
const DEEP_CONTENT = [
  { id: "verify_free_credits", title: "免费额度验真清单：领之前先看这五处", cost: 20, tag: "深度 · 实测方法",
    summary: "把「看起来免费」拆成可核对的五项：主体、门槛、期限、扣费方式、退出路径。",
    body: [
      "第一看主体：额度是谁发的，官网域名和结算主体对不对得上。只在社交帖里出现、官网查不到的活动，先按未证实处理。",
      "第二看门槛：免绑卡、绑卡验证、存卡解锁是三件不同的事。页面写「免费」不等于全程不碰卡，结算页出现卡号输入框就停下来想清楚。",
      "第三看期限：一次性额度、每月刷新、活动截止日要分开记。把截止日写进日历，比事后惋惜有用。",
      "第四看扣费方式：超额是停服还是自动扣费，决定了风险上限。优先选超额返回错误、需要手动充值的服务。",
      "第五看退出路径：能不能删 Key、能不能注销、数据能不能导出。进得去出不来的免费额度，成本在后面。",
      "五项都核对完再注册，顺序不要反。验真花十分钟，省的是后面几小时的排障和焦虑。",
    ] },
  { id: "agent_pipeline", title: "一人公司智能体流水线：从挖掘到发布", cost: 50, tag: "深度 · 共创手记",
    summary: "一个人加一个智能体，怎么把发现机会、核实、生产、发布、复盘串成每天能转的流水线。",
    body: [
      "流水线分五站：挖掘、核实、生产、发布、复盘。每一站只做一件事，站与站之间用清单交接，不靠记忆。",
      "挖掘站只收集不判断：趋势、开源项目、免费额度、用户真实抱怨，先记下来源和日期。没有来源的线索不进下一站。",
      "核实站只回答三个问题：真的吗、门槛是什么、坑在哪。核实不了的就标注未证实，不拿转载当结论。",
      "生产站把核实过的东西做成成品：一条能直接发的帖子、一页能解决问题的工具、一个能跑的脚本。成品的标准是别人拿去就能用。",
      "发布站由人来按最后一下：账号、收款、对外承诺永远留给人。智能体负责把选项和文案准备到只剩确认。",
      "复盘站看数据不看感觉：哪条有回响、哪个工具真有人用、哪一步最耗时。每周只改一个变量，流水线才会越转越顺。",
      "这套流水线的核心不是工具多，而是每一步都有据可查。贡献凭证记录的，正是你在每一站留下的真实参与。",
    ] },
];
const CHALLENGE_REWARD = 2;
const CHALLENGE_PENALTY = 1;
// 每日智能挑战题库：按北京时间日期轮换，正确答案只存服务端。
const CHALLENGE_BANK = [
  { q: "看到「免费额度」活动，第一步最该核对什么？", options: ["转发量高不高", "官方页面与主体是否对得上", "评论区热不热闹", "海报做得好不好看"], answer: 1, explain: "先核主体与官方页面，热度不能替代核实。" },
  { q: "API Key 最安全的存放方式是？", options: ["发到群里备份", "写进公开仓库", "只存服务端机密变量", "截图存在相册"], answer: 2, explain: "Key 只放服务端机密变量，绝不进代码和截图。" },
  { q: "邀请码供需对接里，过期自动下架主要解决什么？", options: ["让页面更好看", "减少领到失效码的概率", "增加供码数量", "替代官方兑换"], answer: 1, explain: "时效管理让清单上留下的码大概率还能用。" },
  { q: "智能体流水线里，哪一步必须由人按最后一下？", options: ["收集线索", "整理清单", "发布与收款确认", "记录日期"], answer: 2, explain: "账号、发布、收款与对外承诺留给人确认。" },
  { q: "判断一个开源项目能不能用，先看什么？", options: ["星数够不够多", "许可证与最近维护状态", "名字响不响亮", "截图漂不漂亮"], answer: 1, explain: "许可证决定能不能用，维护状态决定能不能久用。" },
  { q: "免费模型通道没响应时，合理的计费处理是？", options: ["照扣不误", "自动退回本次积分", "多扣一次重试费", "让用户自己申诉"], answer: 1, explain: "没拿到结果就不该扣费，自动退回最省心。" },
  { q: "回响型积分奖励的核心是什么？", options: ["点击动作本身", "动作带来的真实访问与新用户", "谁的手速快", "谁的小号多"], answer: 1, explain: "奖励真实回响，而不是机械动作。" },
  { q: "上下文窗口越大，实际可用就一定按标称值吗？", options: ["一定", "不一定，要以实测上限为准", "窗口与可用无关", "只看价格"], answer: 1, explain: "标称与实测常有差距，配置要按实测留余量。" },
  { q: "做内容选题时，哪个信号最值得优先？", options: ["自己觉得有趣", "用户反复出现的真实卡点", "对手发了什么就跟什么", "标题够不够夸张"], answer: 1, explain: "真实卡点自带需求，解决问题才有回响。" },
  { q: "积分设有效期并提前提醒，主要目的是？", options: ["让积分贬值", "促使及时调用权益、避免囤积浪费", "增加客服工作量", "显得规则复杂"], answer: 1, explain: "有效期加提醒，让贡献及时变成可用权益。" },
  { q: "验证一个工具是否真免费，最可靠的证据是？", options: ["博主截图", "官方定价页与结算页实测", "群友转述", "广告文案"], answer: 1, explain: "官方定价加结算实测，才算验过。" },
  { q: "一人公司最该自动化的部分是？", options: ["对外承诺", "收款确认", "收集、核实与初稿生产", "账号密码管理"], answer: 2, explain: "重复收集与初稿交给智能体，确认留给人。" },
  { q: "专属链接归因时，同访客每天只算一次是为了？", options: ["少发积分", "防重复刷量、让回响真实", "让链接变短", "方便记忆"], answer: 1, explain: "去重让每一次回响都对应真实访客。" },
  { q: "深度内容用贡献解锁，传递的信号是？", options: ["内容不值钱", "贡献有价值、值得被回馈", "必须付费", "只给熟人看"], answer: 1, explain: "解锁是回馈，不是促销。" },
];
const POINTS_INVITE_INVITEE = 5;
// 诊断升级：消耗回到主业。核查任务15分/模拟盘5分/雷达订阅30分每周，纯虚拟不碰真钱。
const POINTS_VERIFY_COST = 15;
const POINTS_SIM_COST = 5;
const SIM_PAYOUT = 10;
const SIM_SETTLE_DAYS = 7;
const SIM_WIN_GROWTH = 0.03;
const POINTS_RADAR_COST = 30;
const RADAR_TOPICS = {
  github_agent: { label: "GitHub AI Agent 新项目", desc: "日增星数突出的智能体开源项目" },
  free_credits: { label: "免费额度与羊毛", desc: "验过的免费模型/搜索/云额度与截止提醒" },
  x_viral: { label: "X 爆款结构", desc: "中文圈高热度帖的钩子与选题角度" },
  all: { label: "全部信号", desc: "以上三类都看" },
};
const SIM_PROJECTS = [
  { id: "agent_reach", name: "Agent-Reach", repo: "Panniantong/Agent-Reach", note: "多渠道只读抓取" },
  { id: "horizon", name: "Horizon", repo: "Thysrael/Horizon", note: "资讯聚合智能体" },
  { id: "sprite_forge", name: "agent-sprite-forge", repo: "0x0funky/agent-sprite-forge", note: "一句话生成2D游戏" },
  { id: "everything", name: "HeyPuter/everything", repo: "HeyPuter/everything", note: "付费软件免费开源版" },
  { id: "pocketnt", name: "PocketNT", repo: "everettjf/PocketNT", note: "手机免虚拟机跑Windows" },
];
const RADAR_SIGNALS = [
  { day: "2026-12-29", topic: "github_agent", title: "PocketNT：手机跑Windows不用虚拟机", detail: "12月26日新开源，3天1817星；坑：14GB空间+自备Win11许可证，只测过1台Pixel。闲置机尝鲜，主力机别装。" },
  { day: "2026-12-29", topic: "free_credits", title: "Keenable 每月10万次免费搜索", detail: "域名邮箱注册免绑卡满额，普通邮箱先小额需存卡解锁；超额返回402不自动扣费。" },
  { day: "2026-12-29", topic: "free_credits", title: "小红书 Dots API 当前免费", detail: "512K上下文标称、实测约39万；Preview别押生产，Key只展示一次。" },
  { day: "2026-12-29", topic: "x_viral", title: "验羊毛帖跑通：186浏览4个供码", detail: "钩子=反常识+具体数字；结构=结论→步骤→坑→结尾提问。" },
];
const INVITE_DAILY_CAP = 5;
const FLASH_WINDOWS = [
  { id: "flash_morning", label: "早鸟限时", task: "窗口内一键领", start: 7, end: 9, points: 6 },
  { id: "flash_noon", label: "午间限时", task: "窗口内一键领", start: 12, end: 14, points: 8 },
  { id: "flash_night", label: "夜猫限时", task: "窗口内一键领", start: 20, end: 22, points: 10 },
];
// 智能体任务板：每日任务一键完成记分（每天各一次，北京时间）；转发走回响归因，不在此预发。
const AGENT_TASKS = [
  { id: "checkin", label: "每日签到", desc: "来报个到，今天也要开心", points: POINTS_CHECKIN_DAILY },
  { id: "happiness", label: "快乐指数打卡", desc: "记一下今天心情几颗星", points: POINTS_HAPPINESS_DAILY },
  { id: "task_verify", label: "验一条羊毛线索", desc: "发现免费额度线索，去 X 评论区告诉我们", points: 5 },
  { id: "task_card", label: "分享今日一图", desc: "生成今日一图卡片并分享", points: 5 },
  { id: "task_feedback", label: "提一条建议", desc: "网站哪里不好用、想要什么功能，去 X 告诉我们", points: 3 },
  { id: "arena_vote", label: "模型擂台投票", desc: "Dots 和 AMD 你站哪边，投一票", points: POINTS_ARENA_VOTE },
];
// 小游戏抽奖奖池（期望返还约 2.65 分 < 5 分成本，积分净消耗，不刷分）
const DRAW_PRIZES = [
  { points: 0, label: "谢谢参与", weight: 50 },
  { points: 2, label: "返还 2 积分", weight: 25 },
  { points: 5, label: "返还 5 积分（回本）", weight: 15 },
  { points: 10, label: "中奖 10 积分", weight: 8 },
  { points: 30, label: "大奖 30 积分", weight: 2 },
];

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}
function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== ALLOWED_ORIGIN) return json({ ok: false, error: "来源不允许" }, 403);
  return null;
}
async function hashIp(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip || "unknown"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function checkRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
  const row = await db.prepare("SELECT count FROM rate_limit WHERE ip_hash = ? AND window_hour = ?").bind(ipHash, windowHour).first();
  if (row && row.count >= RATE_LIMIT_PER_HOUR) return false;
  await db.prepare("INSERT INTO rate_limit (ip_hash, window_hour, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1").bind(ipHash, windowHour).run();
  return true;
}
async function parseBody(request) {
  try { return await request.json(); } catch { return null; }
}

// 积分表自动建表：每次 API 调用先确保存在，部署后无需手动执行 SQL。
async function ensurePointsTables(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS points (username TEXT PRIMARY KEY, display_name TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 0, claimed_follow INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS point_events (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_point_events_user ON point_events(username, created_at DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limit_points (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS code_events (id INTEGER PRIMARY KEY AUTOINCREMENT, display_name TEXT, code_tail TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_code_events_time ON code_events(created_at DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limit_chat (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS daily_actions (username TEXT NOT NULL, action TEXT NOT NULL, day TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (username, action, day))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS report_redemptions (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, display_name TEXT NOT NULL, cost INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS happiness_checkins (username TEXT NOT NULL, display_name TEXT NOT NULL, day TEXT NOT NULL, score INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (username, day))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_happiness_day_score ON happiness_checkins(day, score DESC, created_at ASC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS arena_votes (username TEXT NOT NULL, display_name TEXT NOT NULL, day TEXT NOT NULL, choice TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (username, day))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_arena_day_choice ON arena_votes(day, choice)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS referrals (invitee TEXT PRIMARY KEY, inviter TEXT NOT NULL, day TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_referrals_inviter_day ON referrals(inviter, day)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS point_lots (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, remaining INTEGER NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_point_lots_user_exp ON point_lots(username, expires_at, id)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS user_items (username TEXT NOT NULL, item TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (username, item))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS item_effects (username TEXT NOT NULL, item TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (username, item, day))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS draw_state (username TEXT PRIMARY KEY, total_draws INTEGER NOT NULL DEFAULT 0, since_prize INTEGER NOT NULL DEFAULT 0)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS flywheel_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS echo_clicks (id INTEGER PRIMARY KEY AUTOINCREMENT, sharer TEXT NOT NULL, visitor_hash TEXT NOT NULL, day TEXT NOT NULL, credited INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(sharer, visitor_hash, day))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_echo_clicks_sharer_day ON echo_clicks(sharer, day)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS echo_redemptions (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, display_name TEXT NOT NULL, item TEXT NOT NULL, cost INTEGER NOT NULL, detail TEXT, badge_no TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_echo_redemptions_user ON echo_redemptions(username, created_at DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS content_unlocks (username TEXT NOT NULL, content_id TEXT NOT NULL, cost INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (username, content_id))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS verify_cards (id INTEGER PRIMARY KEY AUTOINCREMENT, card_no TEXT NOT NULL UNIQUE, username TEXT NOT NULL, display_name TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, verdict TEXT NOT NULL, score INTEGER NOT NULL, card_json TEXT NOT NULL, cost INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_verify_cards_user ON verify_cards(username, id DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sim_bets (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, display_name TEXT NOT NULL, project_id TEXT NOT NULL, repo TEXT NOT NULL, cost INTEGER NOT NULL, baseline_stars INTEGER, settle_stars INTEGER, status TEXT NOT NULL DEFAULT 'open', payout INTEGER NOT NULL DEFAULT 0, settle_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sim_bets_user ON sim_bets(username, id DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS radar_subs (username TEXT NOT NULL, topic TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (username, topic))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS identity_recovery (username TEXT PRIMARY KEY, display_name TEXT NOT NULL, code_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_identity_recovery_hash ON identity_recovery(code_hash)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS challenge_answers (username TEXT NOT NULL, day TEXT NOT NULL, choice INTEGER NOT NULL, correct INTEGER NOT NULL, delta INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (username, day))"),
  ]);
  // 存量积分一次性建批次：从升级日起算90天，不追溯扣旧分。
  const meta = await env.DB.prepare("SELECT value FROM flywheel_meta WHERE key = 'lots_backfilled'").first();
  if (!meta) {
    await env.DB.prepare("INSERT INTO point_lots (username, remaining, expires_at) SELECT username, points, datetime('now', '+' || ? || ' days') FROM points WHERE points > 0").bind(POINTS_EXPIRE_DAYS).run();
    await env.DB.prepare("INSERT OR IGNORE INTO flywheel_meta (key, value) VALUES ('lots_backfilled', datetime('now'))").run();
  }
}
function normalizeUser(raw) {
  const display = String(raw || "").trim().replace(/^@+/, "");
  if (!X_USER_RE.test(display)) return null;
  return { username: display.toLowerCase(), display };
}
async function checkClaimRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
  const row = await db.prepare("SELECT count FROM rate_limit_points WHERE ip_hash = ? AND window_hour = ?").bind(ipHash, windowHour).first();
  if (row && row.count >= CLAIM_RATE_LIMIT_PER_HOUR) return false;
  await db.prepare("INSERT INTO rate_limit_points (ip_hash, window_hour, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1").bind(ipHash, windowHour).run();
  return true;
}
// 给用户加分（供码 +5 等）；用户不存在则建行。返回最新积分。
async function addLot(env, username, amount) {
  if (amount > 0) await env.DB.prepare("INSERT INTO point_lots (username, remaining, expires_at) VALUES (?, ?, datetime('now', '+' || ? || ' days'))").bind(username, amount, POINTS_EXPIRE_DAYS).run();
}
async function consumeLots(env, username, amount) {
  let left = amount;
  const { results } = await env.DB.prepare("SELECT id, remaining FROM point_lots WHERE username = ? AND remaining > 0 ORDER BY expires_at ASC, id ASC").bind(username).all();
  for (const lot of results) {
    if (left <= 0) break;
    const take = Math.min(lot.remaining, left);
    await env.DB.prepare("UPDATE point_lots SET remaining = remaining - ? WHERE id = ?").bind(take, lot.id).run();
    left -= take;
  }
}
// 90天过期清扫：过期批次扣余额并记流水；返回本次过期分数。
async function expirePoints(env, username) {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(remaining),0) AS n FROM point_lots WHERE username = ? AND remaining > 0 AND expires_at <= datetime('now')").bind(username).first();
  const expired = row ? row.n : 0;
  if (expired > 0) {
    await env.DB.prepare("UPDATE point_lots SET remaining = 0 WHERE username = ? AND expires_at <= datetime('now')").bind(username).run();
    await env.DB.prepare("UPDATE points SET points = MAX(points - ?, 0), updated_at = datetime('now') WHERE username = ?").bind(expired, username).run();
    await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'points_expired')").bind(username, -expired).run();
  }
  return expired;
}
async function expiryInfo(env, username) {
  await expirePoints(env, username);
  const soon = await env.DB.prepare("SELECT COALESCE(SUM(remaining),0) AS n, MIN(expires_at) AS first_at FROM point_lots WHERE username = ? AND remaining > 0 AND expires_at <= datetime('now', '+' || ? || ' days')").bind(username, POINTS_EXPIRY_WARN_DAYS).first();
  const next = await env.DB.prepare("SELECT MIN(expires_at) AS first_at FROM point_lots WHERE username = ? AND remaining > 0").bind(username).first();
  return { expire_days: POINTS_EXPIRE_DAYS, warn_days: POINTS_EXPIRY_WARN_DAYS, expiring_soon: soon ? soon.n : 0, expiring_soon_at: soon && soon.n > 0 ? soon.first_at : null, next_expiry_at: next ? next.first_at : null };
}
async function addPoints(env, user, delta, reason) {
  await expirePoints(env, user.username);
  await env.DB.prepare("INSERT INTO points (username, display_name, points) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET points = points + ?, updated_at = datetime('now')")
    .bind(user.username, user.display, delta, delta).run();
  await addLot(env, user.username, delta);
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, ?)").bind(user.username, delta, reason).run();
  const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
  return row ? row.points : delta;
}

// 北京时间日期（UTC+8），每日任务按这个算天。
function beijingDay() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
// 原子扣分：余额够才扣并记流水，返回 true；不够返回 false（不扣）。
async function spendPoints(env, user, cost, reason) {
  await expirePoints(env, user.username);
  const upd = await env.DB.prepare("UPDATE points SET points = points - ?, updated_at = datetime('now') WHERE username = ? AND points >= ?")
    .bind(cost, user.username, cost).run();
  if (!upd.meta || upd.meta.changes === 0) return false;
  await consumeLots(env, user.username, cost);
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, ?)").bind(user.username, -cost, reason).run();
  return true;
}
async function refundPoints(env, user, cost, reason) {
  await env.DB.prepare("UPDATE points SET points = points + ?, updated_at = datetime('now') WHERE username = ?").bind(cost, user.username).run();
  await addLot(env, user.username, cost);
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, ?)").bind(user.username, cost, reason).run();
}
async function currentPoints(env, username) {
  const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(username).first();
  return row ? row.points : 0;
}
// 贡献者等级：累计贡献晋升，花掉不降级。
function levelFromEarned(earned) {
  let cur = LEVEL_DEFS[0], next = null;
  for (let i = 0; i < LEVEL_DEFS.length; i++) {
    if (earned >= LEVEL_DEFS[i].threshold) { cur = LEVEL_DEFS[i]; next = LEVEL_DEFS[i + 1] || null; }
  }
  return { id: cur.id, name: cur.name, desc: cur.desc, earned_total: earned,
    next: next ? { id: next.id, name: next.name, threshold: next.threshold, remaining: next.threshold - earned } : null,
    progress: next ? Math.min(1, (earned - cur.threshold) / (next.threshold - cur.threshold)) : 1 };
}
async function levelInfo(env, username) {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS n FROM point_events WHERE username = ? AND delta > 0 AND reason NOT LIKE '%refund' AND reason NOT IN ('game_prize','sim_prize')").bind(username).first();
  return levelFromEarned(row ? row.n : 0);
}

async function listCodes(env) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE codes SET status = 'expired', updated_at = datetime('now') WHERE status = 'available' AND created_at < datetime('now', '-${CODE_TTL_HOURS} hours')`),
    env.DB.prepare("UPDATE codes SET status = 'used', updated_at = datetime('now') WHERE status = 'available' AND remaining <= 0"),
  ]);
  const { results } = await env.DB.prepare(`SELECT code, remaining, created_at FROM codes WHERE status = 'available' AND remaining > 0 AND created_at >= datetime('now', '-${CODE_TTL_HOURS} hours') ORDER BY created_at DESC LIMIT 100`).all();
  return json({ ok: true, codes: results });
}

async function submitCode(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const code = String(body.code || "").trim().toUpperCase();
  const remaining = Number(body.remaining);
  if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码须为6位字母或数字" }, 400);
  if (!Number.isInteger(remaining) || remaining < 1 || remaining > 3) return json({ ok: false, error: "剩余次数须为1到3" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkRateLimit(env.DB, ip))) return json({ ok: false, error: "提交太频繁，请稍后再试" }, 429);
  const existing = await env.DB.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
  if (existing) return json({ ok: false, error: "这个邀请码已在清单里" }, 409);
  await env.DB.prepare("INSERT INTO codes (code, remaining, status) VALUES (?, ?, 'available')").bind(code, remaining).run();
  // 积分闭环：供方填了 X 用户名，供码成功 +5 分
  let points = null;
  const supplier = normalizeUser(body.user);
  if (supplier) points = await addPoints(env, supplier, POINTS_SUPPLY, "supply_code");
  return json({ ok: true, code, remaining, points_added: supplier ? POINTS_SUPPLY : 0, points });
}

async function useCode(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const code = String(body.code || "").trim().toUpperCase();
  if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码格式错误" }, 400);
  const row = await env.DB.prepare(`SELECT remaining, status, created_at >= datetime('now', '-' || ? || ' hours') AS fresh FROM codes WHERE code = ?`).bind(CODE_TTL_HOURS, code).first();
  if (!row || row.status !== "available" || row.remaining <= 0) return json({ ok: false, error: "邀请码不可用或已用完" }, 404);
  if (!row.fresh) {
    await env.DB.prepare("UPDATE codes SET status = 'expired', updated_at = datetime('now') WHERE code = ? AND status = 'available'").bind(code).run();
    return json({ ok: false, error: "邀请码上架已超过48小时，已自动下架" }, 410);
  }
  const remaining = row.remaining - 1;
  const status = remaining <= 0 ? "used" : "available";
  await env.DB.prepare("UPDATE codes SET remaining = ?, status = ?, updated_at = datetime('now') WHERE code = ?").bind(remaining, status, code).run();
  const takerEarly = normalizeUser(body.user);
  await env.DB.prepare("INSERT INTO code_events (display_name, code_tail) VALUES (?, ?)").bind(takerEarly ? takerEarly.display : null, code.slice(-2)).run();
  // 积分闭环：领码人填了 X 用户名且有积分，扣 1 分优先领码；没分也能领，不设门槛
  let points = null, points_deducted = 0;
  const taker = normalizeUser(body.user);
  if (taker) {
    const upd = await env.DB.prepare("UPDATE points SET points = points - ?, updated_at = datetime('now') WHERE username = ? AND points >= ?")
      .bind(POINTS_USE_COST, taker.username, POINTS_USE_COST).run();
    if (upd.meta && upd.meta.changes > 0) {
      points_deducted = POINTS_USE_COST;
      await consumeLots(env, taker.username, POINTS_USE_COST);
      await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'use_code')").bind(taker.username, -POINTS_USE_COST).run();
    }
    const prow = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(taker.username).first();
    points = prow ? prow.points : 0;
  }
  return json({ ok: true, code, remaining, status, points_deducted, points });
}

// GET /api/codes/recent：最近领码动态，用户名脱敏、只露码尾号。
function maskName(name) {
  if (!name) return "一位朋友";
  const n = String(name);
  if (n.length <= 2) return n[0] + "***";
  return n[0] + "***" + n[n.length - 1];
}
async function recentCodes(env) {
  const { results } = await env.DB.prepare("SELECT display_name, code_tail, created_at FROM code_events ORDER BY id DESC LIMIT 20").all();
  return json({ ok: true, recent: results.map((r) => ({ user: maskName(r.display_name), code_tail: r.code_tail, created_at: r.created_at })) });
}


// ---------- 参与激励：连签 / 限时 / 周榜 / 徽章 / 邀请 ----------
function beijingNow() { return new Date(Date.now() + 8 * 3600 * 1000); }
function dayOffset(day, offset) {
  const d = new Date(day + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
async function checkinDays(env, username) {
  const { results } = await env.DB.prepare("SELECT day FROM daily_actions WHERE username = ? AND action = 'checkin' ORDER BY day DESC LIMIT 90").bind(username).all();
  return new Set(results.map((r) => r.day));
}
function streakFrom(days, today) {
  let start = null;
  if (days.has(today)) start = today;
  else if (days.has(dayOffset(today, -1))) start = dayOffset(today, -1);
  if (!start) return { streak: 0, checked_today: false, at_risk: false };
  let n = 0, cur = start;
  while (days.has(cur)) { n++; cur = dayOffset(cur, -1); }
  return { streak: n, checked_today: days.has(today), at_risk: !days.has(today) && n > 0 };
}
function nextMilestone(streak) {
  for (const m of [3, 7, 14, 30]) if (streak < m) return { days: m, bonus: STREAK_MILESTONES[m], left: m - streak };
  return null;
}
function flashState() {
  const now = beijingNow();
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  for (const w of FLASH_WINDOWS) {
    if (mins >= w.start * 60 && mins < w.end * 60)
      return { active: true, ...w, ends_in_seconds: w.end * 3600 - (mins * 60 + now.getUTCSeconds()) };
  }
  let next = FLASH_WINDOWS.find((w) => mins < w.start * 60);
  let waitMin;
  if (next) waitMin = next.start * 60 - mins;
  else { next = FLASH_WINDOWS[0]; waitMin = 24 * 60 - mins + next.start * 60; }
  return { active: false, next: { ...next }, starts_in_seconds: waitMin * 60 - now.getUTCSeconds() };
}
async function weeklyBoard(env, username) {
  const { results } = await env.DB.prepare(
    "SELECT e.username AS username, COALESCE(p.display_name, e.username) AS user, SUM(e.delta) AS earned FROM point_events e LEFT JOIN points p ON p.username = e.username WHERE e.delta > 0 AND e.reason NOT LIKE '%refund' AND e.reason NOT IN ('game_prize','sim_prize') AND e.created_at >= datetime('now', '-7 days') GROUP BY e.username ORDER BY earned DESC, MIN(e.created_at) ASC LIMIT 50"
  ).all();
  let my = null;
  if (username) {
    const idx = results.findIndex((r) => r.username === username);
    if (idx >= 0) my = { rank: idx + 1, earned: results[idx].earned, gap_to_next: idx > 0 ? results[idx - 1].earned - results[idx].earned + 1 : 0, next_user: idx > 0 ? results[idx - 1].user : null };
    else {
      const row = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS earned FROM point_events WHERE username = ? AND delta > 0 AND reason NOT LIKE '%refund' AND reason NOT IN ('game_prize','sim_prize') AND created_at >= datetime('now', '-7 days')").bind(username).first();
      my = { rank: null, earned: row ? row.earned : 0, gap_to_next: results.length ? results[results.length - 1].earned - (row ? row.earned : 0) + 1 : 0, next_user: null };
    }
  }
  return { board: results.slice(0, 10).map((r, i) => ({ rank: i + 1, user: r.user, earned: r.earned })), my };
}
async function userBadges(env, user, streak) {
  const q = async (sql, ...binds) => { const r = await env.DB.prepare(sql).bind(...binds).first(); return r ? (r.n ?? r.total ?? 0) : 0; };
  const [follow, supply, invites, happyDays, arenaDays, checkinTotal, earned, spentActions] = await Promise.all([
    q("SELECT claimed_follow AS n FROM points WHERE username = ?", user.username),
    q("SELECT COUNT(*) AS n FROM point_events WHERE username = ? AND reason = 'supply_code'", user.username),
    q("SELECT COUNT(*) AS n FROM referrals WHERE inviter = ?", user.username),
    q("SELECT COUNT(*) AS n FROM happiness_checkins WHERE username = ?", user.username),
    q("SELECT COUNT(*) AS n FROM arena_votes WHERE username = ?", user.username),
    q("SELECT COUNT(*) AS n FROM daily_actions WHERE username = ? AND action = 'checkin'", user.username),
    q("SELECT COALESCE(SUM(delta),0) AS n FROM point_events WHERE username = ? AND delta > 0 AND reason NOT LIKE '%refund'", user.username),
    q("SELECT COUNT(*) AS n FROM point_events WHERE username = ? AND delta < 0", user.username),
  ]);
  const defs = [
    { id: "first_checkin", name: "初来乍到", desc: "完成首次签到", progress: checkinTotal >= 1 ? 1 : 0, target: 1 },
    { id: "streak3", name: "三日之约", desc: "连签 3 天", progress: Math.min(streak, 3), target: 3 },
    { id: "streak7", name: "一周不落", desc: "连签 7 天", progress: Math.min(streak, 7), target: 7 },
    { id: "streak30", name: "月度常客", desc: "连签 30 天", progress: Math.min(streak, 30), target: 30 },
    { id: "supplier", name: "供码侠", desc: "供码上架 3 次", progress: Math.min(supply, 3), target: 3 },
    { id: "inviter", name: "带朋友来", desc: "成功邀请 3 位朋友", progress: Math.min(invites, 3), target: 3 },
    { id: "happy7", name: "快乐收藏家", desc: "快乐打卡累计 7 天", progress: Math.min(happyDays, 7), target: 7 },
    { id: "arena7", name: "擂台常客", desc: "模型擂台投票 7 天", progress: Math.min(arenaDays, 7), target: 7 },
    { id: "earned200", name: "掘金能手", desc: "累计赚到 200 积分", progress: Math.min(earned, 200), target: 200 },
    { id: "spender10", name: "会花才算赚", desc: "用积分消费 10 次", progress: Math.min(spentActions, 10), target: 10 },
  ];
  return { badges: defs.map((b) => ({ ...b, unlocked: b.progress >= b.target })), stats: { supply, invites, happy_days: happyDays, arena_days: arenaDays, checkin_total: checkinTotal, earned_total: earned } };
}
// GET /api/engagement?user=xxx：连签/限时/周榜/徽章/邀请一站式状态。
async function engagement(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  const today = beijingDay();
  const flash = flashState();
  let flashDone = false;
  if (user && flash.active) {
    const row = await env.DB.prepare("SELECT action FROM daily_actions WHERE username = ? AND action = ? AND day = ?").bind(user.username, flash.id, today).first();
    flashDone = !!row;
  }
  const weekly = await weeklyBoard(env, user ? user.username : null);
  const heat = await heatPool(env, today);
  let mine = null;
  if (user) {
    const days = await checkinDays(env, user.username);
    const st = streakFrom(days, today);
    const badgeData = await userBadges(env, user, st.streak);
    const inviteToday = await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE inviter = ? AND day = ?").bind(user.username, today).first();
    const inv = await itemInventory(env, user.username);
    const expiry = await expiryInfo(env, user.username);
    const newcomerClaimed = await env.DB.prepare("SELECT COUNT(*) AS n FROM point_events WHERE username = ? AND reason = 'newcomer_bonus'").bind(user.username).first();
    const drawRow = await env.DB.prepare("SELECT total_draws, since_prize FROM draw_state WHERE username = ?").bind(user.username).first();
    mine = {
      items: inv, expiry, level: await levelInfo(env, user.username),
      newcomer: { checkin_days: Math.min(badgeData.stats.checkin_total, NEWCOMER_CHECKIN_TARGET), target: NEWCOMER_CHECKIN_TARGET, bonus: NEWCOMER_BONUS, claimed: !!(newcomerClaimed && newcomerClaimed.n > 0), note: "签满3天奖5分；首次签到+3当天即可调用模型算力，先兑现一次贡献价值" },
      draw_pity: { total_draws: drawRow ? drawRow.total_draws : 0, since_prize: drawRow ? drawRow.since_prize : 0, pity_every: DRAW_PITY_EVERY, draws_to_pity: DRAW_PITY_EVERY - (drawRow ? drawRow.since_prize : 0) },
      streak: st.streak, checked_today: st.checked_today, at_risk: st.at_risk,
      next_milestone: nextMilestone(st.streak),
      badges: badgeData.badges, stats: badgeData.stats,
      invite: { total: badgeData.stats.invites, today: inviteToday ? inviteToday.n : 0, daily_cap: INVITE_DAILY_CAP, inviter_points: POINTS_INVITE_INVITER, invitee_points: POINTS_INVITE_INVITEE, link: "https://jingouai.com/points.html?ref=" + encodeURIComponent(user.display) + "#points" },
    };
  }
  return json({ ok: true, day: today, flash: { ...flash, done: flashDone }, weekly, heat, echo: user ? await echoSummary(env, user) : null, mine,
    rules: { streak: "签到基础 +3，连签第2天起每天额外 +1（上限+7）；连签3/7/14/30天再奖 +5/+15/+30/+80，断签清零；补签卡8分补近7天漏签，翻倍卡6分下次签到翻倍", flash: "北京时间7-9/12-14/20-22限时任务，过期不补", invite: "好友用你的链接首次签到，你得邀请+10与新用户回响+30、好友额外+5；每人每天最多带5位", expiry: "贡献凭证自到账起90天有效，先到期先调用，过期前7天在这里提醒；仅限站内使用，不可提现、不可兑换人民币、不可转让", draw: "幸运探索5分/次，概率公示：0分50%、2分25%、5分15%、10分8%、30分2%；连续9次未中5分以上，第10次保底必中5分以上" } });
}
// POST /api/flash/claim {user}：限时窗口内一键领，过期不能补。
async function flashClaim(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const flash = flashState();
  if (!flash.active) return json({ ok: false, error: "现在不在限时窗口，下一场「" + flash.next.label + "」北京时间 " + flash.next.start + ":00 开始。", code: "flash_closed", flash }, 409);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const day = beijingDay();
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO daily_actions (username, action, day) VALUES (?, ?, ?)").bind(user.username, flash.id, day).run();
  if (!ins.meta || ins.meta.changes === 0) return json({ ok: false, error: "这场限时任务你已经领过了，下一场再来。", code: "already_claimed_today", points: await currentPoints(env, user.username) }, 409);
  const points = await addPoints(env, user, flash.points, flash.id);
  return json({ ok: true, user: user.display, flash: flash.id, label: flash.label, points_added: flash.points, points, note: "限时奖励已到账" });
}

// GET /api/points?user=xxx：查积分。GET /api/points/board：积分榜前 20。
async function getPoints(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  if (!user) return json({ ok: false, error: "请提供有效的 X 用户名" }, 400);
  const row = await env.DB.prepare("SELECT display_name, points, claimed_follow FROM points WHERE username = ?").bind(user.username).first();
  const day = beijingDay();
  const { results: acts } = await env.DB.prepare("SELECT action FROM daily_actions WHERE username = ? AND day = ?").bind(user.username, day).all();
  const happy = await env.DB.prepare("SELECT score FROM happiness_checkins WHERE username = ? AND day = ?").bind(user.username, day).first();
  const daily = { like: acts.some((a) => a.action === "like"), share: acts.some((a) => a.action === "share"), checkin: acts.some((a) => a.action === "checkin"), happiness: !!happy, happiness_score: happy ? happy.score : null, day };
  const expiry = await expiryInfo(env, user.username);
  const fresh = row ? await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first() : null;
  const level = await levelInfo(env, user.username);
  if (!row) return json({ ok: true, user: user.display, points: 0, claimed_follow: false, exists: false, daily, expiry, level });
  return json({ ok: true, user: row.display_name, points: fresh ? fresh.points : row.points, claimed_follow: !!row.claimed_follow, exists: true, daily, expiry, level });
}
async function pointsBoard(env) {
  const { results } = await env.DB.prepare("SELECT p.display_name AS user, p.points AS points, COALESCE((SELECT SUM(e.delta) FROM point_events e WHERE e.username = p.username AND e.delta > 0 AND e.reason NOT LIKE '%refund' AND e.reason NOT IN ('game_prize','sim_prize')),0) AS earned FROM points p ORDER BY p.points DESC, p.updated_at ASC LIMIT 20").all();
  return json({ ok: true, board: results.map((r) => ({ user: r.user, points: r.points, level: levelFromEarned(r.earned).name })) });
}


// POST /api/points/action {user, action, ref?}：签到 +3（首次签到静默绑邀请）/ 任务，每天各一次。
async function dailyAction(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "X 用户名须为 1-15 位字母、数字或下划线" }, 400);
  const action = String(body.action || "").toLowerCase();
  const reward = DAILY_ACTIONS[action];
  if (!reward) return json({ ok: false, error: "任务不存在" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const day = beijingDay();
  // 先占位防重复：主键 (username, action, day)，冲突即今天已领。
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO daily_actions (username, action, day) VALUES (?, ?, ?)").bind(user.username, action, day).run();
  if (!ins.meta || ins.meta.changes === 0) {
    const doneTask = AGENT_TASKS.find((t) => t.id === action);
    const doneLabel = doneTask ? doneTask.label : action;
    return json({ ok: false, error: "今天已经完成「" + doneLabel + "」了，明天再来。", code: "already_claimed_today", points: await currentPoints(env, user.username) }, 409);
  }
  let points = await addPoints(env, user, reward, "daily_" + action);
  let streak = null, streakBonus = 0, milestoneBonus = 0, doubleBonus = 0, newcomerBonus = 0, heatBonus = 0, inviteBonus = 0, invitedBy = null;
  if (action === "checkin") {
    const prior = await env.DB.prepare("SELECT COUNT(*) AS n FROM daily_actions WHERE username = ? AND action = 'checkin'").bind(user.username).first();
    const ref = normalizeUser(body.ref);
    if (prior && prior.n === 1 && ref && ref.username !== user.username) {
      const inviterRow = await env.DB.prepare("SELECT display_name FROM points WHERE username = ?").bind(ref.username).first();
      if (inviterRow) {
        const todayCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE inviter = ? AND day = ?").bind(ref.username, day).first();
        if (!todayCount || todayCount.n < INVITE_DAILY_CAP) {
          const insRef = await env.DB.prepare("INSERT OR IGNORE INTO referrals (invitee, inviter, day) VALUES (?, ?, ?)").bind(user.username, ref.username, day).run();
          if (insRef.meta && insRef.meta.changes > 0) {
            invitedBy = inviterRow.display_name;
            await addPoints(env, { username: ref.username, display: inviterRow.display_name }, POINTS_INVITE_INVITER, "invite_friend");
            await addPoints(env, { username: ref.username, display: inviterRow.display_name }, POINTS_ECHO_NEW_USER, "echo_new_user");
            points = await addPoints(env, user, POINTS_INVITE_INVITEE, "invited_bonus");
            inviteBonus = POINTS_INVITE_INVITEE;
          }
        }
      }
    }
  }
  if (action === "checkin") {
    const yHeat = await heatPool(env, dayOffset(day, -1));
    if (yHeat.unlocked) { heatBonus = reward; points = await addPoints(env, user, heatBonus, "heat_pool_double"); }
  }
  if (action === "checkin") {
    const days = await checkinDays(env, user.username);
    streak = streakFrom(days, day).streak;
    streakBonus = Math.min(Math.max(streak - 1, 0), 7);
    milestoneBonus = STREAK_MILESTONES[streak] || 0;
    if (streakBonus > 0) points = await addPoints(env, user, streakBonus, "streak_bonus");
    if (milestoneBonus > 0) points = await addPoints(env, user, milestoneBonus, "streak_milestone_" + streak);
    const eff = await env.DB.prepare("SELECT day FROM item_effects WHERE username = ? AND item = 'double_card' AND day = ?").bind(user.username, day).first();
    if (eff) {
      doubleBonus = reward + streakBonus + milestoneBonus;
      await env.DB.prepare("DELETE FROM item_effects WHERE username = ? AND item = 'double_card' AND day = ?").bind(user.username, day).run();
      points = await addPoints(env, user, doubleBonus, "double_card_bonus");
    }
    const totalRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM daily_actions WHERE username = ? AND action = 'checkin'").bind(user.username).first();
    const claimedRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM point_events WHERE username = ? AND reason = 'newcomer_bonus'").bind(user.username).first();
    if (totalRow && totalRow.n >= NEWCOMER_CHECKIN_TARGET && (!claimedRow || claimedRow.n === 0)) {
      newcomerBonus = NEWCOMER_BONUS;
      points = await addPoints(env, user, newcomerBonus, "newcomer_bonus");
    }
  }
  return json({ ok: true, user: user.display, action, day, points_added: reward + streakBonus + milestoneBonus + doubleBonus + newcomerBonus + heatBonus + inviteBonus, invite_bonus: inviteBonus, invited_by: invitedBy, heat_bonus: heatBonus, base_points: reward, streak, streak_bonus: streakBonus, milestone_bonus: milestoneBonus, double_bonus: doubleBonus, newcomer_bonus: newcomerBonus, next_milestone: streak ? nextMilestone(streak) : null, points, note: action === "checkin" ? "连签 " + streak + " 天，明天别断，断了从头算。" + (doubleBonus ? "翻倍卡生效，额外 +" + doubleBonus + " 分。" : "") + (newcomerBonus ? "新手签满3天奖 +" + newcomerBonus + " 分，正好够抽一次奖，去兑现吧。" : "")  : "任务完成，积分已到账。" });
}

// POST /api/happiness {user, score:1-5}：快乐指数心情打卡 +2 分，北京时间每天一次。
async function happinessCheckin(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "X 用户名须为 1-15 位字母、数字或下划线" }, 400);
  const score = Number(body.score);
  if (!Number.isInteger(score) || score < 1 || score > 5) return json({ ok: false, error: "心情须选 1 到 5 星" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "打卡太频繁，请稍后再试" }, 429);
  const day = beijingDay();
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO happiness_checkins (username, display_name, day, score) VALUES (?, ?, ?, ?)")
    .bind(user.username, user.display, day, score).run();
  if (!ins.meta || ins.meta.changes === 0) {
    const existing = await env.DB.prepare("SELECT score FROM happiness_checkins WHERE username = ? AND day = ?").bind(user.username, day).first();
    return json({ ok: false, error: "今天已经打过卡了，明天再来记录快乐指数。", code: "already_claimed_today", score: existing ? existing.score : null, points: await currentPoints(env, user.username) }, 409);
  }
  const points = await addPoints(env, user, POINTS_HAPPINESS_DAILY, "daily_happiness");
  return json({ ok: true, user: user.display, day, score, points_added: POINTS_HAPPINESS_DAILY, points });
}

// GET /api/happiness/board：今日快乐榜（星级高到低、同星先打卡在前）+ 今日统计。
async function happinessBoard(env) {
  const day = beijingDay();
  const { results } = await env.DB.prepare(
    "SELECT display_name AS user, score, created_at FROM happiness_checkins WHERE day = ? ORDER BY score DESC, created_at ASC LIMIT 20"
  ).bind(day).all();
  const stat = await env.DB.prepare(
    "SELECT COUNT(*) AS total, COALESCE(AVG(score), 0) AS average FROM happiness_checkins WHERE day = ?"
  ).bind(day).first();
  return json({ ok: true, day, total: stat ? stat.total : 0, average: stat ? Math.round(stat.average * 10) / 10 : 0, board: results });
}

// GET /api/points/catalog：积分赚取与用途清单（前端展示用，数字以服务端为准）。
function pointsCatalog() {
  return json({
    ok: true,
    earn: [
      { id: "supply", label: "供一个邀请码上架", points: POINTS_SUPPLY, limit: "每次供码" },
      { id: "checkin", label: "每日签到", points: POINTS_CHECKIN_DAILY, limit: "每天一次" },
      { id: "happiness", label: "快乐指数心情打卡（1-5 星）", points: POINTS_HAPPINESS_DAILY, limit: "每天一次" },
      { id: "task_verify", label: "智能体任务：核实一条免费额度线索", points: 5, limit: "每天一次" },
      { id: "challenge", label: "每日智能挑战（答对 +" + CHALLENGE_REWARD + "，答错 -" + CHALLENGE_PENALTY + "）", points: CHALLENGE_REWARD, limit: "每天一次" },
      { id: "task_card", label: "智能体任务：分享今日一图", points: 5, limit: "每天一次" },
      { id: "task_feedback", label: "智能体任务：提一条建议", points: 3, limit: "每天一次" },
      { id: "arena_vote", label: "模型擂台投票", points: POINTS_ARENA_VOTE, limit: "每天一次" },
      { id: "streak", label: "连签奖励（第2天起每天额外+1上限+7，3/7/14/30天再奖+5/+15/+30/+80）", points: 7, limit: "断签清零" },
      { id: "flash", label: "限时任务（北京时间7-9/12-14/20-22）", points: 10, limit: "每场一次，过期不补" },
      { id: "invite", label: "邀请好友首次签到（你得邀请+10与新用户回响+30，好友额外+5）", points: POINTS_INVITE_INVITER, limit: "每天最多带5位" },
      { id: "echo_click", label: "回响：专属链接带来有效访问", points: POINTS_ECHO_CLICK, limit: "同访客每天一次，每天上限50分" },
      { id: "echo_new_user", label: "回响：专属链接带来新用户", points: POINTS_ECHO_NEW_USER, limit: "每位新用户一次" },
      { id: "heat_pool", label: "全站热度池达标，次日签到基础分双倍", points: POINTS_CHECKIN_DAILY, limit: "当日全站专属链接有效访问达" + HEAT_POOL_TARGET + "次" },
    ],
    spend: [
      { id: "verify", label: "智能体核查任务（链接/仓库三维核查卡，存入挖掘档案）", cost: POINTS_VERIFY_COST, url: "points.html" },
      { id: "sim", label: "机会信号模拟盘（虚拟下注，7天后按星数增长结算）", cost: POINTS_SIM_COST, url: "points.html" },
      { id: "radar", label: "雷达信号订阅（7天）", cost: POINTS_RADAR_COST, url: "points.html" },
      { id: "chat", label: "模型聊天", cost: POINTS_CHAT_COST, url: "model.html" },
      { id: "tool", label: "AI 工具箱（文案/标题/钩子/算命/测名字/今日运势/今日一图，娱乐参考）", cost: POINTS_TOOL_COST, url: "model.html#tools" },
      { id: "daily_card", label: "AI 今日一图分享卡片", cost: POINTS_TOOL_COST, url: "model.html#daily-card" },
      { id: "tweet_short", label: "推文生成·短帖（280 加权字内，普通号可直接发）", cost: POINTS_TWEET_SHORT_COST, url: "model.html#tools" },
      { id: "tweet_long", label: "推文生成·长帖（蓝V长文档）", cost: POINTS_TWEET_LONG_COST, url: "model.html#tools" },
      { id: "tweet_deep", label: "推文生成·深度（结构化深度长文）", cost: POINTS_TWEET_DEEP_COST, url: "model.html#tools" },
      { id: "deep_verify", label: "解锁深度内容《" + DEEP_CONTENT[0].title + "》", cost: DEEP_CONTENT[0].cost, url: "points.html" },
      { id: "deep_pipeline", label: "解锁深度内容《" + DEEP_CONTENT[1].title + "》", cost: DEEP_CONTENT[1].cost, url: "points.html" },
      { id: "draw", label: "幸运探索（概率与保底公示）", cost: POINTS_DRAW_COST, url: "points.html" },
      { id: "report", label: "激活实测报告（筹备中，先登记）", cost: POINTS_REPORT_COST, url: "points.html" },
      { id: "use_code", label: "复制领码优先（没分也能领）", cost: POINTS_USE_COST, url: "muse.html#pool" },
      { id: "makeup_card", label: "补签卡（补近7天漏签保连签）", cost: ITEM_DEFS.makeup_card.cost, url: "points.html" },
      { id: "double_card", label: "签到翻倍卡（下次签到总奖励翻倍）", cost: ITEM_DEFS.double_card.cost, url: "points.html" },
      { id: "topic_boost", label: ECHO_REDEEM_DEFS.topic_boost.label, cost: ECHO_REDEEM_DEFS.topic_boost.cost, url: "points.html" },
      { id: "pin", label: ECHO_REDEEM_DEFS.pin.label, cost: ECHO_REDEEM_DEFS.pin.cost, url: "points.html" },
      { id: "badge", label: ECHO_REDEEM_DEFS.badge.label, cost: ECHO_REDEEM_DEFS.badge.cost, url: "points.html" },
    ],
    draw: { cost: POINTS_DRAW_COST, prizes: DRAW_PRIZES.map((x) => ({ points: x.points, label: x.label, probability: x.weight + "%" })), pity: "连续9次未中5分以上，第10次保底必中5分以上（5/10/30分按原权重比例）", expected_return: 2.65 },
    expiry: { days: POINTS_EXPIRE_DAYS, warn_days: POINTS_EXPIRY_WARN_DAYS, rule: "积分自到账起90天过期，先到期先花，过期前7天站内提醒" },
    newcomer: { target_checkins: NEWCOMER_CHECKIN_TARGET, bonus: NEWCOMER_BONUS, rule: "首次签到+3当天即可调用模型算力，先兑现一次；签满3天再奖5分" },
    levels: LEVEL_DEFS.map((l) => ({ id: l.id, name: l.name, threshold: l.threshold, desc: l.desc })),
    challenge: { reward: CHALLENGE_REWARD, penalty: CHALLENGE_PENALTY, rule: "每日一题，答对 +" + CHALLENGE_REWARD + " 分，答错 -" + CHALLENGE_PENALTY + " 分，每天一次（北京时间）" },
    deep_content: DEEP_CONTENT.map((c) => ({ id: c.id, title: c.title, cost: c.cost, tag: c.tag, summary: c.summary })),
    core_spend: { verify: POINTS_VERIFY_COST, sim: POINTS_SIM_COST, radar_week: POINTS_RADAR_COST, rule: "消耗回到主业：核查、模拟盘、雷达订阅；模拟盘纯虚拟不碰真钱、不荐币" },
    note: "贡献凭证仅限站内使用，不可提现、不可兑换人民币、不可转让；自到账起90天有效。关注纯跳转不发分，转发按专属链接真实回响记分；签到、快乐打卡与每日挑战每天各一次（北京时间）。",
  });
}

// POST /api/game/draw {user}：小游戏抽奖 5 分/次，奖池返还积分，期望返还低于成本。
async function gameDraw(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "抽得太频繁了，请稍后再试" }, 429);
  if (!(await spendPoints(env, user, POINTS_DRAW_COST, "game_draw"))) {
    return json({ ok: false, error: "算力不足，幸运探索要 " + POINTS_DRAW_COST + " 分。签到 +3、供码 +5，或分享专属链接赚回响。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  const stateRow = await env.DB.prepare("SELECT total_draws, since_prize FROM draw_state WHERE username = ?").bind(user.username).first();
  const sincePrize = stateRow ? stateRow.since_prize : 0;
  const pity = sincePrize >= DRAW_PITY_EVERY - 1;
  const pool = pity ? DRAW_PRIZES.filter((x) => x.points >= 5) : DRAW_PRIZES;
  const totalWeight = pool.reduce((sum, p) => sum + p.weight, 0);
  let roll = Math.random() * totalWeight;
  let prize = pool[0];
  for (const p of pool) { roll -= p.weight; if (roll < 0) { prize = p; break; } }
  const newSince = prize.points >= 5 ? 0 : sincePrize + 1;
  await env.DB.prepare("INSERT INTO draw_state (username, total_draws, since_prize) VALUES (?, 1, ?) ON CONFLICT(username) DO UPDATE SET total_draws = total_draws + 1, since_prize = ?").bind(user.username, newSince, newSince).run();
  let points = await currentPoints(env, user.username);
  if (prize.points > 0) points = await addPoints(env, user, prize.points, "game_prize");
  return json({ ok: true, prize: prize.label, prize_points: prize.points, points_spent: POINTS_DRAW_COST, points, pity_triggered: pity, draw_pity: { since_prize: newSince, pity_every: DRAW_PITY_EVERY, draws_to_pity: DRAW_PITY_EVERY - newSince }, probabilities: "0分50% / 2分25% / 5分15% / 10分8% / 30分2%；连续9次未中5分以上，第10次保底必中5分以上" });
}

// POST /api/report/redeem {user}：实测报告兑换 50 分（占位登记，报告上线后凭记录发放）。
async function reportRedeem(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  if (!(await spendPoints(env, user, POINTS_REPORT_COST, "report_redeem"))) {
    return json({ ok: false, error: "积分不足，激活实测报告要 " + POINTS_REPORT_COST + " 分。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  const ins = await env.DB.prepare("INSERT INTO report_redemptions (username, display_name, cost) VALUES (?, ?, ?)").bind(user.username, user.display, POINTS_REPORT_COST).run();
  return json({ ok: true, redemption_id: ins.meta ? ins.meta.last_row_id : null, status: "pending", points_spent: POINTS_REPORT_COST, points: await currentPoints(env, user.username), note: "实测报告筹备中，已登记你的激活，报告上线后凭此记录发放。" });
}

// ---------- 积分飞轮道具：补签卡 / 翻倍卡 ----------
async function itemInventory(env, username) {
  const { results } = await env.DB.prepare("SELECT item, qty FROM user_items WHERE username = ?").bind(username).all();
  const inv = { makeup_card: 0, double_card: 0 };
  for (const r of results) if (r.item in inv) inv[r.item] = r.qty;
  const eff = await env.DB.prepare("SELECT day FROM item_effects WHERE username = ? AND item = 'double_card' AND day >= ? ORDER BY day ASC LIMIT 1").bind(username, beijingDay()).first();
  return { ...inv, double_active_day: eff ? eff.day : null, defs: ITEM_DEFS };
}
// POST /api/items/buy {user, item}：花积分买道具，进回收池。
async function itemBuy(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const def = ITEM_DEFS[body.item];
  if (!def) return json({ ok: false, error: "道具不存在" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  if (!(await spendPoints(env, user, def.cost, "buy_" + body.item))) {
    return json({ ok: false, error: "积分不足，" + def.label + "要 " + def.cost + " 分。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  await env.DB.prepare("INSERT INTO user_items (username, item, qty) VALUES (?, ?, 1) ON CONFLICT(username, item) DO UPDATE SET qty = qty + 1").bind(user.username, body.item).run();
  return json({ ok: true, item: body.item, label: def.label, points_spent: def.cost, points: await currentPoints(env, user.username), items: await itemInventory(env, user.username) });
}
// POST /api/items/use {user, item}：补签卡补近7天最近漏签日；翻倍卡激活下一次签到。
async function itemUse(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const def = ITEM_DEFS[body.item];
  if (!def) return json({ ok: false, error: "道具不存在" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const today = beijingDay();
  let detail = {};
  if (body.item === "makeup_card") {
    const days = await checkinDays(env, user.username);
    let target = null;
    for (let i = 1; i <= 7; i++) { const d = dayOffset(today, -i); if (!days.has(d)) { target = d; break; } }
    if (!target) return json({ ok: false, error: "近7天没有漏签，补签卡先留着。", code: "no_missed_day", items: await itemInventory(env, user.username) }, 409);
    detail = { makeup_day: target };
  } else {
    const days = await checkinDays(env, user.username);
    const effDay = days.has(today) ? dayOffset(today, 1) : today;
    const existing = await env.DB.prepare("SELECT day FROM item_effects WHERE username = ? AND item = 'double_card' AND day >= ?").bind(user.username, today).first();
    if (existing) return json({ ok: false, error: "翻倍卡已激活（" + existing.day + " 签到翻倍），不用重复用。", code: "already_active", items: await itemInventory(env, user.username) }, 409);
    detail = { double_day: effDay };
  }
  const upd = await env.DB.prepare("UPDATE user_items SET qty = qty - 1 WHERE username = ? AND item = ? AND qty >= 1").bind(user.username, body.item).run();
  if (!upd.meta || upd.meta.changes === 0) return json({ ok: false, error: "你还没有" + def.label + "，先花 " + def.cost + " 分买一张。", code: "no_item", points: await currentPoints(env, user.username) }, 402);
  if (body.item === "makeup_card") {
    await env.DB.prepare("INSERT OR IGNORE INTO daily_actions (username, action, day) VALUES (?, 'checkin', ?)").bind(user.username, detail.makeup_day).run();
    const days = await checkinDays(env, user.username);
    detail.streak = streakFrom(days, today).streak;
  } else {
    await env.DB.prepare("INSERT OR IGNORE INTO item_effects (username, item, day) VALUES (?, 'double_card', ?)").bind(user.username, detail.double_day).run();
  }
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, 0, ?)").bind(user.username, "use_" + body.item).run();
  return json({ ok: true, item: body.item, label: def.label, ...detail, points: await currentPoints(env, user.username), items: await itemInventory(env, user.username),
    note: body.item === "makeup_card" ? "已补签 " + detail.makeup_day + "，连签保住了（补签当天不发签到分）。" : "翻倍卡已激活，" + detail.double_day + " 签到总奖励翻倍。" });
}

// ---------- 回响型积分：专属链接归因 / 面板 / 兑换 / 热度池 ----------
async function heatPool(env, day) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM echo_clicks WHERE day = ?").bind(day).first();
  const count = row ? row.n : 0;
  return { day, count, target: HEAT_POOL_TARGET, unlocked: count >= HEAT_POOL_TARGET, note: "当日全站专属链接有效访问达" + HEAT_POOL_TARGET + "次，次日全员签到基础分双倍" };
}
async function echoSummary(env, user) {
  const today = beijingDay();
  const clicks = await env.DB.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(credited),0) AS credited_total, SUM(CASE WHEN day = ? THEN 1 ELSE 0 END) AS today_clicks, SUM(CASE WHEN day = ? THEN credited ELSE 0 END) AS today_credited FROM echo_clicks WHERE sharer = ?").bind(today, today, user.username).first();
  const news = await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE inviter = ?").bind(user.username).first();
  const earned = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS n FROM point_events WHERE username = ? AND reason IN ('echo_click','echo_new_user')").bind(user.username).first();
  const { results: boardRows } = await env.DB.prepare("SELECT p.display_name AS user, COUNT(c.id) AS clicks FROM points p LEFT JOIN echo_clicks c ON c.sharer = p.username GROUP BY p.username ORDER BY clicks DESC, p.updated_at ASC LIMIT 10").all();
  const board = boardRows.map((r, i) => ({ rank: i + 1, user: r.user, clicks: r.clicks }));
  const myRankRow = board.find((r) => r.user.toLowerCase() === user.username);
  const { results: reds } = await env.DB.prepare("SELECT item, cost, detail, badge_no, status, created_at FROM echo_redemptions WHERE username = ? ORDER BY id DESC LIMIT 10").bind(user.username).all();
  const badge = reds.find((r) => r.item === "badge" && r.badge_no);
  return {
    link: "https://jingouai.com/points.html?ref=" + encodeURIComponent(user.display) + "#points",
    clicks_total: clicks ? clicks.total : 0, clicks_today: clicks && clicks.today_clicks ? clicks.today_clicks : 0,
    credited_today: clicks && clicks.today_credited ? clicks.today_credited : 0, click_daily_cap: ECHO_CLICK_DAILY_CAP, click_points: POINTS_ECHO_CLICK,
    new_users: news ? news.n : 0, new_user_points: POINTS_ECHO_NEW_USER, echo_points_earned: earned ? earned.n : 0,
    rank: myRankRow ? myRankRow.rank : null, board, badge_no: badge ? badge.badge_no : null,
    redemptions: reds, redeem_defs: ECHO_REDEEM_DEFS, heat: await heatPool(env, today),
    note: "回响按专属链接归因：同访客每天只算一次，自己点自己不算；点击每天上限50分，新用户每位+30分",
  };
}
// POST /api/echo/click {ref, user?}：访客经专属链接进站时前端上报，归因给分享者。
async function echoClick(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const sharer = normalizeUser(body.ref);
  if (!sharer) return json({ ok: false, error: "链接无效" }, 400);
  const visitor = normalizeUser(body.user);
  if (visitor && visitor.username === sharer.username) return json({ ok: true, credited: false, reason: "self" });
  const sharerRow = await env.DB.prepare("SELECT display_name FROM points WHERE username = ?").bind(sharer.username).first();
  if (!sharerRow) return json({ ok: true, credited: false, reason: "unknown_sharer" });
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "太频繁" }, 429);
  const visitorHash = await hashIp(ip + "|" + (request.headers.get("User-Agent") || ""));
  const day = beijingDay();
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO echo_clicks (sharer, visitor_hash, day, credited) VALUES (?, ?, ?, 0)").bind(sharer.username, visitorHash, day).run();
  if (!ins.meta || ins.meta.changes === 0) return json({ ok: true, credited: false, reason: "duplicate_today" });
  const todayRow = await env.DB.prepare("SELECT COALESCE(SUM(credited),0) AS n FROM echo_clicks WHERE sharer = ? AND day = ?").bind(sharer.username, day).first();
  if (todayRow && todayRow.n >= ECHO_CLICK_DAILY_CAP) return json({ ok: true, credited: false, reason: "daily_cap", cap: ECHO_CLICK_DAILY_CAP });
  await env.DB.prepare("UPDATE echo_clicks SET credited = 1 WHERE sharer = ? AND visitor_hash = ? AND day = ?").bind(sharer.username, visitorHash, day).run();
  await addPoints(env, { username: sharer.username, display: sharerRow.display_name }, POINTS_ECHO_CLICK, "echo_click");
  return json({ ok: true, credited: true, points_added: POINTS_ECHO_CLICK, sharer: sharerRow.display_name });
}
// GET /api/echo?user=xxx：回响面板。GET /api/echo/heat：今日热度池。
async function echoPanel(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  if (!user) return json({ ok: false, error: "请提供有效的 X 用户名" }, 400);
  return json({ ok: true, user: user.display, echo: await echoSummary(env, user) });
}
// POST /api/echo/redeem {user, item, detail?}：话题加热150/置顶100登记3天内排期，编号徽章300自动编号即时交付。
async function echoRedeem(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const def = ECHO_REDEEM_DEFS[body.item];
  if (!def) return json({ ok: false, error: "兑换项不存在" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  if (body.item === "badge") {
    const existing = await env.DB.prepare("SELECT badge_no FROM echo_redemptions WHERE username = ? AND item = 'badge' AND badge_no IS NOT NULL ORDER BY id ASC LIMIT 1").bind(user.username).first();
    if (existing) return json({ ok: true, item: "badge", label: def.label, badge_no: existing.badge_no, points_spent: 0, points: await currentPoints(env, user.username), note: "你已有编号徽章 " + existing.badge_no + "，不用重复兑换。写进 X 简介：金狗AI共创者 " + existing.badge_no });
  }
  if (!(await spendPoints(env, user, def.cost, "echo_redeem_" + body.item))) {
    return json({ ok: false, error: "积分不足，" + def.label + "要 " + def.cost + " 分。回响点击+1、新用户+30，先分享你的专属链接攒回响。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  const detail = String(body.detail || "").slice(0, 200) || null;
  let badgeNo = null;
  if (body.item === "badge") {
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM echo_redemptions WHERE item = 'badge' AND badge_no IS NOT NULL").first();
    badgeNo = "JG-" + String((cnt ? cnt.n : 0) + 1).padStart(4, "0");
  }
  const status = badgeNo ? "delivered" : "pending";
  const ins = await env.DB.prepare("INSERT INTO echo_redemptions (username, display_name, item, cost, detail, badge_no, status) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(user.username, user.display, body.item, def.cost, detail, badgeNo, status).run();
  return json({ ok: true, redemption_id: ins.meta ? ins.meta.last_row_id : null, item: body.item, label: def.label, badge_no: badgeNo, status, points_spent: def.cost, points: await currentPoints(env, user.username),
    note: badgeNo ? "编号徽章 " + badgeNo + " 已即时发放，写进 X 简介：金狗AI共创者 " + badgeNo : def.label + "已登记，3 天内按登记顺序排期上站，进度看回响面板。" });
}


// ---------- 身份恢复码：换设备/清缓存找回匿名身份 ----------
// POST /api/identity/recovery {user}：生成恢复码（只存哈希，重新生成旧码作废，只显示一次）。
async function identityRecoveryCreate(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "身份无效，请刷新页面再试" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  const raw = [...buf].map((b) => alphabet[b % alphabet.length]).join("");
  const code = "JG-" + raw.slice(0, 4) + "-" + raw.slice(4, 8) + "-" + raw.slice(8, 12);
  const codeHash = await hashIp(code);
  await env.DB.prepare("INSERT INTO identity_recovery (username, display_name, code_hash) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET display_name = excluded.display_name, code_hash = excluded.code_hash, created_at = datetime('now')")
    .bind(user.username, user.display, codeHash).run();
  return json({ ok: true, recovery_code: code, note: "恢复码只显示这一次，请立刻存好。重新生成后旧码作废，不要发给别人。" });
}
// POST /api/identity/restore {code}：凭恢复码找回身份（返回本机应保存的身份标识）。
async function identityRestore(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const code = String(body.code || "").trim().toUpperCase();
  if (!/^JG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return json({ ok: false, error: "恢复码格式不对，应为 JG-XXXX-XXXX-XXXX" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "尝试太频繁，请稍后再试" }, 429);
  const row = await env.DB.prepare("SELECT username, display_name FROM identity_recovery WHERE code_hash = ?").bind(await hashIp(code)).first();
  if (!row) return json({ ok: false, error: "恢复码不对或已作废（重新生成过），请检查后再试" }, 404);
  return json({ ok: true, user: row.display_name, points: await currentPoints(env, row.username), note: "身份已找回。" });
}

// ---------- 贡献者中心：深度内容解锁 / 每日智能挑战 ----------
// GET /api/content?user=xxx：深度内容清单与解锁状态（未解锁不下发正文）。
async function deepContentList(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  let unlocked = new Set();
  if (user) {
    const { results } = await env.DB.prepare("SELECT content_id FROM content_unlocks WHERE username = ?").bind(user.username).all();
    unlocked = new Set(results.map((r) => r.content_id));
  }
  return json({ ok: true, items: DEEP_CONTENT.map((c) => ({ id: c.id, title: c.title, cost: c.cost, tag: c.tag, summary: c.summary, unlocked: unlocked.has(c.id) })) });
}
// POST /api/content/unlock {user, id}：解锁深度内容；已解锁直接返回正文不重复扣分。
async function deepContentUnlock(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const item = DEEP_CONTENT.find((c) => c.id === String(body.id || ""));
  if (!item) return json({ ok: false, error: "内容不存在" }, 404);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const existing = await env.DB.prepare("SELECT content_id FROM content_unlocks WHERE username = ? AND content_id = ?").bind(user.username, item.id).first();
  if (existing) return json({ ok: true, id: item.id, title: item.title, body: item.body, points_spent: 0, already_unlocked: true, points: await currentPoints(env, user.username), note: "已解锁，随时回来读。" });
  if (!(await spendPoints(env, user, item.cost, "deep_unlock_" + item.id))) {
    return json({ ok: false, error: "算力不足，解锁《" + item.title + "》要 " + item.cost + " 分。你的每一次真实贡献，都会让这份内容离你更近。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO content_unlocks (username, content_id, cost) VALUES (?, ?, ?)").bind(user.username, item.id, item.cost).run();
  if (!ins.meta || ins.meta.changes === 0) await refundPoints(env, user, item.cost, "deep_unlock_refund");
  return json({ ok: true, id: item.id, title: item.title, body: item.body, points_spent: item.cost, already_unlocked: false, points: await currentPoints(env, user.username), level: await levelInfo(env, user.username), note: "你用贡献换来了这份专属内容。" });
}
function challengeForDay(day) {
  let h = 0;
  for (const ch of day) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CHALLENGE_BANK[h % CHALLENGE_BANK.length];
}
// GET /api/challenge?user=xxx：今日智能挑战（不下发正确答案；答过才给解析）。
async function challengeStatus(url, env) {
  const day = beijingDay();
  const item = challengeForDay(day);
  const user = normalizeUser(url.searchParams.get("user"));
  let mine = null;
  if (user) {
    const row = await env.DB.prepare("SELECT choice, correct, delta FROM challenge_answers WHERE username = ? AND day = ?").bind(user.username, day).first();
    if (row) mine = { answered: true, choice: row.choice, correct: !!row.correct, delta: row.delta, answer: item.answer, explain: item.explain };
  }
  return json({ ok: true, day, question: item.q, options: item.options, reward: CHALLENGE_REWARD, penalty: CHALLENGE_PENALTY, mine });
}
// POST /api/challenge/answer {user, choice}：每天一次，答对 +2、答错 -1（余额不足扣到 0 为止）。
async function challengeAnswer(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const choice = Number(body.choice);
  const day = beijingDay();
  const item = challengeForDay(day);
  if (!Number.isInteger(choice) || choice < 0 || choice >= item.options.length) return json({ ok: false, error: "请选择一个答案" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const correct = choice === item.answer;
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO challenge_answers (username, day, choice, correct, delta) VALUES (?, ?, ?, ?, 0)").bind(user.username, day, choice, correct ? 1 : 0).run();
  if (!ins.meta || ins.meta.changes === 0) {
    const row = await env.DB.prepare("SELECT choice, correct, delta FROM challenge_answers WHERE username = ? AND day = ?").bind(user.username, day).first();
    return json({ ok: false, error: "今天的挑战已经完成，明天再来。", code: "already_answered", choice: row ? row.choice : null, correct: row ? !!row.correct : null, delta: row ? row.delta : 0, answer: item.answer, explain: item.explain, points: await currentPoints(env, user.username) }, 409);
  }
  let delta = 0, points;
  if (correct) { delta = CHALLENGE_REWARD; points = await addPoints(env, user, delta, "daily_challenge"); }
  else if (await spendPoints(env, user, CHALLENGE_PENALTY, "daily_challenge_penalty")) { delta = -CHALLENGE_PENALTY; points = await currentPoints(env, user.username); }
  else points = await currentPoints(env, user.username);
  await env.DB.prepare("UPDATE challenge_answers SET delta = ? WHERE username = ? AND day = ?").bind(delta, user.username, day).run();
  return json({ ok: true, day, correct, choice, answer: item.answer, explain: item.explain, delta, points, level: await levelInfo(env, user.username), note: correct ? "答对了，贡献 +" + CHALLENGE_REWARD + "。" : "差一点，-" + Math.abs(delta) + " 分。看完解析，明天再战。" });
}

// ---------- 算力中心：贡献凭证调用模型 ----------
// 通道配置只读 env，密钥永不下发前端、永不写日志。
function chatProviders(env) {
  const gemini = {
    id: "gemini",
    label: "Google Gemini（免费）",
    apiKey: env.GEMINI_API_KEY || "",
    baseUrl: (env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/+$/, ""),
    model: env.GEMINI_MODEL || "gemini-4-hydrogen",
    authHeaders: (key) => ({ Authorization: "Bearer " + key }),
  };
  const dots = {
    id: "dots",
    label: "小红书 Dots",
    apiKey: env.DOTS_API_KEY || "",
    baseUrl: (env.DOTS_BASE_URL || "https://note3-prev-api.askdiandian.com/v1").replace(/\/+$/, ""),
    model: env.DOTS_MODEL || "dots3-note-prev",
    authHeaders: (key) => ({ "api-key": key }),
  };
  const amd = {
    id: "amd",
    label: "AMD Token Factory",
    apiKey: env.AMD_API_KEY || "",
    baseUrl: (env.AMD_BASE_URL || "https://developer.amd.com.cn/radeon/api/v1").replace(/\/+$/, ""),
    model: env.AMD_MODEL || "",
    authHeaders: (key) => ({ Authorization: "Bearer " + key }),
  };
  for (const p of [gemini, dots, amd]) p.configured = Boolean(p.apiKey && p.model && p.baseUrl);
  return { gemini, dots, amd };
}

// GET /api/chat/status：只报通道是否开通，不泄露任何密钥信息。
function chatStatus(env) {
  const providers = chatProviders(env);
  return json({
    ok: true,
    cost: POINTS_CHAT_COST,
    providers: {
      dots: { label: providers.dots.label, model: providers.dots.model, configured: providers.dots.configured },
      amd: { label: providers.amd.label, model: providers.amd.model || null, configured: providers.amd.configured },
    },
  });
}

async function checkChatRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
  const row = await db.prepare("SELECT count FROM rate_limit_chat WHERE ip_hash = ? AND window_hour = ?").bind(ipHash, windowHour).first();
  if (row && row.count >= CHAT_RATE_LIMIT_PER_HOUR) return false;
  await db.prepare("INSERT INTO rate_limit_chat (ip_hash, window_hour, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1").bind(ipHash, windowHour).run();
  return true;
}

// 规范化对话消息：只收 user/assistant，截断条数与单条长度，防滥用与超长上下文烧额度。
function normalizeMessages(body) {
  let raw = [];
  if (Array.isArray(body.messages)) raw = body.messages;
  else if (typeof body.message === "string") raw = [{ role: "user", content: body.message }];
  const messages = [];
  for (const m of raw.slice(-CHAT_MAX_MESSAGES)) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const content = String(m.content || "").trim().slice(0, CHAT_MAX_CONTENT_CHARS);
    if (content) messages.push({ role: m.role, content });
  }
  if (!messages.length || messages[messages.length - 1].role !== "user") return null;
  return messages;
}

async function callProvider(provider, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const resp = await fetch(provider.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...provider.authHeaders(provider.apiKey) },
      body: JSON.stringify({ model: provider.model, messages, stream: false }),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error("upstream_" + resp.status);
    const data = await resp.json();
    const reply = data && data.choices && data.choices[0] && data.choices[0].message
      ? String(data.choices[0].message.content || "").trim() : "";
    if (!reply) throw new Error("upstream_empty");
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

// POST /api/chat {user, model: "auto"|"dots"|"amd", messages:[{role,content}]} 或 {user, message}
// 先确认有可用通道再扣分；扣分原子化（积分不足直接拒绝）；上游全失败退回积分。
async function chat(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名（1-15 位字母、数字或下划线）" }, 400);
  const messages = normalizeMessages(body);
  if (!messages) return json({ ok: false, error: "请输入要问的内容" }, 400);

  const providers = chatProviders(env);
  const wanted = String(body.model || "auto").toLowerCase();
  let candidates;
  if (wanted === "dots" || wanted === "amd") {
    if (!providers[wanted].configured) {
      return json({ ok: false, error: providers[wanted].label + " 通道还没开通，站长配置好密钥后就能用。先去贡献者中心记录贡献、供码 +5。", code: "provider_not_configured", provider: wanted }, 503);
    }
    candidates = [providers[wanted]];
  } else {
    candidates = [providers.dots, providers.amd].filter((p) => p.configured);
    if (!candidates.length) {
      return json({ ok: false, error: "模型通道还没开通，站长配置好免费模型密钥后就能用。先去贡献者中心记录贡献，开通后 1 分调用一次。", code: "provider_not_configured" }, 503);
    }
  }

  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "聊得太频繁了，请稍后再试" }, 429);

  // 原子扣分：积分 >= 1 才扣，扣不到说明积分不足（或用户名还没领过积分）。
  const deducted = await env.DB.prepare("UPDATE points SET points = points - ?, updated_at = datetime('now') WHERE username = ? AND points >= ?")
    .bind(POINTS_CHAT_COST, user.username, POINTS_CHAT_COST).run();
  if (!deducted.meta || deducted.meta.changes === 0) {
    const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
    return json({ ok: false, error: "算力不足。去贡献者中心一键签到 +3 分，供码再 +5 分，1 分调用一次。", code: "insufficient_points", points: row ? row.points : 0 }, 402);
  }
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'chat')").bind(user.username, -POINTS_CHAT_COST).run();

  let lastError = null;
  for (const provider of candidates) {
    try {
      const reply = await callProvider(provider, messages);
      const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
      return json({ ok: true, reply, provider: provider.id, provider_label: provider.label, model: provider.model, points_deducted: POINTS_CHAT_COST, points: row ? row.points : null });
    } catch (e) {
      lastError = e; // auto 模式继续试下一个通道；单通道模式直接走退款
    }
  }

  // 上游全失败：退回积分，不让用户白花。
  await env.DB.prepare("UPDATE points SET points = points + ?, updated_at = datetime('now') WHERE username = ?").bind(POINTS_CHAT_COST, user.username).run();
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'chat_refund')").bind(user.username, POINTS_CHAT_COST).run();
  const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
  return json({ ok: false, error: "模型暂时没响应，积分已退回，请稍后再试。", code: "upstream_failed", points_refunded: POINTS_CHAT_COST, points: row ? row.points : null }, 502);
}

// ---------- AI 工具箱：积分换文案/标题/钩子生成（复用模型网关通道） ----------
const AI_TOOLS = {
  copy: { label: "文案生成", system: "你是中文自媒体文案助手。把用户给的主题写成一条可直接发布的 X 短帖：开头有钩子（反常识/具体数字/提问），中间给实测结论和步骤，结尾留互动钩子；不夸大、不承诺收益、不荐币喊单；控制在免费版可直接发的长度。只输出文案本身。" },
  title: { label: "标题生成", system: "你是中文标题助手。根据用户给的内容生成 10 个标题，风格混合：具体数字、提问、反常识、信息缺口；不标题党造假、不承诺收益。只输出编号列表。" },
  hook: { label: "钩子生成", system: "你是中文短视频/X 钩子助手。根据用户主题生成 10 个开头钩子句，分别用反常识、负面偏差、具体数字、提问、信息缺口、真实稀缺等手法；不虚构数据。只输出编号列表。" },
  breakdown: { label: "羊毛拆解", system: "你是羊毛机会拆解助手。用户给一个免费额度/羊毛信息，你按「是什么、怎么领、坑在哪、值不值得」四段拆解；不确定的标注以官方为准；不承诺收益。简洁输出。" },
  fortune: { label: "AI 算命（娱乐）", system: "你是娱乐向的 AI 趣味解读助手，仅供娱乐参考、不迷信。用户会给生日/生肖/星座等信息，你用轻松幽默的口吻写一段趣味解读：性格小画像、近期小提示、幸运小物。严禁断言命运、严禁预测生死疾病灾祸、严禁给出投资/医疗/婚姻等重大决策建议，不制造焦虑。结尾必须加一句：以上仅供娱乐参考，不迷信，人生靠自己努力。不要索要身份证号等隐私。" },
  name: { label: "AI 测名字（娱乐）", system: "你是娱乐向的 AI 测名字助手，仅供娱乐参考、不迷信。用户给一个名字，你从字形、读音、寓意、笔画趣味等角度轻松点评，给一个趣味评分和一句祝福。严禁断言命运吉凶、严禁说名字决定人生、不制造焦虑。结尾必须加一句：以上仅供娱乐参考，不迷信，名字好听顺口就是好名字。" },
  daily_card: { label: "AI 今日一图", system: "你是分享卡片文案助手。用户给主题（没给就围绕 AI 搞钱/免费额度/今日好心情），生成一张适合发 X/朋友圈的今日一图卡片文案，严格按这个格式输出，不要多余解释：\n标题：一句话大标题（不超过18字）\n金句：一句有共鸣的话（不超过30字）\n要点1：具体信息或行动\n要点2：具体信息或行动\n要点3：具体信息或行动\n分享文案：配图发帖的一句话，带 jingouai.com。不夸大、不承诺收益、不荐币；数字没核实就不要编。" },
  daily_fortune: { label: "AI 今日运势（娱乐）", system: "你是娱乐向的 AI 今日运势助手，仅供娱乐参考、不迷信。结合用户提供的生肖、星座、生日或关注方向（没提供就写通用版），用轻松积极的口吻生成今日运势：综合趣味指数（星级）、事业/学习、财运氛围（只写消费与记账等日常提醒，严禁投资建议）、人际/感情、身心状态（只写作息运动等生活提醒，严禁医疗判断）、幸运色、幸运数字、宜做小事、少做小事、今日一句话。严禁断言命运吉凶、严禁预测生死疾病灾祸、严禁给出投资/医疗/婚姻等重大决策建议，不制造焦虑，不说破财、犯小人、血光之灾等恐吓话。结尾必须加一句：以上仅供娱乐参考，不迷信，今天过得怎么样主要看自己的行动。不要索要身份证号等隐私。" },
  tweet_short: { label: "推文生成·短帖", cost: POINTS_TWEET_SHORT_COST, weighted_limit: 280, system: "你是中文 X 推文助手。把用户给的主题/素材写成一条普通号可直接发布的短帖：严格控制在 280 加权字以内（中文每字计2、链接计23，即中文约140字内，宁短勿超）；开头钩子选一（反常识/具体数字/提问/信息缺口），中间给结论或步骤，结尾留互动钩子；不夸大、不承诺收益、不荐币喊单；数字没核实不要编，用户没给的事实不要虚构。只输出推文正文本身，不要解释、不要字数说明。" },
  tweet_long: { label: "推文生成·长帖", cost: POINTS_TWEET_LONG_COST, system: "你是中文 X 长帖助手（蓝V长文档）。把用户给的主题/素材写成一篇可直接发布的长帖，约800-1500字：第一行强钩子，随后分段讲清是什么、怎么做、坑在哪、结论，段落短、空行分隔，适当用编号清单；结尾留互动问题；不夸大、不承诺收益、不荐币喊单；数字与事实只用用户给的，没给的标注以官方为准，不要虚构。只输出长帖正文本身。" },
  tweet_deep: { label: "推文生成·深度", cost: POINTS_TWEET_DEEP_COST, system: "你是中文 X 深度长文助手。把用户给的主题/素材写成一篇结构化深度推文，约1500-3000字：标题行钩子、核心结论先行、背景与证据、拆解分析（机制/成本/风险/适合谁）、实操步骤、避坑清单、结尾判断与互动钩子；小标题分节，清单化表达；不夸大、不承诺收益、不荐币喊单；只用用户提供的事实与数字，缺失处明确标注待核实/以官方为准，绝不编造数据、来源或实测结果。只输出正文本身。" },
};

// X 加权字数近似：链接计23，中文/日韩/emoji 计2，其余计1（与 X 计数口径对齐）。
function xWeightedLength(text) {
  const urls = String(text).match(/https?:\/\/\S+/g) || [];
  let rest = String(text);
  for (const u of urls) rest = rest.replace(u, "");
  let n = urls.length * 23;
  for (const ch of rest) {
    const cp = ch.codePointAt(0);
    n += (cp >= 0x1100 && (cp <= 0x11ff || cp >= 0x2e80)) ? 2 : 1;
  }
  return n;
}

// POST /api/tools {user, tool, input, model}：工具箱 2 分/次，推文短帖1/长帖5/深度10 分，先确认通道再扣分，失败退款。
async function aiTool(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名（1-15 位字母、数字或下划线）" }, 400);
  const tool = AI_TOOLS[String(body.tool || "").toLowerCase()];
  if (!tool) return json({ ok: false, error: "工具不存在，可选：copy / title / hook / breakdown / fortune / name / daily_fortune / daily_card / tweet_short / tweet_long / tweet_deep" }, 400);
  let input = String(body.input || "").trim().slice(0, CHAT_MAX_CONTENT_CHARS);
  if (!input && String(body.tool || "").toLowerCase() === "daily_fortune") input = "请生成今天的通用版今日运势";
  if (!input && String(body.tool || "").toLowerCase() === "daily_card") input = "AI 搞钱与免费额度，今日好心情";
  if (!input) return json({ ok: false, error: "先填要处理的内容" }, 400);
  if (String(body.tool || "").toLowerCase() === "daily_fortune") {
    const today = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "long", day: "numeric", weekday: "long" }).format(new Date());
    input = "今天是北京时间" + today + "。用户提供的信息：" + input;
  }

  const providers = chatProviders(env);
  const wanted = String(body.model || "auto").toLowerCase();
  let candidates;
  if (wanted === "dots" || wanted === "amd") {
    if (!providers[wanted].configured) return json({ ok: false, error: providers[wanted].label + " 通道还没开通，先去邀请码页攒积分。", code: "provider_not_configured", provider: wanted }, 503);
    candidates = [providers[wanted]];
  } else {
    candidates = [providers.dots, providers.amd].filter((p) => p.configured);
    if (!candidates.length) return json({ ok: false, error: "模型通道还没开通，站长配置好免费模型密钥后就能用。先去贡献者中心记录贡献、供码 +5。", code: "provider_not_configured" }, 503);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "用得太频繁了，请稍后再试" }, 429);
  const cost = tool.cost || POINTS_TOOL_COST;
  if (!(await spendPoints(env, user, cost, "ai_tool"))) {
    return json({ ok: false, error: "算力不足，" + tool.label + " 要 " + cost + " 分/次。签到 +3、供码 +5，或分享专属链接赚回响。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }

  const messages = [{ role: "system", content: tool.system }, { role: "user", content: input }];
  for (const provider of candidates) {
    try {
      const reply = await callProvider(provider, messages);
      return json({ ok: true, tool: tool.label, result: reply, provider: provider.id, provider_label: provider.label, model: provider.model, points_deducted: cost, weighted_chars: tool.weighted_limit ? xWeightedLength(reply) : undefined, weighted_limit: tool.weighted_limit || undefined, over_limit: tool.weighted_limit ? xWeightedLength(reply) > tool.weighted_limit : undefined, points: await currentPoints(env, user.username) });
    } catch (e) { /* auto 模式继续试下一个通道 */ }
  }
  await refundPoints(env, user, cost, "ai_tool_refund");
  return json({ ok: false, error: "模型暂时没响应，积分已退回，请稍后再试。", code: "upstream_failed", points_refunded: cost, points: await currentPoints(env, user.username) }, 502);
}

// GET /api/tasks?user=xxx：智能体任务板，返回今日任务与完成状态。
async function agentTasks(url, env) {
  const day = beijingDay();
  const user = normalizeUser(url.searchParams.get("user"));
  let done = new Set();
  if (user) {
    const { results } = await env.DB.prepare("SELECT action FROM daily_actions WHERE username = ? AND day = ?").bind(user.username, day).all();
    done = new Set(results.map((r) => r.action));
    const happy = await env.DB.prepare("SELECT score FROM happiness_checkins WHERE username = ? AND day = ?").bind(user.username, day).first();
    if (happy) done.add("happiness");
    const vote = await env.DB.prepare("SELECT choice FROM arena_votes WHERE username = ? AND day = ?").bind(user.username, day).first();
    if (vote) done.add("arena_vote");
  }
  const tasks = AGENT_TASKS.map((t) => ({ ...t, done: done.has(t.id) }));
  return json({ ok: true, day, tasks, done_count: tasks.filter((t) => t.done).length, total: tasks.length, points: user ? await currentPoints(env, user.username) : null, note: "任务一键完成记分，每天各一次（北京时间）；转发走专属链接回响。" });
}

// GET /api/arena?user=xxx：模型擂台今日与累计票数。
async function arenaStatus(url, env) {
  const day = beijingDay();
  const { results: todayRows } = await env.DB.prepare("SELECT choice, COUNT(*) AS n FROM arena_votes WHERE day = ? GROUP BY choice").bind(day).all();
  const { results: totalRows } = await env.DB.prepare("SELECT choice, COUNT(*) AS n FROM arena_votes GROUP BY choice").all();
  const tally = (rows) => ({ dots: (rows.find((r) => r.choice === "dots") || {}).n || 0, amd: (rows.find((r) => r.choice === "amd") || {}).n || 0 });
  const user = normalizeUser(url.searchParams.get("user"));
  let myVote = null;
  if (user) {
    const row = await env.DB.prepare("SELECT choice FROM arena_votes WHERE username = ? AND day = ?").bind(user.username, day).first();
    myVote = row ? row.choice : null;
  }
  const today = tally(todayRows), total = tally(totalRows);
  return json({ ok: true, day, today, total, today_total: today.dots + today.amd, my_vote: myVote, reward: POINTS_ARENA_VOTE });
}

// POST /api/arena/vote {user, choice:"dots"|"amd"}：每天投一票 +2 分。
async function arenaVote(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名" }, 400);
  const choice = String(body.choice || "").toLowerCase();
  if (choice !== "dots" && choice !== "amd") return json({ ok: false, error: "请选择 Dots 或 AMD" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "投票太频繁，请稍后再试" }, 429);
  const day = beijingDay();
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO arena_votes (username, display_name, day, choice) VALUES (?, ?, ?, ?)")
    .bind(user.username, user.display, day, choice).run();
  if (!ins.meta || ins.meta.changes === 0) {
    const existing = await env.DB.prepare("SELECT choice FROM arena_votes WHERE username = ? AND day = ?").bind(user.username, day).first();
    return json({ ok: false, error: "今天已经投过票了，明天再来站队。", code: "already_voted_today", my_vote: existing ? existing.choice : null, points: await currentPoints(env, user.username) }, 409);
  }
  const points = await addPoints(env, user, POINTS_ARENA_VOTE, "arena_vote");
  return json({ ok: true, user: user.display, day, choice, points_added: POINTS_ARENA_VOTE, points });
}

// ---------- 诊断升级：核查任务 / 模拟盘 / 雷达订阅（消耗回到主业） ----------
async function fetchGithubRepo(repo) {
  try {
    const resp = await fetch("https://api.github.com/repos/" + repo, { headers: { "User-Agent": "jingouai-verify", Accept: "application/vnd.github+json" } });
    if (!resp.ok) return null;
    const d = await resp.json();
    return { full_name: d.full_name, stars: d.stargazers_count, forks: d.forks_count,
      license: d.license ? d.license.spdx_id : null, language: d.language || null,
      description: String(d.description || "").slice(0, 200), pushed_at: d.pushed_at, created_at: d.created_at,
      archived: !!d.archived, open_issues: d.open_issues_count };
  } catch { return null; }
}
function parseTarget(raw) {
  const t = String(raw || "").trim().slice(0, 300);
  if (!t) return null;
  let m = t.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i) || t.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (m) return { kind: "github", target: t, repo: m[1] + "/" + m[2].replace(/\.git$/, "") };
  if (/x\.com\/|twitter\.com\//i.test(t)) return { kind: "x", target: t };
  if (/^https?:\/\//i.test(t)) return { kind: "url", target: t };
  return { kind: "name", target: t };
}
function buildVerifyCard(parsed, gh) {
  const day = beijingDay();
  if (parsed.kind === "github" && gh) {
    const ageDays = Math.max(0, Math.floor((Date.now() - Date.parse(gh.created_at)) / 86400000));
    const idleDays = Math.max(0, Math.floor((Date.now() - Date.parse(gh.pushed_at)) / 86400000));
    let score = 50;
    if (gh.license && gh.license !== "NOASSERTION") score += 15;
    if (idleDays <= 30) score += 15; else if (idleDays > 180) score -= 20;
    if (gh.stars >= 1000) score += 10;
    if (gh.archived) score -= 30;
    score = Math.max(5, Math.min(95, score));
    const verdict = score >= 75 ? "值得实测" : score >= 55 ? "观察，先小范围试" : "谨慎，证据不足";
    return { score, verdict, evidence: [
      { dim: "合约/许可证", finding: gh.license ? ("许可证 " + gh.license + "，可用范围以许可证原文为准") : "未声明许可证，默认保留所有权利，商用前先问清" },
      { dim: "IP/主体", finding: "仓库 " + gh.full_name + "，建仓 " + String(gh.created_at).slice(0, 10) + "（约" + ageDays + "天），最近推送 " + String(gh.pushed_at).slice(0, 10) + (gh.archived ? "，已归档" : "") },
      { dim: "叙事/热度", finding: gh.stars + " 星 / " + gh.forks + " Fork" + (gh.language ? "，主语言 " + gh.language : "") + (gh.description ? "；简介：" + gh.description : "") },
      { dim: "风险", finding: idleDays > 180 ? "超过180天未推送，维护存疑" : "星数只代表热度不代表能变现；生成类工具常另耗模型额度，先算成本" },
      { dim: "变现路径", finding: "先免登录/本地小范围实测，跑通再写教程帖；接单代搭、实测报告是更稳的出口" },
    ], source: "GitHub 公开 API 实时数据 · " + day, verified: true };
  }
  const kindLabel = parsed.kind === "x" ? "X 链接" : parsed.kind === "url" ? "网页链接" : "项目名";
  return { score: 40, verdict: "待核实，先别投入", verified: false,
    source: "结构化核查清单 · " + day + "（未联网抓取原文，结论以官方页面为准）",
    evidence: [
      { dim: "合约/条款", finding: "去官方页面核：主体是谁、收费/绑卡门槛、超额是否自动扣费、能不能退出删号" },
      { dim: "IP/主体", finding: kindLabel + "「" + parsed.target.slice(0, 80) + "」：域名与结算主体对不对得上，只在社交帖出现先按未证实处理" },
      { dim: "叙事/热度", finding: "热度不等于真实：看有没有可复现的步骤与截图，数字有没有来源和日期" },
      { dim: "风险", finding: "凡是要私钥、验证码、完整交易权限的，直接停；免费额度先看截止日与扣费方式" },
      { dim: "变现路径", finding: "先小额/免费档验证，跑通再放大；把核查过程本身做成内容，就是回响" },
    ] };
}
// POST /api/verify {user, target}：15分生成三维核查卡并存入挖掘档案；GitHub 仓库拉实时公开数据。
async function verifyTask(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "身份生成中，请刷新页面" }, 400);
  const parsed = parseTarget(body.target);
  if (!parsed) return json({ ok: false, error: "粘贴一个 GitHub 仓库、X 链接或项目名" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "核查太频繁了，请稍后再试" }, 429);
  if (!(await spendPoints(env, user, POINTS_VERIFY_COST, "verify_task"))) {
    return json({ ok: false, error: "算力不足，核查任务要 " + POINTS_VERIFY_COST + " 分。签到+3、转发+10、回响点击+1，先记录真实贡献。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  const gh = parsed.kind === "github" ? await fetchGithubRepo(parsed.repo) : null;
  const card = buildVerifyCard(parsed, gh);
  const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM verify_cards").first();
  const cardNo = "JG-V-" + String((cnt ? cnt.n : 0) + 1).padStart(4, "0");
  const payload = { card_no: cardNo, target: parsed.target, kind: parsed.kind, day: beijingDay(), ...card };
  await env.DB.prepare("INSERT INTO verify_cards (card_no, username, display_name, target, kind, verdict, score, card_json, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(cardNo, user.username, user.display, parsed.target, parsed.kind, card.verdict, card.score, JSON.stringify(payload), POINTS_VERIFY_COST).run();
  const shareText = "核查卡 " + cardNo + "：" + parsed.target.slice(0, 60) + "，结论「" + card.verdict + "」(" + card.score + "/100)。别人吹羊毛，我们验羊毛：https://jingouai.com/points.html?ref=" + encodeURIComponent(user.display) + "#points";
  return json({ ok: true, card: payload, share_text: shareText, points_spent: POINTS_VERIFY_COST, points: await currentPoints(env, user.username) });
}
// GET /api/verify?user=xxx：我的挖掘档案。
async function verifyArchive(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  if (!user) return json({ ok: false, error: "身份无效" }, 400);
  const { results } = await env.DB.prepare("SELECT card_json, created_at FROM verify_cards WHERE username = ? ORDER BY id DESC LIMIT 20").bind(user.username).all();
  return json({ ok: true, cost: POINTS_VERIFY_COST, cards: results.map((r) => ({ ...JSON.parse(r.card_json), created_at: r.created_at })) });
}
// GET /api/sim?user=xxx：模拟盘项目、我的仓位与胜率榜。纯虚拟，不碰真钱。
async function simStatus(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  let mine = [], stats = { total: 0, settled: 0, wins: 0, win_rate: null };
  if (user) {
    const { results } = await env.DB.prepare("SELECT id, project_id, repo, cost, baseline_stars, settle_stars, status, payout, settle_at, created_at FROM sim_bets WHERE username = ? ORDER BY id DESC LIMIT 20").bind(user.username).all();
    mine = results;
    const settled = mine.filter((b) => b.status !== "open");
    stats = { total: mine.length, settled: settled.length, wins: settled.filter((b) => b.status === "won").length,
      win_rate: settled.length ? Math.round(100 * settled.filter((b) => b.status === "won").length / settled.length) : null };
  }
  const { results: boardRows } = await env.DB.prepare("SELECT display_name AS user, COUNT(*) AS settled, SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) AS wins FROM sim_bets WHERE status <> 'open' GROUP BY username ORDER BY wins DESC, settled DESC LIMIT 10").all();
  return json({ ok: true, cost: POINTS_SIM_COST, payout: SIM_PAYOUT, settle_days: SIM_SETTLE_DAYS, win_growth_pct: SIM_WIN_GROWTH * 100,
    projects: SIM_PROJECTS, mine, stats, board: boardRows, note: "纯虚拟模拟：5分下注，7天后仓库星数增长≥3%算命中返10分；不碰真钱、不荐币" });
}
// POST /api/sim/bet {user, project}：5分模拟下注，记录当前星数基线。
async function simBet(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "身份生成中，请刷新页面" }, 400);
  const proj = SIM_PROJECTS.find((x) => x.id === String(body.project || ""));
  if (!proj) return json({ ok: false, error: "请选择一个雷达项目" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  const gh = await fetchGithubRepo(proj.repo);
  if (!gh) return json({ ok: false, error: "暂时拉不到仓库星数基线，未扣分，稍后再试。", code: "baseline_unavailable" }, 503);
  if (!(await spendPoints(env, user, POINTS_SIM_COST, "sim_bet"))) {
    return json({ ok: false, error: "算力不足，模拟下注要 " + POINTS_SIM_COST + " 分。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  const ins = await env.DB.prepare("INSERT INTO sim_bets (username, display_name, project_id, repo, cost, baseline_stars, settle_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+' || ? || ' days'))")
    .bind(user.username, user.display, proj.id, proj.repo, POINTS_SIM_COST, gh.stars, SIM_SETTLE_DAYS).run();
  return json({ ok: true, bet_id: ins.meta ? ins.meta.last_row_id : null, project: proj, baseline_stars: gh.stars, points_spent: POINTS_SIM_COST,
    points: await currentPoints(env, user.username), note: SIM_SETTLE_DAYS + "天后星数增长≥" + (SIM_WIN_GROWTH * 100) + "%算命中，返" + SIM_PAYOUT + "分。纯虚拟，不碰真钱。" });
}
// POST /api/sim/settle {user}：结算到期仓位（星数增长判定），命中返分。
async function simSettle(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "身份生成中，请刷新页面" }, 400);
  const { results } = await env.DB.prepare("SELECT id, repo, baseline_stars FROM sim_bets WHERE username = ? AND status = 'open' AND settle_at <= datetime('now')").bind(user.username).all();
  const settled = [];
  for (const bet of results) {
    const gh = await fetchGithubRepo(bet.repo);
    if (!gh) continue;
    const growth = bet.baseline_stars > 0 ? (gh.stars - bet.baseline_stars) / bet.baseline_stars : 0;
    const won = growth >= SIM_WIN_GROWTH;
    const upd = await env.DB.prepare("UPDATE sim_bets SET status = ?, settle_stars = ?, payout = ? WHERE id = ? AND status = 'open'")
      .bind(won ? "won" : "lost", gh.stars, won ? SIM_PAYOUT : 0, bet.id).run();
    if (upd.meta && upd.meta.changes > 0) {
      if (won) await addPoints(env, user, SIM_PAYOUT, "sim_prize");
      settled.push({ bet_id: bet.id, repo: bet.repo, baseline_stars: bet.baseline_stars, settle_stars: gh.stars, growth_pct: Math.round(growth * 1000) / 10, won, payout: won ? SIM_PAYOUT : 0 });
    }
  }
  return json({ ok: true, settled, points: await currentPoints(env, user.username), note: settled.length ? "已结算到期仓位" : "暂无到期仓位，7天后回来结算" });
}
// GET /api/radar?user=xxx：订阅状态与最新信号（未订阅只看标题）。
async function radarStatus(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  let subs = [];
  if (user) {
    const { results } = await env.DB.prepare("SELECT topic, expires_at FROM radar_subs WHERE username = ? AND expires_at > datetime('now')").bind(user.username).all();
    subs = results;
  }
  const active = new Set(subs.map((x) => x.topic));
  const signals = RADAR_SIGNALS.map((sig) => ({ day: sig.day, topic: sig.topic, topic_label: RADAR_TOPICS[sig.topic].label, title: sig.title,
    detail: (active.has("all") || active.has(sig.topic)) ? sig.detail : null }));
  return json({ ok: true, cost: POINTS_RADAR_COST, days: 7, topics: RADAR_TOPICS, subs, signals,
    note: "订阅30分/7天，可叠加续订；信号在站内查看，暂无站外推送" });
}
// POST /api/radar/subscribe {user, topic}：30分订阅7天，重复订阅顺延。
async function radarSubscribe(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "身份生成中，请刷新页面" }, 400);
  const topic = String(body.topic || "");
  if (!RADAR_TOPICS[topic]) return json({ ok: false, error: "请选择订阅类别" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "操作太频繁，请稍后再试" }, 429);
  if (!(await spendPoints(env, user, POINTS_RADAR_COST, "radar_subscribe"))) {
    return json({ ok: false, error: "算力不足，雷达订阅要 " + POINTS_RADAR_COST + " 分/7天。", code: "insufficient_points", points: await currentPoints(env, user.username) }, 402);
  }
  await env.DB.prepare("INSERT INTO radar_subs (username, topic, expires_at) VALUES (?, ?, datetime('now', '+7 days')) ON CONFLICT(username, topic) DO UPDATE SET expires_at = datetime(MAX(expires_at, datetime('now')), '+7 days')")
    .bind(user.username, topic).run();
  const row = await env.DB.prepare("SELECT expires_at FROM radar_subs WHERE username = ? AND topic = ?").bind(user.username, topic).first();
  return json({ ok: true, topic, label: RADAR_TOPICS[topic].label, expires_at: row ? row.expires_at : null, points_spent: POINTS_RADAR_COST, points: await currentPoints(env, user.username) });
}


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
      const blocked = checkOrigin(request);
      if (blocked) return blocked;
      try {
        await ensurePointsTables(env);
        if (url.pathname === "/api/points" && request.method === "GET") return await getPoints(url, env);
        if (url.pathname === "/api/points/board" && request.method === "GET") return await pointsBoard(env);
        if (url.pathname === "/api/codes" && request.method === "GET") return await listCodes(env);
        if (url.pathname === "/api/codes" && request.method === "POST") return await submitCode(request, env);
        if (url.pathname === "/api/codes/use" && request.method === "POST") return await useCode(request, env);
        if (url.pathname === "/api/codes/recent" && request.method === "GET") return await recentCodes(env);
        if (url.pathname === "/api/chat/status" && request.method === "GET") return chatStatus(env);
        if (url.pathname === "/api/chat" && request.method === "POST") return await chat(request, env);
        if (url.pathname === "/api/points/action" && request.method === "POST") return await dailyAction(request, env);
        if (url.pathname === "/api/points/catalog" && request.method === "GET") return pointsCatalog();
        if (url.pathname === "/api/happiness" && request.method === "POST") return await happinessCheckin(request, env);
        if (url.pathname === "/api/happiness/board" && request.method === "GET") return await happinessBoard(env);
        if (url.pathname === "/api/tools" && request.method === "POST") return await aiTool(request, env);
        if (url.pathname === "/api/game/draw" && request.method === "POST") return await gameDraw(request, env);
        if (url.pathname === "/api/report/redeem" && request.method === "POST") return await reportRedeem(request, env);
        if (url.pathname === "/api/tasks" && request.method === "GET") return await agentTasks(url, env);
        if (url.pathname === "/api/arena" && request.method === "GET") return await arenaStatus(url, env);
        if (url.pathname === "/api/arena/vote" && request.method === "POST") return await arenaVote(request, env);
        if (url.pathname === "/api/engagement" && request.method === "GET") return await engagement(url, env);
        if (url.pathname === "/api/flash/claim" && request.method === "POST") return await flashClaim(request, env);
        if (url.pathname === "/api/items/buy" && request.method === "POST") return await itemBuy(request, env);
        if (url.pathname === "/api/items/use" && request.method === "POST") return await itemUse(request, env);
        if (url.pathname === "/api/echo/click" && request.method === "POST") return await echoClick(request, env);
        if (url.pathname === "/api/echo" && request.method === "GET") return await echoPanel(url, env);
        if (url.pathname === "/api/echo/heat" && request.method === "GET") return json({ ok: true, heat: await heatPool(env, beijingDay()) });
        if (url.pathname === "/api/echo/redeem" && request.method === "POST") return await echoRedeem(request, env);
        if (url.pathname === "/api/identity/recovery" && request.method === "POST") return await identityRecoveryCreate(request, env);
        if (url.pathname === "/api/identity/restore" && request.method === "POST") return await identityRestore(request, env);
        if (url.pathname === "/api/content" && request.method === "GET") return await deepContentList(url, env);
        if (url.pathname === "/api/content/unlock" && request.method === "POST") return await deepContentUnlock(request, env);
        if (url.pathname === "/api/challenge" && request.method === "GET") return await challengeStatus(url, env);
        if (url.pathname === "/api/challenge/answer" && request.method === "POST") return await challengeAnswer(request, env);
        if (url.pathname === "/api/verify" && request.method === "POST") return await verifyTask(request, env);
        if (url.pathname === "/api/verify" && request.method === "GET") return await verifyArchive(url, env);
        if (url.pathname === "/api/sim" && request.method === "GET") return await simStatus(url, env);
        if (url.pathname === "/api/sim/bet" && request.method === "POST") return await simBet(request, env);
        if (url.pathname === "/api/sim/settle" && request.method === "POST") return await simSettle(request, env);
        if (url.pathname === "/api/radar" && request.method === "GET") return await radarStatus(url, env);
        if (url.pathname === "/api/radar/subscribe" && request.method === "POST") return await radarSubscribe(request, env);
        return json({ ok: false, error: "接口不存在" }, 404);
      } catch {
        return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
