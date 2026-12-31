const fs = require("fs");
const path = require("path");
const assert = require("assert");

const PKG = "/sdcard/Download/BlueFishApps/chaoxiqi_dblclick_test/pkg";
const DIST = PKG + "/dist";

// ---------- 公共 mock ----------
let spaceDir = "/tmp/cxq_mock_space";
let files = {}; // path -> string
let infoCalls = [];
let readCalls = [];
let sentMessages = [];

function resetFs() {
    files = {};
    infoCalls = [];
    readCalls = [];
    sentMessages = [];
}

const ToolsMock = {
    Files: {
        info: async (p) => {
            infoCalls.push(p);
            return { exists: Object.prototype.hasOwnProperty.call(files, p) };
        },
        read: async (p) => {
            readCalls.push(p);
            if (!Object.prototype.hasOwnProperty.call(files, p)) throw new Error("ENOENT " + p);
            return { content: files[p] };
        },
        write: async (p, content) => {
            files[p] = String(content);
            return { operation: { successful: true } };
        },
        mkdir: async () => ({ operation: { successful: true } }),
        deleteFile: async (p) => {
            delete files[p];
            return { operation: { successful: true } };
        },
    },
    Chat: {
        listChats: async () => ({ chats: [{ id: "chat1", title: "测试对话" }] }),
        sendMessage: async (m) => { sentMessages.push(m); return { ok: true }; },
    },
    System: { sendNotification: async () => ({}) },
};

const ToolPkgMock = {
    getSpaceDataDir: () => spaceDir,
    getConfigDir: () => spaceDir + "/cfg",
    registerToolboxUiModule: () => {},
    registerUiRoute: () => {},
    registerNavigationEntry: () => {},
    registerHostEventHook: () => {},
    registerAppLifecycleHook: () => {},
    _m: () => {},
};

global.ToolPkg = ToolPkgMock;
global.Tools = ToolsMock;
global.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {}, length: 0, clear: () => {}, key: () => null };

function freshRequire(p) {
    delete require.cache[require.resolve(p)];
    return require(p);
}

(async () => {
    // ===== 1. predict 算法测试 =====
    const store = freshRequire(DIST + "/ui/store.js");
    // 正常周期：近三段 01-01, 01-29, 02-26，周期 28，今天 03-10 -> next=03-26
    let pr = store.predict({ "2026-01-01": {}, "2026-01-29": {}, "2026-02-26": {} }, "2026-03-10");
    assert.strictEqual(pr.cycle, 28);
    assert.strictEqual(pr.next, "2026-03-26");
    assert.ok(pr.next > "2026-03-10");

    // 过期场景：最后一段 2026-09-01，今天 2026-12-31，周期 28 -> 不能落在过去
    pr = store.predict({ "2026-07-01": {}, "2026-07-29": {}, "2026-08-26": {} }, "2026-12-31");
    assert.strictEqual(pr.cycle, 28);
    assert.ok(pr.next > "2026-12-31", "pred must be after today, got " + pr.next);
    // 验证 next 恰好是按周期顺延到未来最近的一次
    const diff = Math.round((store.dateFromKey(pr.next) - store.dateFromKey("2026-08-26")) / 86400000);
    assert.strictEqual(diff % 28, 0);

    // 未来误标日期不应拉偏周期均值
    pr = store.predict({
        "2026-11-01": {}, "2026-11-29": {},
        "2027-06-01": {} // 用户误点未来格子
    }, "2026-12-31");
    assert.strictEqual(pr.cycle, 28, "future segment must not skew cycle");
    assert.ok(pr.next > "2026-12-31");

    // 只有未来段时：next 为未来段首日
    pr = store.predict({ "2027-02-10": {} }, "2026-12-31");
    assert.strictEqual(pr.next, "2027-02-10");

    // 空记录
    pr = store.predict({}, "2026-12-31");
    assert.strictEqual(pr.next, "");
    console.log("[PASS] predict tests");

    // ===== 2. 推送未开启时的零 data.json IO =====
    infoCalls = []; readCalls = []; sentMessages = [];
    const spaceDataDir = spaceDir + "/chaoxiqi";
    files[spaceDataDir + "/data.json"] = JSON.stringify({ pushEnabled: false, days: {} });
    // 标记为 "0" -> 直接 disabled，不读 data.json
    files[spaceDataDir + "/push-enabled"] = "0";
    const pushMod = freshRequire(DIST + "/push.js");
    let res = await pushMod.checkPush(Date.now(), {});
    assert.strictEqual(res.skipped, "disabled");
    assert.strictEqual(readCalls.filter(p => p.endsWith("data.json")).length, 0, "must not read data.json when flag=0");
    assert.strictEqual(infoCalls.filter(p => !p.endsWith("push-enabled")).length, 0, "must not info sentinel when flag=0");

    // 老用户升级场景：标记不存在 + pushEnabled=false -> 回退读一次 data.json，补写 "0"；第二次就不再读 data.json
    delete files[spaceDataDir + "/push-enabled"];
    infoCalls = []; readCalls = []; sentMessages = [];
    files[spaceDataDir + "/data.json"] = JSON.stringify({ pushEnabled: false, days: {} });
    res = await pushMod.checkPush(Date.now(), {});
    assert.strictEqual(res.skipped, "disabled");
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(files[spaceDataDir + "/push-enabled"], "0");
    infoCalls = []; readCalls = []; sentMessages = [];
    assert.ok(files[spaceDataDir + "/push-enabled"] === "0");
    res = await pushMod.checkPush(Date.now(), {});
    assert.strictEqual(res.skipped, "disabled");
    assert.strictEqual(readCalls.filter(p => p.endsWith("data.json")).length, 0);

    // 老用户升级场景：标记不存在 + pushEnabled=true -> 不误判关闭，进入完整核对并补写 "1"
    delete files[spaceDataDir + "/push-enabled"];
    infoCalls = []; readCalls = []; sentMessages = [];
    files[spaceDataDir + "/data.json"] = JSON.stringify({
        pushEnabled: true, pushChatId: "chat1", pred: { next: "2027-01-25" }, days: {}, pushIncludeHistory: false
    });
    res = await pushMod.checkPush(Date.now(), {});
    assert.strictEqual(res.skipped, "not_the_day", JSON.stringify(res));
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(files[spaceDataDir + "/push-enabled"], "1");
    console.log("[PASS] push disabled zero data.json IO + legacy migration tests");

    files[spaceDataDir + "/push-enabled"] = "1";
    // 标记文件存在 + pushEnabled=true + 非提醒日 -> 正常进入完整流程（读 data.json）并返回 not_the_day
    infoCalls = []; readCalls = []; sentMessages = [];
    files[spaceDataDir + "/push-enabled"] = "1";
    files[spaceDataDir + "/data.json"] = JSON.stringify({
        pushEnabled: true, pushChatId: "chat1", pred: { next: "2027-01-25" }, days: {}, pushIncludeHistory: false
    });
    res = await pushMod.checkPush(Date.now(), {});
    assert.strictEqual(res.skipped, "not_the_day", JSON.stringify(res));
    assert.ok(readCalls.some(p => p.endsWith("data.json")));
    console.log("[PASS] push enabled flag path tests");

    // 手动触发 force=true 时，即使 push-enabled 标记不存在也照常完整核对
    infoCalls = []; readCalls = []; sentMessages = []; files = {};
    files[spaceDataDir + "/data.json"] = JSON.stringify({
        pushEnabled: true, pushChatId: "chat1", pred: { next: "2027-01-25" }, days: {}
    });
    res = await pushMod.checkPush(Date.now(), { force: true, expectTargetId: "chat1" });
    assert.strictEqual(res.sent, true, JSON.stringify(res));
    assert.strictEqual(sentMessages.length, 1);
    console.log("[PASS] push force manual path test");

    // ===== 3. main.js 注册 + 水印解码 =====
    const mainMod = freshRequire(DIST + "/main.js");
    const mainCode = fs.readFileSync(DIST + "/main.js", "utf8");
    const m = /ToolPkg\._m\(\[([0-9,]+)\],90\);/.exec(mainCode);
    const decoded = Buffer.from(m[1].split(",").map(Number).map(x => x ^ 90)).toString("utf8");
    assert.ok(decoded.includes('"version":"2.3.10"'), decoded);
    assert.strictEqual(mainMod.registerToolPkg(), true);
    console.log("[PASS] main.js + watermark 2.3.10");

    // ===== 4. UI 渲染：文案、手动重读入口、双击/单击交互 =====
    let kv = {};
    const storeMod = freshRequire(DIST + "/ui/store.js");
    function makeCtx() {
        const states = {};
        const effects = {};
        const memos = {};
        let idx = 0, eidx = 0, midx = 0;
        return {
            resetHooks() { idx = 0; eidx = 0; midx = 0; },
            states,
            UI: new Proxy({}, {
                get(_, name) {
                    return (props, children) => ({
                        type: name,
                        props: props || {},
                        children: Array.isArray(children) ? children.filter(Boolean) : (children ? [children] : [])
                    });
                }
            }),
            Modifier: new Proxy({}, {
                get(_, name) {
                    return (a, b, c) => ({ mod: name, args: [a, b, c] });
                }
            }),
            useState(k, init) {
                const key = k || ("s" + (idx++));
                if (!(key in states)) states[key] = init;
                return [states[key], (v) => { states[key] = typeof v === "function" ? v(states[key]) : v; }];
            },
            useEffect(k, fn) { /* 不主动执行 effect，避免异步迁移干扰；初始化由 Screen 内直接触发 */ },
            useMemo(k, fn) { return fn(); },
            showToast(m) { console.log("TOAST:", m); },
            getEnv(k) { return Object.prototype.hasOwnProperty.call(kv, k) ? kv[k] : ""; },
            setEnv(k, v) { kv[k] = String(v); },
        };
    }
    const uiMod = freshRequire(DIST + "/ui/chaoxiqi.ui.js");

    // 场景 A：首次空档初始化（镜像不存在、KV 空）
    resetFs();
    kv = {};
    const ctx = makeCtx();
    let root = uiMod.default(ctx);
    await new Promise(r => setTimeout(r, 300));
    ctx.resetHooks();
    root = uiMod.default(ctx);
    assert.strictEqual(ctx.states["initState"], "ready", "initState should be ready, got " + ctx.states["initState"]);

    // 检查设置页文案无「哥哥 / 老婆」
    ctx.states["tab"] = "settings";
    ctx.resetHooks();
    root = uiMod.default(ctx);
    const texts = [];
    (function walk(n) {
        if (!n) return;
        if (n.props && typeof n.props.text === "string") texts.push(n.props.text);
        (n.children || []).forEach(walk);
    })(root);
    const joined = texts.join("\n");
    assert.ok(!joined.includes("哥哥") && !joined.includes("老婆"), "old labels remain: " + joined);
    assert.ok(texts.some(t => t.includes("重新读取本地数据")));

    // 场景 B：初始读取暂态失败，自动重试耗尽后 initState=failed，且界面出现「重新读取数据」按钮，点击后恢复 ready
    resetFs();
    kv = { chaoxiqi_data: "{corrupted-json" };
    files[spaceDataDir + "/data.json"] = JSON.stringify({ days: { "2026-12-28": { flow: "中", pain: "轻", note: "" } } });
    files[spaceDataDir + "/mirror-stale"] = "1";
    delete require.cache[require.resolve(DIST + "/ui/chaoxiqi.ui.js")];
    delete require.cache[require.resolve(DIST + "/ui/store.js")];
    const uiMod2 = require(DIST + "/ui/chaoxiqi.ui.js");
    const ctx2 = makeCtx();
    // 让 Tools.Files.info 对镜像 data.json 和 stale 哨兵查询都抛错 -> recoverFromMirror 走 retryable
    const origInfo = ToolsMock.Files.info;
    let failInfo = true;
    ToolsMock.Files.info = async (p) => {
        if (failInfo && p.includes("mirror-stale")) {
            throw new Error("simulated io error");
        }
        return origInfo(p);
    };
    // 手动快进定时器：捕获 setTimeout
    const origSetTimeout = global.setTimeout;
    const pendingTimers = [];
    global.setTimeout = (fn, ms) => { if (ms >= 500) { pendingTimers.push(fn); return 1; } return origSetTimeout(fn, ms); };
    let tRoot = uiMod2.default(ctx2);
    for (let i = 0; i < 6; i++) {
        await new Promise(r => origSetTimeout(r, 80));
        while (pendingTimers.length) pendingTimers.shift()();
    }
    global.setTimeout = origSetTimeout;
    ToolsMock.Files.info = origInfo;
    failInfo = false;
    ctx2.resetHooks();
    tRoot = uiMod.default(ctx2);
    assert.strictEqual(ctx2.states["initState"], "failed", "after 3 retries initState should be failed, got " + ctx2.states["initState"]);
    const texts2 = [];
    let retryBtn = null;
    (function walk(n) {
        if (!n) return;
        if (n.props && typeof n.props.text === "string") texts2.push(n.props.text);
        if (n.props && n.props.key === "retry-init-btn") retryBtn = n;
        (n.children || []).forEach(walk);
    })(tRoot);
    assert.ok(texts2.some(t => t.includes("重新读取数据")), "banner missing retry text");
    assert.ok(retryBtn, "retry button node missing");
    // 点击重试按钮
    delete files[spaceDataDir + "/mirror-stale"];
    failInfo = false;
    retryBtn.props.modifier.args[0].onClick();
    await new Promise(r => origSetTimeout(r, 300));
    assert.strictEqual(ctx2.states["initState"], "ready", "after manual retry initState should be ready, got " + ctx2.states["initState"]);
    // 数据没被覆盖
    assert.ok(JSON.parse(kv.chaoxiqi_data).days["2026-12-28"], "recovered days from mirror lost: " + kv.chaoxiqi_data);
    console.log("[PASS] init retry exhaustion -> manual retry recovery");

    // 场景 C：全新干净上下文测单击选中高亮 + 双击标记/取消
    resetFs();
    kv = {};
    const uiModC = freshRequire(DIST + "/ui/chaoxiqi.ui.js");
    const storeC = require(DIST + "/ui/store.js");
    const ctxC = makeCtx();
    uiModC.default(ctxC);
    await new Promise(r => origSetTimeout(r, 500));
    assert.strictEqual(storeC.isReady(), true, "ctxC store should be ready");
    const key = storeC.todayKey().slice(0, 8) + "15";
    ctxC.states["selected"] = key;
    ctxC.resetHooks();
    const rootC = uiModC.default(ctxC);
    let selClick = null, selDouble = null, selBox = null;
    (function walk(n) {
        if (!n) return;
        (n.children || []).forEach(c => {
            if (c && c.props && c.props.text === "15" && n.props && n.props.modifier) {
                const a = n.props.modifier.args && n.props.modifier.args[0];
                if (a && a.onDoubleClick) { selDouble = a.onDoubleClick; selClick = a.onClick; selBox = n; }
            }
            walk(c);
        });
    })(rootC);
    assert.ok(selClick && selDouble, "calendar cell click/doubleClick handlers not found");
    // 高亮样式断言
    assert.strictEqual(selBox.props.border.width, 2);
    selClick();
    assert.strictEqual(ctxC.states["selected"], key);
    selDouble();
    await new Promise(r => origSetTimeout(r, 400));
    assert.ok(JSON.parse(kv.chaoxiqi_data).days[key], "double click should mark day: " + kv.chaoxiqi_data);
    selDouble();
    await new Promise(r => origSetTimeout(r, 400));
    assert.ok(!JSON.parse(kv.chaoxiqi_data).days[key], "second double click should clear day");
    console.log("[PASS] single click select / double click mark & unmark intact");

    console.log("ALL FULL TESTS PASS");
})().catch(e => { console.error("TEST FAIL:", e); process.exit(1); });
