/**
 * Date: v1.0.2 2026年12月19日22:45:14
 * Icon: https://raw.githubusercontent.com/ZahicX/Script/main/icon/NetEase_Cloud_Music.png
 * 网易云音乐 云贝提现 —— Loon 脚本（新版语法）
 *
 * 单文件双角色：
 *   1) MITM 抓取：命中 *.music.163.com 时，从请求头 Cookie 中提取 MUSIC_U（登录令牌），
 *      写入 $persistentStore 的单一 key `netease_yunbei_state`；H5 请求 query 带 userId 时一并记录。
 *   2) cron 定时提现：每天 00:00 / 08:00 / 12:00 / 18:00 / 20:00 云贝名额补充时，
 *      先查提现信息，再在 25 秒窗口内按「最高可用档位」轮询提现；成功后当天不再尝试。
 *
 * 为什么走 Web /api 而不是抓包里的 /xeapi：
 *   抓包中 App 原生请求体是 C/S/R 加密 + x-anticheattoken，响应也是密文；
 *   同一套业务接口在 music.163.com 的 /api 路径下支持仅凭 MUSIC_U Cookie 的普通 GET/POST
 *   （2026-11-30 实测），因此脚本直接复用 H5 的接口与参数，无需模拟 App 端加密。
 *
 * 接口（由 H5 /g/ad-music/withdrawal/index.html 及其 JS 反查）：
 *   GET  /api/nuser/account/get                    账号信息（校验登录、取 userId / nickname）
 *   GET  /api/ad/yunbei/center/withdrawal/info/v2  提现信息（余额 / 渠道 / 五档 / 库存 / 是否达上限）
 *   POST /api/ad/listening/coin/center/withdrawal  发起提现
 *        form: userId, rank(1~5), channelType(BANK_CARD/ALIPAY), newVersion=true, reqId
 *
 * 五档（提现以云贝计算，与 H5 threshold 的 coin 一致）：
 *   rank 1 = 0.5 元 / 5000 云贝
 *   rank 2 = 1 元 / 10000 云贝
 *   rank 3 = 5 元 / 50000 云贝
 *   rank 4 = 15 元 / 150000 云贝
 *   rank 5 = 25 元 / 250000 云贝
 *
 * 关键字段语义（H5 点击逻辑）：
 *   data.withdrawalLimit = true → 今日提现已达上限（每天成功一次后置位，后续时段直接跳过）
 *   threshold.hasStock = false  → 本时段该档名额已抢完（每天 00/08/12/18/20 点补充名额）
 *   threshold.withdrawalText    → 该档位附加限制文案，H5 会阻止点击
 *   threshold.unLocked = false  → 未解锁
 *
 * 成功判定：code=200 且 data.withdrawalOrder 存在；withdrawType=delayed 时 data.actionUrl
 *   为后续确认链接（可能涉及税务 / 延迟到账），通知里会一并带上。
 * 维护：code=2021 或 message 含「维护」；每月最后一天晚间至次月 1 日 0 点为月度维护。
 *
 * 本文件不含任何账号隐私信息，凭证全部来自运行时抓取。
 */

/* ============================ 可调参数（非隐私） ============================ */
var CONFIG = {
  host: "https://music.163.com",
  pathAccount: "/api/nuser/account/get",
  pathInfo: "/api/ad/yunbei/center/withdrawal/info/v2",
  pathWithdraw: "/api/ad/listening/coin/center/withdrawal",

  // 与 App / H5 一致的请求头
  ua: "NeteaseMusic 9.6.32/7736 (iPhone; iOS 27.3; en_CN)",
  referer: "https://music.163.com/",

  // 脚本自请求标记：$httpClient 发出的请求若被 MITM 命中，用它排除，避免自己污染持久化
  selfMark: "loon-nm-withdraw",

  windowMs: 25000, // 每个时段开抢窗口（通常 1~3 发就结束，这里只是兜底上限）
  maxShots: 3, // 每个时段最多发几枪：手动提现很容易，成功即停，失败最多试 3 次
  fireGapMs: 700, // 两发提现之间的最小间隔（顺序发送，避免并发重复下单）
  infoRefreshMs: 5000, // 窗口内刷新提现信息（库存 / 上限）的间隔
  reqTimeoutMs: 12000, // 单次请求超时
  cacheMaxAgeMs: 5 * 60 * 1000, // 预热缓存的可用时长
  captureNotifyGapMs: 30 * 1000, // 抓取通知节流
  debug: false // 无插件参数裸跑时的日志开关兜底
};

// 持久化：所有凭证 / 状态集中存放在单一 key（JSON 对象）
var STATE_KEY = "netease_yunbei_state";

/* ============================ 插件参数 ============================ */
var ARGS = {};
var hasArgs = false;
(function () {
  var raw = typeof $argument === "undefined" ? null : $argument;
  if (raw && typeof raw === "object") {
    ARGS = raw;
    hasArgs = true;
    return;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      var p = JSON.parse(raw);
      if (p && typeof p === "object") {
        ARGS = p;
        hasArgs = true;
        return;
      }
    } catch (e) {}
    if (raw.indexOf("=") > 0) {
      raw.split("&").forEach(function (kv) {
        var i = kv.indexOf("=");
        if (i < 0) return;
        var k = kv.slice(0, i).trim();
        var v = kv.slice(i + 1).trim();
        try {
          v = decodeURIComponent(v);
        } catch (e2) {}
        if (k) {
          ARGS[k] = v;
          hasArgs = true;
        }
      });
    }
  }
})();

function argStr(v, def) {
  if (v === undefined || v === null) return def;
  var s = String(v).trim();
  if (!s || s === "-") return def;
  return s;
}
function argBool(v, def) {
  if (v === undefined || v === null || v === "") return def;
  var s = String(v).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "on" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "off" || s === "no") return false;
  return def;
}
function dbgOn() {
  return hasArgs ? argBool(ARGS.debug, false) : CONFIG.debug;
}

/* ============================ 工具函数 ============================ */
function log(msg) {
  if (dbgOn()) console.log("[netease_yunbei] " + msg);
}
function notify(title, content) {
  $notification.post(title, "", content);
}
/** 同类通知节流，避免 5 个时段 / 每分钟轮询造成轰炸 */
function notifyOnce(key, title, content, gapMs) {
  var st = loadState();
  var now = Date.now();
  var k = "notify_" + key;
  if (now - Number(st[k] || 0) < (gapMs || 10 * 60 * 1000)) return;
  var patch = {};
  patch[k] = "" + now;
  mergeState(patch);
  notify(title, content);
}
function loadState() {
  try {
    var s = JSON.parse($persistentStore.read(STATE_KEY) || "{}");
    return s && typeof s === "object" ? s : {};
  } catch (e) {
    return {};
  }
}
/** 合并进持久化状态，空值不覆盖已有；有变化才写回，返回是否变化 */
function mergeState(patch) {
  var state = loadState();
  var changed = false;
  for (var k in patch) {
    var v = patch[k];
    if (v === undefined || v === null || v === "") continue;
    if (state[k] !== v) {
      state[k] = v;
      changed = true;
    }
  }
  if (changed) $persistentStore.write(JSON.stringify(state), STATE_KEY);
  return changed;
}
function pad2(n) {
  return n < 10 ? "0" + n : "" + n;
}
function todayStr(d) {
  d = d || new Date();
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
}
function maskUid(u) {
  u = String(u || "");
  if (u.length <= 5) return u;
  return u.slice(0, 3) + "****" + u.slice(-2);
}
function accountName(st) {
  st = st || loadState();
  return (st.nickname ? st.nickname : "网易云账号") + (st.uid ? "(" + maskUid(st.uid) + ")" : "");
}
function findHeader(hdrs, name) {
  if (!hdrs) return null;
  var lk = String(name).toLowerCase();
  for (var k in hdrs) {
    if (String(k).toLowerCase() === lk) return hdrs[k];
  }
  return null;
}
function cookieValue(cookie, name) {
  var arr = String(cookie || "").split(";");
  var lk = String(name).toLowerCase();
  for (var i = 0; i < arr.length; i++) {
    var kv = arr[i];
    var p = kv.indexOf("=");
    if (p < 0) continue;
    if (kv.slice(0, p).trim().toLowerCase() === lk) return kv.slice(p + 1).trim();
  }
  return "";
}
function parseQuery(url) {
  var out = {};
  var i = String(url || "").indexOf("?");
  if (i < 0) return out;
  var qs = String(url).slice(i + 1);
  var h = qs.indexOf("#");
  if (h >= 0) qs = qs.slice(0, h);
  var arr = qs.split("&");
  for (var n = 0; n < arr.length; n++) {
    if (!arr[n]) continue;
    var p = arr[n].indexOf("=");
    if (p < 0) continue;
    var k = arr[n].slice(0, p);
    var v = arr[n].slice(p + 1);
    try {
      v = decodeURIComponent(v);
    } catch (e) {}
    if (out[k] === undefined) out[k] = v;
  }
  return out;
}
function buildQuery(params) {
  var parts = [];
  for (var k in params) {
    if (!Object.prototype.hasOwnProperty.call(params, k)) continue;
    var v = params[k];
    if (v === undefined || v === null) continue;
    parts.push(k + "=" + encodeURIComponent(String(v)));
  }
  return parts.join("&");
}
/** 生成 reqId（H5 用随机串做请求幂等号，这里生成 UUID v4 形态） */
function newReqId() {
  var s = "";
  var chars = "0123456789abcdef";
  for (var i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * 16));
  return s.slice(0, 8) + "-" + s.slice(8, 12) + "-4" + s.slice(13, 16) + "-" +
    ((8 + Math.floor(Math.random() * 4)).toString(16)) + s.slice(17, 20) + "-" + s.slice(20, 32);
}
function hostOf(url) {
  var m = String(url || "").match(/^https?:\/\/([^\/?#]+)/i);
  return m ? m[1].toLowerCase() : "";
}

/* ============================ HTTP ============================ */
function apiHeaders() {
  return {
    "Accept": "application/json",
    "Referer": CONFIG.referer,
    "User-Agent": CONFIG.ua,
    "Cookie": "MUSIC_U=" + (loadState().musicU || ""),
    "x-nm-mark": CONFIG.selfMark
  };
}
/** method: GET / POST；GET 参数进 query，POST 参数进 form body */
function httpJson(method, path, params, cb) {
  var url = CONFIG.host + path;
  var qs = buildQuery(params);
  var cfg = { url: url, headers: apiHeaders(), timeout: CONFIG.reqTimeoutMs };
  if (method === "POST") {
    cfg.body = qs;
    cfg.headers["Content-Type"] = "application/x-www-form-urlencoded";
    log("POST " + url + " " + qs.replace(/(MUSIC_U=)[^&]+/g, "$1***"));
    $httpClient.post(cfg, done);
  } else {
    if (qs) url += "?" + qs;
    cfg.url = url;
    log("GET " + url);
    $httpClient.get(cfg, done);
  }
  function done(err, resp, body) {
    if (err) {
      cb(null, "网络错误: " + (err.error || err));
      return;
    }
    var data = null;
    try {
      data = JSON.parse(body);
    } catch (e) {}
    if (!data) {
      cb(null, "响应解析失败: " + String(body || "").slice(0, 100));
      return;
    }
    cb(data, null);
  }
}

/* ============================ 凭证完整性 ============================ */
function missingFields(st) {
  var miss = [];
  if (!st.musicU) miss.push("musicU");
  return miss;
}
function missLines() {
  return "· MUSIC_U（登录令牌）: 打开网易云音乐 App，进入「我的」或云贝中心任意操作一次即可自动抓取";
}

/* ============================ 账号 / 提现信息 ============================ */
function ensureAccount(cb) {
  httpJson("GET", CONFIG.pathAccount, {}, function (data, err) {
    if (err) return cb(err);
    if (!data || Number(data.code) !== 200 || !data.account) {
      return cb("账号信息获取失败: " + ((data && data.message) || "code=" + ((data && data.code) || "?")));
    }
    var uid = String(data.account.id || "");
    var nick = (data.profile && data.profile.nickname) || "";
    if (uid) mergeState({ uid: uid, nickname: nick });
    cb(null, { uid: uid, nickname: nick });
  });
}

function fetchInfo(uid, cb) {
  httpJson("GET", CONFIG.pathInfo, { userId: uid }, function (data, err) {
    if (err) return cb({ ok: false, msg: err });
    if (!data) return cb({ ok: false, msg: "无响应" });
    var code = Number(data.code);
    if (code !== 200 || !data.data) {
      return cb({
        ok: false,
        auth: code === 2001 || code === 301 || /登录/.test(String(data.message || "")),
        msg: (data && data.message) || ("code=" + code)
      });
    }
    var d = data.data;
    cb({
      ok: true,
      amount: Number(d.amount) || 0,
      limit: !!d.withdrawalLimit,
      maint: d.maintenanceText || "",
      channels: d.withdrawalChannels || [],
      certified: !!(d.certificatedInfo && d.certificatedInfo.certificated)
    });
  });
}

function cacheInfo(info) {
  mergeState({
    infoCache: JSON.stringify({
      amount: Number(info.amount) || 0,
      channels: info.channels || [],
      ts: Date.now()
    })
  });
}
function readInfoCache() {
  try {
    var o = JSON.parse(loadState().infoCache || "null");
    if (o && o.channels && o.ts) return o;
  } catch (e) {}
  return null;
}

/* ============================ 提现 ============================ */
function authed(ch) {
  return !!(ch && ch.financialInfo && ch.financialInfo.financialAuthed);
}
function getChannel(channels, want) {
  var list = channels || [];
  function find(type) {
    for (var i = 0; i < list.length; i++) {
      if (String((list[i] || {}).channelType || "").toUpperCase() === type) return list[i];
    }
    return null;
  }
  var w = String(want || "auto").trim().toUpperCase();
  if (w === "BANK" || w === "银行卡") w = "BANK_CARD";
  if (w === "ALI" || w === "支付宝") w = "ALIPAY";
  if (w !== "AUTO") {
    var c = find(w);
    if (c && authed(c)) return c;
  }
  var bank = find("BANK_CARD");
  if (bank && authed(bank)) return bank;
  var ali = find("ALIPAY");
  if (ali && authed(ali)) return ali;
  return null;
}
/** 以「云贝」为口径筛档位：coin <= 余额、已解锁、无附加限制；有库存的排前面 */
function buildQueue(channel, amount, fixedRank) {
  var list = (channel && channel.threshold) || [];
  var withStock = [];
  var noStock = [];
  var blocked = [];
  for (var i = 0; i < list.length; i++) {
    var t = list[i] || {};
    var rank = Number(t.rank);
    if (fixedRank && rank !== fixedRank) continue;
    if (t.unLocked === false) continue;
    if (Number(t.coin) > amount) continue;
    if (t.withdrawalText) {
      blocked.push(t);
      continue;
    }
    if (t.hasStock) withStock.push(t);
    else noStock.push(t);
  }
  function desc(a, b) {
    return Number(b.rank) - Number(a.rank);
  }
  withStock.sort(desc);
  noStock.sort(desc);
  return { queue: withStock.concat(noStock), blocked: blocked };
}
function pickCandidate(ctx) {
  if (!ctx.infoReady) return { err: "wait" };
  var ch = getChannel(ctx.channels, ctx.wantChannel);
  if (!ch) {
    return { err: "bind", text: "没有已实名的提现渠道（银行卡 / 支付宝），请先在 App 完成绑定与实名" };
  }
  if (!ctx.certified) {
    return { err: "cert", text: "账号未完成实名认证，无法提现" };
  }
  var b = buildQueue(ch, ctx.amount, ctx.fixedRank);
  if (!b.queue.length) {
    if (b.blocked.length) {
      return { err: "blocked", text: "档位受限：" + (b.blocked[0].withdrawalText || "") };
    }
    if (ctx.amount < 5000) {
      return { err: "balance", text: "当前云贝 " + ctx.amount + "，不足最低档 5000 云贝（0.5 元）" };
    }
    return { err: "nostock", text: "当前没有可用档位" };
  }
  var now = Date.now();
  for (var i = 0; i < b.queue.length; i++) {
    var t = b.queue[i];
    var rank = Number(t.rank);
    var until = Number(ctx.dead[rank] || 0);
    // dead 存的是「冷却到期时间」：库存类失败 2.5 秒后可再探，给整点补货留机会
    if (!until || now >= until) return { cand: t, channel: ch };
  }
  return { err: "stock", text: "本时段名额已抢完" };
}
function postWithdraw(uid, rank, channelType, cb) {
  httpJson("POST", CONFIG.pathWithdraw, {
    userId: uid,
    rank: rank,
    channelType: channelType,
    newVersion: "true",
    reqId: newReqId()
  }, function (data, err) {
    if (err) return cb({ ok: false, net: true, category: "retry", msg: err });
    var code = Number(data && data.code);
    var msg = (data && data.message) || "";
    var d = (data && data.data) || null;
    if (code === 200 && d && d.withdrawalOrder) {
      return cb({
        ok: true,
        order: d.withdrawalOrder,
        withdrawType: d.withdrawType || "",
        actionUrl: d.actionUrl || ""
      });
    }
    cb({ ok: false, category: classify(code, msg), msg: msg || ("code=" + code) });
  });
}
function classify(code, msg) {
  var m = String(msg || "");
  if (code === 2021 || /维护/.test(m)) return "maint";
  if (code === 2001 || /未登录|请先登录|登录/.test(m)) return "auth";
  if (/实名|认证/.test(m)) return "cert";
  if (/上限|已达/.test(m)) return "limit";
  if (/余额|云贝/.test(m) && /不足|超出/.test(m)) return "balance";
  if (/库存|抢完|名额|售罄|没了/.test(m)) return "stock";
  if (/繁忙|稍后|稍候|频繁|系统|超时|失败|异常/.test(m)) return "retry";
  return "other";
}

/* ============================ 时段任务 ============================ */
function slotName() {
  var h = new Date().getHours();
  return (h < 10 ? "0" + h : "" + h) + " 点场";
}

function slotMode() {
  var st = loadState();
  if (missingFields(st).length) {
    notifyOnce("noauth", "网易云云贝提现：凭证缺失", "本次不提现，请先让脚本抓取凭证：\n" + missLines(), 6 * 60 * 60 * 1000);
    return;
  }
  if (st.lastSuccessDate === todayStr()) {
    log("今日已提现成功，跳过");
    return;
  }
  if (st.limitDate === todayStr()) {
    log("今日已达提现上限，跳过");
    return;
  }
  var now = Date.now();
  if (st.runningTs && now - Number(st.runningTs) < 45000) {
    log("上一轮仍在执行，跳过");
    return;
  }
  mergeState({ runningTs: "" + now });

  ensureAccount(function (err) {
    if (err) {
      notifyOnce("auth", "网易云云贝提现：登录失效", accountName() + "\n" + err +
        "\n请打开网易云音乐 App 任意操作一次以刷新 MUSIC_U，脚本会自动重新抓取。", 6 * 60 * 60 * 1000);
      return;
    }
    st = loadState();
    var rankArg = Number(argStr(hasArgs ? ARGS.rank : "", "auto"));
    var ctx = {
      uid: st.uid,
      nickname: st.nickname,
      wantChannel: argStr(hasArgs ? ARGS.channel : "", "auto"),
      fixedRank: rankArg >= 1 && rankArg <= 5 ? rankArg : 0,
      amount: 0,
      channels: [],
      certified: true,
      infoReady: false,
      infoErr: "",
      limitSeen: false,
      maintMsg: "",
      authErr: "",
      dead: {},
      fail: {},
      inflight: false,
      finished: false,
      shots: 0,
      start: now,
      deadline: now + CONFIG.windowMs,
      category: "",
      blockReason: null,
      lastMsg: ""
    };

    // 预热缓存：整点后先用缓存余额发第一枪，抢在 info 请求返回之前
    var cached = readInfoCache();
    if (cached && now - Number(cached.ts) < CONFIG.cacheMaxAgeMs) {
      ctx.amount = Number(cached.amount) || 0;
      ctx.channels = cached.channels || [];
      ctx.infoReady = true;
      log("使用预热缓存：余额 " + ctx.amount + " 云贝");
    }

    startMonitor(ctx);
    setTimeout(function () {
      fireNext(ctx);
    }, 0);
  });
}

/** 监控循环：刷新信息 + 顺序发枪 + 窗口结束收尾 */
function startMonitor(ctx) {
  var lastFetch = 0;
  var fetching = false;
  var fetchFail = 0;

  function tick() {
    if (ctx.finished) return;
    var now = Date.now();

    if (!fetching && (!ctx.infoReady || now - lastFetch >= CONFIG.infoRefreshMs)) {
      fetching = true;
      lastFetch = now;
      fetchInfo(ctx.uid, function (info) {
        fetching = false;
        if (ctx.finished) return;
        if (info.ok) {
          fetchFail = 0;
          ctx.amount = Number(info.amount) || 0;
          ctx.channels = info.channels || [];
          ctx.certified = info.certified !== false;
          ctx.infoReady = true;
          if (info.limit) ctx.limitSeen = true;
          if (info.maint) ctx.maintMsg = info.maint;
          cacheInfo(info);
          log("提现信息：余额 " + ctx.amount + " 云贝，上限=" + (info.limit ? "已到" : "未到") +
            (info.maint ? "，维护=" + info.maint : ""));
        } else {
          fetchFail++;
          ctx.infoErr = info.msg;
          if (info.auth) ctx.authErr = info.msg;
          log("提现信息获取失败(" + fetchFail + "): " + info.msg);
        }
      });
    }

    if (ctx.limitSeen && !ctx.inflight) {
      finishLimit(ctx);
      return;
    }
    if (ctx.maintMsg && !ctx.inflight) {
      finishMaint(ctx);
      return;
    }
    if (ctx.authErr && !ctx.inflight) {
      finishAuth(ctx);
      return;
    }
    if (ctx.shots >= CONFIG.maxShots && !ctx.inflight) {
      finishNoSuccess(ctx);
      return;
    }
    if (!ctx.inflight) fireNext(ctx);

    if (now >= ctx.deadline && !ctx.inflight) {
      // 窗口结束还在一枪里的情况：等它回来再收尾
      finishNoSuccess(ctx);
      return;
    }
    if (!ctx.infoReady && fetchFail >= 4 && now - ctx.start >= 15000 && !ctx.inflight) {
      finishNoSuccess(ctx);
      return;
    }
    setTimeout(tick, CONFIG.fireGapMs);
  }
  setTimeout(tick, 30);
}

function fireNext(ctx) {
  if (ctx.finished || ctx.inflight) return;
  if (ctx.shots >= CONFIG.maxShots) return;
  if (!ctx.infoReady) return;
  if (Date.now() > ctx.deadline) return;
  var pick = pickCandidate(ctx);
  if (!pick.cand) {
    ctx.blockReason = pick;
    return;
  }
  var rank = Number(pick.cand.rank);
  var cash = pick.cand.cash;
  var coin = pick.cand.coin;
  ctx.inflight = true;
  ctx.shots++;
  log("第 " + ctx.shots + " 发：档位 " + rank + "（" + cash + " 元 / " + coin + " 云贝），渠道 " +
    pick.channel.channelType + "，余额 " + ctx.amount);
  postWithdraw(ctx.uid, rank, pick.channel.channelType, function (res) {
    ctx.inflight = false;
    if (ctx.finished) return;
    if (res.ok) {
      finishSuccess(ctx, pick.cand, pick.channel, res);
      return;
    }
    log("档位 " + rank + " 返回: [" + res.category + "] " + (res.msg || ""));
    ctx.lastMsg = res.msg || "";
    if (res.category === "limit") {
      ctx.limitSeen = true;
      return;
    }
    if (res.category === "maint") {
      ctx.maintMsg = res.msg || "维护中";
      return;
    }
    if (res.category === "auth") {
      ctx.authErr = res.msg || "登录失效";
      return;
    }
    if (res.category === "cert") {
      notifyOnce("cert_" + todayStr(), "网易云云贝提现：需要实名认证", accountName() +
        "\n" + (res.msg || "账号未完成实名认证"), 12 * 60 * 60 * 1000);
      ctx.dead[rank] = Date.now() + 60 * 60 * 1000;
      return;
    }
    if (res.category === "stock" || res.category === "balance") {
      // 冷却而非永久判死：整点补货后仍可再探
      ctx.dead[rank] = Date.now() + (res.category === "stock" ? 2500 : 60 * 1000);
      ctx.category = res.category;
      setTimeout(function () {
        fireNext(ctx);
      }, 80);
      return;
    }
    // 繁忙 / 未知失败：同档重试，连续 3 次进入长冷却
    ctx.category = res.category || "other";
    ctx.fail[rank] = (ctx.fail[rank] || 0) + 1;
    if (ctx.fail[rank] >= 3) ctx.dead[rank] = Date.now() + 60 * 1000;
  });
}

function finishSuccess(ctx, tier, ch, res) {
  if (ctx.finished) return;
  ctx.finished = true;
  var detail = "账号: " + accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" +
    "提现: " + tier.cash + " 元（" + tier.coin + " 云贝，档位 " + tier.rank + "）\n" +
    "渠道: " + (ch.channelType === "BANK_CARD" ? "银行卡" : "支付宝") +
    (ch.financialInfo && ch.financialInfo.cardMsg ? "（" + ch.financialInfo.cardMsg + "）" : "") + "\n" +
    "订单: " + (res.order || "-");
  if (res.withdrawType) detail += "\n类型: " + res.withdrawType;
  if (res.actionUrl) detail += "\n后续确认: " + res.actionUrl;
  mergeState({
    lastSuccessDate: todayStr(),
    lastSuccessTs: "" + Date.now(),
    lastSuccessRank: "" + tier.rank,
    lastSuccessCash: "" + tier.cash,
    lastSuccessOrder: res.order || "",
    lastSuccessChannel: ch.channelType
  });
  notify("网易云云贝提现成功", detail);
}

function finishLimit(ctx) {
  if (ctx.finished) return;
  ctx.finished = true;
  mergeState({ limitDate: todayStr() });
  notifyOnce("limit_" + todayStr(), "网易云云贝提现：今日已达上限",
    accountName({ nickname: ctx.nickname, uid: ctx.uid }) +
    "\n服务端返回今日提现已达上限，本次及后续时段不再尝试。\n如你刚刚已看到成功提示，可忽略本条。", 12 * 60 * 60 * 1000);
}

function finishMaint(ctx) {
  if (ctx.finished) return;
  ctx.finished = true;
  notifyOnce("maint_" + todayStr(), "网易云云贝提现：维护中",
    accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" + (ctx.maintMsg || "提现功能维护中，请稍后再试"),
    12 * 60 * 60 * 1000);
}

function finishAuth(ctx) {
  if (ctx.finished) return;
  ctx.finished = true;
  notifyOnce("auth", "网易云云贝提现：登录失效",
    accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" +
    (ctx.authErr || "MUSIC_U 已失效") +
    "\n请打开网易云音乐 App 任意操作一次以刷新 MUSIC_U，脚本会自动重新抓取。", 6 * 60 * 60 * 1000);
}

function finishNoSuccess(ctx) {
  if (ctx.finished) return;
  ctx.finished = true;
  if (!ctx.infoReady) {
    notifyOnce("info", "网易云云贝提现：查询失败",
      accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" + (ctx.infoErr || "网络异常，未能获取提现信息"),
      30 * 60 * 1000);
    return;
  }
  if (ctx.shots === 0) {
    var b = ctx.blockReason || {};
    notifyOnce("noslot_" + todayStr(), "网易云云贝提现：本次未发起",
      accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" + (b.text || "没有可提现档位") +
      "\n当前云贝: " + ctx.amount, 90 * 60 * 1000);
    return;
  }
  if (ctx.category === "balance") {
    notifyOnce("balance_" + todayStr(), "网易云云贝提现：云贝不足",
      accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n当前云贝 " + ctx.amount +
      "，不足最低档 5000 云贝（0.5 元）", 12 * 60 * 60 * 1000);
    return;
  }
  if (ctx.category === "stock" || ctx.category === "nostock" || ctx.category === "") {
    notifyOnce("stock_" + todayStr(), "网易云云贝提现：本时段已抢完",
      accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" +
      (ctx.lastMsg || "本时段名额已抢完") + "\n共尝试 " + ctx.shots + " 次，下个时段再试",
      90 * 60 * 1000);
    return;
  }
  notifyOnce("fail_" + todayStr(), "网易云云贝提现：本次未成功",
    accountName({ nickname: ctx.nickname, uid: ctx.uid }) + "\n" +
    (ctx.lastMsg || "未知原因") + "\n共尝试 " + ctx.shots + " 次，下个时段自动重试",
    90 * 60 * 1000);
}

/* ============================ 预热 ============================ */
function prewarmMode() {
  var st = loadState();
  if (!st.musicU) return;
  ensureAccount(function (err) {
    if (err) return;
    fetchInfo(loadState().uid, function (info) {
      if (!info.ok) {
        log("预热失败: " + info.msg);
        return;
      }
      cacheInfo(info);
      log("预热完成：余额 " + info.amount + " 云贝，上限=" + (info.limit ? "已到" : "未到"));
    });
  });
}

/* ============================ MITM 抓取 ============================ */
function captureRequest() {
  var hdrs = $request.headers || {};
  if (String(findHeader(hdrs, "x-nm-mark") || "") === CONFIG.selfMark) {
    $done({});
    return;
  }
  if (hasArgs && !argBool(ARGS.capture, true)) {
    $done({});
    return;
  }
  var host = hostOf($request.url);
  if (!/(^|\.)music\.163\.com$/.test(host)) {
    $done({});
    return;
  }
  var cookie = findHeader(hdrs, "cookie") || "";
  var musicU = cookieValue(cookie, "MUSIC_U");
  if (!musicU || musicU.length < 40) {
    $done({});
    return;
  }

  var st = loadState();
  var patch = { musicU: musicU, musicUTs: "" + Date.now() };
  var q = parseQuery($request.url);
  if (q.userId && /^\d+$/.test(q.userId)) patch.uid = q.userId;
  var tokenChanged = st.musicU !== musicU;
  var changed = mergeState(patch);

  if (changed && tokenChanged) {
    var now = Date.now();
    if (now - Number(st.capNotifyTs || 0) >= CONFIG.captureNotifyGapMs) {
      mergeState({ capNotifyTs: "" + now });
      notify("网易云云贝提现：凭证已更新", "账号: " + accountName(loadState()) +
        "\nMUSIC_U 已抓取，可执行定时提现");
    }
  }
  $done({}); // 原样放行
}

/* ============================ 入口分流 ============================ */
try {
  if (typeof $response !== "undefined" && $response) {
    $done({});
  } else if (typeof $request !== "undefined" && $request && $request.url) {
    captureRequest();
  } else {
    // 预热 cron 定在整点前 3 秒（:59:57），通过参数里是否带 prewarm 区分
    if (hasArgs && ARGS.prewarm !== undefined) {
      prewarmMode();
    } else {
      log("开始执行 " + slotName());
      slotMode();
    }
  }
} catch (e) {
  log("脚本异常: " + ((e && e.stack) || e));
  if (typeof $request === "undefined" && typeof $response === "undefined") {
    notify("网易云云贝提现脚本异常", String((e && e.message) || e));
  }
}
