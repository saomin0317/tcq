/**
 * TCQ — 小群組的規則（不碰畫面、不碰網路，方便測試）。
 *
 * 名單以群主為準：roster[uin] = { st, iid, at, nick }
 *   st：invited（等對方接受）、joined（在群裡）、gone（離開或被移除，留著才不會被舊資料加回來）
 *   iid：每次邀請都換一個，接受、退出都要帶，舊邀請不能重複使用
 *   at：群主那邊的時間，合併時新的蓋過舊的
 * 我自己的狀態：me = { st, iid, at }
 * 代號帶群主的號碼（grp:<群主>-<亂數>），別人不能拿同一個代號搶先建群。
 */

export const GROUP_MAX_MEMBERS = 10; // 含群主
export const GROUP_TEXT_MAX = 4000;
export const GROUP_NAME_MAX = 24;
export const MAX_GROUPS = 50;
export const MAX_PENDING_GROUP_INVITES = 20;
export const GROUP_PASS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const GROUP_PASS_RENEW_MS = GROUP_PASS_TTL_MS / 2;
export const GROUP_RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ROSTER_ENTRIES = 60; // 含已離開的紀錄
const MAX_HELD = 100;
const MAX_HELD_PER_SENDER = 20; // 一個人塞不滿
const HELD_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export const GROUP_KINDS = new Set([
  "group-invite", "group-accept", "group-leave", "group-state",
  "group-sync", "group-pass", "group-rekey", "group-msg"
]);

const ID_RE = /^[A-Za-z0-9_-]{10,24}$/;
const UIN_RE = /^\d{1,9}$/;
const MEMBER_STATES = new Set(["invited", "joined", "gone"]);
const ME_RANK = { invited: 0, accepting: 1, joined: 2, declined: 3, left: 3, removed: 3 };

export const isGroupId = (id) => typeof id === "string" && id.startsWith("grp:") && ID_RE.test(id.slice(4));
export const isGroupIdOf = (id, owner) => isGroupId(id) && id.startsWith(`grp:${owner}-`);
export const cleanGroupName = (name) =>
  Array.from(String(name || "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()).slice(0, GROUP_NAME_MAX).join("");

const cleanTime = (n) => (Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : 0);

export function cleanRoster(raw) {
  const out = {};
  for (const [uin, e] of Object.entries(raw && typeof raw === "object" ? raw : {}).slice(0, MAX_ROSTER_ENTRIES)) {
    if (!UIN_RE.test(uin) || !e || !MEMBER_STATES.has(e.st) || !ID_RE.test(String(e.iid || "")) || !cleanTime(e.at)) continue;
    out[uin] = { st: e.st, iid: e.iid, at: cleanTime(e.at), nick: String(e.nick || "").trim().slice(0, 24) };
  }
  return out;
}

export function cleanPasses(raw) {
  const out = {};
  for (const [uin, p] of Object.entries(raw && typeof raw === "object" ? raw : {}).slice(0, MAX_ROSTER_ENTRIES)) {
    if (UIN_RE.test(uin) && cleanTime(p?.exp) && /^[A-Za-z0-9_-]{86}$/.test(String(p.sig || ""))) {
      out[uin] = { exp: cleanTime(p.exp), sig: p.sig };
    }
  }
  return out;
}

export const membersIn = (group, st) => Object.keys(group.roster).filter((u) => group.roster[u].st === st);
export const activeCount = (roster) => Object.values(roster).filter((e) => e.st !== "gone").length;

/** 還在群裡的人；對方已經告訴我他退出、但群主還沒更新名單時也不算 */
export const currentMembers = (group) => membersIn(group, "joined").filter((u) => !group.leftIids?.[group.roster[u].iid]);

/** 名單的新舊：任何一次變動都會讓這個數字變大 */
export const rosterRev = (group) =>
  Math.max(cleanTime(group.nameAt), cleanTime(group.closedAt), ...Object.values(group.roster).map((e) => e.at));

const newerEntry = (a, b) => {
  if (!a || !b) return a || b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return `${a.st}${a.iid}` >= `${b.st}${b.iid}` ? a : b;
};

export function mergeRoster(a, b) {
  const out = {};
  for (const uin of new Set([...Object.keys(a), ...Object.keys(b)])) out[uin] = newerEntry(a[uin], b[uin]);
  const gone = Object.keys(out).filter((u) => out[u].st === "gone").sort((x, y) => out[y].at - out[x].at);
  for (const uin of gone.slice(MAX_ROSTER_ENTRIES - GROUP_MAX_MEMBERS)) delete out[uin];
  return out;
}

export function mergePasses(a = {}, b = {}, now = Date.now()) {
  const out = {};
  for (const [uin, p] of [...Object.entries(a), ...Object.entries(b)]) {
    if (p.exp > now && !(out[uin]?.exp >= p.exp)) out[uin] = p;
  }
  return out;
}

export function newerMe(a, b) {
  if (!a || !b) return a || b;
  if (a.iid === b.iid) return (ME_RANK[b.st] ?? -1) > (ME_RANK[a.st] ?? -1) ? b : a;
  return b.at > a.at ? b : a;
}

const heldKey = (m) => `${m.from}.${m.id}`;

const cleanHeldDone = (raw, now) =>
  Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {})
    .filter(([k, at]) => k.length <= 80 && cleanTime(at) > now - HELD_TTL_MS)
    .sort((a, b) => b[1] - a[1]).slice(0, 300));

/** 名單還沒更新到、先存著的訊息：同一則只留一份，處理過的不會再回來 */
function cleanHeld(raw, done, now) {
  const out = new Map();
  const perSender = {};
  for (const m of Array.isArray(raw) ? raw : []) {
    if (!m || !UIN_RE.test(String(m.from || "")) || !m.id || !cleanTime(m.rev) || !(cleanTime(m.ts) > now - HELD_TTL_MS)) continue;
    const item = {
      from: String(m.from), id: String(m.id).slice(0, 64), ts: Number(m.ts), nick: String(m.nick || "").slice(0, 24),
      rev: Number(m.rev), text: String(m.text || "").slice(0, GROUP_TEXT_MAX), sentAt: cleanTime(m.sentAt)
    };
    const key = heldKey(item);
    if (!item.text || done[key] || out.has(key) || out.size >= MAX_HELD || (perSender[item.from] || 0) >= MAX_HELD_PER_SENDER) continue;
    perSender[item.from] = (perSender[item.from] || 0) + 1;
    out.set(key, item);
  }
  return [...out.values()];
}

/** 存一則等名單的訊息；放不下回傳 false */
export function holdMessage(group, msg, now = Date.now()) {
  if (group.heldDone[heldKey(msg)]) return true;
  group.held = cleanHeld([...group.held, msg], group.heldDone, now);
  return group.held.some((m) => heldKey(m) === heldKey(msg));
}

/** 取出可以處理的：名單已經追上，或說話的人已經在名單裡 */
export function takeReadyMessages(group, now = Date.now()) {
  if (group.me.st === "accepting") return [];
  const members = new Set(currentMembers(group));
  const rev = rosterRev(group);
  const ready = group.held.filter((m) => group.me.st !== "joined" || members.has(m.from) || m.rev <= rev);
  for (const m of ready) group.heldDone[heldKey(m)] = now;
  group.held = group.held.filter((m) => !ready.includes(m));
  return group.me.st === "joined" ? ready : [];
}

/** 讀檔、還原、同步進來的群組都先過這裡；格式不對就不要 */
export function cleanGroup(raw) {
  if (!raw || !UIN_RE.test(String(raw.owner || "")) || !isGroupIdOf(raw.id, raw.owner) || !(raw.me?.st in ME_RANK)) return null;
  const now = Date.now();
  const heldDone = cleanHeldDone(raw.heldDone, now);
  const relay = {};
  for (const [uin, p] of Object.entries(raw.relayPasses || {}).slice(0, MAX_ROSTER_ENTRIES)) {
    if (UIN_RE.test(uin)) relay[uin] = cleanPasses(p);
  }
  const issued = {};
  for (const [uin, v] of Object.entries(raw.issued || {})) {
    if (UIN_RE.test(uin) && v) issued[uin] = { exp: cleanTime(v.exp), key: String(v.key || "") };
  }
  return {
    id: raw.id,
    owner: String(raw.owner),
    name: cleanGroupName(raw.name) || "未命名群組",
    nameAt: cleanTime(raw.nameAt),
    createdAt: cleanTime(raw.createdAt),
    closedAt: cleanTime(raw.closedAt),
    roster: cleanRoster(raw.roster),
    me: { st: raw.me.st, iid: String(raw.me.iid || ""), at: cleanTime(raw.me.at), ...(raw.me.tell ? { tell: true } : {}) },
    passes: cleanPasses(raw.passes),
    issued,
    relayPasses: relay,
    dirty: Object.fromEntries(Object.keys(raw.dirty || {}).filter((u) => UIN_RE.test(u)).map((u) => [u, true])),
    leftIids: Object.fromEntries(Object.entries(raw.leftIids || {}).filter(([k]) => ID_RE.test(k)).slice(-MAX_ROSTER_ENTRIES)),
    unread: Math.max(0, Number(raw.unread) || 0),
    held: cleanHeld(raw.held, heldDone, now),
    heldDone,
    hiddenAt: cleanTime(raw.hiddenAt),
    syncAt: cleanTime(raw.syncAt)
  };
}

/** 同一個號碼的兩份群組資料（另一個分頁、另一台裝置、雲端備份）合成一份，跟先後順序無關 */
export function mergeGroup(a, b) {
  if (!a || !b) return a || b;
  if (a.owner !== b.owner) return a;
  // 退出後又被重新邀請是新的一次入群，舊名單不能混進來
  if (a.me.iid !== b.me.iid) return newerMe(a.me, b.me) === a.me ? a : b;
  const name = b.nameAt > a.nameAt ? b : a;
  const me = newerMe(a.me, b.me);
  const hiddenAt = Math.max(a.hiddenAt, b.hiddenAt);
  const issued = { ...a.issued };
  for (const [uin, v] of Object.entries(b.issued)) if (!(issued[uin]?.exp >= v.exp)) issued[uin] = v;
  const relayPasses = { ...a.relayPasses };
  for (const [uin, p] of Object.entries(b.relayPasses)) relayPasses[uin] = mergePasses(relayPasses[uin], p);
  const heldDone = cleanHeldDone({ ...a.heldDone, ...b.heldDone }, Date.now());
  return {
    ...a,
    held: cleanHeld([...a.held, ...b.held], heldDone, Date.now()),
    heldDone,
    name: name.name,
    nameAt: name.nameAt,
    closedAt: Math.max(a.closedAt, b.closedAt),
    roster: mergeRoster(a.roster, b.roster),
    me,
    passes: mergePasses(a.passes, b.passes),
    issued,
    relayPasses,
    leftIids: { ...b.leftIids, ...a.leftIids },
    hiddenAt: ["invited", "accepting", "joined"].includes(me.st) && me.at > hiddenAt ? 0 : hiddenAt,
    syncAt: Math.max(a.syncAt, b.syncAt)
  };
}

/** 群主送給某一個人的名單。已離開的人只告訴在他之前就在群裡的成員；已不在群裡的人只看得到自己和群主 */
export function rosterFor(group, uin) {
  const self = group.roster[uin];
  const roster = {};
  for (const [u, e] of Object.entries(group.roster)) {
    if (self?.st === "gone" && u !== uin && u !== group.owner) continue;
    if (e.st !== "gone" || u === uin || (self && self.st === "joined" && e.at > self.at)) roster[u] = e;
  }
  return { gid: group.id, name: group.name, nameAt: group.nameAt, createdAt: group.createdAt, closedAt: group.closedAt, roster };
}

/** 收到群主的名單：回傳新群組與「誰加入、誰離開」；不合規則回傳 null */
export function applyOwnerState(group, body, selfUin, now = Date.now()) {
  const incoming = cleanRoster(body?.roster);
  if (activeCount(incoming) > GROUP_MAX_MEMBERS || incoming[group.owner]?.st !== "joined") return null;
  const before = new Set(currentMembers(group));
  // 每個人各自比新舊，群主某台裝置拿著舊名單也不會把離開的人加回來。
  // 群主這份比較新、卻沒列出某人：他在我加入前就離開了，拿掉
  const fresh = rosterRev({ ...body, roster: incoming }) >= rosterRev(group);
  const roster = mergeRoster(group.roster, incoming);
  for (const uin of Object.keys(roster)) if (fresh && !incoming[uin] && roster[uin].st !== "gone") delete roster[uin];
  const next = { ...group, roster, closedAt: Math.max(group.closedAt, cleanTime(body.closedAt)) };
  if (activeCount(next.roster) > GROUP_MAX_MEMBERS) return null;
  if (cleanTime(body.nameAt) > group.nameAt && cleanGroupName(body.name)) {
    next.name = cleanGroupName(body.name);
    next.nameAt = cleanTime(body.nameAt);
  }
  const mine = next.roster[selfUin];
  if (["accepting", "joined"].includes(group.me.st)) {
    if (next.closedAt || (mine?.st === "gone" && mine.iid === group.me.iid)) next.me = { ...group.me, st: "removed", at: now };
    else if (mine?.st === "joined" && mine.iid === group.me.iid) next.me = { ...group.me, st: "joined" };
  } else if (group.me.st === "invited" && (next.closedAt || (mine?.st === "gone" && mine.iid === group.me.iid))) {
    next.me = { ...group.me, st: "removed", at: now };
  }
  const after = new Set(currentMembers(next));
  return {
    group: next,
    joined: [...after].filter((u) => !before.has(u)),
    left: [...before].filter((u) => !after.has(u))
  };
}

/** 一則群組訊息送給每個人的狀態，整理成一行 */
export const isGroupSendFailed = (st) => !["live", "queued", "accepted", "sending"].includes(st);
export function groupDelivery(to = {}) {
  const all = Object.values(to);
  return { sending: all.filter((s) => s === "sending").length, failed: all.filter(isGroupSendFailed).length };
}
